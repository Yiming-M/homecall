// Push mode `relay` (server/src/push.ts): the server pushes through HomeCall's push relay with the handle the app got
// from it, never a token. The real relay code (relay/src) runs on a local HTTP server, with APNs mocked behind it.
import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { ServerMessage } from '../../shared/protocol.ts';
import { Apns as RelayApns } from '../../relay/src/apns.ts';
import { handleKeys, toB64url } from '../../relay/src/handle.ts';
import { createRelay } from '../../relay/src/relay.ts';
import { MemoryState } from '../../relay/src/state.ts';
import { createApp } from '../src/app.ts';
import { Auth } from '../src/auth.ts';
import { config } from '../src/config.ts';
import { NativeAudio } from '../src/native.ts';
import { Power } from '../src/power.ts';
import { DirectPush, pushFromConfig, RelayPush } from '../src/push.ts';
import { serverMessageSchema } from './server-messages.ts';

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

// ---- APNs behind the relay: records what it is sent; answers 200 unless told otherwise for a token
const apnsSent: { url: string; body: unknown; headers: Record<string, string> }[] = [];
const apnsAnswers = new Map<string, { status: number; reason: string }>();
const fakeFetch = (async (url: string, init: RequestInit) => {
  apnsSent.push({ url, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
  const a = apnsAnswers.get(url.split('/').pop()!);
  return a ? new Response(JSON.stringify({ reason: a.reason }), { status: a.status }) : new Response(null, { status: 200, headers: { 'apns-id': 'relayed-id' } });
}) as typeof fetch;

// ---- the relay on a local HTTP server
let relayServer: Server;
let relayUrl = '';

async function toRequest(req: IncomingMessage, base: string): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks);
  return new Request(base + req.url, { method: req.method, headers: req.headers as Record<string, string>, body: body.length ? body : undefined });
}

let base = '';
let wsBase = '';
let auth: Auth;
let app: ReturnType<typeof createApp>;
let dataDir = '';
const offProtocol: unknown[] = [];

beforeAll(async () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const relay = createRelay({
    keys: await handleKeys(toB64url(crypto.getRandomValues(new Uint8Array(32)))),
    apns: new RelayApns({ key: { keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), keyId: 'K' }, teamId: 'T', fetch: fakeFetch }),
    state: new MemoryState(),
    topics: [TOPIC],
    log: () => {},
  });
  relayServer = createServer(async (req, res) => {
    const r = await relay(await toRequest(req, relayUrl), req.socket.remoteAddress ?? '');
    res.writeHead(r.status, { 'content-type': 'application/json' }).end(await r.text());
  });
  await new Promise<void>((r) => relayServer.listen(0, '127.0.0.1', () => r()));
  relayUrl = `http://127.0.0.1:${(relayServer.address() as AddressInfo).port}`;

  dataDir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'homecall-relay-'));
  auth = new Auth(dataDir);
  app = createApp({
    config: { ...config, dataDir, webDist: join(dataDir, 'dist'), ringGraceSec: 1, pushWaitSec: 1, openReceiverOnStartSec: 0 },
    auth,
    native: new NativeAudio('/nonexistent/helper'),
    ringer: new FakeRinger() as never,
    power: new Power('/nonexistent/helper', 'test'),
    turn: null,
    turnHost: null,
    iceBlockCidrs: [],
    openUrl: () => {},
    push: pushFromConfig({ apns: config.apns, push: { mode: 'relay', relayUrl } }),
  });
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()));
  const { port } = app.server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}`;
});

afterAll(async () => {
  await app.shutdown();
  relayServer.close();
  expect(offProtocol).toEqual([]);
});

beforeEach(() => {
  apnsSent.length = 0;
  apnsAnswers.clear();
});

async function req(url: string, opts: { method?: string; body?: unknown; token?: string } = {}) {
  const res = await fetch(url.startsWith('http') ? url : base + url, {
    method: opts.method ?? (opts.body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function pair(name: string) {
  const { code } = auth.createPairingCode('caller');
  const r = await req('/api/pair', { body: { code, name, platform: 'ios' } });
  expect(r.status).toBe(200);
  return { token: r.body.token as string, id: r.body.device.id as string };
}

/** What the app does in relay mode: its token goes to the relay, the handle to the server. */
async function registerViaRelay(deviceToken: string, apnsToken: string) {
  const r = await req(`${relayUrl}/v1/register`, { body: { token: apnsToken, environment: 'sandbox' } });
  expect(r.status).toBe(200);
  const handle = r.body.handle as string;
  expect((await req('/api/push', { method: 'PUT', token: deviceToken, body: { handle, environment: 'sandbox' } })).body).toEqual({ ok: true, active: true });
  return handle;
}

function connect(deviceToken: string) {
  const ws = new WebSocket(`${wsBase}/ws`);
  const inbox: ServerMessage[] = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString()) as ServerMessage;
    if (!serverMessageSchema.safeParse(m).success) offProtocol.push(m);
    inbox.push(m);
  });
  const send = (m: unknown) => ws.send(JSON.stringify(m));
  const opened = new Promise<void>((r) => ws.on('open', () => (send({ t: 'hello', token: deviceToken, protocol: 3, client: { platform: 'ios', appVersion: '1.4.0' } }), r())));
  return { ws, inbox, send, opened, close: () => ws.close() };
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

describe('relay mode', () => {
  it('welcome tells the app the mode and the relay', async () => {
    const phone = await pair('Welcome iPhone');
    const p = connect(phone.token);
    await p.opened;
    const w = await until(() => p.inbox.find((m) => m.t === 'welcome'));
    expect(w).toMatchObject({ t: 'welcome', push: { mode: 'relay', relay: relayUrl } });
    p.close();
  });

  it('a raw token (an app that does not know relay mode) is stored but not pushed to; a handle is', async () => {
    const phone = await pair('Old app iPhone');
    expect((await req('/api/push', { method: 'PUT', token: phone.token, body: { token: token(0x21), environment: 'sandbox' } })).body).toEqual({ ok: true, active: false });
    expect((await req('/api/push', { method: 'PUT', token: phone.token, body: { handle: 'not-a-handle', environment: 'sandbox' } })).status).toBe(400);
    const handle = await registerViaRelay(phone.token, token(0x22));
    expect(auth.pushTarget(phone.id)).toEqual({ handle, environment: 'sandbox' });
    expect(readFileSync(join(dataDir, 'devices.json'), 'utf8')).not.toContain(token(0x22));
  });

  it('a call pushes through the relay: the server sends the handle and the call, APNs gets the token and the same call', async () => {
    const caller = await pair('Relay caller');
    const phone = await pair('Relay iPhone');
    const handle = await registerViaRelay(phone.token, token(0x23));
    const c = connect(caller.token);
    await c.opened;
    await until(() => c.inbox.find((m) => m.t === 'welcome'));
    const logs = vi.spyOn(console, 'log');
    c.send({ t: 'call.start', mode: 'audio', target: phone.id });
    await until(() => apnsSent.length === 1);
    const pushed = apnsSent[0]!;
    expect(pushed.url).toBe(`https://api.sandbox.push.apple.com/3/device/${token(0x23)}`);
    expect(pushed.headers).toMatchObject({ 'apns-topic': TOPIC, 'apns-push-type': 'voip' });
    const body = pushed.body as { callId: string; callerId: string; mode: string; ringUntil: number };
    expect(Object.keys(body).sort()).toEqual(['callId', 'callerId', 'mode', 'ringUntil']);
    expect(body).toMatchObject({ callerId: caller.id, mode: 'audio' });
    const line = await until(() => logs.mock.calls.map((a) => String(a[0])).find((l) => l.startsWith('[push]')));
    expect(line).toMatch(/\(sandbox, relay\): 200 apns-id relayed-id$/);
    expect(line).not.toContain(handle);
    logs.mockRestore();
    // The phone shows up and answers: no second push.
    const p = connect(phone.token);
    await p.opened;
    await until(() => p.inbox.find((m) => m.t === 'welcome' && m.call?.id === body.callId));
    p.send({ t: 'call.answer', callId: body.callId });
    await until(() => c.inbox.find((m) => m.t === 'call.accepted'));
    c.send({ t: 'call.end', callId: body.callId });
    await until(() => p.inbox.find((m) => m.t === 'state' && m.call?.phase === 'ended'));
    expect(apnsSent).toHaveLength(1);
    p.close();
    c.close();
  });

  it('APNs unregistered: the relay answers 410, the server forgets the handle and the call ends at once', async () => {
    const caller = await pair('Gone caller');
    const phone = await pair('Gone iPhone');
    await registerViaRelay(phone.token, token(0x24));
    apnsAnswers.set(token(0x24), { status: 410, reason: 'Unregistered' });
    const c = connect(caller.token);
    await c.opened;
    await until(() => c.inbox.find((m) => m.t === 'welcome'));
    c.send({ t: 'call.start', mode: 'video', target: phone.id });
    await until(() => c.inbox.find((m) => m.t === 'state' && m.call?.phase === 'failed' && m.call.endReason === 'unavailable'));
    expect(auth.pushTarget(phone.id)).toBeNull();
    const v = await until(() => c.inbox.findLast((m) => m.t === 'state' && m.directory.find((e) => e.id === phone.id)?.status === 'offline'));
    expect(v).toBeTruthy();
    c.close();
  });

  it('the relay unreachable: the handle is kept and the call ends as unavailable', async () => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'homecall-relay-down-'));
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', () => r()));
    const deadUrl = `http://127.0.0.1:${(dead.address() as AddressInfo).port}`;
    await new Promise<void>((r) => dead.close(() => r()));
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
      push: new RelayPush(deadUrl),
    });
    await new Promise<void>((r) => app2.server.listen(0, '127.0.0.1', () => r()));
    const caller = a2.pair(a2.createPairingCode('caller').code, 'Down caller', null);
    const phone = a2.pair(a2.createPairingCode('caller').code, 'Down iPhone', null, 'ios');
    if ('error' in caller || 'error' in phone) throw new Error('pairing failed');
    a2.setPush(phone.device.id, { handle: `v1.${'A'.repeat(80)}` }, 'sandbox');
    const ws = new WebSocket(`ws://127.0.0.1:${(app2.server.address() as AddressInfo).port}/ws`);
    const inbox: ServerMessage[] = [];
    ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
    await new Promise<void>((r) => ws.on('open', () => r()));
    ws.send(JSON.stringify({ t: 'hello', token: caller.token, protocol: 3 }));
    await until(() => inbox.some((m) => m.t === 'welcome'));
    ws.send(JSON.stringify({ t: 'call.start', mode: 'audio', target: phone.device.id }));
    await until(() => inbox.some((m) => m.t === 'state' && m.call?.phase === 'failed' && m.call.endReason === 'unavailable'), 4000);
    expect(a2.pushTarget(phone.device.id)).not.toBeNull();
    ws.close();
    await app2.shutdown();
  });
});

describe('push configuration', () => {
  const apns = { keyFile: '', keyId: '', teamId: '', environment: '', topic: TOPIC, url: '' };
  it('relay mode needs a relay URL (https, or http on this Mac for tests); direct mode needs a key; other modes are refused', () => {
    expect(pushFromConfig({ apns, push: { mode: 'relay', relayUrl: '' } })).toBeNull();
    expect(pushFromConfig({ apns, push: { mode: 'relay', relayUrl: 'https://push.example.net/' } })).toMatchObject({ mode: 'relay', url: 'https://push.example.net', info: { mode: 'relay', relay: 'https://push.example.net' } });
    expect(() => pushFromConfig({ apns, push: { mode: 'relay', relayUrl: 'http://push.example.net' } })).toThrow(/https/);
    expect(pushFromConfig({ apns, push: { mode: 'direct', relayUrl: '' } })).toBeNull();
    expect(() => pushFromConfig({ apns, push: { mode: 'both', relayUrl: '' } })).toThrow(/direct or relay/);
  });

  it('direct mode takes only tokens; relay mode advertises its relay', () => {
    expect(new RelayPush('https://r').info).toEqual({ mode: 'relay', relay: 'https://r' });
    expect(DirectPush.prototype.accepts.call({ apns: { environment: 'sandbox' } }, { handle: 'v1.x', environment: 'sandbox' })).toBe(false);
  });

  it('defaults: relay mode unless an APNs key file is configured', async () => {
    const load = async (env: Record<string, string | undefined>) => {
      vi.resetModules();
      const saved = { ...process.env };
      Object.assign(process.env, { HOMECALL_ENV_FILE: '/nonexistent', ...env });
      for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
      try {
        return (await import('../src/config.ts')).config.push;
      } finally {
        process.env = saved;
      }
    };
    // The default relay URL is the one in shared/push-relay.json (empty until the relay was deployed).
    const { url } = JSON.parse(readFileSync(new URL('../../shared/push-relay.json', import.meta.url), 'utf8'));
    expect(await load({ HOMECALL_APNS_KEY_FILE: undefined, HOMECALL_PUSH_MODE: undefined })).toEqual({ mode: 'relay', relayUrl: url });
    expect((await load({ HOMECALL_APNS_KEY_FILE: '/keys/AuthKey.p8', HOMECALL_PUSH_MODE: undefined })).mode).toBe('direct');
    expect(await load({ HOMECALL_PUSH_MODE: 'relay', HOMECALL_PUSH_RELAY_URL: 'https://push.example.net' })).toEqual({ mode: 'relay', relayUrl: 'https://push.example.net' });
  });
});
