// End-to-end test: real backend + real native ringer + two real Chrome instances doing WebRTC.
//
//   node test/e2e/run-e2e.mjs            # default ICE (direct preferred)
//   node test/e2e/run-e2e.mjs --relay    # force media through the TURN relay on the Tailscale IP
//
// Runs an isolated backend instance (free random port checked to be its own, own data dir and TURN
// port) so the live service is untouched. Native audio *changes* are disabled
// (HOMECALL_NATIVE_DRY_RUN=1); the native ringtone really plays, at gain 0, so the test is silent.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import puppeteer from 'puppeteer-core';
import { freePort, waitForOwnBackend } from './backend.mjs';

const TEST_TURN_SECRET = randomBytes(24).toString('hex');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RELAY = process.argv.includes('--relay');
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`; // receiver origin
const CALLER_BASE = `http://localhost:${PORT}`; // separate origin for the caller (both are secure contexts)
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const tmp = process.env.TMPDIR ?? tmpdir();
const DATA = mkdtempSync(join(tmp, 'homecall-e2e-'));
writeFileSync(join(DATA, 'settings.json'), JSON.stringify({ ensureAudible: false, ringVolume: 0, autoOpenReceiver: false }));

const results = [];
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- backend
let server;
function startServer() {
  server = spawn(process.execPath, ['server/src/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOMECALL_PORT: String(PORT),
      HOMECALL_DATA_DIR: DATA,
      HOMECALL_TURN_PORT: RELAY ? '3481' : '3480',
      HOMECALL_TURN_MIN_PORT: RELAY ? '49231' : '49210',
      HOMECALL_TURN_MAX_PORT: RELAY ? '49250' : '49230',
      HOMECALL_ICE_POLICY: RELAY ? 'relay' : 'all',
      HOMECALL_NATIVE_DRY_RUN: '1',
      HOMECALL_TURN_SECRET: process.env.HOMECALL_TURN_SECRET || TEST_TURN_SECRET,
      HOMECALL_AUTO_OPEN_RECEIVER: '0',
      HOMECALL_PUBLIC_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => process.env.E2E_VERBOSE && process.stdout.write(`   [server] ${d}`));
  server.stderr.on('data', (d) => process.stdout.write(`   [server!] ${d}`));
}
const waitHealthy = () => waitForOwnBackend(BASE, DATA, server);
const adminKey = () => readFileSync(join(DATA, 'admin.key'), 'utf8').trim();
async function admin(path, body) {
  const r = await fetch(BASE + path, { method: body ? 'POST' : 'GET', headers: { 'x-homecall-admin': adminKey(), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return r.json();
}
const status = () => admin('/api/admin/status');
async function waitStatus(pred, label, ms = 15000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await status().catch(() => null);
    if (last && pred(last)) return last;
    await sleep(150);
  }
  throw new Error(`timeout: ${label} (last call=${JSON.stringify(last?.call?.phase)})`);
}

// ---------------------------------------------------------------- browser helpers
const stats = (page) =>
  page.evaluate(async () => {
    const s = window.__homecall?.session();
    if (!s) return null;
    const r = await s.pc.getStats();
    const out = { state: s.pc.connectionState, inAudio: 0, inVideoFrames: 0, outAudio: 0, outVideo: 0, path: s.path };
    r.forEach((x) => {
      if (x.type === 'inbound-rtp' && x.kind === 'audio') out.inAudio += x.bytesReceived ?? 0;
      if (x.type === 'inbound-rtp' && x.kind === 'video') out.inVideoFrames += x.framesDecoded ?? 0;
      if (x.type === 'outbound-rtp' && x.kind === 'audio') out.outAudio += x.bytesSent ?? 0;
      if (x.type === 'outbound-rtp' && x.kind === 'video') out.outVideo += x.bytesSent ?? 0;
    });
    out.localMic = s.localAudio?.label ?? null;
    out.localCam = s.localVideo?.label ?? null;
    return out;
  });
const sessionState = (page) => page.evaluate(() => window.__homecall?.session()?.pc.connectionState ?? null);
const waitText = (page, text, ms = 15000) => page.waitForFunction((t) => document.body.innerText.includes(t), { timeout: ms }, text);
// Bring the tab to the front first: background tabs pause requestAnimationFrame, which
// Puppeteer's locator uses for its stability check.
const click = async (page, selector) => {
  await page.bringToFront();
  try {
    // ElementHandle.click() does not depend on requestAnimationFrame (paused in hidden headless pages).
    const handle = await page.waitForSelector(selector, { visible: true, timeout: 10000 });
    await handle.click();
    await handle.dispose();
  } catch (err) {
    const buttons = await page.evaluate(() =>
      [...document.querySelectorAll('button')].map((b) => {
        const r = b.getBoundingClientRect();
        return `${b.getAttribute('aria-label') ?? b.textContent?.trim()}${b.disabled ? '(disabled)' : ''}@${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)}x${Math.round(r.height)}`;
      }),
    );
    throw new Error(`click ${selector} failed: ${err.message}\n    buttons: ${buttons.join(' | ')}`);
  }
};

async function main() {
  log(`HomeCall E2E (${RELAY ? 'forced TURN relay' : 'default ICE'}) — port ${PORT}, data ${DATA}`);
  startServer();
  await waitHealthy();
  const boot = await status();
  check('backend up with native ringer', boot.home.ringer.available, boot.home.backend.hostname);
  check('native device discovery (Core Audio)', (boot.home.native?.audio.devices.length ?? 0) > 0, boot.home.native?.audio.devices.map((d) => d.name).join(', '));
  if (RELAY) {
    await waitStatus((s) => s.home.turn.state === 'running', 'turn running', 8000);
    check('TURN relay running on Tailscale IP', true, (await status()).home.turn.host);
  }

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    // Two fake cameras, like a Mac with a built-in camera + an iPhone Continuity Camera.
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream=device-count=2', '--no-first-run', '--no-default-browser-check', '--mute-audio'],
    userDataDir: mkdtempSync(join(tmp, 'homecall-chrome-')),
  });
  const homeCtx = await browser.createBrowserContext();
  const callerCtx = await browser.createBrowserContext();
  // Grant camera/mic explicitly (the fake-UI auto-accept is unreliable with several contexts).
  await homeCtx.overridePermissions(BASE, ['microphone', 'camera']);
  await callerCtx.overridePermissions(CALLER_BASE, ['microphone', 'camera']);
  const home = await homeCtx.newPage();
  const caller = await callerCtx.newPage();
  // Text assertions are English; pin the UI language (the Mac's own language may differ).
  for (const p of [home, caller]) await p.evaluateOnNewDocument((() => { try { if (!localStorage.getItem('homecall.lang')) localStorage.setItem('homecall.lang', 'en'); } catch {} }));
  for (const [p, n] of [
    [home, 'home'],
    [caller, 'caller'],
  ]) {
    p.on('pageerror', (e) => console.log(`   [${n} pageerror] ${e.message}`));
    p.on('console', (m) => (m.type() === 'error' || process.env.E2E_VERBOSE) && console.log(`   [${n} console.${m.type()}] ${m.text()}`));
  }
  await caller.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }); // iPhone-ish portrait

  try {
    // ---- pairing & activation
    const homeCode = (await admin('/api/admin/pair', { role: 'home' })).code;
    await home.goto(`${BASE}/home#pair=${homeCode}`);
    await home.waitForFunction(() => /Activate receiver|Ready for calls/.test(document.body.innerText), { timeout: 15000 });
    check('receiver auto-paired from one-time code', true);
    await sleep(500);
    const needsClick = await home.evaluate(() => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Activate receiver')));
    if (needsClick) await click(home, '::-p-text(Activate receiver)');
    await waitText(home, 'Ready for calls');
    check('receiver activated', true, needsClick ? 'via click (autoplay gesture)' : 'autoplay already permitted');
    const st = await waitStatus((s) => s.home.receiver.activated && s.home.receiver.devices.length > 0, 'receiver active');
    check('receiver activated and reports browser devices', st.home.receiver.activated, `${st.home.receiver.devices.length} devices, sink=${st.home.receiver.sinkSupported}`);

    const callerCode = (await admin('/api/admin/pair', { role: 'caller' })).code;
    await caller.goto(CALLER_BASE);
    await (await caller.waitForSelector('#code')).type(callerCode);
    await click(caller, 'button::-p-text(Pair)');
    await waitText(caller, 'Call Home');
    await waitText(caller, 'Online · ready to ring');
    await waitText(caller, 'Receiver ready');
    check('caller paired; sees home online + receiver ready', true);
    await caller.screenshot({ path: join(ROOT, 'test-results', `caller-home${RELAY ? '-relay' : ''}.png`) });

    // ---- Call 1: video call, ring → answer → two-way media
    await click(caller, 'button::-p-text(Call Home)');
    const ringing = await waitStatus((s) => s.call?.phase === 'ringing' && s.home.ring.state === 'ringing', 'ringing');
    check('Mac mini rings natively (independent of browser)', true, `ring on “${ringing.home.ring.device?.name}”`);
    await waitText(caller, 'Ringing');
    await waitText(home, 'Incoming video call');
    check('caller shows Ringing; receiver shows incoming call', true);
    await home.screenshot({ path: join(ROOT, 'test-results', `receiver-incoming${RELAY ? '-relay' : ''}.png`) });

    const tAnswer = Date.now();
    await click(home, 'button[aria-label="Answer"]');
    const conn = await waitStatus((s) => s.call?.phase === 'connected', 'connected', 20000);
    check('call connected (both peers report connected)', true, `${Date.now() - tAnswer} ms after answer`);
    check('ringing stopped on answer', conn.home.ring.state === 'idle');
    await sleep(3000);
    const cs = await stats(caller);
    const hs = await stats(home);
    check('caller → home live audio', hs.inAudio > 2000, `${hs.inAudio} B`);
    check('caller → home live video', hs.inVideoFrames > 10, `${hs.inVideoFrames} frames`);
    check('home → caller live audio (Mac mini mic, two-way)', cs.inAudio > 2000, `${cs.inAudio} B`);
    check('media path reported', Boolean(cs.path), JSON.stringify(cs.path));
    if (RELAY) check('media actually relayed through TURN', cs.path?.network === 'relay' && (cs.path.localType === 'relay' || cs.path.remoteType === 'relay'), `${cs.path?.localType}/${cs.path?.remoteType}`);
    await waitText(caller, '0:0');
    check('caller UI shows call duration', true);
    await caller.screenshot({ path: join(ROOT, 'test-results', `caller-in-call${RELAY ? '-relay' : ''}.png`) });

    // mute
    await click(caller, 'button[aria-label="Mute microphone"]');
    await waitStatus((s) => s.call?.media.caller.audio === false, 'muted');
    check('caller mute reflected to home', true);
    await click(caller, 'button[aria-label="Unmute microphone"]');

    // remote device switching on the Mac mini (receiver mic) mid-call, via the Home Mac mini API
    const recvDevices = (await status()).home.receiver.devices;
    const mics = recvDevices.filter((d) => d.kind === 'audioinput');
    const target = mics.find((d) => d.label && d.label !== hs.localMic) ?? mics[0];
    const tokenR = await fetch(`${BASE}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: (await admin('/api/admin/pair', { role: 'caller' })).code, name: 'e2e api' }) }).then((r) => r.json());
    const sel = await fetch(`${BASE}/api/home/receiver/select`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenR.token}` }, body: JSON.stringify({ kind: 'audioinput', label: target.label }) }).then((r) => r.json());
    await sleep(1500);
    const hs2 = await stats(home);
    check('remote mic switch on receiver mid-call (replaceTrack)', sel.ok && hs2.localMic === target.label && hs2.outAudio > hs.outAudio, `${hs.localMic} → ${hs2.localMic}`);

    // switch camera on the caller
    const camBefore = (await stats(caller)).localCam;
    await click(caller, 'button[aria-label="Switch camera"]');
    await sleep(1500);
    const camAfter = await stats(caller);
    const homeFrames0 = (await stats(home)).inVideoFrames;
    await sleep(1200);
    const homeFrames1 = (await stats(home)).inVideoFrames;
    check('caller switch camera changes the real device (2 cameras, desktop)', camBefore && camAfter.localCam && camBefore !== camAfter.localCam, `${camBefore} → ${camAfter.localCam}`);
    check('video keeps flowing to home after the switch', camAfter.state === 'connected' && homeFrames1 > homeFrames0, `${homeFrames0} → ${homeFrames1} frames`);

    // camera off / on
    await click(caller, 'button[aria-label="Turn camera off"]');
    await waitStatus((s) => s.call?.media.caller.video === false, 'camera off');
    await click(caller, 'button[aria-label="Turn camera on"]');
    await waitStatus((s) => s.call?.media.caller.video === true, 'camera on');
    check('caller camera off/on reflected', true);

    // hang up
    await click(caller, 'button[aria-label="End call"]');
    const ended = await waitStatus((s) => s.call?.phase === 'ended', 'ended');
    check('caller hang-up ends call on both sides', ended.call.endReason === 'hangup-caller');
    await waitStatus((s) => !s.home.receiver.capturing.mic, 'receiver mic released');
    check('receiver microphone released after call', true);
    await waitText(caller, 'Call Home', 8000);

    // ---- Call 2: Voice intercom — auto-connects, Mac mini mic stays OFF
    await sleep(600);
    await click(caller, 'button::-p-text(Voice Intercom)');
    const ic = await waitStatus((s) => s.call?.mode === 'intercom' && s.call.phase === 'connected', 'intercom connected', 20000);
    check('intercom auto-connected without answering', true, `chime=${ic.home.ring.sound ?? 'done'}`);
    await sleep(2000);
    const hsI = await stats(home);
    check('intercom: caller voice reaches Mac mini', hsI.inAudio > 1000, `${hsI.inAudio} B`);
    check('intercom: Mac mini mic NOT captured', hsI.localMic === null && !(await status()).home.receiver.capturing.mic);
    await waitText(home, 'Microphone off');
    await click(home, 'button[aria-label="End call"]');
    const icEnd = await waitStatus((s) => s.call?.phase === 'ended', 'intercom ended');
    check('home can terminate intercom', icEnd.call.endReason === 'hangup-callee');
    await waitText(caller, 'Call Home', 8000);

    // ---- Call 3: decline
    await sleep(600);
    await click(caller, 'button::-p-text(Audio)');
    await click(caller, 'button::-p-text(Call Home)');
    await waitText(home, 'Incoming audio call');
    await click(home, 'button[aria-label="Decline"]');
    await waitStatus((s) => s.call?.endReason === 'declined', 'declined');
    await waitText(caller, 'Home declined the call.');
    check('decline: caller told “Home declined the call.”', true);
    await waitText(caller, 'Call Home', 8000);

    // ---- Call 4: cancel while ringing
    await sleep(600);
    await click(caller, 'button::-p-text(Call Home)');
    await waitStatus((s) => s.home.ring.state === 'ringing', 'ringing 4');
    await click(caller, 'button[aria-label="End call"]');
    const can = await waitStatus((s) => s.call?.endReason === 'cancelled' && s.home.ring.state === 'idle', 'cancelled');
    check('cancel while ringing stops the native ringtone', can.home.ring.state === 'idle');
    await waitText(caller, 'Call Home', 8000);

    // ---- Call 4b: video call answered WITH video — camera visible only to the browser (native list empty)
    await sleep(600);
    await click(caller, 'button::-p-text(Video)');
    await click(caller, 'button::-p-text(Call Home)');
    await waitText(home, 'Incoming video call');
    await click(home, 'button[aria-label="Answer with video"]');
    await waitStatus((s) => s.call?.phase === 'connected' && s.call.media.callee.video, 'connected with home video', 20000);
    await sleep(2500);
    const cv = await stats(caller);
    check('home answers with video → caller receives home video (two-way video)', cv.inVideoFrames > 10, `${cv.inVideoFrames} frames from ${(await stats(home)).localCam}`);
    await waitText(home, 'Camera live');
    check('receiver shows “Camera live” while its camera is on', true);
    await click(caller, 'button[aria-label="End call"]');
    await waitStatus((s) => s.call?.phase === 'ended' && !s.home.receiver.capturing.camera, 'home camera released');
    check('home camera released after the call', true);
    await waitText(caller, 'Call Home', 8000);
    await click(caller, 'button::-p-text(Audio)');

    // ---- Call 5: backend crash (SIGKILL) mid-call → clients recover, new call works
    await sleep(600);
    await click(caller, 'button::-p-text(Call Home)');
    await waitText(home, 'Incoming audio call');
    await click(home, 'button[aria-label="Answer"]');
    await waitStatus((s) => s.call?.phase === 'connected', 'connected 5', 20000);
    server.kill('SIGKILL');
    log('backend killed (SIGKILL) mid-call');
    await sleep(1200);
    startServer();
    await waitHealthy();
    await waitText(caller, 'interrupted', 15000);
    check('after backend crash, caller is told the call was interrupted', true);
    await waitText(caller, 'Online · ready to ring', 15000);
    await waitStatus((s) => s.home.receiver.activated, 'receiver re-registered', 15000);
    check('clients reconnect automatically after backend restart', true);
    await sleep(800);
    await click(caller, 'button::-p-text(Call Home)');
    await waitText(home, 'Incoming audio call');
    await click(home, 'button[aria-label="Answer"]');
    await waitStatus((s) => s.call?.phase === 'connected', 'connected after restart', 20000);
    check('new call works after backend restart', true);
    if (RELAY) check('TURN recovered after crash (stale coturn reclaimed)', (await status()).home.turn.state === 'running');
    await click(caller, 'button[aria-label="End call"]');
    await waitStatus((s) => s.call?.phase === 'ended', 'ended 6');
  } catch (err) {
    check('unexpected error', false, err.stack ?? err.message);
    for (const [n, p] of [['caller', caller], ['home', home]]) {
      const d = await p
        .evaluate(async () => {
          const s = window.__homecall?.session();
          const ms = window.__homecall?.media.snap;
          const mediaInfo = ms && { mic: ms.mic?.label ?? null, micState: ms.mic?.readyState, cam: ms.camera?.label ?? null, micErr: ms.micError, camErr: ms.cameraError, vis: document.visibilityState };
          if (!s) return { session: null, media: mediaInfo };
          const cands = [];
          (await s.pc.getStats()).forEach((x) => (x.type === 'local-candidate' || x.type === 'remote-candidate') && cands.push(`${x.type[0]}:${x.candidateType}:${x.address}:${x.protocol}`));
          return { sig: s.pc.signalingState, ice: s.pc.iceConnectionState, gather: s.pc.iceGatheringState, conn: s.pc.connectionState, local: Boolean(s.pc.localDescription), remote: Boolean(s.pc.remoteDescription), cands };
        })
        .catch((e) => e.message);
      console.log(`   [diag ${n}]`, JSON.stringify(d));
    }
    console.log('   [diag server call]', JSON.stringify((await status().catch(() => null))?.call));
    await caller.screenshot({ path: join(ROOT, 'test-results', 'failure-caller.png') }).catch(() => {});
    await home.screenshot({ path: join(ROOT, 'test-results', 'failure-home.png') }).catch(() => {});
  } finally {
    await browser.close();
    server.kill('SIGTERM');
    await sleep(500);
  }
  const failed = results.filter((r) => !r.ok);
  writeFileSync(join(ROOT, 'test-results', `e2e${RELAY ? '-relay' : ''}.json`), JSON.stringify({ at: new Date().toISOString(), relay: RELAY, results }, null, 2));
  log(`${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

mkdirSync(join(ROOT, 'test-results'), { recursive: true });
main().catch((e) => {
  console.error(e);
  server?.kill('SIGKILL');
  process.exit(1);
});
