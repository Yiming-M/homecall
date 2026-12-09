// Signalling that drops during a call (slow mobile networks): a web page whose WebSocket dies mid-call
// must, once it reconnects, say again what it sends (media.state) and its connection state (rtc.state);
// and a hang-up must end the call on the page at once and still reach the server.
//
//   node test/e2e/run-reconnect.mjs
//
// Two caller pages, "Phone A" calls "Phone B", each loaded through its own TCP relay to an isolated
// backend (free random port checked to be its own, own data dir, TURN off). The relay lets the test
// make a page's signalling socket go dead from a chosen message on (nothing gets through either way,
// while the browser still sees the socket open), close it, refuse reconnects for a while, or delay
// what the server sends. Media (WebRTC) goes directly between the pages, not through the relay.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { freePort, waitForOwnBackend } from './backend.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const tmp = process.env.TMPDIR ?? tmpdir();
const DATA = mkdtempSync(join(tmp, 'homecall-reconnect-'));
writeFileSync(join(DATA, 'settings.json'), JSON.stringify({ ensureAudible: false, ringVolume: 0, autoOpenReceiver: false }));
mkdirSync(join(ROOT, 'test-results'), { recursive: true });
const CONNECT_TIMEOUT_SEC = 15; // a call whose connected state never reaches the server fails this long after the answer

const A = 'Phone A';
const B = 'Phone B';
const results = [];
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await pred().catch(() => null);
    if (v || Date.now() > end) return v;
    await sleep(120);
  }
}

// ---------------------------------------------------------------- relay

/** Decodes one complete WebSocket frame at the start of `buf` (client frames are masked), or null. */
function takeFrame(buf) {
  if (buf.length < 2) return null;
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    off = 10;
  }
  const mask = buf[1] & 0x80 ? buf.subarray(off, off + 4) : null;
  const start = off + (mask ? 4 : 0);
  if (buf.length < start + len) return null;
  const payload = Buffer.from(buf.subarray(start, start + len));
  if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
  return { size: start + len, text: (buf[0] & 0x0f) === 1 ? payload.toString('utf8') : null };
}

/** A TCP relay from one page to the backend. Its WebSocket connections are the page's signalling. */
async function relay() {
  const links = new Set();
  let refuse = false;
  let lagMs = 0;
  let dieOn = null;
  const srv = createServer((client) => {
    const upstream = connect(PORT, '127.0.0.1');
    const link = { client, upstream, first: true, ws: false, head: true, dead: false, buf: Buffer.alloc(0), toClient: Promise.resolve() };
    links.add(link);
    const close = () => {
      links.delete(link);
      client.destroy();
      upstream.destroy();
    };
    client.on('error', close).on('close', close);
    upstream.on('error', close).on('close', close);
    client.on('data', (d) => {
      if (link.dead) return;
      if (link.first) {
        link.first = false;
        link.ws = d.toString('latin1').startsWith('GET /ws ');
        if (link.ws && refuse) return close();
      }
      if (!link.ws) return upstream.write(d);
      if (link.head) {
        // The HTTP upgrade request first, then WebSocket frames.
        const end = d.indexOf('\r\n\r\n');
        if (end < 0) return upstream.write(d);
        upstream.write(d.subarray(0, end + 4));
        link.head = false;
        d = d.subarray(end + 4);
      }
      link.buf = Buffer.concat([link.buf, d]);
      for (let f = takeFrame(link.buf); f && !link.dead; f = takeFrame(link.buf)) {
        const msg = f.text ? JSON.parse(f.text) : null;
        if (msg && dieOn?.pred(msg)) {
          link.dead = true; // this message and everything after it, both ways, is lost
          dieOn.resolve();
          dieOn = null;
          break;
        }
        upstream.write(link.buf.subarray(0, f.size));
        link.buf = link.buf.subarray(f.size);
      }
    });
    upstream.on('data', (d) => {
      const ms = lagMs;
      link.toClient = link.toClient.then(() => (ms ? sleep(ms) : null)).then(() => !link.dead && !client.destroyed && client.write(d));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    origin: `http://localhost:${srv.address().port}`,
    /**
     * From the first message the page sends that matches `pred` (that one included), its socket carries
     * nothing either way. Resolves true when that happened, false if no such message came within `ms`.
     */
    dieOn(pred, ms = 10000) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => ((dieOn = null), resolve(false)), ms);
        dieOn = { pred, resolve: () => (clearTimeout(timer), resolve(true)) };
      });
    },
    /** Closes the page's signalling socket; the browser notices and reconnects. */
    drop() {
      for (const l of [...links]) if (l.ws) (l.client.destroy(), l.upstream.destroy());
    },
    set refuse(v) {
      refuse = v;
    },
    /** Delays what the server sends to the page (a slow network that still works). */
    set lag(ms) {
      lagMs = ms;
    },
    sockets: () => [...links].filter((l) => l.ws).length,
    close: () => srv.close(),
  };
}

// ---------------------------------------------------------------- backend

const server = spawn(process.execPath, ['server/src/index.ts'], {
  cwd: ROOT,
  env: {
    ...process.env,
    HOMECALL_PORT: String(PORT),
    HOMECALL_DATA_DIR: DATA,
    HOMECALL_TURN_ENABLED: '0',
    HOMECALL_NATIVE_DRY_RUN: '1',
    HOMECALL_AUTO_OPEN_RECEIVER: '0',
    HOMECALL_OPEN_RECEIVER_ON_START: '0',
    HOMECALL_CONNECT_TIMEOUT: String(CONNECT_TIMEOUT_SEC),
    HOMECALL_PUBLIC_URL: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stderr.on('data', (d) => process.stdout.write(`   [server!] ${d}`));
server.stdout.on('data', (d) => {
  for (const l of String(d).split('\n')) if (l.startsWith('[call]') || process.env.E2E_VERBOSE) console.log(`   [server] ${l}`);
});
await waitForOwnBackend(BASE, DATA, server).catch((err) => {
  server.kill('SIGKILL');
  throw err;
});
const adminKey = readFileSync(join(DATA, 'admin.key'), 'utf8').trim();
const admin = (path, body) =>
  fetch(BASE + path, { method: body ? 'POST' : 'GET', headers: { 'x-homecall-admin': adminKey, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
const callById = async (id) => (await admin('/api/admin/status')).calls.find((c) => c.id === id) ?? null;
const activeCall = async () => (await admin('/api/admin/status')).calls.find((c) => c.phase !== 'ended' && c.phase !== 'failed') ?? null;

// ---------------------------------------------------------------- pages

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--no-first-run', '--mute-audio'],
  userDataDir: mkdtempSync(join(tmp, 'homecall-chrome-reconnect-')),
});
const relays = { [A]: await relay(), [B]: await relay() };
const pages = {};
async function open(name) {
  const origin = relays[name].origin;
  const ctx = await browser.createBrowserContext();
  await ctx.overridePermissions(origin, ['microphone', 'camera']);
  const page = await ctx.newPage();
  await page.evaluateOnNewDocument(() => localStorage.setItem('homecall.lang', 'en'));
  await page.setViewport({ width: 1100, height: 800 });
  page.on('pageerror', (e) => console.log(`   [${name} pageerror] ${e.message}`));
  await page.goto(origin + '/');
  const { code } = await admin('/api/admin/pair', { role: 'caller' });
  const input = await page.waitForSelector('#name');
  await input.click({ count: 3 });
  await input.type(name);
  await (await page.waitForSelector('#code')).type(code);
  await click(page, 'button::-p-text(Pair)');
  await text(page, 'Call Home');
  pages[name] = page;
  return page;
}
async function click(page, sel) {
  await page.bringToFront();
  const h = await page.waitForSelector(sel, { visible: true, timeout: 10000 });
  await h.click();
  await h.dispose();
}
const text = (page, t, ms = 15000) => page.waitForFunction((x) => document.body.innerText.includes(x), { timeout: ms }, t);
const hasText = (page, t, ms) => text(page, t, ms).then(() => true, () => false);
/** The page has left its call screen (it shows Call Ended or its device list) within `ms`. */
const leftCall = (page, ms) => until(async () => !(await page.$('.call .controls')), ms).then(Boolean);
const conn = (page) => page.evaluate(() => window.__homecall.client.snap.conn);
const framesIn = (page) =>
  page.evaluate(async () => {
    const s = window.__homecall.session();
    let n = 0;
    if (s) (await s.pc.getStats()).forEach((x) => x.type === 'inbound-rtp' && x.kind === 'video' && (n += x.framesDecoded ?? 0));
    return n;
  });

/** A calls B (video), B answers with video. Returns the call id once the server has the call ringing. */
async function dial() {
  await until(async () => !(await activeCall()) && (await conn(pages[A])) === 'online' && (await conn(pages[B])) === 'online', 40000);
  await sleep(300);
  await click(pages[A], `button[aria-label="Video call ${B}"]`);
  await text(pages[B], 'Incoming video call');
  return (await activeCall()).id;
}
const answer = () => click(pages[B], 'button[aria-label="Answer with video"]');
const connected = (id, ms = 20000) => until(async () => (await callById(id))?.phase === 'connected', ms);
/** Ends whatever call is still going (after a failed check), so the next scenario starts clean. */
async function endLeftovers() {
  for (const name of [A, B]) {
    for (const label of ['End call', 'Decline']) if (await pages[name].$(`button[aria-label="${label}"]`)) await click(pages[name], `button[aria-label="${label}"]`).catch(() => {});
  }
  await until(async () => !(await activeCall()), 40000);
}

try {
  log(`HomeCall reconnect E2E — backend port ${PORT}, data ${DATA}`);
  const a = await open(A);
  const b = await open(B);
  await click(a, 'button[aria-label="Enable incoming calls"]');
  await click(b, 'button[aria-label="Enable incoming calls"]');
  await a.waitForFunction((n) => [...document.querySelectorAll('.device-row')].some((e) => e.querySelector('.t')?.textContent === n && e.getAttribute('data-status') === 'ready'), { timeout: 10000 }, B);
  check('two pages paired, each behind its own relay', relays[A].sockets() === 1 && relays[B].sockets() === 1, `${relays[A].sockets()} / ${relays[B].sockets()} signalling sockets`);

  // ---- 1. Before the call connects: A's socket dies as it sends its offer, so the offer and its
  // media.state (video on) are lost. The call connects through the ICE restart after the reconnect;
  // the server must also learn that A sends video, or B shows the person icon instead of A's picture.
  let id = await dial();
  let lost = relays[A].dieOn((m) => m.t === 'rtc.offer');
  await answer();
  check('1 setup: A’s offer and media.state went into the dead socket', await lost);
  await sleep(1500);
  relays[A].drop();
  let ok = await connected(id);
  check('1 setup: call connects after A reconnects', ok);
  await until(async () => (await callById(id))?.media.caller.video, 8000);
  let call = await callById(id);
  check('1 setup: the server knows A sends video', call?.media.caller.video === true, JSON.stringify(call?.media.caller));
  ok = await until(async () => (await b.$('.remote-video')) && (await framesIn(b)) > 0, 8000);
  check('1 setup: B shows A’s video, not the person icon', ok);

  // ---- 2. Connected: B's socket dies as B turns its camera off, so that media.state is lost.
  await until(async () => (await callById(id))?.media.callee.video, 8000);
  lost = relays[B].dieOn((m) => m.t === 'media.state');
  await click(b, 'button[aria-label="Turn camera off"]');
  check('2 in call: B’s media.state (camera off) went into the dead socket', await lost);
  await sleep(1000);
  relays[B].drop();
  await until(async () => (await conn(b)) === 'online', 10000);
  await until(async () => (await callById(id))?.media.callee.video === false, 8000);
  call = await callById(id);
  check('2 in call: after B reconnects the server knows B’s camera is off', call?.media.callee.video === false, JSON.stringify(call?.media.callee));
  ok = await until(async () => !(await a.$('.remote-video')) && (await a.evaluate(() => document.querySelector('.call .sub')?.textContent)) === 'Audio call', 5000);
  check('2 in call: A shows B without video (person icon, not a frozen picture or “Camera paused”)', ok);
  check('2 in call: the call stayed connected', (await callById(id))?.phase === 'connected');
  await click(a, 'button[aria-label="End call"]');
  call = await until(async () => ((c) => c?.phase === 'ended' && c)(await callById(id)), 8000);
  check('2 normal hang-up still ends the call as A’s hang-up', call?.endReason === 'hangup-caller', call?.endReason);
  await endLeftovers();

  // ---- 3. A's socket dies as A reports its media connection connected. A lost rtc.state leaves the
  // server waiting for A, and it would end a working call as media-timeout.
  id = await dial();
  lost = relays[A].dieOn((m) => m.t === 'rtc.state' && m.state === 'connected');
  await answer();
  check('3 lost rtc.state: A’s rtc.state “connected” went into the dead socket', await lost);
  await sleep(1000);
  relays[A].drop();
  ok = await connected(id, 8000);
  call = await callById(id);
  check('3 lost rtc.state: after A reconnects the server sees the call connected', ok, `${call?.phase} ${call?.endReason ?? ''} rtc=${JSON.stringify(call?.rtc)}`);
  check('3 lost rtc.state: the server knows A’s media path', Boolean(call?.path), call?.path?.network);
  await endLeftovers();

  // ---- 4. Hang-up on a socket that is still open but dead: A must end the call at once, and the
  // server must learn it was A's hang-up once A reconnects.
  id = await dial();
  await answer();
  await connected(id);
  lost = relays[A].dieOn((m) => m.t === 'call.end');
  await click(a, 'button[aria-label="End call"]');
  const tapped = Date.now();
  check('4 dead socket: A’s call.end went into the dead socket', await lost);
  check('4 dead socket: A ends the call at once', await leftCall(a, 1500), `${Date.now() - tapped} ms`);
  await sleep(1000);
  relays[A].drop();
  call = await until(async () => ((c) => c?.phase === 'ended' && c)(await callById(id)), 12000);
  check('4 dead socket: after A reconnects the server ends the call as A’s hang-up', call?.endReason === 'hangup-caller', call ? call.endReason : `still ${(await callById(id))?.phase}`);
  check('4 dead socket: B is told the call ended', await hasText(b, 'Call ended.', 5000));
  await endLeftovers();

  // ---- 5. Hang-up while offline: B's socket is closed and its reconnects refused, B hangs up, then
  // the network comes back. The server must end the call as B's hang-up, not as a lost connection.
  id = await dial();
  await answer();
  await connected(id);
  relays[B].refuse = true;
  relays[B].drop();
  await until(async () => (await conn(b)) === 'offline', 5000);
  await click(b, 'button[aria-label="End call"]');
  check('5 offline: B ends the call at once', await leftCall(b, 1500));
  relays[B].refuse = false;
  call = await until(async () => ((c) => c?.phase === 'ended' && c)(await callById(id)), 15000);
  check('5 offline: after B reconnects the server ends the call as B’s hang-up', call?.endReason === 'hangup-callee', call ? call.endReason : `still ${(await callById(id))?.phase}`);
  await endLeftovers();

  // ---- 6. Hang-up while dialing on a slow network: A hangs up before the server's answer to its
  // call.start arrives. A ends at once; the call must not go on ringing at B.
  await until(async () => !(await activeCall()), 20000);
  await sleep(300);
  relays[A].lag = 2000;
  await click(a, `button[aria-label="Video call ${B}"]`);
  await sleep(300);
  await click(a, 'button[aria-label="End call"]');
  check('6 slow network: A ends the call at once while dialing', await leftCall(a, 1500));
  relays[A].lag = 0;
  const rung = await until(activeCall, 5000);
  call = rung && (await until(async () => ((c) => c?.phase === 'ended' && c)(await callById(rung.id)), 8000));
  check('6 slow network: the server cancels the call A hung up on', call?.endReason === 'cancelled', call ? call.endReason : rung ? `still ${(await callById(rung.id))?.phase}` : 'never started');
  check('6 slow network: B stops ringing', await until(async () => !(await b.$('button[aria-label="Answer with video"]')), 5000));
  await endLeftovers();
} catch (err) {
  check('unexpected error', false, err.stack ?? err.message);
  for (const [n, p] of Object.entries(pages)) await p.screenshot({ path: join(ROOT, 'test-results', `reconnect-fail-${n.replace(' ', '-')}.png`) }).catch(() => {});
} finally {
  await browser.close();
  for (const r of Object.values(relays)) r.close();
  server.kill('SIGTERM');
  await sleep(400);
}
const failed = results.filter((r) => !r.ok);
writeFileSync(join(ROOT, 'test-results', 'e2e-reconnect.json'), JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
log(`${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
