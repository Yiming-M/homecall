// Captures UI screenshots (light + dark, iPhone + Mac sizes) from an isolated test instance.
//   node test/e2e/screens.mjs   ->  test-results/screens/*.png
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'test-results', 'screens');
mkdirSync(OUT, { recursive: true });
const PORT = 47813;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = process.env.TMPDIR ?? tmpdir();
const DATA = mkdtempSync(join(tmp, 'homecall-screens-'));
writeFileSync(join(DATA, 'settings.json'), JSON.stringify({ ensureAudible: false, ringVolume: 0.01, autoOpenReceiver: false }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, ['server/src/index.ts'], {
  cwd: ROOT,
  env: { ...process.env, HOMECALL_PORT: String(PORT), HOMECALL_DATA_DIR: DATA, HOMECALL_TURN_ENABLED: '0', HOMECALL_NATIVE_DRY_RUN: '1', HOMECALL_AUTO_OPEN_RECEIVER: '0' },
  stdio: 'ignore',
});
for (let i = 0; i < 60; i++) {
  try {
    if ((await fetch(`${BASE}/api/health`)).ok) break;
  } catch {}
  await sleep(150);
}
const admin = (role) =>
  fetch(`${BASE}/api/admin/pair`, { method: 'POST', headers: { 'x-homecall-admin': readFileSync(join(DATA, 'admin.key'), 'utf8').trim(), 'Content-Type': 'application/json' }, body: JSON.stringify({ role }) }).then((r) => r.json());

const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--mute-audio'] });
const hctx = await browser.createBrowserContext();
const cctx = await browser.createBrowserContext();
await hctx.overridePermissions(BASE, ['microphone', 'camera']);
await cctx.overridePermissions(`http://localhost:${PORT}`, ['microphone', 'camera']);
const home = await hctx.newPage();
await home.setViewport({ width: 1280, height: 820 });
const caller = await cctx.newPage();
for (const p of [home, caller]) await p.evaluateOnNewDocument((() => { try { if (!localStorage.getItem('homecall.lang')) localStorage.setItem('homecall.lang', 'en'); } catch {} }));
await caller.setViewport({ width: 393, height: 852, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
const tap = async (p, sel) => {
  const h = await p.waitForSelector(sel, { visible: true });
  await h.click();
};
const shot = async (p, name) => {
  await sleep(450);
  await p.screenshot({ path: join(OUT, `${name}.png`) });
  console.log('saved', name);
};

try {
  await caller.goto(`http://localhost:${PORT}/`);
  await shot(caller, '01-pair-iphone');
  await home.goto(`${BASE}/home#pair=${(await admin('home')).code}`);
  await home.waitForFunction(() => /Ready for calls|Activate receiver/.test(document.body.innerText));
  await (await caller.waitForSelector('#code')).type((await admin('caller')).code);
  await tap(caller, 'button::-p-text(Pair)');
  await caller.waitForFunction(() => document.body.innerText.includes('Receiver ready'));
  for (const scheme of ['light', 'dark']) {
    await caller.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
    await home.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
    await shot(caller, `02-home-iphone-${scheme}`);
    await shot(home, `06-receiver-mac-${scheme}`);
    await tap(caller, 'button[aria-label="Device Settings"]');
    await caller.waitForFunction(() => document.body.innerText.includes('Call playback volume'));
    await shot(caller, `03-settings-mydevice-${scheme}`);
    await tap(caller, 'button::-p-text(Host Mac)');
    await caller.waitForFunction(() => document.body.innerText.includes('Ringtone volume'));
    await shot(caller, `04-settings-home-${scheme}`);
    await caller.evaluate(() => document.querySelector('.sheet-body')?.scrollTo(0, 99999));
    await shot(caller, `04b-settings-home-bottom-${scheme}`);
    await tap(caller, 'button::-p-text(Done)');
  }
  await caller.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  await tap(caller, 'button::-p-text(Call Home)');
  await home.waitForFunction(() => document.body.innerText.includes('Incoming'));
  await shot(caller, '05a-ringing-iphone');
  await shot(home, '07-receiver-incoming');
  await tap(home, 'button[aria-label="Answer"]');
  await caller.waitForFunction(() => /\d:\d\d/.test(document.querySelector('.pill')?.textContent ?? ''), { timeout: 15000 });
  await sleep(1500);
  await shot(caller, '05b-in-call-iphone');
  await shot(home, '08-receiver-in-call');
  await tap(caller, 'button[aria-label="End call"]');
  await sleep(800);
} finally {
  await browser.close();
  server.kill('SIGTERM');
}
