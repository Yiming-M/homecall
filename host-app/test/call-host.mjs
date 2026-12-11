// Calls the receiver inside HomeCall Host from a headless Chrome caller, against a running server
// (the app's, or a separate test instance). Answering happens in the app (a person, or an accessibility click), so
// this script waits for it. Checks: ring, answer, two-way audio with talk-back, hang-up, intercom.
// The test caller device is revoked at the end.
//
//   node host-app/test/call-host.mjs --data <server data dir> [--local http://127.0.0.1:<port>, default 47800] \
//        [--caller https://<name>.ts.net:<port>] [--answer <bundle id of the running HomeCall Host>]
// --answer clicks Answer in that app's receiver window through Orca's computer-use CLI (`orca computer`). Run it right
// after launching the app (its receiver window hidden) to check the first call after a launch.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import puppeteer from 'puppeteer-core';

const { values: args } = parseArgs({ options: { local: { type: 'string' }, data: { type: 'string' }, caller: { type: 'string' }, answer: { type: 'string' } } });
const LOCAL = args.local ?? 'http://127.0.0.1:47800';
const CALLER = args.caller ?? LOCAL;
const DATA = args.data;
if (!DATA) throw new Error('--data <server data dir> is required (for the local admin key)');
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const key = readFileSync(join(DATA, 'admin.key'), 'utf8').trim();
const admin = async (path, init = {}) => {
  const r = await fetch(LOCAL + path, { ...init, headers: { 'x-homecall-admin': key, 'Content-Type': 'application/json' } });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
};
const status = () => admin('/api/admin/status');
/** This test's call (other devices may be calling each other on the same server meanwhile). */
const callOf = (s, id) => s.calls.find((c) => c.id === id) ?? (s.call?.id === id ? s.call : null);
async function waitStatus(pred, label, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = await status();
    if (pred(s)) return s;
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${label}`);
}
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const stats = (page) =>
  page.evaluate(async () => {
    const s = window.__homecall?.session();
    if (!s) return null;
    const out = { inAudio: 0, outAudio: 0 };
    (await s.pc.getStats()).forEach((x) => {
      if (x.type === 'inbound-rtp' && x.kind === 'audio') out.inAudio += x.bytesReceived ?? 0;
      if (x.type === 'outbound-rtp' && x.kind === 'audio') out.outAudio += x.bytesSent ?? 0;
    });
    return out;
  });

const before = await status();
check('server up; receiver in HomeCall Host connected and activated', before.home.receiver.connected && before.home.receiver.activated, before.home.receiver.browser);

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--no-first-run', '--no-default-browser-check', '--mute-audio'],
  userDataDir: mkdtempSync(join(tmpdir(), 'homecall-host-test-')),
});
let deviceId = null;
try {
  const ctx = browser.defaultBrowserContext();
  await ctx.overridePermissions(CALLER, ['microphone', 'camera']);
  const caller = await browser.newPage();
  await caller.evaluateOnNewDocument(() => localStorage.setItem('homecall.lang', 'en'));
  const { code } = await admin('/api/admin/pair', { method: 'POST', body: JSON.stringify({ role: 'caller' }) });
  await caller.goto(CALLER);
  await (await caller.waitForSelector('#code')).type(code);
  const testName = `Host app test ${Date.now().toString(36)}`;
  await caller.$eval('#name', (el) => el.select());
  await caller.type('#name', testName);
  await (await caller.waitForSelector('button::-p-text(Pair)')).click();
  await caller.waitForSelector('button::-p-text(Call Home)', { timeout: 15000 });
  deviceId = (await admin('/api/admin/devices')).devices.find((d) => d.name === testName)?.id ?? null;
  check('test caller paired', Boolean(deviceId));

  // The page lists no microphone until a capture succeeded while its window was visible (WebKit), as right after a launch.
  console.log(`   receiver page lists ${(await status()).home.receiver.devices.filter((d) => d.kind === 'audioinput').length} microphone(s) before the call`);

  // ---- Call Home: rings the receiver in the app, answered there
  await (await caller.waitForSelector('button::-p-text(Call Home)')).click();
  const ringing = await waitStatus((s) => s.calls.some((c) => c.phase === 'ringing' && c.calleeId === 'home' && c.callerId === deviceId), 'ringing');
  const callId = ringing.calls.find((c) => c.phase === 'ringing' && c.calleeId === 'home' && c.callerId === deviceId).id;
  check('Call Home rings the host Mac', true, callOf(ringing, callId).calleeName);
  if (args.answer) {
    // The receiver page's own "Answer" button (not "Answer with video" or "listen only"), in English or Chinese.
    let clicked = false;
    for (let i = 0; i < 40 && !clicked; i++) {
      let tree = '';
      try {
        tree = JSON.parse(execFileSync('orca', ['computer', 'get-app-state', '--app', args.answer, '--no-screenshot', '--json'], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] })).result.snapshot.treeText;
      } catch {} // no window yet: the receiver window comes forward when the call rings
      const m = tree.match(/^\t*(\d+) button (Answer|接听)$/m);
      if (m) {
        execFileSync('orca', ['computer', 'click', '--app', args.answer, '--element-index', m[1], '--no-screenshot', '--json'], { encoding: 'utf8' });
        clicked = true;
      } else await sleep(500);
    }
    check('Answer clicked in the receiver window', clicked);
  } else console.log('…  answer the call in the HomeCall Host receiver window (waiting up to 90 s)');
  const conn = callOf(await waitStatus((s) => callOf(s, callId)?.phase === 'connected', 'answered + connected', 90000), callId);
  check('answered in HomeCall Host; call connected', true, conn.path ? `${conn.path.network} ${conn.path.localType}/${conn.path.remoteType}` : '');
  await sleep(3000);
  const s1 = (await stats(caller)) ?? { inAudio: 0, outAudio: 0 };
  const talk = await status();
  check('talk-back: the receiver captures its microphone', talk.home.receiver.capturing.mic === true, talk.home.receiver.selected.audioinput ?? '');
  check('two-way audio: caller receives audio from the host Mac', s1.inAudio > 1000, `${s1.inAudio} B in, ${s1.outAudio} B out`);
  await (await caller.waitForSelector('button[aria-label="End call"]')).click();
  const ended = callOf(await waitStatus((s) => ['ended', undefined].includes(callOf(s, callId)?.phase), 'ended'), callId);
  check('caller hang-up ends the call', !ended || ended.endReason === 'hangup-caller');
  await waitStatus((s) => !s.home.receiver.capturing.mic, 'receiver mic released');
  check('receiver microphone released after the call', true);

  // ---- Voice Intercom: connects without answering; the host Mac's microphone stays off
  await sleep(1000);
  await (await caller.waitForSelector('button::-p-text(Voice Intercom)', { timeout: 10000 })).click();
  const icCall = await waitStatus((s) => s.calls.some((c) => c.mode === 'intercom' && c.callerId === deviceId && c.phase === 'connected'), 'intercom connected', 20000);
  const icId = icCall.calls.find((c) => c.mode === 'intercom' && c.callerId === deviceId).id;
  await sleep(2500);
  const s2 = (await stats(caller)) ?? { inAudio: 0, outAudio: 0 };
  const ic = await status();
  check('intercom connects without answering', true);
  check('intercom: caller voice is sent; host Mac microphone off', s2.outAudio > 1000 && !ic.home.receiver.capturing.mic, `${s2.outAudio} B out`);
  await (await caller.waitForSelector('button[aria-label="End call"]')).click();
  await waitStatus((s) => ['ended', undefined].includes(callOf(s, icId)?.phase), 'intercom ended');
  check('intercom ended', true);
} finally {
  await browser.close();
  if (deviceId) await admin(`/api/admin/devices/${deviceId}`, { method: 'DELETE' }).then(() => console.log(`(revoked test device ${deviceId})`));
}
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
