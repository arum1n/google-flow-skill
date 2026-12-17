#!/usr/bin/env node
/**
 * Batch-generate pictures in Google Flow, one prompt after another, and save Flow's original files.
 * Run with --help for usage. How it decides which picture belongs to which prompt is explained in
 * SKILL.md ("How the batch waits").
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  DEFAULT_MODEL, IMAGE_MODEL, RATIOS, clickGenerate, connectFlow, defaultCdpUrl, ensureRatio, fetchOriginal, fillPrompt,
  nearestRatio, pendingOnPage, readChip, uuidsOnPage, validatePrompts, variantsFromChip, waitForTilesLoaded,
  writePicture,
} from './flow_common.mjs';

const HELP = `Batch-generate pictures in Google Flow (flow.google.com) and save Flow's original files.

Usage:
  node scripts/flow_batch.mjs <prompts.json> <out-dir> [options]

prompts.json is a JSON array, one object per prompt:
  [{ "name": "harbor-dawn", "ratio": "16:9", "prompt": "Photorealistic harbor at dawn ..." }]
  name    lowercase letters, digits and dashes; unique (used in file names)
  ratio   one of ${RATIOS.join(', ')}
  prompt  the text typed into Flow's prompt box

Options:
  --model <name>    image model to select in Flow's settings panel (default: FLOW_MODEL, else "${DEFAULT_MODEL}")
  --upscale         also write a LOCAL 2x Lanczos enlargement (<nn>-<name>-2x-local.jpg); not Flow's upscaler
  --allow-credits   generate even when Flow's cost line is above 0 credits or unreadable (default: stop)
  --project <id>    Flow project id or URL to work in (default: FLOW_PROJECT_ID, else the open project tab)
  --cdp <url>       CDP endpoint of the Flow Chrome (default: FLOW_CDP_URL, else http://127.0.0.1:FLOW_CDP_PORT, port 9222)
  --timeout <sec>   how long to wait for each prompt's pictures (default 180, or FLOW_GEN_TIMEOUT_MS)
  -h, --help        show this help

Needs the Chrome from "node scripts/launch_chrome.mjs", signed in, with a Flow project open
(or FLOW_PROJECT_ID / --project). The batch selects the model (Nano Banana 3 unless --model) and stops
if Flow does not show it; the x1..x4 count stays as the composer shows it. Every picture a prompt makes
is saved.

Output in <out-dir>:
  <nn>-<name>.<ext>      Flow's original (=s0) for the prompt's first picture
  <nn>-<name>-2.<ext>    further pictures (x2..x4, or late ones)
  results.json           one entry per picture or problem (uuid, file, size, actualRatio, late, ...)

Exit code: 0 when every prompt produced a picture and nothing failed, 1 otherwise, 2 for bad input.`;

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      model: { type: 'string' },
      upscale: { type: 'boolean' },
      'allow-credits': { type: 'boolean' },
      project: { type: 'string' },
      cdp: { type: 'string' },
      timeout: { type: 'string' },
    },
  });
} catch (err) {
  console.error(`${err.message}\nRun with --help for usage.`);
  process.exit(2);
}
const opts = args.values;
if (opts.help) {
  console.log(HELP);
  process.exit(0);
}
const [promptsFile, outDir] = args.positionals;
const MODEL = opts.model || process.env.FLOW_MODEL || DEFAULT_MODEL;
if (!promptsFile || !outDir || args.positionals.length > 2) {
  console.error('usage: node scripts/flow_batch.mjs <prompts.json> <out-dir> [--upscale] [--allow-credits] [--project <id>] [--cdp <url>] [--timeout <sec>]\nRun with --help for details.');
  process.exit(2);
}

if (opts.timeout !== undefined && !(Number(opts.timeout) > 0)) {
  console.error('--timeout takes a number of seconds, e.g. --timeout 240');
  process.exit(2);
}
// A prompt's own wait: until all of its xN pictures are there, or this long after Generate.
const GEN_TIMEOUT_MS = (Number(opts.timeout) * 1000) || Number(process.env.FLOW_GEN_TIMEOUT_MS) || 180000;
const POLL_MS = 2000;
// Before the next prompt and at the end: how long to keep waiting while Flow shows percentage tiles.
const SETTLE_MS = 60000;

let prompts;
try {
  prompts = JSON.parse(fs.readFileSync(promptsFile, 'utf8'));
} catch (err) {
  console.error(`Cannot read ${promptsFile}: ${err.message}`);
  process.exit(2);
}
const problems = validatePrompts(prompts);
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(2);
}

fs.mkdirSync(outDir, { recursive: true });
const results = [];
const writeResults = () => fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2));
const short = err => String(err?.message ?? err).split('\n')[0].slice(0, 300);
process.on('SIGINT', () => {
  results.push({ ok: false, reason: 'interrupted (Ctrl+C)' });
  writeResults();
  process.exit(130);
});

const { ctx, page } = await connectFlow({ cdpUrl: opts.cdp || defaultCdpUrl(), projectId: opts.project || process.env.FLOW_PROJECT_ID })
  .catch(err => {
    console.error(err.message);
    process.exit(1);
  });
console.log(`project: ${page.url()}`);

const upscale = !!opts.upscale;
const known = new Set(await uuidsOnPage(page)); // every media id already accounted for
const owners = []; // prompts that clicked Generate: { name, ratio, stem, label, expected, saved }
let confirmed = null; // the ratio the composer was last confirmed at, the chip text and the cost then

const newIds = async () => (await uuidsOnPage(page, { withSrc: true })).filter(u => !known.has(u));
const open = o => o.saved < o.expected;

/**
 * Who a late picture belongs to: the newest prompt still short of its xN pictures whose ratio
 * matches the picture's shape, else the newest prompt still short, else the last prompt.
 */
function lateOwner(actualRatio) {
  const waiting = owners.filter(open).reverse();
  return waiting.find(o => o.ratio === actualRatio) || waiting[0] || owners.at(-1);
}

/**
 * Saves one picture. `pick(actualRatio)` returns { owner, late }; genSecs is the current prompt's
 * time to this picture (not recorded for late ones). Returns true when the picture came out in
 * another shape than its prompt asked for.
 */
async function savePicture(uuid, pick, genSecs = null) {
  known.add(uuid);
  let original;
  try {
    original = await fetchOriginal(ctx, page, uuid);
  } catch (err) {
    // The picture exists, so it counts for its prompt; the uuid stays in results.json, so
    // flow_download.mjs can fetch it later.
    const { owner, late } = pick(null);
    owner.saved++;
    results.push({ name: owner.name, ratio: owner.ratio, ok: false, uuid, ...(late && { late: true }), reason: `saving the original failed: ${short(err)}` });
    console.log(`${owner.label} ERROR saving ${uuid}: ${short(err).slice(0, 160)}`);
    return false;
  }
  const actual = nearestRatio(original.meta.width, original.meta.height);
  const { owner, late } = pick(actual);
  const timing = late || genSecs === null ? {} : { genSecs };
  const index = owner.saved++;
  try {
    const saved = await writePicture(index ? `${owner.stem}-${index + 1}` : owner.stem, original, { upscale });
    const ok = actual === owner.ratio;
    results.push({
      name: owner.name, ratio: owner.ratio, ok, uuid, ...timing, ...(late && { late: true }),
      credits: confirmed?.credits, ...saved, ...(!ok && { reason: `came out ${actual}, not ${owner.ratio}` }),
    });
    if (ok && late) {
      // The prompt did produce a picture after all: its "no picture" entry is not the last word.
      for (const r of results) if (r.name === owner.name && !r.ok && !r.uuid && !r.superseded) r.superseded = true;
    }
    const up = saved.upscaled ? ` + local 2x ${saved.upscaled.size}` : '';
    const secs = timing.genSecs === undefined ? '' : ` ${timing.genSecs}s`;
    console.log(`${owner.label}${late ? ' LATE' : ''} ${ok ? 'OK' : `WRONG SHAPE ${actual}`}${secs} ${saved.size}${up} ${path.basename(saved.file)}`);
    return !ok;
  } catch (err) {
    results.push({ name: owner.name, ratio: owner.ratio, ok: false, uuid, ...(late && { late: true }), reason: `writing the file failed: ${short(err)}` });
    console.log(`${owner.label} ERROR writing ${uuid}: ${short(err).slice(0, 160)}`);
    return false;
  }
}

/** Saves every picture not seen yet as a late one. Before the first Generate they are not ours. */
async function collectUnseen() {
  const unseen = await newIds();
  if (!unseen.length) return false;
  if (!owners.length) {
    unseen.forEach(u => known.add(u));
    return false;
  }
  let wrongShape = false;
  for (const uuid of unseen) wrongShape = (await savePicture(uuid, actual => ({ owner: lateOwner(actual), late: true }))) || wrongShape;
  writeResults();
  return wrongShape;
}

/**
 * Lets running generations finish while Flow shows percentage tiles (up to SETTLE_MS), then saves
 * what is new. Flow's page may drop the percentage early, so the sweep runs either way.
 */
async function settle() {
  const deadline = Date.now() + SETTLE_MS;
  while (Date.now() < deadline && (await pendingOnPage(page))) await page.waitForTimeout(POLL_MS);
  const stillRunning = await pendingOnPage(page);
  await waitForTilesLoaded(page);
  return { wrongShape: await collectUnseen(), stillRunning };
}

console.log(`composer: ${(await readChip(page)) ?? '(settings chip not found)'}`);

let stopped = false;
try {
  for (let i = 0; i < prompts.length && !stopped; i++) {
    const { name, ratio, prompt } = prompts[i];
    const label = `[${i + 1}/${prompts.length}] ${name} ${ratio}`;
    const stem = path.join(outDir, `${String(i + 1).padStart(2, '0')}-${name}`);

    try {
      const settled = await settle();
      if (settled.stillRunning) {
        console.log(`WARNING: Flow still shows ${settled.stillRunning} running generation(s); a picture that finishes during the next wait is saved by its shape or as late`);
      }
      if (settled.wrongShape) {
        console.log('STOP: a late picture came out in a shape no waiting prompt asked for; check the settings panel.');
        stopped = true;
        break;
      }

      const chip = await readChip(page);
      if (!confirmed || confirmed.ratio !== ratio || confirmed.chip !== chip || !(chip || '').includes(MODEL)) {
        const screenshot = `${stem}-stopped.png`;
        const set = await ensureRatio(page, ratio, { screenshot, model: MODEL }).catch(err => ({ ok: false, reason: short(err) }));
        let stop = set.ok ? null : `settings: ${set.reason}`;
        if (!stop && !(set.chip || '').includes(MODEL)) {
          stop = `the composer is not on ${MODEL} (chip: ${set.chip})`;
        }
        if (!stop && !set.mode?.found && !IMAGE_MODEL.test(set.chip || '')) {
          stop = `the composer is not on an image model (chip: ${set.chip})`;
        }
        // Fail closed: a cost line that cannot be read is treated as a price, not as free.
        if (!stop && set.credits !== 0 && !opts['allow-credits']) {
          stop = set.credits === null
            ? 'the settings panel shows no readable cost line, so the price is unknown (probe, or pass --allow-credits)'
            : `a generation costs ${set.credits} credits here (pick a free model, or pass --allow-credits)`;
        }
        if (stop) {
          let shot = set.screenshot;
          if (!shot && await page.screenshot({ path: screenshot }).then(() => true, () => false)) shot = screenshot;
          console.log(`${label} STOP: ${stop}`);
          results.push({ name, ratio, ok: false, reason: stop, screenshot: shot, candidates: set.candidates });
          writeResults();
          stopped = true;
          break;
        }
        confirmed = { ratio, chip: set.chip, credits: set.credits };
        console.log(`${label} settings: ratio ${ratio} via ${set.via}, ${set.credits ?? '?'} credits, chip "${set.chip}"`);
      }

      // Anything that finished while the settings were being set is not this prompt's.
      if (await collectUnseen()) {
        console.log('STOP: a late picture came out in a shape no waiting prompt asked for; check the settings panel.');
        stopped = true;
        break;
      }

      const expected = variantsFromChip(confirmed.chip);
      const t0 = Date.now();
      await fillPrompt(page, prompt);
      await clickGenerate(page);
      const owner = { name, ratio, stem, label, expected, saved: 0 };
      owners.push(owner);

      // Normally every new picture is this prompt's. One in another shape that an earlier prompt
      // is still waiting for goes to that prompt, as late.
      const pick = actual => {
        if (!actual || actual === ratio) return { owner, late: false };
        const earlier = owners.filter(o => o !== owner && open(o) && o.ratio === actual).at(-1);
        return earlier ? { owner: earlier, late: true } : { owner, late: false };
      };

      // Poll for new media ids and save each picture as it arrives, until this prompt has its xN
      // pictures or the timeout passes. A running generation has no media id, and Flow's
      // percentage tiles vanish long before the picture arrives, so only a new id counts.
      let wrongShape = false;
      while (open(owner) && Date.now() - t0 < GEN_TIMEOUT_MS && !wrongShape) {
        await page.waitForTimeout(POLL_MS);
        if (!(await newIds()).length) continue;
        // Siblings finishing in the same moment come along in one pass.
        await page.waitForTimeout(1000);
        const genSecs = +((Date.now() - t0) / 1000).toFixed(1);
        for (const uuid of await newIds()) wrongShape = (await savePicture(uuid, pick, genSecs)) || wrongShape;
        writeResults();
      }
      const genSecs = +((Date.now() - t0) / 1000).toFixed(1);
      if (wrongShape) {
        console.log('STOP: a picture came out in a different shape than asked; check the settings panel.');
        stopped = true;
      } else if (!owner.saved) {
        const why = `no picture within ${GEN_TIMEOUT_MS / 1000}s (refused or still running; saved as late if it appears)`;
        console.log(`${label} NO PICTURE, ${why}`);
        results.push({ name, ratio, ok: false, genSecs, reason: why });
        writeResults();
      } else if (open(owner)) {
        console.log(`${label} ${owner.saved} of ${expected} pictures after ${genSecs}s (the rest are saved as late if they appear)`);
      }
    } catch (err) {
      console.log(`${label} ERROR ${short(err).slice(0, 160)}`);
      results.push({ name, ratio, ok: false, reason: short(err) });
      writeResults();
      stopped = true;
    }
  }

  if (!stopped && owners.length) {
    const settled = await settle().catch(err => ({ wrongShape: false, stillRunning: 0, error: short(err) }));
    if (settled.wrongShape) console.log('A late picture came out in a shape no waiting prompt asked for; check the settings panel.');
    if (settled.stillRunning || settled.error) {
      const last = owners.at(-1);
      const reason = settled.error
        ? `collecting the last pictures failed: ${settled.error}`
        : `${settled.stillRunning} generation(s) still running when the batch ended: check the Flow tab, then save them with flow_download.mjs`;
      console.log(`${last.label} ${reason}`);
      results.push({ name: last.name, ratio: last.ratio, ok: false, reason });
    }
  }
} finally {
  writeResults();
}

const unresolved = results.filter(r => !r.ok && !r.superseded);
const donePrompts = new Set(results.filter(r => r.ok).map(r => r.name));
const pictures = results.filter(r => r.ok).length;
console.log(`\nDONE: ${donePrompts.size}/${prompts.length} prompts, ${pictures} picture(s) in ${outDir}` +
  (unresolved.length ? ` | ${unresolved.length} problem(s) in results.json` : ''));
process.exit(donePrompts.size === prompts.length && !unresolved.length ? 0 : 1);
