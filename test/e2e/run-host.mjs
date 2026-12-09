// Host Mac E2E: its name and keep-awake, with real backends and pages.
//
//   node test/e2e/run-host.mjs        (npm run test:e2e:host; run `npx vite build` first)
//
// 1. The real native helper on this Mac. Keep-awake is on by default: `pmset -g assertions` lists this
//    instance's assertions (PreventUserIdleSystemSleep, PreventSystemSleep); the switch on the web page
//    releases and holds them; stopping the backend (SIGTERM) releases them. The name: each page shows its
//    own language's term until the owner sets a name in Device Settings › host Mac tab; then every page shows
//    that name at once (home card, settings tab, directory, call screen); clearing it brings the terms back.
// 2. A fake helper that reports a MacBook (battery, lid) and a failing assertion, which this Mac cannot
//    produce: the panel's power row and warnings.
// Isolated backends (free ports checked to be their own, own data, TURN off, native audio changes off,
// silent ringtone). Screenshots in test-results/host/.
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { translate } from '../../web/src/i18n/index.ts';
import { freePort, waitForOwnBackend } from './backend.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1';
const tmp = process.env.TMPDIR ?? tmpdir();
const SHOTS = join(ROOT, 'test-results', 'host');
mkdirSync(SHOTS, { recursive: true });
const NAME = "Grandma's Mac";

const results = [];
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = (loc, key, params) => translate(loc, key, params);
async function until(pred, label, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await sleep(150);
  }
  throw new Error(`timeout: ${label}`);
}

/** Assertion types `pmset -g assertions` lists under `name`. */
function assertions(name) {
  const out = execFileSync('/usr/bin/pmset', ['-g', 'assertions'], { encoding: 'utf8' });
  return out
    .split('\n')
    .flatMap((l) => {
      const m = l.match(/\]\s+\S+\s+(\w+) named: "(.*)"/);
      return m && m[2] === name ? [m[1]] : [];
    })
    .sort()
    .join(',');
}
const BOTH = 'PreventSystemSleep,PreventUserIdleSystemSleep';

async function startBackend(env = {}) {
  const port = await freePort();
  const data = mkdtempSync(join(tmp, 'homecall-host-'));
  writeFileSync(join(data, 'settings.json'), JSON.stringify({ ensureAudible: false, ringVolume: 0, autoOpenReceiver: false }));
  const proc = spawn(process.execPath, ['server/src/index.ts'], {
    cwd: ROOT,
    env: { ...process.env, HOMECALL_PORT: String(port), HOMECALL_DATA_DIR: data, HOMECALL_TURN_ENABLED: '0', HOMECALL_NATIVE_DRY_RUN: '1', HOMECALL_AUTO_OPEN_RECEIVER: '0', HOMECALL_OPEN_RECEIVER_ON_START: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => process.env.E2E_VERBOSE && process.stdout.write(`   [server] ${d}`));
  proc.stderr.on('data', (d) => process.stdout.write(`   [server!] ${d}`));
  const base = `http://127.0.0.1:${port}`;
  await waitForOwnBackend(base, data, proc);
  const key = readFileSync(join(data, 'admin.key'), 'utf8').trim();
  const admin = (path, body) =>
    fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'x-homecall-admin': key, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
  return { port, proc, admin, callers: `http://localhost:${port}`, assertionName: `HomeCall (port ${port}): keep this Mac awake for calls` };
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--no-first-run', '--no-default-browser-check', '--mute-audio'],
  userDataDir: mkdtempSync(join(tmp, 'homecall-chrome-host-')),
});

/** A paired caller page in `lang`. */
async function caller(b, lang, { phone = false } = {}) {
  const ctx = await browser.createBrowserContext();
  await ctx.overridePermissions(b.callers, ['microphone', 'camera']);
  const p = await ctx.newPage();
  if (phone) {
    await p.setUserAgent(IPHONE_UA);
    await p.setViewport({ width: 393, height: 852, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  } else await p.setViewport({ width: 1180, height: 860 });
  await p.evaluateOnNewDocument((l) => localStorage.setItem('homecall.lang', l), lang);
  p.on('pageerror', (e) => console.log(`   [${lang} pageerror] ${e.message}`));
  await p.goto(`${b.callers}/`);
  await (await p.waitForSelector('#code')).type((await b.admin('/api/admin/pair', { role: 'caller' })).code);
  await (await p.waitForSelector('button.btn-call')).click();
  await p.waitForFunction((s) => document.body.innerText.includes(s), { timeout: 15000 }, T(lang, 'caller.callHome'));
  return p;
}
const click = async (p, sel) => {
  const h = await p.waitForSelector(sel, { timeout: 10000 });
  await h.evaluate((el) => el.click()); // also works while the sheet slides in, and on the switch's hidden checkbox
  await h.dispose();
};
const heroName = (p) => p.evaluate(() => document.querySelector('.hero h2')?.textContent);
const homeRow = (p) => p.evaluate(() => document.querySelector('.device-row[data-device="home"] .t')?.textContent);
const tabName = (p) => p.evaluate(() => document.querySelector('.sheet .segmented button:last-child')?.textContent);
const notes = (p) => p.evaluate(() => [...document.querySelectorAll('.sheet .list-note')].map((n) => `${n.className.replace('list-note', '').trim()}:${n.textContent}`));
const hasText = (p, s, ms = 8000) => p.waitForFunction((x) => document.body.innerText.includes(x), { timeout: ms }, s);
async function openHostTab(p) {
  await click(p, '.topbar button.icon-btn');
  await click(p, '.sheet .segmented button:last-child');
  await p.waitForSelector('input[aria-label][maxlength="40"]', { visible: true });
}
const scrollToNameSection = (p) => p.evaluate(() => document.querySelector('.sheet .name-row')?.closest('.list')?.previousElementSibling?.scrollIntoView({ block: 'start' }));
async function shot(p, name) {
  await sleep(350);
  await p.screenshot({ path: join(SHOTS, `${name}.png`) });
}
async function setName(p, name) {
  const field = await p.waitForSelector('input[maxlength="40"]', { visible: true });
  await field.click({ count: 3 });
  await p.keyboard.press('Backspace');
  if (name) await field.type(name);
  await field.press('Enter');
}

let a = null;
let b = null;
try {
  // ---------------------------------------------------------------- 1. real helper
  a = await startBackend();
  log(`backend on port ${a.port}`);
  await until(() => assertions(a.assertionName) === BOTH, 'assertions listed', 8000);
  check('keep-awake on by default: pmset lists PreventUserIdleSystemSleep + PreventSystemSleep for this instance', true, a.assertionName);
  const st = await a.admin('/api/admin/status');
  check('status: settings.keepAwake on, power.assertion held, power source reported', st.home.settings.keepAwake === true && st.home.power.assertion === 'held' && st.home.power.source !== null, JSON.stringify(st.home.power));

  const en = await caller(a, 'en', { phone: true });
  const zh = await caller(a, 'zh-CN');
  check('default name: English page says "Host Mac", Chinese page "主机 Mac" (home card)', (await heroName(en)) === 'Host Mac' && (await heroName(zh)) === '主机 Mac', `${await heroName(en)} / ${await heroName(zh)}`);
  await zh.waitForSelector('.device-row[data-device="home"]');
  check('default name in the directory row (zh-CN)', (await homeRow(zh)) === '主机 Mac', await homeRow(zh));

  await openHostTab(en);
  check('settings tab is named after the host Mac', (await tabName(en)) === 'Host Mac');
  await hasText(en, T('en', 'hm.keepAwake'));
  const sw = await en.$eval('input[role="switch"][aria-label="Prevent Host Mac from sleeping"]', (e) => e.checked);
  check('panel: "Prevent Host Mac from sleeping" is on; power row and note', sw && (await notes(en)).includes('ok:Host Mac stays awake while HomeCall runs.'), (await notes(en)).join(' | '));
  await scrollToNameSection(en);
  for (const scheme of ['light', 'dark']) {
    await en.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
    await shot(en, `01-settings-host-default-${scheme}`);
  }
  await en.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);

  // rename
  await setName(en, NAME);
  await until(async () => (await tabName(en)) === NAME, 'tab renamed');
  check('rename in the panel: the tab shows the new name', true);
  check('the switch label follows the name', Boolean(await en.$(`input[role="switch"][aria-label="Prevent ${NAME} from sleeping"]`)));
  await scrollToNameSection(en);
  await shot(en, '02-settings-host-named');
  await until(async () => (await heroName(zh)) === NAME && (await homeRow(zh)) === NAME, 'zh page follows');
  check('the other page (zh-CN) shows the name at once: home card and directory', true);
  await openHostTab(zh);
  check('zh-CN panel: tab and sentences use the name', (await tabName(zh)) === NAME && (await zh.evaluate(() => document.body.innerText)).includes(`防止 ${NAME} 进入睡眠`));
  await scrollToNameSection(zh);
  await shot(zh, '03-settings-host-named-zh-CN');
  await zh.keyboard.press('Escape');
  await click(en, 'button::-p-text(Done)');
  check('English home card shows the name', (await heroName(en)) === NAME);
  await shot(en, '04-home-named');

  // a call to home shows the name
  await click(en, 'button.btn-call');
  await en.waitForSelector('.call h2');
  await until(async () => (await en.$eval('.call h2', (e) => e.textContent)) === NAME, 'call screen name');
  const call = (await a.admin('/api/admin/status')).call;
  check('call to home: call screen and server show the name', call?.calleeId === 'home' && call.calleeName === NAME, call?.calleeName);
  await shot(en, '05-calling-named');
  await click(en, 'button[aria-label="End call"]');
  await en.waitForSelector('.hero h2', { timeout: 15000 });

  // keep-awake switch
  await openHostTab(en);
  await click(en, `input[role="switch"][aria-label="Prevent ${NAME} from sleeping"]`);
  await until(() => assertions(a.assertionName) === '', 'assertions released', 8000);
  check('switch off: pmset no longer lists the assertions', true);
  await until(async () => (await notes(en)).some((n) => n.startsWith('warn:') && n.includes('may go to sleep')), 'off note');
  check('switch off: the panel warns that the Mac may sleep', true);
  await scrollToNameSection(en);
  await shot(en, '06-settings-awake-off');
  await click(en, `input[role="switch"][aria-label="Prevent ${NAME} from sleeping"]`);
  await until(() => assertions(a.assertionName) === BOTH, 'assertions held again', 8000);
  check('switch on again: pmset lists both assertions', true);

  // clear the name
  await setName(en, '');
  await until(async () => (await tabName(en)) === 'Host Mac', 'name cleared');
  await until(async () => (await heroName(zh)) === '主机 Mac', 'zh back to the term');
  check('empty name: back to "Host Mac" / "主机 Mac"', true);

  // shutdown releases
  a.proc.kill('SIGTERM');
  const code = await new Promise((r) => a.proc.on('exit', r));
  check('backend stops cleanly (SIGTERM)', code === 0, `exit ${code}`);
  await until(() => assertions(a.assertionName) === '', 'released on shutdown', 5000);
  check('shutdown releases the assertions', true);
  a = null;

  // ---------------------------------------------------------------- 2. fake helper: a MacBook
  const dir = mkdtempSync(join(tmp, 'homecall-fake-helper-'));
  const stateFile = join(dir, 'power.json');
  const helper = join(dir, 'homecall-audio');
  const setPower = (s) => writeFileSync(stateFile, JSON.stringify(s));
  setPower({ hold: 'ok', power: { laptop: true, source: 'battery', batteryPercent: 64, lidClosed: false, lidSleeps: true } });
  writeFileSync(
    helper,
    `#!${process.execPath}
// Fake native helper: an empty device list, and the power command driven by ${stateFile}.
const fs = require('node:fs');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const snap = { type: 'snapshot', audio: { devices: [], defaultInput: null, defaultOutput: null, defaultSystemOutput: null }, cameras: [] };
const cmd = process.argv[2];
if (cmd === 'list') { out({ ok: true, ...snap }); process.exit(0); }
let held = false, last = '';
const read = () => JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
if (cmd === 'watch') out(snap);
if (cmd === 'power') setInterval(() => { const s = JSON.stringify(read().power); if (s !== last) { last = s; out({ type: 'power', ...read().power }); } }, 200);
process.stdin.on('data', (d) => {
  for (const line of String(d).split('\\n')) {
    if (line === 'hold') { const h = read().hold; held = h === 'ok'; out(held ? { type: 'assertion', held: true } : { type: 'assertion', held: false, error: h }); }
    if (line === 'release') { held = false; out({ type: 'assertion', held: false }); }
  }
});
process.stdin.on('end', () => process.exit(0));
`,
  );
  chmodSync(helper, 0o755);
  b = await startBackend({ HOMECALL_NATIVE_HELPER: helper });
  const p = await caller(b, 'en', { phone: true });
  await openHostTab(p);
  const powerRow = () => p.evaluate(() => [...document.querySelectorAll('.sheet .list-row')].find((r) => r.querySelector('.t')?.textContent === 'Power')?.querySelector('.d')?.textContent);
  await until(async () => (await powerRow()) === 'Battery · 64% · lid open', 'battery row');
  check('MacBook on battery: power row "Battery · 64% · lid open"', true);
  await until(async () => (await notes(p)).some((n) => n.startsWith('warn:') && n.includes('On battery')), 'battery warning');
  check('on battery: warns that it still sleeps when the lid closes or the battery runs low', true);
  await scrollToNameSection(p);
  await shot(p, '07-macbook-battery');

  setPower({ hold: 'ok', power: { laptop: true, source: 'ac', batteryPercent: 100, lidClosed: false, lidSleeps: true } });
  await until(async () => (await notes(p)).some((n) => n.startsWith('warn:') && n.includes('Closing the lid will put Host Mac to sleep')), 'lid warning');
  check('on power, lid open, no external display: warns that closing the lid sleeps it', (await powerRow()) === 'Power adapter · lid open', await powerRow());
  await shot(p, '08-macbook-lid-warning');

  setPower({ hold: 'ok', power: { laptop: true, source: 'ac', batteryPercent: 100, lidClosed: true, lidSleeps: false } });
  await until(async () => (await notes(p)).some((n) => n.startsWith('ok:') && n.includes('Lid closed')), 'clamshell note');
  check('lid closed on power with an external display: says it stays awake', (await powerRow()) === 'Power adapter · lid closed', await powerRow());

  setPower({ hold: 'IOPMAssertionCreateWithName failed (0xe00002c2)', power: { laptop: true, source: 'ac', batteryPercent: 100, lidClosed: false, lidSleeps: true } });
  await click(p, 'input[role="switch"][aria-label="Prevent Host Mac from sleeping"]');
  await until(async () => (await notes(p)).some((n) => n.startsWith('warn:') && n.includes('may go to sleep')), 'off');
  await click(p, 'input[role="switch"][aria-label="Prevent Host Mac from sleeping"]');
  await until(async () => (await notes(p)).some((n) => n.startsWith('bad:') && n.includes('HomeCall can’t keep Host Mac awake: IOPMAssertionCreateWithName failed')), 'failure');
  check('assertion fails: the panel says HomeCall cannot keep it awake, with the reason', true);
  await shot(p, '09-awake-failed');
  const zhp = await caller(b, 'zh-CN', { phone: true });
  setPower({ hold: 'ok', power: { laptop: true, source: 'battery', batteryPercent: 64, lidClosed: false, lidSleeps: true } });
  await click(p, 'input[role="switch"][aria-label="Prevent Host Mac from sleeping"]'); // off
  await until(async () => (await notes(p)).some((n) => n.startsWith('warn:') && n.includes('may go to sleep')), 'off again');
  await click(p, 'input[role="switch"][aria-label="Prevent Host Mac from sleeping"]'); // on again: held
  await openHostTab(zhp);
  await until(async () => (await notes(zhp)).some((n) => n.startsWith('warn:') && n.includes('使用电池时，主机 Mac 闲置时会保持唤醒')), 'zh battery warning');
  check('zh-CN: the battery warning names "主机 Mac"', true);
  await scrollToNameSection(zhp);
  await shot(zhp, '10-macbook-battery-zh-CN');
} catch (err) {
  check(`unexpected error: ${err.message}`, false);
} finally {
  await browser.close().catch(() => {});
  a?.proc.kill('SIGTERM');
  b?.proc.kill('SIGTERM');
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed · screenshots in ${SHOTS}`);
process.exit(failed.length ? 1 : 0);
