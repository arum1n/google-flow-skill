#!/usr/bin/env node
/**
 * Save pictures that are already in the open Flow project (made by hand, by the MCP server, or
 * left over from a batch), or probe Flow's page after a UI change. Run with --help for usage.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { connectFlow, defaultCdpUrl, probeFlow, saveImage } from './flow_common.mjs';

const HELP = `Save Google Flow pictures that are already in a project, or probe Flow's page.

Usage:
  node scripts/flow_download.mjs <out-dir> <name=uuid | uuid> [...] [options]
  node scripts/flow_download.mjs <out-dir> --probe [options]

Each picture is named by its media id (the data-media-id of its tile in Flow; batch results.json
and the MCP server's image_uuids carry it). "name=uuid" saves <name>.<ext>; a bare uuid is named by
its first 8 characters. The picture must be on the open project page.

Options:
  --upscale         also write a LOCAL 2x Lanczos enlargement (<name>-2x-local.jpg); not Flow's upscaler
  --probe           download nothing: record the composer, the settings panel, the ratio dropdown and the
                    first picture's menu into <out-dir>/probe.json + screenshots (for fixing selectors
                    after Flow changes its page). Chooses no setting, clicks no menu item.
  --project <id>    Flow project id or URL (default: FLOW_PROJECT_ID, else the open project tab)
  --cdp <url>       CDP endpoint of the Flow Chrome (default: FLOW_CDP_URL, else http://127.0.0.1:FLOW_CDP_PORT, port 9222)
  -h, --help        show this help

Writes <out-dir>/download-results.json (a batch's results.json in the same folder is left alone).
Exit code: 0 when every picture was saved (or the probe finished), 1 otherwise, 2 for bad input.`;

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      upscale: { type: 'boolean' },
      probe: { type: 'boolean' },
      project: { type: 'string' },
      cdp: { type: 'string' },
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
const [outDir, ...items] = args.positionals;
if (!outDir || (!items.length && !opts.probe)) {
  console.error('usage: node scripts/flow_download.mjs <out-dir> <name=uuid | uuid> [...] [--upscale] [--project <id>] [--cdp <url>]');
  console.error('       node scripts/flow_download.mjs <out-dir> --probe');
  console.error('Run with --help for details.');
  process.exit(2);
}
const pictures = items.map(item => {
  const [name, uuid] = item.includes('=') ? item.split('=', 2) : [item.slice(0, 8), item];
  return { name, uuid };
});
const bad = pictures.filter(p => !/^[A-Za-z0-9._-]+$/.test(p.name) || !/^[A-Za-z0-9-]{8,}$/.test(p.uuid || ''));
if (bad.length) {
  console.error(`Not a name=uuid pair: ${bad.map(p => `${p.name}=${p.uuid ?? ''}`).join(', ')}`);
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });

const { ctx, page } = await connectFlow({
  requireProject: !opts.probe,
  cdpUrl: opts.cdp || defaultCdpUrl(),
  projectId: opts.project || process.env.FLOW_PROJECT_ID,
}).catch(err => {
  console.error(err.message);
  process.exit(1);
});

if (opts.probe) {
  const report = await probeFlow(page, outDir);
  console.log(JSON.stringify(report, null, 2));
  console.log(`\nprobe.json and screenshots are in ${outDir}`);
  process.exit(report.error ? 1 : 0);
}

const results = [];
for (const { name, uuid } of pictures) {
  try {
    const saved = await saveImage(ctx, page, uuid, path.join(outDir, name), { upscale: !!opts.upscale });
    results.push({ name, ok: true, ...saved });
    const up = saved.upscaled ? ` + local 2x ${saved.upscaled.size}` : '';
    console.log(`${name} OK ${saved.actualRatio} ${saved.size}${up} ${path.basename(saved.file)}`);
  } catch (err) {
    const reason = String(err.message).split('\n')[0].slice(0, 300);
    results.push({ name, uuid, ok: false, reason });
    console.log(`${name} ERROR ${reason.slice(0, 160)}`);
  }
}
fs.writeFileSync(path.join(outDir, 'download-results.json'), JSON.stringify(results, null, 2));
process.exit(results.every(r => r.ok) ? 0 : 1);
