// Multi-device E2E: Mac mini receiver page + "MacBook" + "iPhone" (simulated: iOS Safari UA and
// phone viewport in headless Chrome), real backend, real WebRTC between every pair.
//
//   node test/e2e/run-multi.mjs            # default ICE
//   node test/e2e/run-multi.mjs --relay    # force all media through the TURN relay on the Tailscale IP
//
// Isolated backend (free random port checked to be its own, own data/TURN port, native changes
// disabled, ringtone at gain 0 so it is silent). Nothing here touches the running HomeCall service. This is a simulation: it proves routing, ringing isolation and media,
// not real iOS Safari behaviour.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import WebSocket from 'ws';
import { freePort, waitForOwnBackend } from './backend.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RELAY = process.argv.includes('--relay');
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`; // receiver origin
const CALLERS = `http://localhost:${PORT}`; // MacBook + iPhone contexts (separate storage per context)
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1';
const tmp = process.env.TMPDIR ?? tmpdir();
const DATA = mkdtempSync(join(tmp, 'homecall-multi-'));
writeFileSync(join(DATA, 'settings.json'), JSON.stringify({ ensureAudible: false, ringVolume: 0, autoOpenReceiver: false }));
mkdirSync(join(ROOT, 'test-results'), { recursive: true });

const MAC = "Alex's MacBook Pro";
const IPHONE = "Alex's iPhone";
const results = [];
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, ['server/src/index.ts'], {
  cwd: ROOT,
  env: {
    ...process.env,
    HOMECALL_PORT: String(PORT),
    HOMECALL_DATA_DIR: DATA,
    HOMECALL_TURN_PORT: RELAY ? '3484' : '3483',
    HOMECALL_TURN_MIN_PORT: RELAY ? '49281' : '49260',
    HOMECALL_TURN_MAX_PORT: RELAY ? '49300' : '49280',
    HOMECALL_ICE_POLICY: RELAY ? 'relay' : 'all',
    HOMECALL_TURN_SECRET: randomBytes(24).toString('hex'),
    HOMECALL_NATIVE_DRY_RUN: '1',
    HOMECALL_AUTO_OPEN_RECEIVER: '0',
    HOMECALL_RING_GRACE: '2',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stderr.on('data', (d) => process.stdout.write(`   [server!] ${d}`));
server.stdout.on('data', (d) => { for (const l of String(d).split('\n')) if (l.startsWith('[call]')) console.log(`   [server] ${l}`); });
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
  let last;
  while (Date.now() < end) {
    last = await status().catch(() => null);
    if (last && pred(last)) return last;
    await sleep(120);
  }
  throw new Error(`timeout: ${label}`);
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream=device-count=2', '--no-first-run', '--mute-audio'],
  userDataDir: mkdtempSync(join(tmp, 'homecall-chrome-multi-')),
});
const pages = {};
async function open(name, origin, path, opts = {}) {
  const ctx = await browser.createBrowserContext();
  await ctx.overridePermissions(origin, ['microphone', 'camera']);
  const page = await ctx.newPage();
  if (!opts.lang) await page.evaluateOnNewDocument((() => { try { if (!localStorage.getItem('homecall.lang')) localStorage.setItem('homecall.lang', 'en'); } catch {} })); // assertions are English
  else await page.evaluateOnNewDocument((l) => localStorage.setItem('homecall.lang', l), opts.lang);
  if (opts.noCamera) {
    // Like a host Mac without a camera: microphone and speakers only (the browser sees none and cannot open one).
    await page.evaluateOnNewDocument(() => {
      const md = navigator.mediaDevices;
      const enumerate = md.enumerateDevices.bind(md);
      const getUserMedia = md.getUserMedia.bind(md);
      md.enumerateDevices = async () => (await enumerate()).filter((d) => d.kind !== 'videoinput');
      md.getUserMedia = (c) => (c?.video ? Promise.reject(new DOMException('Requested device not found', 'NotFoundError')) : getUserMedia(c));
    });
  }
  if (opts.ua) await page.setUserAgent(opts.ua);
  if (opts.viewport) await page.setViewport(opts.viewport);
  page.on('pageerror', (e) => console.log(`   [${name} pageerror] ${e.message}`));
  await page.goto(origin + path);
  pages[name] = page;
  return page;
}
const click = async (page, sel) => {
  await page.bringToFront();
  const h = await page.waitForSelector(sel, { visible: true, timeout: 10000 });
  await h.click();
  await h.dispose();
};
const text = (page, t, ms = 15000) => page.waitForFunction((x) => document.body.innerText.includes(x), { timeout: ms }, t);
const rows = (page) => page.$$eval('.device-row', (els) => els.map((e) => ({ id: e.getAttribute('data-device'), status: e.getAttribute('data-status'), name: e.querySelector('.t')?.textContent ?? '', note: e.querySelector('.d')?.textContent ?? '', disabled: e.querySelector('button')?.disabled ?? null })));
const probe = (page) =>
  page.evaluate(async () => {
    const h = window.__homecall;
    const s = h?.session();
    const out = { call: h?.client.snap.call?.id ?? null, side: h?.client.snap.side ?? null, ringtone: Boolean(h?.phone?.ringtone?.playing), ringScheduled: Boolean(h?.phone?.ringtone?.master), audioCtx: h?.audioState?.() ?? null, state: s?.pc.connectionState ?? null, inAudio: 0, inFrames: 0, outAudio: 0, path: s?.path ?? null };
    if (s) {
      (await s.pc.getStats()).forEach((x) => {
        if (x.type === 'inbound-rtp' && x.kind === 'audio') out.inAudio += x.bytesReceived ?? 0;
        if (x.type === 'inbound-rtp' && x.kind === 'video') out.inFrames += x.framesDecoded ?? 0;
        if (x.type === 'outbound-rtp' && x.kind === 'audio') out.outAudio += x.bytesSent ?? 0;
      });
    }
    return out;
  });
async function pairCaller(page, name) {
  const { code } = await admin('/api/admin/pair', { role: 'caller' });
  const nameInput = await page.waitForSelector('#name');
  await nameInput.click({ count: 3 });
  await nameInput.type(name);
  await (await page.waitForSelector('#code')).type(code);
  await click(page, 'button::-p-text(Pair)');
  await text(page, 'Call Home');
}
/** Programmatic client (a 4th paired device) used to probe server-side rejections. */
async function wsProbe(target, mode = 'audio') {
  const { code } = await admin('/api/admin/pair', { role: 'caller' });
  const { token } = await fetch(`${BASE}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name: 'probe client' }) }).then((r) => r.json());
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    const t = setTimeout(() => reject(new Error('probe timeout')), 5000);
    ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', token })));
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.t === 'welcome') ws.send(JSON.stringify({ t: 'call.start', mode, target }));
      if (m.t === 'error') {
        clearTimeout(t);
        ws.close();
        resolve(m);
      }
      if (m.t === 'state' && m.call?.phase === 'ringing') {
        clearTimeout(t);
        ws.send(JSON.stringify({ t: 'call.end', callId: m.call.id }));
        ws.close();
        resolve({ code: 'rang' });
      }
    });
  });
}
/** A non-target never receives the call: not in its state, no ringtone, no Answer button. */
async function assertNotRinging(nonTargets, label, callId) {
  for (const [n, p] of nonTargets) {
    const pr = await probe(p);
    const answerBtn = await p.$('button[aria-label="Answer"]');
    check(`${label}: ${n} not involved (call not delivered, no ringtone, no Answer button)`, pr.call !== callId && !pr.ringtone && !answerBtn, `its call=${pr.call ?? 'none'}`);
  }
}
async function mediaBothWays(a, b, label, video) {
  await sleep(3000);
  const [x, y] = [await probe(a), await probe(b)];
  check(`${label}: audio both ways`, x.inAudio > 2000 && y.inAudio > 2000, `${x.inAudio} B / ${y.inAudio} B`);
  if (video) check(`${label}: video both ways`, x.inFrames > 10 && y.inFrames > 10, `${x.inFrames} / ${y.inFrames} frames`);
  check(`${label}: path`, Boolean(x.path), `${x.path?.localType}/${x.path?.remoteType} (${x.path?.network})`);
  if (RELAY) check(`${label}: media relayed through TURN`, x.path?.network === 'relay' && (x.path.localType === 'relay' || x.path.remoteType === 'relay'));
}

try {
  log(`HomeCall multi-device E2E (${RELAY ? 'forced TURN relay' : 'default ICE'}) — port ${PORT}, data ${DATA}`);
  if (RELAY) {
    const ts = await waitStatus((s) => s.home.turn.state === 'running', 'TURN running', 20000);
    check('TURN relay running on Tailscale IP', true, ts.home.turn.host);
  }
  // ---- three endpoints
  const home = await open('home', BASE, `/home#pair=${(await admin('/api/admin/pair', { role: 'home' })).code}`, { viewport: { width: 1280, height: 860 }, noCamera: true });
  await home.waitForFunction(() => /Activate receiver|Ready for calls/.test(document.body.innerText), { timeout: 15000 });
  if (await home.evaluate(() => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Activate receiver')))) await click(home, '::-p-text(Activate receiver)');
  await text(home, 'Ready for calls');
  const mac = await open('macbook', CALLERS, '/', { viewport: { width: 1280, height: 860 } });
  await pairCaller(mac, MAC);
  const phone = await open('iphone', CALLERS, '/', { ua: IPHONE_UA, viewport: { width: 393, height: 852, isMobile: true, hasTouch: true, deviceScaleFactor: 3 } });
  await pairCaller(phone, IPHONE);
  check('three endpoints paired (Mac mini receiver, MacBook, iPhone[simulated])', true);

  // ---- directory: same set, never yourself
  await mac.waitForFunction((n) => [...document.querySelectorAll('.device-row .t')].some((e) => e.textContent === n), {}, IPHONE);
  const st = await status();
  const idOf = (n) => st.directory.find((e) => e.name === n)?.id;
  const [macId, phoneId] = [idOf(MAC), idOf(IPHONE)];
  const names = async (p) => (await rows(p)).map((r) => r.name).sort();
  check('MacBook sees Host Mac + iPhone, not itself', JSON.stringify(await names(mac)) === JSON.stringify(['Host Mac', IPHONE].sort()), (await names(mac)).join(', '));
  check('iPhone sees Host Mac + MacBook, not itself', JSON.stringify(await names(phone)) === JSON.stringify(['Host Mac', MAC].sort()), (await names(phone)).join(', '));
  await home.waitForFunction((n) => [...document.querySelectorAll('.device-row .t')].some((e) => e.textContent === n), {}, IPHONE);
  check('Mac mini sees MacBook + iPhone, not itself', JSON.stringify(await names(home)) === JSON.stringify([MAC, IPHONE].sort()), (await names(home)).join(', '));

  // ---- reachability states
  const rowOf = async (p, id) => (await rows(p)).find((r) => r.id === id);
  // The page renders before its WebSocket is up: wait until the iPhone is connected at all.
  await mac.waitForFunction((id) => document.querySelector(`.device-row[data-device="${id}"]`)?.getAttribute('data-status') !== 'offline', { timeout: 8000 }, phoneId);
  check('iPhone shown as open but not yet ringable before "Enable"', (await rowOf(mac, phoneId))?.status === 'online', (await rowOf(mac, phoneId))?.note);
  await click(phone, 'button[aria-label="Enable incoming calls"]');
  await click(mac, 'button[aria-label="Enable incoming calls"]');
  await mac.waitForFunction((id) => document.querySelector(`.device-row[data-device="${id}"]`)?.getAttribute('data-status') === 'ready', { timeout: 8000 }, phoneId);
  check('after Enable the iPhone is shown as available (ready)', true, (await rowOf(mac, phoneId))?.note);
  await phone.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await mac.waitForFunction((id) => document.querySelector(`.device-row[data-device="${id}"] .d`)?.textContent?.includes('background'), { timeout: 8000 }, phoneId);
  check('iPhone page in background (simulated) → shown as "may not ring"', (await rowOf(mac, phoneId))?.status === 'online', (await rowOf(mac, phoneId))?.note);
  await phone.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await mac.waitForFunction((id) => document.querySelector(`.device-row[data-device="${id}"]`)?.getAttribute('data-status') === 'ready', { timeout: 8000 }, phoneId);

  // ---- Call A: MacBook → iPhone, video both ways
  await click(mac, `button[aria-label="Video call ${IPHONE}"]`);
  await text(phone, 'Incoming video call');
  await text(phone, MAC);
  const ringA = await status();
  const callA = ringA.calls.find((c) => c.phase === 'ringing');
  check('A MacBook→iPhone: iPhone shows incoming call from MacBook', callA?.callerId === macId && callA?.calleeId === phoneId);
  const prA = await probe(phone);
  check('A: iPhone page plays its in-page ringtone (scheduled on a running AudioContext)', prA.ringtone && prA.ringScheduled);
  check('A: Mac mini does NOT ring natively', ringA.home.ring.state === 'idle');
  await assertNotRinging([['Mac mini', home]], 'A', callA.id);
  await click(phone, 'button[aria-label="Answer with video"]');
  await waitStatus((s) => s.calls.some((c) => c.id === callA.id && c.phase === 'connected'), 'A connected', 20000);
  check('A: connected', true);
  const prA2 = await probe(phone);
  check('A: ringtone stopped after answering', !prA2.ringtone && !prA2.ringScheduled);
  await mediaBothWays(mac, phone, 'A', true);
  await assertNotRinging([['Mac mini', home]], 'A (in call)', callA.id);

  // busy while A is up: the Mac mini page shows both as in a call; the server refuses
  await home.waitForFunction((id) => document.querySelector(`.device-row[data-device="${id}"] .d`)?.textContent?.includes('In a call'), { timeout: 8000 }, phoneId);
  check('busy: Mac mini page shows the iPhone "In a call" with call buttons disabled', (await rowOf(home, phoneId))?.disabled === true);
  const busy = await wsProbe(phoneId);
  check('busy: server rejects a call to the busy iPhone', busy.code === 'busy', busy.message);
  check('busy: native ringer still idle', (await status()).home.ring.state === 'idle');

  await click(phone, 'button[aria-label="End call"]');
  await text(mac, `${IPHONE} ended the call.`);
  check('A: iPhone hangs up → MacBook told "…iPhone ended the call."', true);
  await text(mac, 'Call Home', 8000);
  await text(phone, 'Call Home', 8000);

  // ---- Call B: iPhone → MacBook, audio
  await sleep(500);
  await click(phone, `button[aria-label="Audio call ${MAC}"]`);
  await text(mac, 'Incoming audio call');
  const callB = (await status()).calls.find((c) => c.phase === 'ringing');
  check('B iPhone→MacBook: MacBook shows incoming call', callB?.callerId === phoneId && callB?.calleeId === macId);
  check('B: MacBook page rings, Mac mini does not', (await probe(mac)).ringtone && (await status()).home.ring.state === 'idle');
  await assertNotRinging([['Mac mini', home]], 'B', callB.id);
  await click(mac, 'button[aria-label="Answer"]');
  await waitStatus((s) => s.calls.some((c) => c.id === callB.id && c.phase === 'connected'), 'B connected', 20000);
  await mediaBothWays(phone, mac, 'B', false);
  await click(mac, 'button[aria-label="End call"]');
  await text(phone, `${MAC} ended the call.`);
  check('B: MacBook hangs up → iPhone told', true);
  await text(phone, 'Call Home', 8000);

  // ---- Call C: Mac mini → iPhone, audio
  await sleep(500);
  await click(home, `button[aria-label="Audio call ${IPHONE}"]`);
  await text(phone, 'Incoming audio call');
  await text(phone, 'Host Mac');
  const callC = (await status()).calls.find((c) => c.phase === 'ringing');
  check('C Mac mini→iPhone: iPhone shows incoming call from Host Mac', callC?.callerId === 'home' && callC?.calleeId === phoneId);
  check('C: no native ring on the Mac mini for its own outgoing call', (await status()).home.ring.state === 'idle');
  await assertNotRinging([['MacBook', mac]], 'C', callC.id);
  await text(home, 'Ringing');
  check('C: Mac mini page shows outgoing "Ringing…"', true);
  await click(phone, 'button[aria-label="Answer"]');
  await waitStatus((s) => s.calls.some((c) => c.id === callC.id && c.phase === 'connected'), 'C connected', 20000);
  await mediaBothWays(home, phone, 'C', false);
  await text(home, 'Microphone live');
  check('C: Mac mini shows "Microphone live" while its mic is in the call', true);
  await click(home, 'button[aria-label="End call"]');
  await waitStatus((s) => s.calls.some((c) => c.id === callC.id && c.phase === 'ended') && !s.home.receiver.capturing.mic, 'C ended, mic released');
  check('C: Mac mini hangs up, its microphone is released', true);
  await text(phone, 'Call Home', 8000);

  // ---- Call C2: Mac mini (no camera) → MacBook, VIDEO: stays a video call, the MacBook answers with
  // its camera and the Mac mini screen shows it
  await sleep(500);
  await click(home, `button[aria-label="Video call ${MAC}"]`);
  const ringC2 = await waitStatus((s) => s.calls.some((c) => c.phase === 'ringing' && c.callerId === 'home'), 'C2 ringing');
  const callC2 = ringC2.calls.find((c) => c.phase === 'ringing' && c.callerId === 'home');
  check('C2 Mac mini (no camera) → MacBook, video: the call is a video call', callC2.mode === 'video', callC2.mode);
  const videoOffer = await text(mac, 'Incoming video call', 8000).then(() => mac.$('button[aria-label="Answer with video"]'), () => null);
  check('C2: MacBook is offered "Answer with video"', Boolean(videoOffer));
  await click(mac, videoOffer ? 'button[aria-label="Answer with video"]' : 'button[aria-label="Answer"]');
  await waitStatus((s) => s.calls.some((c) => c.id === callC2.id && c.phase === 'connected'), 'C2 connected', 20000);
  await sleep(3000);
  const [hC2, mC2] = [await probe(home), await probe(mac)];
  check('C2: the Mac mini receives the MacBook’s video', hC2.inFrames > 10, `${hC2.inFrames} frames`);
  check('C2: audio both ways', hC2.inAudio > 2000 && mC2.inAudio > 2000, `${hC2.inAudio} B / ${mC2.inAudio} B`);
  const camC2 = await home.evaluate(() => ({ camera: Boolean(window.__homecall.media.snap.camera), error: window.__homecall.media.snap.cameraError }));
  check('C2: the Mac mini did not try to open a camera (none, no camera error)', !camC2.camera && !camC2.error, JSON.stringify(camC2));
  const mediaC2 = (await status()).calls.find((c) => c.id === callC2.id)?.media;
  check('C2: server media state: Mac mini sends no video, MacBook sends video', mediaC2?.caller.video === false && mediaC2?.callee.video === true, JSON.stringify(mediaC2));
  check('C2: Mac mini shows the MacBook’s picture', Boolean(await home.$('.remote-video')));
  check('C2: MacBook shows the house with "no camera at home"', await text(mac, 'Audio call · no camera at home', 5000).then(() => true, () => false));
  await click(home, 'button[aria-label="End call"]');
  await waitStatus((s) => s.calls.some((c) => c.id === callC2.id && c.phase === 'ended'), 'C2 ended');
  await text(mac, 'Call Home', 8000);

  // ---- Call D: MacBook → Home (existing flow still rings natively and only there)
  await sleep(500);
  await click(mac, 'button::-p-text(Audio)');
  await click(mac, 'button::-p-text(Call Home)');
  const ringD = await waitStatus((s) => s.home.ring.state === 'ringing', 'D native ring');
  check('D MacBook→Home: Mac mini rings natively (unchanged)', true);
  await assertNotRinging([['iPhone', phone]], 'D', ringD.calls.find((c) => c.phase === 'ringing')?.id);
  await click(home, 'button[aria-label="Decline"]');
  await text(mac, 'Home declined the call.');
  check('D: Mac mini declines → MacBook told', true);
  await text(mac, 'Call Home', 8000);

  // ---- Call E: the iPhone page goes away while being rung → caller told it's unavailable
  await sleep(500);
  await phone.screenshot({ path: join(ROOT, 'test-results', 'multi-iphone-list.png'), fullPage: true });
  await click(mac, `button[aria-label="Audio call ${IPHONE}"]`);
  await text(phone, 'Incoming audio call');
  await sleep(400);
  await phone.screenshot({ path: join(ROOT, 'test-results', 'multi-iphone-incoming.png') });
  await phone.close();
  await text(mac, `${IPHONE} isn’t available`, 10000);
  check('E: iPhone page closed while ringing → MacBook told "…isn’t available"', true);
  await text(mac, 'Call Home', 8000);

  // ---- offline
  await mac.waitForFunction((id) => document.querySelector(`.device-row[data-device="${id}"]`)?.getAttribute('data-status') === 'offline', { timeout: 8000 }, phoneId);
  check('offline: iPhone shown offline with call buttons disabled on the MacBook', (await rowOf(mac, phoneId))?.disabled === true, (await rowOf(mac, phoneId))?.note);
  const off = await wsProbe(phoneId);
  check('offline: server rejects a call to the offline iPhone', off.code === 'unavailable', off.message);
  const bogus = await wsProbe('not-a-paired-device');
  check('not paired: server rejects an unknown target', bogus.code === 'not_found', bogus.message);
  await mac.screenshot({ path: join(ROOT, 'test-results', 'multi-macbook.png') });
  await home.screenshot({ path: join(ROOT, 'test-results', 'multi-macmini.png') });
} catch (err) {
  check('unexpected error', false, err.stack ?? err.message);
  for (const [n, p] of Object.entries(pages)) await p.screenshot({ path: join(ROOT, 'test-results', `multi-fail-${n}.png`) }).catch(() => {});
} finally {
  await browser.close();
  server.kill('SIGTERM');
  await sleep(400);
}
const failed = results.filter((r) => !r.ok);
writeFileSync(join(ROOT, 'test-results', `e2e-multi${RELAY ? '-relay' : ''}.json`), JSON.stringify({ at: new Date().toISOString(), simulated: true, relay: RELAY, results }, null, 2));
log(`${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
