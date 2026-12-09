// Push wake-up (protocol 2, docs/protocol.md section 10) against a local fake APNs server. The APNs key
// is generated here for this test instance only; no real key is ever configured in tests (docs/keys.md).
import { EventEmitter } from 'node:events';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { ServerMessage } from '../../shared/protocol.ts';
import { apnsFromConfig } from '../src/apns.ts';
import { createApp } from '../src/app.ts';
import { Auth } from '../src/auth.ts';
import { config } from '../src/config.ts';
import { NativeAudio } from '../src/native.ts';
import { Power } from '../src/power.ts';
import * as S from '../src/schemas.ts';
import { serverMessageSchema } from './server-messages.ts';

const SAMPLES = join(import.meta.dirname, '..', '..', 'shared', 'samples');
const TOPIC = 'com.example.homecall.voip';
const token = (n: number) => n.toString(16).padStart(2, '0').repeat(32);

class FakeRinger extends EventEmitter {
  available = true;
  status = { state: 'idle' as const };
  async start() {
    return this.status;
  }
  async stopRing() {}
  async holdForCall() {}
  async releaseAudible() {}
  userChanged() {}
  async shutdown() {}
}

interface Received {
  path: string;
  headers: http2.IncomingHttpHeaders;
  body: Record<string, unknown>;
  session: http2.Http2Session;
}

// ---- fake APNs: plain HTTP/2 on loopback; answers 200 unless told otherwise for a token
const received: Received[] = [];
const answers = new Map<string, { status: number; reason: string }>();
/** Tokens whose next request gets its connection reset instead of an answer (a pooled connection that died). */
const resets = new Set<string>();
const fake = http2.createServer();
fake.on('stream', (stream: http2.ServerHttp2Stream, headers) => {
  let data = '';
  stream.setEncoding('utf8');
  stream.on('data', (c: string) => (data += c));
  stream.on('end', () => {
    const path = String(headers[':path']);
    received.push({ path, headers, body: JSON.parse(data), session: stream.session! });
    const t = path.split('/').pop() ?? '';
    if (resets.delete(t)) return (stream.session!.socket as Socket).resetAndDestroy();
    const a = answers.get(t);
    if (a) {
      stream.respond({ ':status': a.status, 'content-type': 'application/json', 'apns-id': 'fake-apns-id' });
      stream.end(JSON.stringify({ reason: a.reason }));
    } else {
      stream.respond({ ':status': 200, 'apns-id': 'fake-apns-id' });
      stream.end();
    }
  });
});

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
let base = '';
let wsBase = '';
let auth: Auth;
let app: ReturnType<typeof createApp>;
let dataDir = '';
const offProtocol: unknown[] = [];

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  dataDir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'homecall-push-'));
  const keyFile = join(dataDir, 'AuthKey_TESTKEY123.p8');
  writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const apns = apnsFromConfig({
    keyFile,
    keyId: 'TESTKEY123',
    teamId: 'TEAM123456',
    environment: 'sandbox',
    topic: TOPIC,
    url: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`,
  });
  auth = new Auth(dataDir);
  const native = new NativeAudio('/nonexistent/helper');
  app = createApp({
    config: { ...config, dataDir, webDist: join(dataDir, 'dist'), ringGraceSec: 1, pushWaitSec: 1, openReceiverOnStartSec: 0 },
    auth,
    native,
    ringer: new FakeRinger() as never,
    power: new Power('/nonexistent/helper', 'test'),
    turn: null,
    turnHost: null,
    iceBlockCidrs: [],
    openUrl: () => {},
    apns,
  });
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()));
  const { port } = app.server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}`;
});

afterAll(async () => {
  await app.shutdown();
  fake.close();
  expect(offProtocol).toEqual([]);
});

beforeEach(() => {
  received.length = 0;
  answers.clear();
  resets.clear();
});

async function req(path: string, opts: { method?: string; body?: unknown; token?: string } = {}) {
  const res = await fetch(base + path, {
    method: opts.method ?? (opts.body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function pair(name: string, role: 'caller' | 'home' = 'caller') {
  const { code } = auth.createPairingCode(role);
  const r = await req('/api/pair', { body: { code, name, platform: role === 'home' ? undefined : 'ios' } });
  expect(r.status).toBe(200);
  return { token: r.body.token as string, id: r.body.device.id as string };
}

function connect(deviceToken: string, presence?: Record<string, unknown>, hello: Record<string, unknown> = { protocol: 2, client: { platform: 'ios', appVersion: '1.1.0' } }) {
  const ws = new WebSocket(`${wsBase}/ws`);
  const inbox: ServerMessage[] = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString()) as ServerMessage;
    if (!serverMessageSchema.safeParse(m).success) offProtocol.push(m);
    inbox.push(m);
  });
  const send = (m: unknown) => ws.send(JSON.stringify(m));
  const opened = new Promise<void>((r) =>
    ws.on('open', () => {
      send({ t: 'hello', token: deviceToken, ...hello });
      if (presence) send({ t: 'presence', ...presence });
      r();
    }),
  );
  /** The newest view (welcome or state) once it satisfies `pred`. */
  const view = (pred: (v: Extract<ServerMessage, { t: 'state' | 'welcome' }>) => boolean, ms = 3000) =>
    until(() => {
      const v = inbox.findLast((m) => m.t === 'state' || m.t === 'welcome') as Extract<ServerMessage, { t: 'state' | 'welcome' }> | undefined;
      return v && pred(v) ? v : null;
    }, ms);
  return { ws, inbox, send, opened, view, close: () => ws.close() };
}

async function until<T>(f: () => T | null | undefined | false, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const entry = (v: { directory: { id: string; status: string; detailKey: string }[] }, id: string) => v.directory.find((e) => e.id === id);

describe('push tokens', () => {
  it('PUT /api/push stores the token (lower case) with its environment; listings never show it; DELETE removes it', async () => {
    const phone = await pair('Token iPhone');
    const t = token(0xab).toUpperCase();
    expect((await req('/api/push', { method: 'PUT', token: phone.token, body: { token: 'zz', environment: 'sandbox' } })).status).toBe(400);
    expect((await req('/api/push', { method: 'PUT', token: phone.token, body: { token: t, environment: 'staging' } })).status).toBe(400);
    expect((await req('/api/push', { method: 'PUT', body: { token: t, environment: 'sandbox' } })).status).toBe(401);
    // This instance's key is for sandbox: a production token is stored but gets no pushes.
    expect((await req('/api/push', { method: 'PUT', token: phone.token, body: { token: t, environment: 'production' } })).body).toEqual({ ok: true, active: false });
    expect((await req('/api/push', { method: 'PUT', token: phone.token, body: { token: t, environment: 'sandbox' } })).body).toEqual({ ok: true, active: true });
    // The shared samples (also checked by the native app's tests) are what the server takes and gives.
    const sample = (f: string) => JSON.parse(readFileSync(join(SAMPLES, 'http', f), 'utf8'));
    expect(S.pushBody.parse(sample('push.request.json'))).toEqual(sample('push.request.json'));
    expect((await req('/api/push', { method: 'PUT', token: phone.token, body: { token: t, environment: 'sandbox' } })).body).toEqual(sample('push.response.json'));
    expect(auth.pushTarget(phone.id)).toEqual({ token: t.toLowerCase(), environment: 'sandbox' });
    expect(auth.list().find((d) => d.id === phone.id)?.push).toMatchObject({ environment: 'sandbox' });
    expect(JSON.stringify(auth.list())).not.toContain(t.toLowerCase());
    expect(JSON.stringify((await req('/api/devices', { token: phone.token })).body)).not.toContain(t.toLowerCase());
    expect((await req('/api/push', { method: 'DELETE', token: phone.token })).body).toEqual({ ok: true });
    expect(auth.pushTarget(phone.id)).toBeNull();
  });

  it('a token registered by a new pairing is removed from the old one; the receiver cannot register; revoking deletes the token', async () => {
    const old = await pair('Old pairing');
    const fresh = await pair('New pairing');
    const t = token(0xcd);
    await req('/api/push', { method: 'PUT', token: old.token, body: { token: t, environment: 'sandbox' } });
    await req('/api/push', { method: 'PUT', token: fresh.token, body: { token: t, environment: 'sandbox' } });
    expect(auth.pushTarget(old.id)).toBeNull();
    expect(auth.pushTarget(fresh.id)?.token).toBe(t);
    const home = await pair('Receiver', 'home');
    expect((await req('/api/push', { method: 'PUT', token: home.token, body: { token: token(0xce), environment: 'sandbox' } })).status).toBe(400);
    expect((await req(`/api/devices/${fresh.id}`, { method: 'DELETE', token: old.token })).status).toBe(200);
    expect(readFileSync(join(dataDir, 'devices.json'), 'utf8')).not.toContain(t);
  });
});

describe('directory', () => {
  it('a device with a push token is "push", not offline: without a connection, and with its app in the background', async () => {
    const caller = await pair('Dir caller');
    const phone = await pair('Dir iPhone');
    const other = await pair('Dir production iPhone');
    const c = connect(caller.token);
    await c.opened;
    await c.view((v) => entry(v, phone.id)?.status === 'offline');
    await req('/api/push', { method: 'PUT', token: phone.token, body: { token: token(0x11), environment: 'sandbox' } });
    await req('/api/push', { method: 'PUT', token: other.token, body: { token: token(0x12), environment: 'production' } });
    let v = await c.view((x) => entry(x, phone.id)?.status === 'push');
    expect(entry(v, phone.id)?.detailKey).toBe('dir.push');
    expect(entry(v, other.id)?.status).toBe('offline'); // no key for production tokens here

    const p = connect(phone.token, { visible: true, canRing: true, ringsInBackground: true });
    await p.opened;
    await c.view((x) => entry(x, phone.id)?.status === 'ready');
    p.send({ t: 'presence', visible: false, canRing: false, ringsInBackground: true });
    v = await c.view((x) => entry(x, phone.id)?.status === 'push');
    p.close();
    c.close();
  });
});

describe('calls to a device that rings through push', () => {
  it('one push per call, with the minimum payload and APNs headers; the device connects, answers, and a hang-up sends no second push', async () => {
    const caller = await pair('Kitchen iPad');
    const phone = await pair('Grandma’s iPhone');
    const t = token(0x21);
    await req('/api/push', { method: 'PUT', token: phone.token, body: { token: t, environment: 'sandbox' } });
    const c = connect(caller.token);
    await c.opened;
    await c.view((v) => entry(v, phone.id)?.status === 'push');
    const logs = vi.spyOn(console, 'log');

    c.send({ t: 'call.start', mode: 'video', target: phone.id });
    const ringing = await c.view((v) => v.call?.phase === 'ringing');
    const call = ringing.call!;
    await until(() => received.length === 1);
    const push = received[0];
    expect(push.path).toBe(`/3/device/${t}`);
    expect(push.headers).toMatchObject({ ':method': 'POST', 'apns-push-type': 'voip', 'apns-topic': TOPIC, 'apns-expiration': '0', 'apns-priority': '10' });
    expect(push.body).toEqual({ callId: call.id, callerId: caller.id, mode: 'video', ringUntil: call.createdAt + 45_000 });
    expect(Object.keys(push.body).sort()).toEqual(Object.keys(JSON.parse(readFileSync(join(SAMPLES, 'push', 'call.json'), 'utf8'))).sort());
    expect(JSON.stringify(push.body)).not.toContain('Kitchen'); // no names through Apple

    // Provider token: ES256, signed with the configured key, key id and team id.
    const [h, claims, sig] = String(push.headers.authorization).replace(/^bearer /, '').split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'TESTKEY123' });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({ iss: 'TEAM123456' });
    expect(verify('sha256', Buffer.from(`${h}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'))).toBe(true);

    // Woken, the app connects within the wait (1 s here) and answers.
    const p = connect(phone.token, { visible: false, canRing: false, ringsInBackground: true });
    await p.opened;
    const seen = await p.view((v) => v.call?.id === call.id && v.call.phase === 'ringing');
    expect(seen.side).toBe('callee');
    await sleep(1300); // past the wait: it was cleared by the hello
    expect(app.calls.get(call.id)?.phase).toBe('ringing');
    p.send({ t: 'call.answer', callId: call.id });
    await c.view((v) => v.call?.phase === 'connecting');
    c.send({ t: 'call.end', callId: call.id });
    await p.view((v) => v.call?.phase === 'ended');
    await sleep(200);
    expect(received).toHaveLength(1);

    const lines = logs.mock.calls.map((a) => String(a[0])).filter((l) => l.startsWith('[push]'));
    logs.mockRestore();
    expect(lines).toEqual([`[push] ${call.id} Kitchen iPad → Grandma’s iPhone (sandbox): 200 apns-id fake-apns-id`]);
    p.close();
    c.close();
  });

  it('a device that does not connect within the wait ends the call as unavailable, without waiting for the ring timeout', async () => {
    const caller = await pair('Wait caller');
    const phone = await pair('Wait iPhone');
    await req('/api/push', { method: 'PUT', token: phone.token, body: { token: token(0x31), environment: 'sandbox' } });
    const c = connect(caller.token);
    await c.opened;
    await c.view((v) => entry(v, phone.id)?.status === 'push');
    c.send({ t: 'call.start', mode: 'audio', target: phone.id });
    const started = Date.now();
    const ended = await c.view((v) => v.call?.phase === 'failed', 4000);
    expect(ended.call?.endReason).toBe('unavailable');
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(received).toHaveLength(1);
    c.close();
  });

  it('the caller cancelling while the push is out sends nothing more to APNs', async () => {
    const caller = await pair('Cancel caller');
    const phone = await pair('Cancel iPhone');
    await req('/api/push', { method: 'PUT', token: phone.token, body: { token: token(0x41), environment: 'sandbox' } });
    const c = connect(caller.token);
    await c.opened;
    await c.view((v) => entry(v, phone.id)?.status === 'push');
    c.send({ t: 'call.start', mode: 'video', target: phone.id });
    const { call } = await c.view((v) => v.call?.phase === 'ringing');
    await until(() => received.length === 1);
    c.send({ t: 'call.end', callId: call!.id });
    expect((await c.view((v) => v.call?.phase === 'ended')).call?.endReason).toBe('cancelled');
    await sleep(1300);
    expect(received).toHaveLength(1);
    c.close();
  });

  it('APNs 410 or BadDeviceToken: the token is removed and, with no connection, the call ends at once', async () => {
    const caller = await pair('Gone caller');
    const c = connect(caller.token);
    await c.opened;
    for (const [n, answer] of [
      [0x51, { status: 410, reason: 'Unregistered' }],
      [0x52, { status: 400, reason: 'BadDeviceToken' }],
    ] as const) {
      const phone = await pair(`Gone iPhone ${n}`);
      await req('/api/push', { method: 'PUT', token: phone.token, body: { token: token(n), environment: 'sandbox' } });
      answers.set(token(n), answer);
      await c.view((v) => entry(v, phone.id)?.status === 'push');
      const logs = vi.spyOn(console, 'log');
      c.send({ t: 'call.start', mode: 'video', target: phone.id });
      const started = Date.now();
      const ended = await c.view((v) => v.call?.phase === 'failed' && v.call.calleeId === phone.id);
      expect(Date.now() - started).toBeLessThan(800);
      expect(ended.call?.endReason).toBe('unavailable');
      // Clients take up a call only once they have seen it open: it must not first appear already over.
      const phases = c.inbox.flatMap((m) => (m.t === 'state' && m.call?.id === ended.call!.id ? [m.call.phase] : []));
      expect(phases[0]).toBe('ringing');
      expect(auth.pushTarget(phone.id)).toBeNull();
      await c.view((v) => entry(v, phone.id)?.status === 'offline');
      const line = logs.mock.calls.map((a) => String(a[0])).find((l) => l.startsWith('[push]'));
      logs.mockRestore();
      expect(line).toContain(`${answer.status} ${answer.reason} (token removed)`);
      expect(line).not.toContain(token(n));
      expect(received.filter((r) => r.path.endsWith(token(n)))).toHaveLength(1); // an answer from APNs is not retried
      await sleep(100);
    }
    c.close();
  });

  it('a device with a live connection is still pushed; its answer to the ping counts as showing up, so the call keeps ringing', async () => {
    const caller = await pair('Live caller');
    const phone = await pair('Live iPhone');
    await req('/api/push', { method: 'PUT', token: phone.token, body: { token: token(0x61), environment: 'sandbox' } });
    const p = connect(phone.token, { visible: true, canRing: true, ringsInBackground: true });
    await p.opened;
    const c = connect(caller.token);
    await c.opened;
    await c.view((v) => entry(v, phone.id)?.status === 'ready');
    c.send({ t: 'call.start', mode: 'video', target: phone.id });
    const { call } = await p.view((v) => v.call?.phase === 'ringing');
    await until(() => received.length === 1);
    await sleep(1500);
    expect(app.calls.get(call!.id)?.phase).toBe('ringing');
    p.send({ t: 'call.decline', callId: call!.id });
    expect((await c.view((v) => v.call?.phase === 'ended')).call?.endReason).toBe('declined');
    expect(received).toHaveLength(1);
    p.close();
    c.close();
  });

  it('the pooled APNs connection reset before an answer (staging: "no answer read ECONNRESET"): the push goes again on a new connection and the call keeps ringing', async () => {
    const caller = await pair('Reset caller');
    const phone = await pair('Reset iPhone');
    const t = token(0x81);
    await req('/api/push', { method: 'PUT', token: phone.token, body: { token: t, environment: 'sandbox' } });
    const c = connect(caller.token);
    await c.opened;
    await c.view((v) => entry(v, phone.id)?.status === 'push');
    resets.add(t);
    const logs = vi.spyOn(console, 'log');
    c.send({ t: 'call.start', mode: 'audio', target: phone.id });
    const { call } = await c.view((v) => v.call?.phase === 'ringing');
    const line = await until(() => logs.mock.calls.map((a) => String(a[0])).find((l) => l.startsWith('[push]')));
    logs.mockRestore();
    expect(line).toBe(`[push] ${call!.id} Reset caller → Reset iPhone (sandbox): 200 apns-id fake-apns-id`);
    expect(app.calls.get(call!.id)?.phase).toBe('ringing'); // not ended at once as unavailable
    expect(received).toHaveLength(2);
    expect(received[1].session).not.toBe(received[0].session);
    c.send({ t: 'call.end', callId: call!.id });
    await c.view((v) => v.call?.phase === 'ended');
    c.close();
  });

  it('APNs not answering at all (connection refused) with no connection: the call ends as unavailable', async () => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'homecall-push-down-'));
    const keyFile = join(dir, 'AuthKey_TESTKEY123.p8');
    writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const closed = http2.createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', () => r()));
    const deadUrl = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise<void>((r) => closed.close(() => r()));
    const a2 = new Auth(dir);
    const app2 = createApp({
      config: { ...config, dataDir: dir, webDist: join(dir, 'dist'), pushWaitSec: 5, openReceiverOnStartSec: 0 },
      auth: a2,
      native: new NativeAudio('/nonexistent/helper'),
      ringer: new FakeRinger() as never,
      power: new Power('/nonexistent/helper', 'test'),
      turn: null,
      turnHost: null,
      iceBlockCidrs: [],
      openUrl: () => {},
      apns: apnsFromConfig({ keyFile, keyId: 'TESTKEY123', teamId: 'TEAM123456', environment: 'sandbox', topic: TOPIC, url: deadUrl }),
    });
    await new Promise<void>((r) => app2.server.listen(0, '127.0.0.1', () => r()));
    const caller = a2.pair(a2.createPairingCode('caller').code, 'Down caller', null);
    const phone = a2.pair(a2.createPairingCode('caller').code, 'Down iPhone', null, 'ios');
    if ('error' in caller || 'error' in phone) throw new Error('pairing failed');
    a2.setPush(phone.device.id, token(0x71), 'sandbox');
    const ws = new WebSocket(`ws://127.0.0.1:${(app2.server.address() as AddressInfo).port}/ws`);
    const inbox: ServerMessage[] = [];
    ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
    await new Promise<void>((r) => ws.on('open', () => r()));
    ws.send(JSON.stringify({ t: 'hello', token: caller.token, protocol: 2 }));
    await until(() => inbox.some((m) => m.t === 'welcome'));
    const logs = vi.spyOn(console, 'log');
    ws.send(JSON.stringify({ t: 'call.start', mode: 'audio', target: phone.device.id }));
    const started = Date.now();
    await until(() => inbox.some((m) => m.t === 'state' && m.call?.phase === 'failed' && m.call.endReason === 'unavailable'), 4000);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(logs.mock.calls.map((a) => String(a[0])).find((l) => l.startsWith('[push]'))).toMatch(/\(sandbox\): no answer /);
    logs.mockRestore();
    expect(a2.pushTarget(phone.device.id)).not.toBeNull(); // a network error does not mean the token is gone
    ws.close();
    await app2.shutdown();
  });
});

describe('protocol 1 clients (TestFlight 1.0.0, web pages up to 0.7.x) with this protocol 3 server', () => {
  it('pair, get welcome (no 4426), see the directory, and call each other in the foreground; a "push" device is callable', async () => {
    const phone = await pair('P1 iPhone'); // platform ios, as the 1.0.0 app pairs
    const { code } = auth.createPairingCode('caller');
    const webPair = await req('/api/pair', { body: { code, name: 'P1 web page', platform: 'web' } });
    const web = { token: webPair.body.token as string, id: webPair.body.device.id as string };
    const sleeper = await pair('P1 sleeping iPad');
    await req('/api/push', { method: 'PUT', token: sleeper.token, body: { token: token(0x81), environment: 'sandbox' } });

    // The 1.0.0 app's hello and native presence; the web page's hello and browser presence.
    const n = connect(phone.token, { visible: true, canRing: true, ringsInBackground: false }, { resumeCallId: null, protocol: 1, client: { platform: 'ios', appVersion: '1.0.0' } });
    const w = connect(web.token, { visible: true, audioUnlocked: true, ios: false }, { resumeCallId: null, protocol: 1, client: { platform: 'web' } });
    await Promise.all([n.opened, w.opened]);
    for (const c of [n, w]) expect((await until(() => c.inbox.find((m) => m.t === 'welcome')) as { protocol: number }).protocol).toBe(3); // the server's own version
    await n.view((v) => entry(v, web.id)?.status === 'ready' && entry(v, sleeper.id)?.status === 'push');
    await w.view((v) => entry(v, phone.id)?.status === 'ready');
    const until1 = (c: ReturnType<typeof connect>, t: string) => until(() => c.inbox.find((m) => m.t === t));

    // app → web, video: ring, answer, accepted, offer/answer relayed, connected, hang-up.
    n.send({ t: 'call.start', mode: 'video', target: web.id });
    const { call } = await w.view((v) => v.call?.phase === 'ringing' && v.side === 'callee');
    w.send({ t: 'call.answer', callId: call!.id });
    await until1(n, 'call.accepted');
    n.send({ t: 'rtc.offer', callId: call!.id, sdp: 'v=0 offer' });
    await until1(w, 'rtc.offer');
    w.send({ t: 'rtc.answer', callId: call!.id, sdp: 'v=0 answer' });
    await until1(n, 'rtc.answer');
    for (const c of [n, w]) c.send({ t: 'rtc.state', callId: call!.id, state: 'connected' });
    await n.view((v) => v.call?.phase === 'connected');
    n.send({ t: 'call.end', callId: call!.id });
    expect((await w.view((v) => v.call?.id === call!.id && v.call.phase === 'ended')).call?.endReason).toBe('hangup-caller');

    // web → app, audio: the app answers.
    await sleep(50);
    w.send({ t: 'call.start', mode: 'audio', target: phone.id });
    const back = (await n.view((v) => v.call?.phase === 'ringing' && v.side === 'callee')).call!;
    n.send({ t: 'call.answer', callId: back.id });
    await w.view((v) => v.call?.id === back.id && v.call.phase === 'connecting');
    w.send({ t: 'call.end', callId: back.id });
    await n.view((v) => v.call?.id === back.id && v.call.phase === 'ended');

    // A protocol 1 client calls a device that rings through push: accepted, pushed, ringing.
    await sleep(50);
    const before = received.length;
    n.send({ t: 'call.start', mode: 'audio', target: sleeper.id });
    const pushed = (await n.view((v) => v.call?.calleeId === sleeper.id && v.call.phase === 'ringing')).call!;
    await until(() => received.length === before + 1);
    n.send({ t: 'call.end', callId: pushed.id });
    await n.view((v) => v.call?.id === pushed.id && v.call.phase === 'ended');
    expect(n.inbox.filter((m) => m.t === 'error')).toEqual([]);
    expect(w.inbox.filter((m) => m.t === 'error')).toEqual([]);
    n.close();
    w.close();
  });
});

describe('configuration', () => {
  it('no key file: no APNs; an incomplete configuration is refused', () => {
    expect(apnsFromConfig({ keyFile: '', keyId: '', teamId: '', environment: '', topic: TOPIC, url: '' })).toBeNull();
    expect(() => apnsFromConfig({ keyFile: '/x.p8', keyId: '', teamId: 'T', environment: 'sandbox', topic: TOPIC, url: '' })).toThrow(/KEY_ID/);
    expect(() => apnsFromConfig({ keyFile: '/x.p8', keyId: 'K', teamId: 'T', environment: 'dev', topic: TOPIC, url: '' })).toThrow(/sandbox or production/);
  });
});
