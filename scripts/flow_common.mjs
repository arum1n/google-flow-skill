/**
 * Shared by flow_batch.mjs and flow_download.mjs: attach to the signed-in Flow Chrome over CDP,
 * set the aspect ratio in the composer's settings panel, read the cost line, start a generation,
 * and save a picture's original file (optionally with a local 2x Lanczos upscale).
 *
 * Checked against flow.google.com in December 2026:
 *   - pictures are <img data-media-id="<uuid>"> tiles served from /asb/<token>=s1600-rw (WebP);
 *     the same URL with =s0 is Flow's original file
 *   - a running generation has no media id; its <img data-media-id> only appears when it is done
 *   - the composer is a ProseMirror contenteditable, a "Settings trigger" chip that reads like
 *     "Nano Banana 2.1 crop_16_9 x1" and an arrow_forward "Start generation" button
 *   - the chip opens a panel with Image/Video [role=radio] toggles, a ratio dropdown
 *     (button[aria-haspopup=menu] reading "16:9 arrow_drop_down", options are [role=menuitemradio]
 *     such as "2:3 Poster"), a model dropdown, Thinking level, x1..x4 and a cost line
 *     ("Generating will use 0 credits")
 * The earlier panel, where the ratios were [role=radio] toggles, is still handled as a fallback.
 *
 * Flow's markup is not ours and changes without notice, so nothing here trusts a class name.
 * Controls are found by what they show (labels such as "3:4", icon ligatures such as
 * "arrow_drop_down", aria labels), tagged with a data attribute inside the page, then clicked
 * through Playwright so every click is a real input event.
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import sharp from 'sharp';

export const DEFAULT_CDP_PORT = 9222;
export const FLOW_HOME = 'https://flow.google.com/';

/** FLOW_CDP_URL wins; otherwise 127.0.0.1 on FLOW_CDP_PORT (default 9222). */
export const defaultCdpUrl = (env = process.env) =>
  env.FLOW_CDP_URL || `http://127.0.0.1:${env.FLOW_CDP_PORT || DEFAULT_CDP_PORT}`;

/** The aspect ratios Flow's image composer offers (December 2026). */
export const RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '3:2', '2:3', '5:4', '4:5', '21:9', '4:1', '1:4', '8:1', '1:8'];

/** A chip naming one of these is on an image model (used only when the panel shows no Image/Video toggle). */
export const IMAGE_MODEL = /Banana|Imagen/i;
/** The image model the batch selects unless told otherwise (0 credits when checked on 17 Dec 2026). */
export const DEFAULT_MODEL = 'Nano Banana 3';

// Only for a picture whose <img> src cannot be read (older labs.google pages).
const LEGACY_MEDIA_URL = 'https://labs.google/fx/api/trpc/media.getMediaUrlRedirect?name=';
const TAG = 'data-flow-skill';
// Hovers and clicks: fail well before Playwright's 30 s default.
const ACTION_TIMEOUT_MS = 10000;
const PROMPT_BOX = '[contenteditable="true"]:visible, textarea:visible';

const firstLine = err => String(err?.message ?? err).split('\n')[0];

/** Accepts a bare project id or any URL that contains /project/<id>. */
export function projectIdFrom(value) {
  const text = String(value ?? '').trim();
  return text.match(/\/project\/([^/?#\s]+)/)?.[1] || text;
}

/** How many pictures one Generate makes, from the chip's "x1".."x4" (1 when unreadable). */
export const variantsFromChip = chip => Number(String(chip ?? '').match(/\bx([1-4])\b/)?.[1] || 1);

/** The Flow ratio closest to a picture's shape (Flow's 16:9 is really 1376x768). */
export function nearestRatio(width, height) {
  let best = null;
  for (const ratio of RATIOS) {
    const [w, h] = ratio.split(':').map(Number);
    const diff = Math.abs(Math.log(width / height / (w / h)));
    if (!best || diff < best.diff) best = { ratio, diff };
  }
  return best.ratio;
}

/** flow.google.com asks /asb/<token>=s1600-rw for a WebP copy; the same address with =s0 is the original file. */
export const originalUrl = src => (src.includes('/asb/') ? `${src.replace(/=[^=/]*$/, '')}=s0` : src);

/**
 * Checks a parsed prompts file: [{ name, ratio, prompt }]. Returns a list of problems (empty = fine).
 */
export function validatePrompts(prompts) {
  if (!Array.isArray(prompts)) return ['the prompts file must hold a JSON array of { "name", "ratio", "prompt" } objects'];
  if (!prompts.length) return ['the prompts file holds no prompts'];
  return prompts.flatMap((p, i) => {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return [`#${i + 1}: must be an object { "name", "ratio", "prompt" }`];
    return [
      !/^[a-z0-9][a-z0-9-]*$/.test(p.name || '') && `#${i + 1}: name must be lowercase letters, digits and dashes`,
      prompts.findIndex(q => q?.name === p.name) !== i && `#${i + 1}: name "${p.name}" is used twice`,
      !String(p.prompt ?? '').trim() && `#${i + 1}: prompt is empty`,
      !RATIOS.includes(p.ratio) && `#${i + 1}: ratio must be one of ${RATIOS.join(', ')}`,
    ].filter(Boolean);
  });
}

/**
 * Attaches to the Chrome started by launch_chrome.mjs and returns the Flow project tab, brought to
 * the front (a background tab gets no animation frames, so Flow's menus would never open).
 *
 * projectId (FLOW_PROJECT_ID) pins one project: its tab is used, or opened in a new tab when none
 * is open. Without it the first tab inside /project/<id> is used. The probe passes
 * requireProject: false, so it still reports when Flow's routes change.
 */
export async function connectFlow({ requireProject = true, cdpUrl = defaultCdpUrl(), projectId = process.env.FLOW_PROJECT_ID } = {}) {
  let browser;
  try {
    browser = await chromium.connectOverCDP(cdpUrl, { timeout: 15000 });
  } catch {
    throw new Error(`No Chrome is serving CDP on ${cdpUrl}. Start it with "node scripts/launch_chrome.mjs" first.`);
  }
  const ctx = browser.contexts()[0];
  if (!ctx) throw new Error(`The Chrome on ${cdpUrl} has no browser context.`);
  const pages = ctx.pages();
  const pid = projectId ? projectIdFrom(projectId) : null;
  let page;
  if (pid) {
    page = pages.find(p => p.url().includes(`/project/${pid}`));
    if (!page) {
      // Opening a tab loads the project and changes nothing in it.
      console.error(`No tab is on project ${pid}; opening it in a new tab.`);
      page = await ctx.newPage();
      await page.goto(`${FLOW_HOME}project/${pid}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.locator(PROMPT_BOX).first().waitFor({ state: 'visible', timeout: 30000 }).catch(() => {});
      if (!page.url().includes(`/project/${pid}`)) {
        throw new Error(`Could not open project ${pid} (the tab landed on ${page.url()}). ` +
          'Is the profile signed in, and does the project belong to that account?');
      }
    }
  } else {
    const projectTabs = pages.filter(p => p.url().includes('/project/'));
    page = projectTabs[0] || pages.find(p => /flow\.google\.com|\/fx\/tools\/flow/.test(p.url())) || pages[0];
    if (projectTabs.length > 1) {
      console.error(`${projectTabs.length} Flow project tabs are open; using ${page.url()}. Set FLOW_PROJECT_ID to choose one.`);
    }
  }
  if (!page) throw new Error('The Flow Chrome has no open tab.');
  if (requireProject && !page.url().includes('/project/')) {
    throw new Error(`Not inside a Flow project (url: ${page.url()}). ` +
      'Open a project first or set FLOW_PROJECT_ID: the project list is not a generation surface.');
  }
  await page.bringToFront().catch(() => {});
  await restoreWindow(ctx, page);
  return { browser, ctx, page };
}

// A minimized Chrome window paints no frames, so screenshots and clicks would time out.
async function restoreWindow(ctx, page) {
  try {
    const session = await ctx.newCDPSession(page);
    const { windowId, bounds } = await session.send('Browser.getWindowForTarget');
    if (bounds.windowState === 'minimized') {
      await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      await page.waitForTimeout(800);
    }
    await session.detach();
  } catch {
    // a browser without window control has nothing to restore
  }
}

/**
 * Media ids of the pictures on the page. withSrc skips tiles that have no picture address yet;
 * loadedOnly also skips pictures whose thumbnail has not finished loading. A media id appears only
 * once a generation is done, so withSrc is what "this picture exists" means.
 */
export const uuidsOnPage = (page, { loadedOnly = false, withSrc = false } = {}) => page.evaluate(({ loadedOnly, withSrc }) => {
  const seen = new Set();
  document.querySelectorAll('img').forEach(img => {
    const src = img.currentSrc || img.src || '';
    if ((withSrc || loadedOnly) && !src) return;
    if (loadedOnly && !(img.complete && img.naturalWidth > 0)) return;
    const id = img.getAttribute('data-media-id')
      || src.match(/getMediaUrlRedirect\?name=([a-f0-9-]+)/)?.[1]
      || src.match(/ai-sandbox-videofx\/image\/([a-f0-9-]{36})/)?.[1];
    if (id) seen.add(id);
  });
  return [...seen];
}, { loadedOnly, withSrc });

/**
 * Tiles showing a bare percentage ("0%" ... "99%"), i.e. generations still running. Flow's December
 * 2026 page drops the percentage long before the picture arrives, so this may only ever extend a
 * wait, never end one.
 */
export const pendingOnPage = page => page.evaluate(() => [...document.querySelectorAll('div, span, p')]
  .filter(el => el.children.length === 0 && /^\s*\d{1,3}\s*%\s*$/.test(el.textContent || '')
    && el.getBoundingClientRect().width > 0)
  .length).catch(() => 0);

/** Waits (up to timeoutMs) until the on-screen tiles that carry a media id have their pictures loaded. */
export async function waitForTilesLoaded(page, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const unloaded = await page.evaluate(() => [...document.querySelectorAll('img[data-media-id]')]
      .filter(i => { const r = i.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; })
      .filter(i => !(i.currentSrc || i.src) || !i.complete || !i.naturalWidth).length).catch(() => 0);
    if (!unloaded || Date.now() > deadline) return;
    await page.waitForTimeout(500);
  }
}

export async function fillPrompt(page, prompt) {
  const input = page.locator(PROMPT_BOX).first();
  await input.click({ timeout: ACTION_TIMEOUT_MS });
  await input.fill(prompt);
  await page.waitForTimeout(400);
}

// Runs inside the Flow page. One function so the helpers are shared; `op` picks the job.
function inPage({ op, tag, ratio, uuid, mark }) {
  const CONTROLS = 'button, [role="button"], [role="tab"], [role="radio"], [role="option"], ' +
    '[role="menuitem"], [role="menuitemradio"], a, li';
  const MENU_ITEMS = '[role="menuitem"], [role="menuitemradio"], [role="option"]';

  const hasBox = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const shown = el => {
    if (!hasBox(el)) return false;
    for (let n = el; n; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && el.contains(hit);
  };
  // Visible words without icon ligatures, plus the accessible name.
  const label = el => {
    const copy = el.cloneNode(true);
    copy.querySelectorAll('i, svg, [class*="icon" i], [class*="symbol" i]').forEach(n => n.remove());
    return [copy.textContent, el.getAttribute('aria-label'), el.getAttribute('title')]
      .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  };
  const compact = el => (el.textContent || '').replace(/\s+/g, '');
  // "16:9 arrow_drop_down" (or with a crop_ icon in front) -> "16:9"; anything else -> null.
  const ratioOfButton = el => {
    const text = (el.textContent || '').replace(/arrow_drop_down|expand_more|crop_[a-z0-9_]+/g, ' ').replace(/\s+/g, ' ').trim();
    return /^\d{1,2}\s*:\s*\d{1,2}$/.test(text) ? text.replace(/\s/g, '') : null;
  };
  const firstRatio = text => (text.match(/\d{1,2}\s*:\s*\d{1,2}/)?.[0] || '').replace(/\s/g, '') || null;
  const isOn = el => !!el && [
    el.getAttribute('aria-selected'), el.getAttribute('aria-checked'),
    el.getAttribute('aria-pressed'), el.getAttribute('data-state'),
  ].some(v => ['true', 'active', 'checked', 'on'].includes(v));
  const selected = el => isOn(el) || isOn(el.closest('[role="tab"], [role="radio"], [role="option"], [role="menuitemradio"]'));
  const describe = el => ({
    label: label(el).slice(0, 60),
    text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
    role: el.getAttribute('role'),
    selected: selected(el),
  });
  const untag = value => document.querySelectorAll(`[${tag}="${value}"]`).forEach(el => el.removeAttribute(tag));
  // Of nested matches, the deepest one: the actual option, not the list around it.
  const innermost = matches => matches.find(el => !matches.some(o => o !== el && el.contains(o)));
  const promptBox = () => [...document.querySelectorAll('[contenteditable="true"], textarea')].find(shown);
  const findImg = id => [...document.images]
    .find(i => i.getAttribute('data-media-id') === id || (i.currentSrc || i.src || '').includes(id));
  // The picture's own tile: its nearest ancestors, closest first.
  const tileScopes = id => {
    const scopes = [];
    for (let n = findImg(id)?.parentElement, depth = 0; n && depth < 6; n = n.parentElement, depth++) scopes.push(n);
    return scopes;
  };
  const menuItems = () => [...document.querySelectorAll(MENU_ITEMS)].filter(shown);
  const ratioDropdowns = () => [...document.querySelectorAll(
    'button[aria-haspopup="menu"], button[aria-haspopup="listbox"], button[aria-haspopup="true"], [role="combobox"]')]
    .filter(el => el.getAttribute(tag) !== 'chip' && ratioOfButton(el));

  if (op === 'cleanup') {
    document.querySelectorAll(`[${tag}]`).forEach(el => el.removeAttribute(tag));
    return true;
  }

  if (op === 'panel-open') {
    // The settings panel is open when its ratio control is on screen: the dropdown (December 2026)
    // or, on the earlier panel, ratio toggles such as "crop_portrait3:4".
    return ratioDropdowns().some(hasBox) || [...document.querySelectorAll('[role="radio"], [role="tab"]')]
      .some(el => hasBox(el) && /\d{1,2}:\d{1,2}$/.test(compact(el)));
  }

  if (op === 'generate') {
    // The send arrow next to the prompt box ("Start generation").
    untag('generate');
    for (let root = promptBox(), depth = 0; root && depth < 10; root = root.parentElement, depth++) {
      const button = [...root.querySelectorAll('button')].find(b => shown(b) && !b.disabled && (
        /arrow_forward|arrow_upward|send/.test(b.textContent || '') ||
        /generat|create|send/i.test(b.getAttribute('aria-label') || '')));
      if (!button) continue;
      button.setAttribute(tag, 'generate');
      return { found: true, button: describe(button) };
    }
    return { found: false };
  }

  if (op === 'chip') {
    // The settings chip next to the prompt box, e.g. "Nano Banana 2.1 crop_16_9 x1".
    untag('chip');
    let chip = [...document.querySelectorAll('button[aria-label="Settings trigger" i]')].find(shown);
    for (let root = promptBox(), depth = 0; !chip && root && depth < 10; root = root.parentElement, depth++) {
      chip = [...root.querySelectorAll('button')]
        .find(b => shown(b) && (/crop_|Banana|Imagen/.test(b.textContent || '') || /settings trigger/i.test(b.getAttribute('aria-label') || '')));
    }
    if (!chip) return { found: false };
    chip.setAttribute(tag, 'chip');
    if (mark) {
      // Whatever is on screen and clickable now is not part of the panel the chip is about to open.
      document.querySelectorAll(CONTROLS).forEach(el => { if (!el.hasAttribute(tag) && hasBox(el)) el.setAttribute(tag, 'before'); });
    }
    return { found: true, text: (chip.textContent || '').replace(/\s+/g, ' ').trim() };
  }

  if (op === 'mode') {
    // Image / Video toggles in the open settings panel. A leading icon ligature ("imageImage") is dropped.
    const toggles = [...document.querySelectorAll('[role="radio"], [role="tab"]')].filter(shown);
    const name = el => label(el).replace(/^[a-z_]+(?=\s*[A-Z])/, '').trim();
    const image = toggles.find(el => /^images?$/i.test(name(el)));
    const video = toggles.find(el => /^videos?$/i.test(name(el)));
    if (!image && !video) return { found: false };
    return { found: true, image: !!image && selected(image), video: !!video && selected(video) };
  }

  if (op === 'credits') {
    // The cost line of the open settings panel: "Generating will use 0 credits" (December 2026) or a bare "0 credits".
    const texts = [...document.querySelectorAll('a, span, div, p, button')]
      .filter(el => { const t = el.textContent || ''; return t.length < 80 && /credit/i.test(t) && shown(el); })
      .map(label)
      .sort((a, b) => a.length - b.length);
    const amount = text => Number(text.replace(/[.,]/g, ''));
    for (const t of texts) {
      const m = t.match(/\b(?:will use|uses?|costs?)\s+(\d[\d.,]*)\s*credits?\b/i);
      if (m) return amount(m[1]);
    }
    for (const t of texts) {
      const m = t.match(/^(\d[\d.,]*)\s*credits?$/i);
      if (m) return amount(m[1]);
    }
    return null;
  }

  if (op === 'ratio-dropdown') {
    // December 2026 panel: the ratio is a dropdown button reading "16:9 arrow_drop_down".
    untag('ratio-dd');
    const button = ratioDropdowns().find(shown) || ratioDropdowns().find(hasBox);
    if (!button) return { found: false };
    button.setAttribute(tag, 'ratio-dd');
    return { found: true, value: ratioOfButton(button), expanded: button.getAttribute('aria-expanded') };
  }

  if (op === 'ratio-item') {
    // An option of the open ratio dropdown, e.g. "2:3 Poster" ([role=menuitemradio]).
    untag('ratio-item');
    const items = menuItems();
    const item = items.find(el => firstRatio(label(el)) === ratio);
    if (!item) return { found: false, candidates: items.slice(0, 30).map(describe) };
    item.setAttribute(tag, 'ratio-item');
    return { found: true, item: describe(item) };
  }

  if (op === 'ratio-menu-open') {
    return menuItems().some(el => firstRatio(label(el)));
  }

  if (op === 'ratio') {
    // Earlier panel: the ratios are toggles. With ratio "0:0" this lists the panel's controls.
    untag('ratio');
    const pattern = new RegExp(`(^|[^\\d])${ratio.replace(':', '\\s*:\\s*')}([^\\d]|$)`);
    const all = [...document.querySelectorAll(CONTROLS)]
      .filter(el => el.getAttribute(tag) !== 'chip' && shown(el) && label(el).length <= 40);
    const fresh = all.filter(el => !el.hasAttribute(tag));
    const match = innermost(fresh.filter(el => pattern.test(label(el))))
      || innermost(all.filter(el => pattern.test(label(el))));
    if (!match) return { found: false, candidates: (fresh.length ? fresh : all).slice(0, 40).map(describe) };
    match.setAttribute(tag, 'ratio');
    return { found: true, selected: selected(match), option: describe(match) };
  }

  if (op === 'more-button') {
    // The tile hotbar's "More options" (more_vert) menu trigger. Used by the probe only.
    untag('more');
    for (const scope of tileScopes(uuid)) {
      const button = [...scope.querySelectorAll('button, [role="button"]')].find(el => shown(el) && (
        /more_vert|more_horiz/.test(el.textContent || '') || /more options/i.test(el.getAttribute('aria-label') || '')));
      if (button) {
        button.setAttribute(tag, 'more');
        return { found: true, button: describe(button) };
      }
    }
    return { found: false };
  }

  if (op === 'menu-items') {
    // Everything an open menu offers, and the Download entry when there is one. Used by the probe only.
    untag('download-item');
    const items = menuItems();
    const download = items.find(el => /^download$/i.test(label(el).replace(/^[a-z_]+(?=\s*[A-Z])/, '').trim()));
    if (download) download.setAttribute(tag, 'download-item');
    return { items: items.slice(0, 40).map(describe), download: !!download };
  }

  return null;
}

const inFlow = (page, args) => page.evaluate(inPage, { tag: TAG, ...args });

export async function readChip(page) {
  const chip = await inFlow(page, { op: 'chip' });
  await inFlow(page, { op: 'cleanup' });
  return chip.found ? chip.text : null;
}

const settingsOpen = page => inFlow(page, { op: 'panel-open' });

/**
 * Opens the settings panel with the tagged chip. The chip is a toggle whose state Escape does not
 * reset (Escape hides the panel, the next click then only "closes" it), so a click that opens
 * nothing is followed by one more.
 */
async function openSettings(page) {
  if (await settingsOpen(page)) return true;
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.locator(`[${TAG}="chip"]`).first().click({ timeout: ACTION_TIMEOUT_MS });
    for (let i = 0; i < 10; i++) {
      await page.waitForTimeout(150);
      if (await settingsOpen(page)) return true;
    }
  }
  return false;
}

/** Closes the settings panel with the chip itself, keeping the toggle in step; Escape only as a last resort. */
async function closeSettings(page) {
  // An open ratio menu sits on top of the panel and would swallow the chip click; Escape closes
  // the topmost overlay only.
  if (await inFlow(page, { op: 'ratio-menu-open' }).catch(() => false)) {
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(300);
  }
  if (!(await settingsOpen(page))) return;
  await inFlow(page, { op: 'chip' });
  await page.locator(`[${TAG}="chip"]`).first().click({ timeout: 3000 }).catch(() => {});
  for (let i = 0; i < 10; i++) {
    await page.waitForTimeout(150);
    if (!(await settingsOpen(page))) return;
  }
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(300);
}

export async function clickGenerate(page) {
  const button = await inFlow(page, { op: 'generate' });
  if (!button.found) throw new Error('no enabled Start generation (arrow) button next to the prompt box');
  await page.locator(`[${TAG}="generate"]`).first().click({ timeout: ACTION_TIMEOUT_MS });
  await inFlow(page, { op: 'cleanup' }).catch(() => {});
}

/**
 * Picks `model` (e.g. "Nano Banana 3") in the open settings panel's model dropdown and confirms the
 * dropdown reads it afterwards. Returns { found, selected, value, candidates? }.
 */
async function selectModel(page, model) {
  const dropdown = () => page.locator('button[aria-haspopup="menu"]').filter({ hasText: IMAGE_MODEL, visible: true }).first();
  const read = async () => ((await dropdown().textContent({ timeout: 3000 }).catch(() => '')) || '')
    .replace(/arrow_drop_down/g, '').replace(/\s+/g, ' ').trim();
  if (!(await dropdown().count())) return { found: false, candidates: [] };
  if ((await read()).includes(model)) return { found: true, selected: true, value: await read() };
  await dropdown().click({ timeout: ACTION_TIMEOUT_MS });
  const items = page.locator('[role="menuitemradio"], [role="menuitem"], [role="option"]').filter({ visible: true });
  let item = items.filter({ hasText: model }).first();
  for (let i = 0; i < 12 && !(await item.count()); i++) await page.waitForTimeout(250);
  if (!(await item.count())) {
    const candidates = (await items.allTextContents()).map(t => t.replace(/\s+/g, ' ').trim());
    await page.keyboard.press('Escape').catch(() => {});
    return { found: false, candidates };
  }
  await item.click({ timeout: ACTION_TIMEOUT_MS });
  await page.waitForTimeout(900);
  // Choosing a model may close the panel: reopen it so the ratio and the cost line can be read.
  if (!(await settingsOpen(page))) await openSettings(page);
  const value = await read();
  return { found: true, selected: value.includes(model), value };
}

/**
 * Picks `ratio` in the open settings panel: the ratio dropdown (December 2026), or the older
 * ratio toggles. Returns { found, selected, via, option?, candidates? }.
 */
async function selectRatio(page, ratio) {
  const dropdown = await inFlow(page, { op: 'ratio-dropdown' });
  if (dropdown.found) {
    if (dropdown.value !== ratio) {
      await page.locator(`[${TAG}="ratio-dd"]`).first().click({ timeout: ACTION_TIMEOUT_MS });
      let item = { found: false };
      for (let i = 0; i < 12 && !item.found; i++) {
        await page.waitForTimeout(250);
        item = await inFlow(page, { op: 'ratio-item', ratio });
      }
      // Not found: the menu stays open for the caller's screenshot; closeSettings closes it.
      if (!item.found) return { found: false, via: 'dropdown', candidates: item.candidates };
      await page.locator(`[${TAG}="ratio-item"]`).first().click({ timeout: ACTION_TIMEOUT_MS });
      await page.waitForTimeout(700);
    }
    const after = await inFlow(page, { op: 'ratio-dropdown' });
    return { found: true, via: 'dropdown', selected: after.found && after.value === ratio, option: { label: after.value ?? '(dropdown gone)' } };
  }
  let option = await inFlow(page, { op: 'ratio', ratio });
  if (option.found && !option.selected) {
    await page.locator(`[${TAG}="ratio"]`).first().click({ timeout: ACTION_TIMEOUT_MS });
    await page.waitForTimeout(700);
    option = await inFlow(page, { op: 'ratio', ratio });
  }
  return { ...option, via: 'toggle' };
}

/**
 * Sets the composer's aspect ratio in its settings panel and confirms it reads as selected.
 * Refuses when the panel shows Video instead of Image. Returns
 * { ok: true, chip, credits, mode } (credits: the cost the panel shows, null if unreadable) or
 * { ok: false, reason, candidates?, screenshot? }. On failure it saves `screenshot` while the
 * panel is still open.
 */
export async function ensureRatio(page, ratio, { screenshot, model } = {}) {
  let result;
  try {
    const chip = await inFlow(page, { op: 'chip', mark: true });
    if (!chip.found) {
      result = { ok: false, reason: 'settings chip next to the prompt box not found' };
    } else if (!(await openSettings(page))) {
      result = { ok: false, reason: 'the settings chip did not open the settings panel' };
    } else {
      const mode = await inFlow(page, { op: 'mode' });
      if (mode.found && !mode.image) {
        result = { ok: false, reason: 'the settings panel is on Video, not Image', mode };
      } else {
        const picked = model ? await selectModel(page, model) : { found: true, selected: true };
        const option = !picked.found || !picked.selected ? null : await selectRatio(page, ratio);
        if (!option) {
          result = picked.found
            ? { ok: false, reason: `the model dropdown does not read "${model}" after choosing it (it reads "${picked.value}")` }
            : { ok: false, reason: `no "${model}" in the model dropdown`, candidates: picked.candidates };
        } else if (!option.found) {
          result = { ok: false, reason: `no ${ratio} option in the settings panel (${option.via})`, candidates: option.candidates };
        } else if (!option.selected) {
          result = { ok: false, reason: `${ratio} does not read as selected after choosing it (${option.via})`, candidates: [option.option] };
        } else {
          result = { ok: true, mode, via: option.via, credits: await inFlow(page, { op: 'credits' }) };
        }
      }
    }
    if (!result.ok && screenshot) {
      if (await page.screenshot({ path: screenshot }).then(() => true, () => false)) result.screenshot = screenshot;
    }
  } finally {
    await closeSettings(page).catch(() => {});
    await inFlow(page, { op: 'cleanup' }).catch(() => {});
  }
  return result.ok ? { ...result, chip: await readChip(page) } : result;
}

/**
 * Fetches one picture's original file (=s0) with the browser's cookies.
 * Returns { buffer, meta } (meta from sharp: format, width, height).
 */
export async function fetchOriginal(ctx, page, uuid) {
  const src = await page.evaluate(id => {
    const img = [...document.images].find(i => i.getAttribute('data-media-id') === id || (i.currentSrc || i.src || '').includes(id));
    return img ? (img.currentSrc || img.src || '') : null;
  }, uuid);
  if (src === null) {
    throw new Error(`picture ${uuid} is not on the open project page (wrong project, or a large project ` +
      'that has not rendered that tile: scroll to it in the Flow tab)');
  }
  const url = /^https?:/.test(src) ? originalUrl(src) : LEGACY_MEDIA_URL + uuid;
  const response = await ctx.request.get(url, { maxRedirects: 5, timeout: 60000 });
  if (!response.ok()) throw new Error(`the original download failed: HTTP ${response.status()}`);
  const buffer = await response.body();
  const meta = await sharp(buffer).metadata();
  return { buffer, meta };
}

/**
 * Writes Flow's original as <stem>.<ext> and, with upscale, a LOCAL 2x Lanczos enlargement as
 * <stem>-2x-local.<jpg|png>: twice the pixels, no new detail (it is not Flow's own upscaler).
 */
export async function writePicture(stem, { buffer, meta }, { upscale = false } = {}) {
  const ext = meta.format === 'jpeg' ? 'jpg' : meta.format;
  const file = `${stem}.${ext}`;
  fs.writeFileSync(file, buffer);
  const saved = {
    file,
    size: `${meta.width}x${meta.height}`,
    actualRatio: nearestRatio(meta.width, meta.height),
    method: 'flow-original',
  };
  if (upscale) {
    const png = meta.format === 'png';
    const resized = sharp(buffer).resize(meta.width * 2, meta.height * 2, { kernel: 'lanczos3' });
    const enlarged = await (png ? resized.png() : resized.jpeg({ quality: 92 })).toBuffer();
    const upFile = `${stem}-2x-local.${png ? 'png' : 'jpg'}`;
    fs.writeFileSync(upFile, enlarged);
    saved.upscaled = { file: upFile, size: `${meta.width * 2}x${meta.height * 2}`, method: 'local-lanczos-2x' };
  }
  return saved;
}

/** Saves one picture that is on the open project page: see fetchOriginal and writePicture. */
export async function saveImage(ctx, page, uuid, stem, options = {}) {
  return { uuid, ...(await writePicture(stem, await fetchOriginal(ctx, page, uuid), options)) };
}

async function backToProject(page, projectUrl) {
  await page.waitForTimeout(500);
  const here = () => page.url().split(/[?#]/)[0];
  if (here() !== projectUrl) await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
  if (here() !== projectUrl) await page.goto(projectUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await page.locator(PROMPT_BOX).first().waitFor({ state: 'visible', timeout: 20000 }).catch(() => {});
}

/**
 * Changes nothing in the project and generates nothing: records the composer, opens the settings
 * panel (and its ratio dropdown) and the first picture's More options menu, and writes what it sees
 * (probe.json + screenshots) for fixing the selectors above. No setting and no menu item is chosen.
 */
export async function probeFlow(page, outDir) {
  const report = { url: page.url(), at: new Date().toISOString() };
  const projectUrl = page.url().split(/[?#]/)[0];
  const shot = name => page.screenshot({ path: path.join(outDir, name) }).catch(() => {});
  // A changed page is exactly when a step may throw: keep what was learned and say where it stopped.
  let step = 'page';
  try {
    await shot('probe-0-page.png');
    report.promptBox = await page.locator(PROMPT_BOX).count();
    report.generate = await inFlow(page, { op: 'generate' });
    // How pictures are addressed, in case no media id is found any more.
    report.imageSources = await page.evaluate(() => [...document.images]
      .map(i => `${i.getAttribute('data-media-id') || '-'} ${(i.currentSrc || i.src || '').slice(0, 90)}`)
      .slice(0, 12));
    report.mediaIds = (await uuidsOnPage(page, { loadedOnly: true })).length;
    report.percentageTiles = await pendingOnPage(page);

    step = 'settings panel';
    report.chip = await inFlow(page, { op: 'chip', mark: true });
    if (report.chip.found) {
      report.settingsOpened = await openSettings(page);
      await shot('probe-1-settings.png');
      report.mode = await inFlow(page, { op: 'mode' });
      report.credits = await inFlow(page, { op: 'credits' });
      report.ratioDropdown = await inFlow(page, { op: 'ratio-dropdown' });
      if (report.ratioDropdown.found) {
        await page.locator(`[${TAG}="ratio-dd"]`).first().click({ timeout: ACTION_TIMEOUT_MS });
        await page.waitForTimeout(800);
        await shot('probe-2-ratio-menu.png');
        // "0:0" matches nothing, so the op lists what the menu offers.
        report.ratioOptions = (await inFlow(page, { op: 'ratio-item', ratio: '0:0' })).candidates;
        await page.keyboard.press('Escape');
        await page.waitForTimeout(400);
      }
      // "0:0" matches nothing, so the op lists the panel's controls.
      report.settingsPanel = (await inFlow(page, { op: 'ratio', ratio: '0:0' })).candidates;
      await closeSettings(page);
      report.settingsClosed = !(await settingsOpen(page));
    }
    await inFlow(page, { op: 'cleanup' });

    step = 'tile menu';
    const uuid = (await uuidsOnPage(page, { loadedOnly: true }))[0];
    report.uuid = uuid || null;
    if (uuid) {
      const tile = page.locator(`img[data-media-id="${uuid}"], img[src*="${uuid}"]`).first();
      // Centre it: a tile only "in view" can sit under the composer bar fixed at the bottom.
      await tile.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'center' }));
      await page.waitForTimeout(400);
      await tile.hover({ timeout: ACTION_TIMEOUT_MS });
      // The hotbar fades in on hover; poll for it rather than trusting a fixed wait.
      let more = { found: false };
      for (let deadline = Date.now() + 5000; !more.found && Date.now() < deadline;) {
        await page.waitForTimeout(300);
        more = await inFlow(page, { op: 'more-button', uuid });
      }
      report.moreOptions = more;
      if (more.found) {
        await page.locator(`[${TAG}="more"]`).first().click({ timeout: ACTION_TIMEOUT_MS });
        await page.waitForTimeout(800);
        report.tileMenu = await inFlow(page, { op: 'menu-items' });
        if (report.tileMenu.download) {
          await page.locator(`[${TAG}="download-item"]`).first().hover({ timeout: ACTION_TIMEOUT_MS });
          await page.waitForTimeout(900);
          report.downloadMenu = (await inFlow(page, { op: 'menu-items' })).items;
        }
        await shot('probe-3-tile-menu.png');
      }
    }
  } catch (err) {
    report.error = { step, message: firstLine(err) };
  } finally {
    // The panel first, with its chip (Escape would leave the toggle out of step), then any menu.
    if (step === 'settings panel') await closeSettings(page).catch(() => {});
    if (step === 'tile menu') {
      await page.keyboard.press('Escape').catch(() => {});
      await page.keyboard.press('Escape').catch(() => {});
    }
    await inFlow(page, { op: 'cleanup' }).catch(() => {});
    await backToProject(page, projectUrl).catch(() => {});
    fs.writeFileSync(path.join(outDir, 'probe.json'), JSON.stringify(report, null, 2));
  }
  return report;
}
