#!/usr/bin/env node
/**
 * Starts (or stops) the Chrome that the Flow scripts drive: a dedicated, persistent profile with
 * the DevTools protocol (CDP) on a local port, headless by default. Run with --help for usage.
 *
 * Why a dedicated profile: Chrome 136+ ignores --remote-debugging-port on the default profile
 * directory, App-Bound Encryption (Chrome 127+) makes a copied profile arrive signed out, and
 * Google refuses sign-in in a browser started with a debug port. So the profile is its own
 * directory, signed into once with --sign-in (no debug port), and used in place afterwards.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_PORT = 9222;
export const DEFAULT_PROFILE_DIR = path.join(os.homedir(), '.google-flow-skill', 'chrome-profile');
export const FLOW_URL = 'https://flow.google.com/';
export const SIGN_IN_URL = 'https://accounts.google.com/';
// English UI (the scripts match English labels), no first-run noise, and keep rendering and
// timers at full speed while the window is hidden, occluded or headless.
export const COMMON_FLAGS = ['--lang=en-US', '--no-first-run', '--no-default-browser-check'];
export const KEEP_RENDERING_FLAGS = [
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--window-size=1920,1080',
];

const HELP = `Start or stop the Chrome that the Google Flow scripts drive over CDP.

Usage:
  node scripts/launch_chrome.mjs [options]          start headless (--headless=new), CDP on the port
  node scripts/launch_chrome.mjs --visible          start with a visible window instead
  node scripts/launch_chrome.mjs --sign-in          one-time Google sign-in: visible, NO debug port
  node scripts/launch_chrome.mjs --status           is CDP up, which tabs are open
  node scripts/launch_chrome.mjs --stop             stop the Chrome that uses this profile

Options:
  --profile <dir>   Chrome user-data dir (default: FLOW_PROFILE_DIR, else ~/.google-flow-skill/chrome-profile)
  --port <n>        CDP port (default: FLOW_CDP_PORT, else the port of FLOW_CDP_URL, else ${DEFAULT_PORT})
  --url <url>       page to open (default: the FLOW_PROJECT_ID project, else ${FLOW_URL};
                    with --sign-in: ${SIGN_IN_URL})
  --chrome <path>   Chrome executable (default: CHROME_PATH, else auto-detected)
  -h, --help        show this help

First time: run --sign-in, sign in with the Google account you use for Flow, open
${FLOW_URL} once and accept its terms, then close that window normally (the X button) so the
session is written to disk. After that, start it without --sign-in.

An instance that already serves CDP on the port with this profile is reused, not restarted.
The default profile of your everyday Chrome is refused: Chrome 136+ silently ignores the debug
port there.`;

// ---------------------------------------------------------------------------------------------
// Pure helpers (exported for tests)

/** Chrome arguments for one of the modes 'headless', 'visible', 'sign-in'. */
export function buildChromeArgs({ profileDir, port, mode = 'headless', url }) {
  const args = [];
  if (mode !== 'sign-in') {
    if (mode === 'headless') args.push('--headless=new');
    args.push(`--remote-debugging-port=${port}`);
  }
  args.push(`--user-data-dir=${profileDir}`, ...COMMON_FLAGS);
  if (mode !== 'sign-in') args.push(...KEEP_RENDERING_FLAGS);
  if (url) args.push(url);
  return args;
}

/** Where Chrome usually lives on this platform; Linux entries without a slash are looked up on PATH. */
export function chromeCandidates(platform = process.platform, env = process.env, home = os.homedir()) {
  if (platform === 'win32') {
    return [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]
      .filter(Boolean)
      .map(base => path.win32.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  if (platform === 'darwin') {
    const app = 'Google Chrome.app/Contents/MacOS/Google Chrome';
    return [path.posix.join('/Applications', app), path.posix.join(home, 'Applications', app)];
  }
  return ['google-chrome-stable', 'google-chrome', '/opt/google/chrome/chrome', 'chromium', 'chromium-browser', '/snap/bin/chromium'];
}

/** Chrome's own default user-data dirs: Chrome 136+ will not open a debug port on them. */
export function defaultUserDataDirs(platform = process.platform, env = process.env, home = os.homedir()) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
    return [path.win32.join(local, 'Google', 'Chrome', 'User Data')];
  }
  if (platform === 'darwin') return [path.posix.join(home, 'Library', 'Application Support', 'Google', 'Chrome')];
  return [path.posix.join(home, '.config', 'google-chrome'), path.posix.join(home, '.config', 'chromium')];
}

const normalizeDir = (dir, platform) => {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const resolved = p.resolve(dir).replace(/[\\/]+$/, '');
  return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved;
};

export function isDefaultProfileDir(dir, platform = process.platform, env = process.env, home = os.homedir()) {
  const target = normalizeDir(dir, platform);
  return defaultUserDataDirs(platform, env, home).some(d => normalizeDir(d, platform) === target);
}

/** Parses `ps -A -ww -o pid= -o args=` output into [{ pid, cmd }]. */
export function parsePsOutput(text) {
  return String(text).split('\n')
    .map(line => line.match(/^\s*(\d+)\s+(.*?)\s*$/))
    .filter(Boolean)
    .map(m => ({ pid: Number(m[1]), cmd: m[2] }));
}

/**
 * The processes whose command line names exactly this --user-data-dir (not a longer path that
 * merely starts with it), excluding the caller.
 */
export function profileProcesses(list, profileDir, { platform = process.platform, selfPid = process.pid } = {}) {
  const fold = s => (platform === 'win32' ? s.toLowerCase() : s);
  const needle = fold(`--user-data-dir=${profileDir}`);
  return list.filter(({ pid, cmd }) => {
    if (pid === selfPid || !cmd) return false;
    const text = fold(cmd);
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
      const next = text[at + needle.length];
      // A quoted argument ("--user-data-dir=C:\My Profile") ends at its closing quote only.
      const ends = text[at - 1] === '"' ? next === '"' : next === undefined || next === ' ' || next === '"' || next === "'";
      if (ends) return true;
    }
    return false;
  });
}

/** Chrome's browser process (not a renderer, GPU or crashpad helper). */
export const isMainProcess = p => !/\s--type=/.test(p.cmd);
export const portOf = p => Number(p.cmd.match(/--remote-debugging-port=(\d+)/)?.[1]) || null;

// ---------------------------------------------------------------------------------------------
// Side effects

function onPath(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {
      // not here
    }
  }
  return null;
}

export function findChrome(explicit = process.env.CHROME_PATH) {
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`Chrome not found at ${explicit} (CHROME_PATH / --chrome).`);
    return explicit;
  }
  for (const candidate of chromeCandidates()) {
    const file = candidate.includes('/') || candidate.includes('\\') ? candidate : onPath(candidate);
    if (file && fs.existsSync(file)) return file;
  }
  throw new Error('Chrome not found. Install Google Chrome or set CHROME_PATH (or --chrome) to its executable.');
}

async function listProcesses() {
  if (process.platform === 'win32') {
    const script = 'ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | ' +
      'Where-Object { $_.CommandLine } | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; cmd = [string]$_.CommandLine } })';
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    const parsed = JSON.parse(stdout.trim() || '[]');
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  const { stdout } = await execFileAsync('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'args='], { maxBuffer: 64 * 1024 * 1024 });
  return parsePsOutput(stdout);
}

/** The Chrome processes of this profile, or null when the process list cannot be read. */
async function chromeOnProfile(profileDir) {
  try {
    return profileProcesses(await listProcesses(), profileDir);
  } catch {
    return null;
  }
}

async function cdpVersion(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function cdpTabs(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
    return response.ok ? (await response.json()).filter(t => t.type === 'page') : [];
  } catch {
    return [];
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Asks the browser on `port` to close itself (graceful: profile and cookies are flushed). */
async function closeViaCdp(port) {
  try {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5000 });
    const session = await browser.newBrowserCDPSession();
    await session.send('Browser.close').catch(() => {}); // the connection drops as it closes
    return true;
  } catch {
    return false;
  }
}

async function killProcess(pid, force) {
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], { windowsHide: true }).catch(() => {});
  } else {
    try {
      process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
    } catch {
      // already gone
    }
  }
}

async function waitUntilGone(profileDir, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    const left = await chromeOnProfile(profileDir);
    if (!left || !left.length) return left ?? [];
    if (Date.now() > deadline) return left;
    await sleep(500);
  }
}

// ---------------------------------------------------------------------------------------------
// Commands

async function stop({ profileDir }) {
  const procs = await chromeOnProfile(profileDir);
  if (procs === null) throw new Error('Could not read the process list, so nothing was stopped.');
  const mains = procs.filter(isMainProcess);
  if (!procs.length) {
    console.log(`No Chrome is running with profile ${profileDir}.`);
    return 0;
  }
  // Graceful first: Browser.close over the instance's own debug port.
  for (const main of mains) {
    const port = portOf(main);
    if (port && (await cdpVersion(port)) && (await closeViaCdp(port))) {
      console.log(`Asked Chrome (PID ${main.pid}) to close over CDP port ${port}.`);
    }
  }
  let left = await waitUntilGone(profileDir, 10000);
  if (left.length) {
    for (const main of left.filter(isMainProcess)) await killProcess(main.pid, false);
    left = await waitUntilGone(profileDir, 5000);
  }
  if (left.length) {
    for (const p of left.filter(isMainProcess).length ? left.filter(isMainProcess) : left) await killProcess(p.pid, true);
    left = await waitUntilGone(profileDir, 5000);
  }
  if (left.length) {
    console.error(`Chrome processes still running with ${profileDir}: ${left.map(p => p.pid).join(', ')}`);
    return 1;
  }
  console.log(`Stopped the Chrome that used ${profileDir}.`);
  return 0;
}

async function status({ profileDir, port }) {
  const version = await cdpVersion(port);
  const procs = await chromeOnProfile(profileDir);
  const mains = (procs || []).filter(isMainProcess);
  console.log(`profile: ${profileDir}`);
  console.log(`chrome on this profile: ${procs === null ? 'unknown (process list unreadable)'
    : mains.length ? mains.map(p => `PID ${p.pid}${portOf(p) ? ` port ${portOf(p)}` : ' no debug port'}${/--headless/.test(p.cmd) ? ' headless' : ''}`).join('; ')
      : 'not running'}`);
  if (!version) {
    console.log(`CDP on port ${port}: not answering`);
    return 1;
  }
  console.log(`CDP on port ${port}: ${version.Browser}`);
  const ours = mains.some(p => portOf(p) === port);
  if (procs !== null && !ours) console.log(`WARNING: port ${port} is served by a browser that does not use this profile.`);
  for (const tab of await cdpTabs(port)) console.log(`  tab: ${tab.url}${tab.title ? `  (${tab.title})` : ''}`);
  return 0;
}

async function start({ profileDir, port, mode, url, chromePath }) {
  if (isDefaultProfileDir(profileDir)) {
    throw new Error(`${profileDir} is Chrome's own default profile directory. Chrome 136+ silently ignores the debug ` +
      'port there, and a copy of it arrives signed out (App-Bound Encryption). Use a dedicated directory ' +
      '(the default ~/.google-flow-skill/chrome-profile, FLOW_PROFILE_DIR or --profile).');
  }
  const chrome = findChrome(chromePath);
  const procs = await chromeOnProfile(profileDir);
  const mains = (procs || []).filter(isMainProcess);

  if (mode !== 'sign-in') {
    const version = await cdpVersion(port);
    if (version) {
      const owner = mains.find(p => portOf(p) === port);
      if (owner) {
        const running = /--headless/.test(owner.cmd) ? 'headless' : 'visible';
        console.log(`CDP already up on port ${port} with this profile (${running}, PID ${owner.pid}) - reusing it.`);
        if (running !== mode) console.log(`It runs ${running}; to switch to ${mode}, run --stop first.`);
        return 0;
      }
      if (procs === null) {
        console.log(`CDP already up on port ${port} (${version.Browser}) - reusing it (could not check its profile).`);
        return 0;
      }
      throw new Error(`Port ${port} is already served by another browser (${version.Browser}) that does not use ` +
        `${profileDir}. Pick another port (--port / FLOW_CDP_PORT) or close that browser.`);
    }
  }
  // Chrome locks a profile dir: a second launch would only open a window in the instance that holds
  // it, without the debug port if that one came from --sign-in.
  if (mains.length) {
    throw new Error(`Chrome is already running with ${profileDir} (PID ${mains.map(p => p.pid).join(', ')}) ` +
      `${mode === 'sign-in' ? '' : `but not serving CDP on port ${port} `}- close that window or run --stop, then try again.`);
  }

  fs.mkdirSync(profileDir, { recursive: true });
  const args = buildChromeArgs({ profileDir, port, mode, url });
  const child = spawn(chrome, args, { detached: true, stdio: 'ignore', windowsHide: mode === 'headless' });
  child.on('error', err => console.error(`Could not start Chrome: ${err.message}`));
  child.unref();

  if (mode === 'sign-in') {
    console.log('Chrome is open WITHOUT a debug port, so Google allows the sign-in.');
    console.log(`1. Sign in with the Google account you use for Flow.\n2. Open ${FLOW_URL} once and accept its terms.`);
    console.log('3. Close that window normally (the X button) so the session is saved.');
    console.log('4. Then start it for automation: node scripts/launch_chrome.mjs');
    return 0;
  }

  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const version = await cdpVersion(port);
    if (version) {
      console.log(`CDP ready on http://127.0.0.1:${port} (${mode}, ${version.Browser}), profile ${profileDir}`);
      if (!/\/project\//.test(url)) {
        console.log('Generation needs a Flow project tab (/project/<id>): set FLOW_PROJECT_ID, or open one with --url.');
      }
      return 0;
    }
    await sleep(500);
  }
  throw new Error(`Chrome did not open CDP on port ${port} within 30 s. If the profile is in use by another ` +
    'Chrome, close it; if the port is taken, pick another with --port.');
}

// ---------------------------------------------------------------------------------------------

function resolveOptions(values, env = process.env) {
  const urlPort = (() => {
    try {
      return env.FLOW_CDP_URL ? Number(new URL(env.FLOW_CDP_URL).port) || null : null;
    } catch {
      return null;
    }
  })();
  const port = Number(values.port ?? env.FLOW_CDP_PORT ?? urlPort ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Not a port number: ${values.port ?? env.FLOW_CDP_PORT}`);
  const mode = values['sign-in'] ? 'sign-in' : values.visible ? 'visible' : 'headless';
  const raw = values.profile || env.FLOW_PROFILE_DIR || DEFAULT_PROFILE_DIR;
  const profileDir = path.resolve(raw.replace(/^~(?=$|[\\/])/, os.homedir()));
  const project = env.FLOW_PROJECT_ID ? String(env.FLOW_PROJECT_ID).match(/\/project\/([^/?#\s]+)/)?.[1] || env.FLOW_PROJECT_ID : null;
  const url = values.url || (mode === 'sign-in' ? SIGN_IN_URL : project ? `${FLOW_URL}project/${project}` : FLOW_URL);
  return { port, mode, profileDir, url, chromePath: values.chrome || env.CHROME_PATH };
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        help: { type: 'boolean', short: 'h' },
        visible: { type: 'boolean' },
        'sign-in': { type: 'boolean' },
        stop: { type: 'boolean' },
        status: { type: 'boolean' },
        profile: { type: 'string' },
        port: { type: 'string' },
        url: { type: 'string' },
        chrome: { type: 'string' },
      },
    });
  } catch (err) {
    console.error(`${err.message}\nRun with --help for usage.`);
    return 2;
  }
  const values = parsed.values;
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if ([values.visible, values['sign-in'], values.stop, values.status].filter(Boolean).length > 1) {
    console.error('Pick one of --visible, --sign-in, --stop, --status.');
    return 2;
  }
  const options = resolveOptions(values);
  if (values.stop) return stop(options);
  if (values.status) return status(options);
  return start(options);
}

const invokedDirectly = (() => {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().then(code => process.exit(code), err => {
    console.error(err.message);
    process.exit(1);
  });
}
