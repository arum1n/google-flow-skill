// Offline checks of the pure helpers: no Chrome, no network, no Flow.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  RATIOS, defaultCdpUrl, nearestRatio, originalUrl, projectIdFrom, validatePrompts, variantsFromChip,
} from '../scripts/flow_common.mjs';
import {
  buildChromeArgs, chromeCandidates, isDefaultProfileDir, isMainProcess, parsePsOutput, portOf, profileProcesses,
} from '../scripts/launch_chrome.mjs';

test('nearestRatio maps Flow output sizes to their ratio', () => {
  assert.equal(nearestRatio(1376, 768), '16:9');
  assert.equal(nearestRatio(1200, 896), '4:3');
  assert.equal(nearestRatio(1024, 1024), '1:1');
  assert.equal(nearestRatio(896, 1200), '3:4');
  assert.equal(nearestRatio(768, 1376), '9:16');
  assert.equal(nearestRatio(832, 1248), '2:3');
  assert.equal(nearestRatio(1248, 832), '3:2');
  assert.equal(nearestRatio(1584, 672), '21:9');
  assert.equal(nearestRatio(2048, 512), '4:1');
  assert.equal(nearestRatio(256, 2048), '1:8');
  for (const ratio of RATIOS) {
    const [w, h] = ratio.split(':').map(Number);
    assert.equal(nearestRatio(w * 100, h * 100), ratio);
  }
});

test('originalUrl asks /asb/ addresses for =s0 and leaves others alone', () => {
  assert.equal(originalUrl('https://flow.google.com/asb/AbC_123-x=s1600-rw'), 'https://flow.google.com/asb/AbC_123-x=s0');
  assert.equal(originalUrl('https://flow.google.com/asb/token'), 'https://flow.google.com/asb/token=s0');
  assert.equal(originalUrl('https://example.com/image.png'), 'https://example.com/image.png');
});

test('variantsFromChip reads x1..x4', () => {
  assert.equal(variantsFromChip('Nano Banana 2.1 crop_16_9 x1'), 1);
  assert.equal(variantsFromChip('Nano Banana 2.1 crop_portrait x4'), 4);
  assert.equal(variantsFromChip('Imagen crop_16_9'), 1);
  assert.equal(variantsFromChip(null), 1);
});

test('projectIdFrom accepts an id or a project URL', () => {
  assert.equal(projectIdFrom('https://flow.google.com/project/abc-123?tab=1'), 'abc-123');
  assert.equal(projectIdFrom('abc-123'), 'abc-123');
  assert.equal(projectIdFrom(' abc-123 '), 'abc-123');
});

test('defaultCdpUrl prefers FLOW_CDP_URL, then FLOW_CDP_PORT', () => {
  assert.equal(defaultCdpUrl({}), 'http://127.0.0.1:9222');
  assert.equal(defaultCdpUrl({ FLOW_CDP_PORT: '9333' }), 'http://127.0.0.1:9333');
  assert.equal(defaultCdpUrl({ FLOW_CDP_URL: 'http://localhost:1234', FLOW_CDP_PORT: '9333' }), 'http://localhost:1234');
});

test('validatePrompts accepts good files and names every problem', () => {
  assert.deepEqual(validatePrompts([
    { name: 'a-1', ratio: '16:9', prompt: 'x' },
    { name: 'b', ratio: '2:3', prompt: 'y' },
  ]), []);
  assert.equal(validatePrompts({}).length, 1);
  assert.equal(validatePrompts([]).length, 1);
  const problems = validatePrompts([
    { name: 'Bad Name', ratio: '16:9', prompt: 'x' },
    { name: 'dup', ratio: '16:9', prompt: 'x' },
    { name: 'dup', ratio: '7:5', prompt: ' ' },
    'not an object',
  ]);
  assert.equal(problems.length, 5);
  assert.match(problems.join('\n'), /#1: name/);
  assert.match(problems.join('\n'), /#3: name "dup" is used twice/);
  assert.match(problems.join('\n'), /#3: prompt is empty/);
  assert.match(problems.join('\n'), /#3: ratio must be one of/);
  assert.match(problems.join('\n'), /#4: must be an object/);
});

test('buildChromeArgs: headless, visible and sign-in', () => {
  const headless = buildChromeArgs({ profileDir: '/p', port: 9333, mode: 'headless', url: 'about:blank' });
  assert.equal(headless[0], '--headless=new');
  assert.ok(headless.includes('--remote-debugging-port=9333'));
  assert.ok(headless.includes('--user-data-dir=/p'));
  assert.ok(headless.includes('--disable-renderer-backgrounding'));
  assert.equal(headless.at(-1), 'about:blank');

  const visible = buildChromeArgs({ profileDir: '/p', port: 9333, mode: 'visible', url: 'about:blank' });
  assert.ok(!visible.includes('--headless=new'));
  assert.ok(visible.includes('--remote-debugging-port=9333'));

  const signIn = buildChromeArgs({ profileDir: '/p', port: 9333, mode: 'sign-in', url: 'https://accounts.google.com/' });
  assert.ok(!signIn.some(a => a.startsWith('--remote-debugging-port')));
  assert.ok(!signIn.includes('--headless=new'));
  assert.ok(signIn.includes('--user-data-dir=/p'));
});

test('chromeCandidates covers each platform', () => {
  const win = chromeCandidates('win32', { PROGRAMFILES: 'C:\\Program Files', LOCALAPPDATA: 'C:\\L' }, 'C:\\H');
  assert.ok(win.includes('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'));
  assert.ok(win.includes('C:\\L\\Google\\Chrome\\Application\\chrome.exe'));
  assert.ok(chromeCandidates('darwin', {}, '/Users/u')[0].endsWith('Google Chrome.app/Contents/MacOS/Google Chrome'));
  assert.ok(chromeCandidates('linux', {}, '/home/u').includes('google-chrome'));
});

test('isDefaultProfileDir refuses Chrome\'s own user-data dir only', () => {
  assert.equal(isDefaultProfileDir('C:\\L\\Google\\Chrome\\User Data\\', 'win32', { LOCALAPPDATA: 'C:\\L' }, 'C:\\H'), true);
  assert.equal(isDefaultProfileDir('c:\\l\\google\\chrome\\user data', 'win32', { LOCALAPPDATA: 'C:\\L' }, 'C:\\H'), true);
  assert.equal(isDefaultProfileDir('C:\\H\\.google-flow-skill\\chrome-profile', 'win32', { LOCALAPPDATA: 'C:\\L' }, 'C:\\H'), false);
  assert.equal(isDefaultProfileDir('/home/u/.config/google-chrome', 'linux', {}, '/home/u'), true);
  assert.equal(isDefaultProfileDir('/home/u/.google-flow-skill/chrome-profile', 'linux', {}, '/home/u'), false);
  assert.equal(isDefaultProfileDir('/Users/u/Library/Application Support/Google/Chrome', 'darwin', {}, '/Users/u'), true);
});

test('process helpers find exactly this profile\'s Chrome', () => {
  const list = parsePsOutput([
    '  101 /opt/google/chrome/chrome --headless=new --remote-debugging-port=9333 --user-data-dir=/tmp/p --lang=en-US about:blank',
    '  102 /opt/google/chrome/chrome --type=renderer --user-data-dir=/tmp/p',
    '  103 /opt/google/chrome/chrome --remote-debugging-port=9222 --user-data-dir=/tmp/p2',
    '  104 node scripts/launch_chrome.mjs --stop --profile /tmp/p',
    '',
  ].join('\n'));
  assert.equal(list.length, 4);
  const ours = profileProcesses(list, '/tmp/p', { platform: 'linux', selfPid: 104 });
  assert.deepEqual(ours.map(p => p.pid), [101, 102]);
  assert.deepEqual(ours.filter(isMainProcess).map(p => p.pid), [101]);
  assert.equal(portOf(ours[0]), 9333);

  const win = [{ pid: 7, cmd: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=C:\\Temp\\My Profile" --remote-debugging-port=9333' }];
  assert.equal(profileProcesses(win, 'c:\\temp\\my profile', { platform: 'win32', selfPid: 1 }).length, 1);
  assert.equal(profileProcesses(win, 'C:\\Temp\\My', { platform: 'win32', selfPid: 1 }).length, 0);
});
