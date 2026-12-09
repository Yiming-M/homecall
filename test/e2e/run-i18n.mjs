// i18n E2E: every language on a phone-sized caller page + the Mac mini receiver, real backend.
//
//   node test/e2e/run-i18n.mjs
//
// Per language: <html lang>, no raw keys / {placeholders} on screen, no horizontal overflow and no
// clipped button labels (home screen, both settings tabs, incoming call, call screen, pairing screen).
// Then a mixed-language call: MacBook (de) → iPhone (ja), receiver (zh-CN) — each page shows
// server-originated texts (decline, Do Not Disturb, offline) in its own language.
// Isolated backend (free random port checked to be its own, own data, TURN off, native changes
// disabled, ringtone at gain 0 so it is silent). Simulated devices.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { CATALOGS, LOCALES, translate } from '../../web/src/i18n/index.ts';
import { freePort, waitForOwnBackend } from './backend.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const CALLERS = `http://localhost:${PORT}`;
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1';
const PHONE = { width: 393, height: 852, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const tmp = process.env.TMPDIR ?? tmpdir();
const DATA = mkdtempSync(join(tmp, 'homecall-i18n-'));
const SHOTS = join(ROOT, 'test-results', 'i18n');
mkdirSync(SHOTS, { recursive: true });
writeFileSync(join(DATA, 'settings.json'), JSON.stringify({ ensureAudible: false, ringVolume: 0, autoOpenReceiver: false }));

const results = [];
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = (loc, key, params) => translate(loc, key, params);

const server = spawn(process.execPath, ['server/src/index.ts'], {
  cwd: ROOT,
  env: { ...process.env, HOMECALL_PORT: String(PORT), HOMECALL_DATA_DIR: DATA, HOMECALL_TURN_ENABLED: '0', HOMECALL_NATIVE_DRY_RUN: '1', HOMECALL_AUTO_OPEN_RECEIVER: '0', HOMECALL_OPEN_RECEIVER_ON_START: '0', HOMECALL_RING_GRACE: '2' },
  stdio: ['ignore', 'ignore', 'pipe'],
});
server.stderr.on('data', (d) => process.stdout.write(`   [server!] ${d}`));
await waitForOwnBackend(BASE, DATA, server).catch((err) => {
  server.kill('SIGKILL');
  throw err;
});
const adminKey = () => readFileSync(join(DATA, 'admin.key'), 'utf8').trim();
const admin = (path, body) =>
  fetch(BASE + path, { method: body ? 'POST' : 'GET', headers: { 'x-homecall-admin': adminKey(), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
const status = () => admin('/api/admin/status');
async function waitStatus(pred, label, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = await status().catch(() => null);
    if (s && pred(s)) return s;
    await sleep(120);
  }
  throw new Error(`timeout: ${label}`);
}

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream=device-count=2', '--no-first-run', '--mute-audio'], userDataDir: mkdtempSync(join(tmp, 'homecall-chrome-i18n-')) });

async function open(origin, path, { lang, phone = false } = {}) {
  const ctx = await browser.createBrowserContext();
  await ctx.overridePermissions(origin, ['microphone', 'camera']);
  const page = await ctx.newPage();
  if (phone) {
    await page.setUserAgent(IPHONE_UA);
    await page.setViewport(PHONE);
  } else await page.setViewport({ width: 1280, height: 860 });
  await page.evaluateOnNewDocument((l) => localStorage.setItem('homecall.lang', l), lang ?? 'en');
  page.on('pageerror', (e) => console.log(`   [pageerror] ${e.message}`));
  await page.goto(origin + path);
  return page;
}
const setLang = async (page, lang) => {
  await page.evaluate((l) => localStorage.setItem('homecall.lang', l), lang);
  await page.evaluateOnNewDocument((l) => localStorage.setItem('homecall.lang', l), lang);
  await page.reload();
};
// Case-insensitive: section labels are uppercased with CSS, and innerText reflects that.
const text = (page, s, ms = 15000) => page.waitForFunction((x) => document.body.innerText.toLowerCase().includes(x.toLowerCase()), { timeout: ms }, s);
// DOM click: this test is about text and layout, not pointer hit-testing (sheets animate in).
const click = async (page, sel) => {
  const h = await page.waitForSelector(sel, { visible: true, timeout: 10000 });
  await h.evaluate((el) => el.click());
  await h.dispose();
};
async function pairWith(page, role) {
  const { code } = await admin('/api/admin/pair', { role });
  await (await page.waitForSelector('#code')).type(code);
  await click(page, 'form button.btn-call');
}

/** Layout + leftover checks for whatever is on screen now. */
async function audit(page, where) {
  return page.evaluate((where) => {
    const body = document.body.innerText;
    const rawKey = body.match(/\b(?:common|lang|home|device|pair|err|end|conn|state|turn|path|transport|caller|devices|dir|incoming|call|media|settings|hm|rx)\.[a-z][A-Za-z.]+\b/);
    const brace = body.match(/\{[a-z]\w*\}/);
    const overflowX = document.documentElement.scrollWidth - window.innerWidth;
    const clipped = [];
    for (const el of document.querySelectorAll('button, .chip, .pill, .ctl-label, .segmented button, .section-label, h1, h2')) {
      const r = el.getBoundingClientRect();
      if (!r.width || getComputedStyle(el).visibility === 'hidden') continue;
      if (el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflow !== 'visible') clipped.push((el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 40));
      if (r.right > window.innerWidth + 1 && !el.closest('.sheet-body, .list select')) clipped.push(`offscreen: ${(el.textContent || '').trim().slice(0, 40)}`);
    }
    return { where, lang: document.documentElement.lang, rawKey: rawKey?.[0] ?? null, brace: brace?.[0] ?? null, overflowX, clipped: [...new Set(clipped)].slice(0, 5) };
  }, where);
}
function report(loc, a) {
  const ok = a.lang === loc && !a.rawKey && !a.brace && a.overflowX <= 1 && a.clipped.length === 0;
  check(`${loc} ${a.where}`, ok, ok ? '' : JSON.stringify({ lang: a.lang, rawKey: a.rawKey, brace: a.brace, overflowX: a.overflowX, clipped: a.clipped }));
}

try {
  log(`HomeCall i18n E2E — ${LOCALES.length} languages, ${Object.keys(CATALOGS.en).length} strings each — port ${PORT}`);
  // ---- texts added in 0.6.1 exist in every language and are translated
  const added = ['dir.homeRingNoAutoOpen', 'hm.receiverClosedNoAutoOpen', 'call.banner.receiverClosed', 'err.nativeDryRun'];
  for (const { code } of LOCALES) {
    const missing = added.filter((k) => !CATALOGS[code][k]?.trim() || (code !== 'en' && CATALOGS[code][k] === CATALOGS.en[k]));
    check(`${code} 0.6.1 texts present and translated`, missing.length === 0, missing.join(', '));
  }
  // ---- endpoints: receiver (zh-CN), MacBook (de), iPhone (ja) — languages switched per pass below
  const home = await open(BASE, `/home#pair=${(await admin('/api/admin/pair', { role: 'home' })).code}`, { lang: 'zh-CN' });
  await home.waitForFunction((ready) => document.querySelector('.hero .btn-call') || document.body.innerText.includes(ready), { timeout: 15000 }, T('zh-CN', 'rx.ready'));
  if (await home.$('.hero .btn-call')) await click(home, '.hero .btn-call'); // activate (headless Chrome may already allow audio)
  await text(home, T('zh-CN', 'rx.ready'));
  check('receiver shows Simplified Chinese (system/auto or chosen)', true, T('zh-CN', 'rx.ready'));

  const mac = await open(CALLERS, '/', { lang: 'de' });
  await text(mac, T('de', 'pair.subtitleCaller'));
  report('de', await audit(mac, 'pairing screen (desktop)'));
  await pairWith(mac, 'caller');
  await text(mac, T('de', 'caller.callHome'));

  const phone = await open(CALLERS, '/', { lang: 'ja', phone: true });
  await text(phone, T('ja', 'pair.subtitleCaller'));
  report('ja', await audit(phone, 'pairing screen (phone)'));
  await pairWith(phone, 'caller');
  await text(phone, T('ja', 'caller.callHome'));

  // ---- every language on the phone: home, settings (both tabs)
  for (const { code } of LOCALES) {
    await setLang(phone, code);
    await text(phone, T(code, 'caller.callHome'));
    await phone.waitForFunction((s) => document.body.innerText.includes(s), { timeout: 8000 }, T(code, 'devices.enable'));
    report(code, await audit(phone, 'home screen'));
    if (['zh-CN', 'ja', 'de', 'ru', 'fr'].includes(code)) await phone.screenshot({ path: join(SHOTS, `phone-home-${code}.png`), fullPage: true });
    await click(phone, `.topbar button.icon-btn`);
    await text(phone, T(code, 'settings.title'));
    report(code, await audit(phone, 'settings · my device'));
    await click(phone, '.sheet .segmented button:nth-child(2)');
    await text(phone, T(code, 'hm.status'));
    report(code, await audit(phone, 'settings · host Mac'));
    if (['de', 'ru'].includes(code)) await phone.screenshot({ path: join(SHOTS, `phone-settings-home-${code}.png`), fullPage: true });
    await phone.keyboard.press('Escape');
  }

  // ---- every language on the receiver (desktop)
  for (const { code } of LOCALES) {
    await setLang(home, code);
    await text(home, T(code, 'rx.title'));
    report(code, await audit(home, 'receiver page'));
  }
  await setLang(home, 'zh-CN');
  await home.waitForFunction((ready) => document.querySelector('.hero .btn-call') || document.body.innerText.includes(ready), { timeout: 15000 }, T('zh-CN', 'rx.ready'));
  if (await home.$('.hero .btn-call')) await click(home, '.hero .btn-call'); // reload may need a new activation
  await text(home, T('zh-CN', 'rx.ready'));

  // ---- mixed languages: MacBook (de) → iPhone (ja); iPhone declines
  await setLang(phone, 'ja');
  await text(phone, T('ja', 'caller.callHome'));
  await click(phone, `button[aria-label="${T('ja', 'devices.enableAria')}"]`);
  await click(mac, `button[aria-label="${T('de', 'devices.enableAria')}"]`);
  const st = await status();
  const macName = st.directory.find((e) => e.kind === 'mac')?.name;
  const phoneName = st.directory.find((e) => e.kind === 'iphone')?.name;
  await mac.waitForFunction((s) => document.body.innerText.includes(s), { timeout: 8000 }, T('de', 'dir.ready'));
  check('de: device list shows the iPhone status in German', true, T('de', 'dir.ready'));
  await click(mac, `button[aria-label="${T('de', 'devices.videoCall', { name: phoneName })}"]`);
  await text(phone, T('ja', 'incoming.video'));
  report('ja', await audit(phone, 'incoming call screen'));
  await phone.screenshot({ path: join(SHOTS, 'phone-incoming-ja.png') });
  await click(phone, `button[aria-label="${T('ja', 'call.decline')}"]`);
  await text(mac, T('de', 'end.declined', { name: phoneName }));
  check('de: decline reason from the server rendered in German', true, T('de', 'end.declined', { name: phoneName }));

  // ---- in-call screen (ja ↔ de) and hang up
  await sleep(3000);
  await click(mac, `button[aria-label="${T('de', 'devices.audioCall', { name: phoneName })}"]`);
  await text(phone, T('ja', 'incoming.audio'));
  await click(phone, `button[aria-label="${T('ja', 'call.answer')}"]`);
  await waitStatus((s) => s.calls.some((c) => c.phase === 'connected'), 'connected', 20000);
  await sleep(800);
  report('ja', await audit(phone, 'call screen'));
  report('de', await audit(mac, 'call screen'));
  await phone.screenshot({ path: join(SHOTS, 'phone-call-ja.png') });
  await click(phone, `button[aria-label="${T('ja', 'call.ctl.end')}"]`);
  await text(mac, T('de', 'end.hangupCallee', { name: phoneName }));
  check('de: "ended the call" from the server rendered in German', true);

  // ---- Do Not Disturb on the receiver (zh-CN toggle) → the MacBook's refusal is German, "Home" localized
  await sleep(3000);
  await click(home, `input[aria-label="${T('zh-CN', 'rx.dnd')}"]`);
  await waitStatus((s) => s.home.settings.dnd, 'dnd on');
  await mac.waitForFunction((s) => document.body.innerText.includes(s), { timeout: 8000 }, T('de', 'caller.status.dnd'));
  await mac.evaluate(() => window.__homecall.phone.call('home', 'Host Mac', 'audio'));
  await text(mac, T('de', 'end.doNotDisturb'));
  check('de: Do Not Disturb refusal rendered in German', true, T('de', 'end.doNotDisturb'));
  await click(home, `input[aria-label="${T('zh-CN', 'rx.dnd')}"]`);

  // ---- offline target → localized "not available" with the device name (ru on the MacBook)
  await setLang(mac, 'ru');
  await text(mac, T('ru', 'caller.callHome'));
  await phone.close();
  await mac.waitForFunction((s) => document.body.innerText.includes(s), { timeout: 10000 }, T('ru', 'dir.offline'));
  await mac.evaluate((id) => window.__homecall.phone.call(id, 'x', 'audio'), st.directory.find((e) => e.kind === 'iphone').id);
  await text(mac, T('ru', 'end.unavailable', { name: phoneName }));
  check('ru: offline refusal rendered in Russian with the device name', true);
  report('ru', await audit(mac, 'home screen with toast (desktop)'));
  await mac.screenshot({ path: join(SHOTS, 'mac-home-ru.png') });
  check('macName present', Boolean(macName), macName);

  // ---- receiver closed, "open receiver on incoming call" off (this run's setting) → no text promises
  // that it opens; switching the setting on in the Mac mini settings brings those texts back (ru)
  await home.close();
  await waitStatus((s) => !s.home.receiver.connected, 'receiver closed');
  await text(mac, T('ru', 'dir.homeRingNoAutoOpen'));
  await mac.evaluate(() => window.__homecall.phone.call('home', 'Host Mac', 'audio'));
  await text(mac, T('ru', 'call.banner.receiverClosed'));
  await click(mac, `button[aria-label="${T('ru', 'call.ctl.end')}"]`);
  await text(mac, T('ru', 'caller.callHome'));
  await click(mac, '.topbar button.icon-btn');
  await click(mac, '.sheet .segmented button:nth-child(2)');
  await text(mac, T('ru', 'hm.receiverClosedNoAutoOpen'));
  await click(mac, `input[aria-label="${T('ru', 'hm.autoOpen')}"]`);
  await text(mac, T('ru', 'hm.receiverClosed'));
  await mac.keyboard.press('Escape');
  await text(mac, T('ru', 'dir.homeRingOnly'));
  check('ru: receiver-page texts follow "open receiver on incoming call" (off, then on)', true);
} catch (err) {
  check('unexpected error', false, err.stack ?? err.message);
} finally {
  await browser.close();
  server.kill('SIGTERM');
  await sleep(300);
}
const failed = results.filter((r) => !r.ok);
writeFileSync(join(ROOT, 'test-results', 'e2e-i18n.json'), JSON.stringify({ at: new Date().toISOString(), simulated: true, results }, null, 2));
log(`${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
