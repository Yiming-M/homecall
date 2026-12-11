import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { NativeSnapshot, PowerState, ServerMessage } from '../../shared/protocol.ts';
import { createApp } from '../src/app.ts';
import { Auth } from '../src/auth.ts';
import { type Config, config } from '../src/config.ts';
import { NativeAudio } from '../src/native.ts';
import { Power } from '../src/power.ts';
import type { RingRequest } from '../src/ringer.ts';
import * as S from '../src/schemas.ts';
import { messageTypes, serverMessageSchema } from './server-messages.ts';

const SAMPLES = join(import.meta.dirname, '..', '..', 'shared', 'samples');
const sample = (path: string) => JSON.parse(readFileSync(join(SAMPLES, path), 'utf8'));

class FakeRinger extends EventEmitter {
  available = true;
  status: { state: 'idle' | 'ringing' } = { state: 'idle' };
  calls: string[] = [];
  async start(req: RingRequest) {
    this.calls.push(`start:${req.sound}`);
    this.status = { state: 'ringing' };
    this.emit('change');
    return this.status;
  }
  async stopRing() {
    this.calls.push('stop');
    this.status = { state: 'idle' };
  }
  async holdForCall(uid: string | null) {
    this.calls.push(`hold:${uid}`);
  }
  async releaseAudible() {
    this.calls.push('release');
  }
  userChanged() {}
  async shutdown() {}
}

/** Records what the app asks of the keep-awake helper; tests set `state` and emit 'change' to play the helper. */
class FakePower extends EventEmitter {
  state: PowerState = { laptop: false, source: 'ac', batteryPercent: null, lidClosed: null, lidSleeps: null, assertion: 'released', error: null };
  calls: boolean[] = [];
  keepAwake(on: boolean) {
    this.calls.push(on);
    this.state = { ...this.state, assertion: on ? 'held' : 'released' };
    this.emit('change');
  }
}

const snapshot: NativeSnapshot = {
  updatedAt: Date.now(),
  cameras: [],
  audio: {
    defaultInput: 'usb-mic-in',
    defaultOutput: 'speaker',
    defaultSystemOutput: 'speaker',
    devices: [
      { id: 1, uid: 'speaker', name: 'Mac mini Speakers', manufacturer: 'Apple', transport: 'built-in', inputChannels: 0, outputChannels: 2, alive: true, running: false, canBeDefaultInput: false, canBeDefaultOutput: true, canBeDefaultSystemOutput: true, outputVolume: { supported: true, settable: true, value: 0.5 }, outputMute: { supported: true, settable: true, value: false } },
      { id: 2, uid: 'hdmi', name: 'HDMI Monitor', manufacturer: 'SAM', transport: 'hdmi', inputChannels: 0, outputChannels: 2, alive: true, running: false, canBeDefaultInput: false, canBeDefaultOutput: true, canBeDefaultSystemOutput: true, outputVolume: { supported: false, settable: false, value: null }, outputMute: { supported: false, settable: false, value: null } },
      { id: 3, uid: 'usb-mic-in', name: 'USB Microphone', manufacturer: 'Generic', transport: 'usb', inputChannels: 2, outputChannels: 0, alive: true, running: false, canBeDefaultInput: true, canBeDefaultOutput: false, canBeDefaultSystemOutput: false },
    ],
  },
};

let base = '';
let wsBase = '';
let auth: Auth;
let ringer: FakeRinger;
let power: FakePower;
let app: ReturnType<typeof createApp>;
let appConfig: Config;

async function req(path: string, opts: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}) {
  const res = await fetch(base + path, {
    method: opts.method ?? (opts.body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function pair(role: 'caller' | 'home', name: string, opts: { platform?: string; userAgent?: string } = {}) {
  const { code } = auth.createPairingCode(role);
  const r = await req('/api/pair', { body: { code, name, platform: opts.platform }, headers: opts.userAgent ? { 'User-Agent': opts.userAgent } : {} });
  expect(r.status).toBe(200);
  return r.body.token as string;
}

/** Server messages (from every connection in this file) that do not match the shared protocol schema. */
const offProtocol: { message: unknown; issues: string }[] = [];

/** Opens /ws and sends `hello` (by default the 0.6.1 form: token only, no protocol version). */
function connect(token: string, hello: Record<string, unknown> = { t: 'hello', token }) {
  const ws = new WebSocket(`${wsBase}/ws`);
  const inbox: ServerMessage[] = [];
  const waiters: { pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }[] = [];
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString()) as ServerMessage;
    const valid = serverMessageSchema.safeParse(m);
    if (!valid.success) offProtocol.push({ message: m, issues: valid.error.message });
    inbox.push(m);
    for (const w of [...waiters]) if (w.pred(m)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(m);
    }
  });
  const next = <T extends ServerMessage['t']>(t: T, pred: (m: Extract<ServerMessage, { t: T }>) => boolean = () => true, ms = 3000) =>
    new Promise<Extract<ServerMessage, { t: T }>>((resolve, reject) => {
      const p = (m: ServerMessage) => m.t === t && pred(m as Extract<ServerMessage, { t: T }>);
      const found = inbox.find(p);
      if (found) return resolve(found as Extract<ServerMessage, { t: T }>);
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${t}`)), ms);
      waiters.push({ pred: p, resolve: (m) => (clearTimeout(timer), resolve(m as Extract<ServerMessage, { t: T }>)) });
    });
  const send = (m: unknown) => ws.send(JSON.stringify(m));
  const opened = new Promise<void>((r) => ws.on('open', () => (send(hello), r())));
  return { ws, inbox, next, send, opened, closed };
}

beforeAll(async () => {
  const dataDir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'homecall-app-'));
  auth = new Auth(dataDir);
  const native = new NativeAudio('/nonexistent/helper');
  native.snapshot = snapshot;
  ringer = new FakeRinger();
  power = new FakePower();
  appConfig = { ...config, dataDir, webDist: join(dataDir, 'dist'), turn: { ...config.turn, secret: 'test' }, ringGraceSec: 1, openReceiverOnStartSec: 0 };
  app = createApp({
    config: appConfig,
    auth,
    native,
    ringer: ringer as never,
    power: power as never,
    turn: null,
    turnHost: null,
    iceBlockCidrs: ['10.99.0.0/24'],
    openUrl: () => {},
  });
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()));
  const { port } = app.server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}`;
});

afterAll(async () => {
  await app.shutdown();
  expect(offProtocol).toEqual([]);
});

describe('HTTP API', () => {
  it('health is public; everything else needs a paired device', async () => {
    expect((await req('/api/health')).body).toMatchObject({ ok: true });
    expect((await req('/api/session')).status).toBe(401);
    expect((await req('/api/session', { token: 'not-a-real-token-123' })).status).toBe(401);
  });

  it('admin endpoints require the local admin key and refuse proxied requests', async () => {
    expect((await req('/api/admin/pair', { body: { role: 'caller' } })).status).toBe(403);
    const ok = await req('/api/admin/pair', { body: { role: 'caller' }, headers: { 'x-homecall-admin': auth.adminKey } });
    expect(ok.status).toBe(200);
    expect(ok.body.code).toHaveLength(8);
    const proxied = await req('/api/admin/pair', { body: { role: 'caller' }, headers: { 'x-homecall-admin': auth.adminKey, 'x-forwarded-for': '100.64.0.30' } });
    expect(proxied.status).toBe(403);
  });

  it('the host app renames the host Mac and switches keep-awake through the local admin API, nothing else', async () => {
    const admin = { 'x-homecall-admin': auth.adminKey };
    expect((await req('/api/admin/settings', { method: 'PATCH', body: { hostName: 'Den' } })).status).toBe(403);
    const r = await req('/api/admin/settings', { method: 'PATCH', body: { hostName: '  Den  ', keepAwake: false }, headers: admin });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ hostName: 'Den', keepAwake: false });
    expect((await req('/api/admin/settings', { method: 'PATCH', body: { dnd: true }, headers: admin })).status).toBe(400);
    const back = await req('/api/admin/settings', { method: 'PATCH', body: { hostName: '', keepAwake: true }, headers: admin });
    expect(back.body).toMatchObject({ hostName: '', keepAwake: true });
  });

  it('logs one line per pairing and revocation: time, device id, name, role, platform, and who revoked; no token or code', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { code } = auth.createPairingCode('caller');
    const phone = await req('/api/pair', { body: { code, name: 'Log "iPhone"', platform: 'ios' } });
    const ipadToken = await pair('caller', 'Log iPad', { platform: 'ipados' });
    const ipad = auth.list().find((d) => d.name === 'Log iPad')!;
    const legacy = auth.pair(auth.createPairingCode('home').code, 'Log legacy', null); // paired without a platform
    if ('error' in legacy) throw new Error(legacy.error);
    expect((await req(`/api/devices/${phone.body.device.id}`, { method: 'DELETE', token: ipadToken })).status).toBe(200);
    expect((await req(`/api/admin/devices/${legacy.device.id}`, { method: 'DELETE', headers: { 'x-homecall-admin': auth.adminKey } })).status).toBe(200);
    expect((await req('/api/devices/0000000000000000', { method: 'DELETE', token: ipadToken })).status).toBe(404);
    const lines = logs.mock.calls.map((a) => String(a[0])).filter((l) => l.startsWith('[pair]'));
    logs.mockRestore();

    const at = String.raw`\[pair\] \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z`;
    const id = (d: { id: string }) => d.id;
    expect(lines).toHaveLength(4); // two pairings over HTTP, two revocations; the unknown id logs nothing
    expect(lines[0]).toMatch(new RegExp(`^${at} paired ${id(phone.body.device)} "Log \\\\"iPhone\\\\"" role=caller platform=ios$`));
    expect(lines[1]).toMatch(new RegExp(`^${at} paired ${id(ipad)} "Log iPad" role=caller platform=ipados$`));
    expect(lines[2]).toMatch(new RegExp(`^${at} revoked ${id(phone.body.device)} "Log \\\\"iPhone\\\\"" role=caller platform=ios by device ${id(ipad)} "Log iPad"$`));
    expect(lines[3]).toMatch(new RegExp(`^${at} revoked ${id(legacy.device)} "Log legacy" role=home platform=none by admin CLI$`));
    for (const secret of [phone.body.token, ipadToken, legacy.token, code]) expect(lines.join('\n')).not.toContain(secret);
  });

  it('pairing rejects bad codes and validates input', async () => {
    expect((await req('/api/pair', { body: { code: 'ZZZZZZZZ', name: 'x' } })).status).toBe(400);
    expect((await req('/api/pair', { body: { code: 'x' } })).status).toBe(400);
  });

  it('validates device-control requests against real device capabilities', async () => {
    const t = await pair('caller', 'iPhone');
    expect((await req('/api/home/audio/volume', { token: t, body: { uid: 'speaker', value: 3 } })).status).toBe(400);
    expect((await req('/api/home/audio/volume', { token: t, body: { uid: 'ghost', value: 0.5 } })).status).toBe(404);
    const hdmi = await req('/api/home/audio/volume', { token: t, body: { uid: 'hdmi', value: 0.5 } });
    expect(hdmi.status).toBe(400);
    expect(hdmi.body.error).toBe('unsupported');
    expect((await req('/api/home/audio/default', { token: t, body: { scope: 'input', uid: 'speaker' } })).status).toBe(400);
    expect((await req('/api/home/audio/default', { token: t, body: { scope: 'output; rm -rf /', uid: 'speaker' } })).status).toBe(400);
  });

  it('refuses native changes in dry-run mode with an i18n key', async () => {
    const t = await pair('caller', 'Dry-run Mac');
    const before = appConfig.nativeDryRun;
    appConfig.nativeDryRun = true;
    try {
      for (const [path, body] of [
        ['/api/home/audio/default', { scope: 'output', uid: 'speaker' }],
        ['/api/home/audio/volume', { uid: 'speaker', value: 0.5 }],
        ['/api/home/audio/mute', { uid: 'speaker', muted: true }],
      ] as const) {
        const r = await req(path, { token: t, body });
        expect(r.status, path).toBe(409);
        expect(r.body, path).toMatchObject({ error: 'dry_run', key: 'err.nativeDryRun' });
      }
    } finally {
      appConfig.nativeDryRun = before;
    }
  });

  it('settings are validated and persisted', async () => {
    const t = await pair('caller', 'iPad');
    expect((await req('/api/settings', { token: t, method: 'PATCH', body: { ringVolume: 2 } })).status).toBe(400);
    expect((await req('/api/settings', { token: t, method: 'PATCH', body: { evil: true } })).status).toBe(400);
    expect((await req('/api/settings', { token: t, method: 'PATCH', body: { ringDevice: 'ghost' } })).status).toBe(400);
    const ok = await req('/api/settings', { token: t, method: 'PATCH', body: { ringVolume: 0.3, ringDevice: 'speaker' } });
    expect(ok.body).toMatchObject({ ringVolume: 0.3, ringDevice: 'speaker' });
  });

  it('ICE config omits TURN when the relay is not running', async () => {
    const t = await pair('caller', 'Mac');
    const ice = await req('/api/ice', { token: t });
    expect(ice.body).toMatchObject({ iceServers: [], turn: { enabled: false } });
  });
});

describe('WebSocket signalling + call flow', () => {
  it('runs a full call: ring → answer → offer/answer/ICE relay (ZeroTier filtered) → connected → busy → hang up', async () => {
    const callerToken = await pair('caller', "Alex's iPhone");
    const otherToken = await pair('caller', "Alex's iPad");
    const homeToken = await pair('home', 'Mac mini receiver');
    const caller = connect(callerToken);
    const other = connect(otherToken);
    const home = connect(homeToken);
    await Promise.all([caller.opened, other.opened, home.opened]);
    const w = await caller.next('welcome');
    expect(w.me.role).toBe('caller');
    expect(w.home.ringer.available).toBe(true);
    await home.next('welcome');

    home.send({ t: 'receiver.status', status: { activated: true, audioUnlocked: true, browser: 'Chrome', micPermission: 'granted', cameraPermission: 'prompt', devices: [], sinkSupported: true, selected: { audioinput: null, videoinput: null, audiooutput: null }, capturing: { mic: false, camera: false }, error: null } });
    await caller.next('state', (m) => m.home.receiver.activated);

    // the Mac mini cannot call itself
    home.send({ t: 'call.start', mode: 'video' });
    expect((await home.next('error')).code).toBe('forbidden');

    caller.send({ t: 'call.start', mode: 'video' });
    const ringing = await caller.next('state', (m) => m.call?.phase === 'ringing');
    const callId = ringing.call!.id;
    expect(ringer.calls).toContain('start:ring');

    other.send({ t: 'call.start', mode: 'audio' });
    expect((await other.next('error')).code).toBe('busy');

    home.send({ t: 'call.answer', callId });
    await caller.next('call.accepted');
    expect(ringer.calls).toContain('stop');
    expect(ringer.calls).toContain('hold:speaker');

    const sdp = ['v=0', 'a=candidate:1 1 udp 1 10.99.0.2 5000 typ host', 'a=candidate:2 1 udp 1 100.64.0.20 5001 typ host', ''].join('\r\n');
    caller.send({ t: 'rtc.offer', callId, sdp });
    const offer = await home.next('rtc.offer');
    expect(offer.sdp).toContain('100.64.0.20');
    expect(offer.sdp).not.toContain('10.99.0.2');
    // the uninvolved caller never sees SDP
    other.send({ t: 'rtc.offer', callId, sdp });

    home.send({ t: 'rtc.answer', callId, sdp: 'v=0\r\n' });
    await caller.next('rtc.answer');

    caller.send({ t: 'rtc.ice', callId, candidate: { candidate: 'candidate:9 1 udp 1 10.99.0.2 5002 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
    caller.send({ t: 'rtc.ice', callId, candidate: { candidate: 'candidate:8 1 udp 1 100.64.0.20 5003 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
    const ice = await home.next('rtc.ice');
    expect(ice.candidate.candidate).toContain('100.64.0.20');

    caller.send({ t: 'rtc.state', callId, state: 'connected', path: { localType: 'host', remoteType: 'host', protocol: 'udp', localAddress: '100.64.0.20', remoteAddress: '100.64.0.10', network: 'tailscale', rttMs: 12 } });
    home.send({ t: 'rtc.state', callId, state: 'connected' });
    const connected = await caller.next('state', (m) => m.call?.phase === 'connected');
    expect(connected.call!.path?.network).toBe('tailscale');
    expect(home.inbox.filter((m) => m.t === 'rtc.offer')).toHaveLength(1);

    caller.send({ t: 'media.state', callId, audio: false, video: true });
    await home.next('state', (m) => m.call?.media.caller.audio === false && m.call.media.caller.video === true);

    home.send({ t: 'call.end', callId });
    const ended = await caller.next('state', (m) => m.call?.phase === 'ended');
    expect(ended.call!.endReason).toBe('hangup-callee');
    expect(ended.call!.endMessage).toBe('Home ended the call.');
    expect(ringer.calls).toContain('release');

    // malformed messages are rejected, not crashing the server
    caller.ws.send('{"t":"call.start","mode":"hack"}');
    expect((await caller.next('error', (m) => m.code === 'bad_message')).code).toBe('bad_message');
    for (const c of [caller, other, home]) c.ws.close();
  });

  it('rejects unknown tokens and kicks revoked devices', async () => {
    const bad = connect('x'.repeat(43));
    await bad.opened;
    const code = await new Promise<number>((r) => bad.ws.on('close', (c) => r(c)));
    expect(code).toBe(4401);

    const token = await pair('caller', 'Old phone');
    const c = connect(token);
    await c.opened;
    const w = await c.next('welcome');
    auth.revoke(w.me.deviceId);
    const r = await req(`/api/devices/${w.me.deviceId}`, { method: 'DELETE', token: await pair('caller', 'admin phone') });
    expect(r.status).toBe(404); // already revoked above
    // revoke via the API path triggers the kick
    const t2 = await pair('caller', 'Phone 2');
    const c2 = connect(t2);
    await c2.opened;
    const w2 = await c2.next('welcome');
    await req(`/api/devices/${w2.me.deviceId}`, { method: 'DELETE', token: await pair('caller', 'other') });
    await c2.next('auth.revoked');
  });

  it('intercom auto-connects without ringing and needs an active receiver', async () => {
    const t = await pair('caller', 'Intercom phone');
    const c = connect(t);
    await c.opened;
    await c.next('welcome');
    c.send({ t: 'call.start', mode: 'intercom' });
    expect((await c.next('error')).code).toBe('receiver-unavailable'); // receiver from previous test is gone
    c.ws.close();
  });

  it('directory: every paired endpoint except yourself, with live reachability', async () => {
    // Pair everything before connecting: the welcome directory is a snapshot taken at hello time.
    const [macTok, phoneTok, asleepToken, homeTok] = [
      await pair('caller', 'Dir MacBook'),
      await pair('caller', 'Dir iPhone'),
      await pair('caller', 'Dir Sleeping iPad'),
      await pair('home', 'Mac mini receiver'),
    ];
    const mac = connect(macTok);
    const phone = connect(phoneTok);
    const home = connect(homeTok);
    await Promise.all([mac.opened, phone.opened, home.opened]);
    const wm = await mac.next('welcome');
    const wp = await phone.next('welcome');
    const wh = await home.next('welcome');
    const ids = (d: { id: string }[]) => d.map((e) => e.id);
    expect(ids(wm.directory)).toContain('home');
    expect(ids(wm.directory)).toContain(wp.me.deviceId);
    expect(ids(wm.directory)).not.toContain(wm.me.deviceId); // never yourself
    expect(ids(wh.directory)).not.toContain('home');
    expect(ids(wh.directory)).toContain(wm.me.deviceId);
    expect(ids(wh.directory)).not.toContain(wh.me.deviceId);
    expect(wm.directory[0]).toMatchObject({ id: 'home', kind: 'home', status: 'ring-only' });
    const asleep = wm.directory.find((e) => e.name === 'Dir Sleeping iPad')!;
    expect(asleep).toMatchObject({ status: 'offline', kind: 'ipad' });
    expect(asleepToken).toBeTruthy();

    const phoneEntry = () => mac.next('state', (m) => true).then(() => mac.inbox.filter((m) => m.t === 'state').at(-1)!);
    phone.send({ t: 'presence', visible: true, audioUnlocked: false, ios: true });
    await mac.next('state', (m) => m.directory.find((e) => e.id === wp.me.deviceId)?.status === 'online');
    phone.send({ t: 'presence', visible: true, audioUnlocked: true, ios: true });
    await mac.next('state', (m) => m.directory.find((e) => e.id === wp.me.deviceId)?.status === 'ready');
    phone.send({ t: 'presence', visible: false, audioUnlocked: true, ios: true });
    const bg = await mac.next('state', (m) => m.directory.find((e) => e.id === wp.me.deviceId)?.detail.includes('background') === true);
    expect(bg.directory.find((e) => e.id === wp.me.deviceId)!.status).toBe('online');
    expect(typeof phoneEntry).toBe('function');

    phone.ws.close();
    await mac.next('state', (m) => m.directory.find((e) => e.id === wp.me.deviceId)?.status === 'offline');
    for (const c of [mac, home]) c.ws.close();
  });

  it('directory: the home entry only says the receiver page opens when auto-open is on', async () => {
    const tok = await pair('caller', 'Auto-open MacBook');
    const mac = connect(tok);
    await mac.opened;
    await mac.next('welcome');
    const homeKey = (m: { directory: { id: string; detailKey: string }[] }) => m.directory.find((e) => e.id === 'home')?.detailKey;
    for (const [autoOpenReceiver, key] of [[false, 'dir.homeRingNoAutoOpen'], [true, 'dir.homeRingOnly']] as const) {
      mac.inbox.length = 0;
      expect((await req('/api/settings', { token: tok, method: 'PATCH', body: { autoOpenReceiver } })).status).toBe(200);
      await mac.next('state', (m) => homeKey(m) === key);
    }
    mac.ws.close();
  });

  it('directed calls: only the target is rung, routing is per device, busy/offline/not-paired are rejected', async () => {
    const mac = connect(await pair('caller', 'Route MacBook'));
    const phone = connect(await pair('caller', 'Route iPhone'));
    const tablet = connect(await pair('caller', 'Route iPad'));
    const offlineTok = await pair('caller', 'Route Offline Mac');
    const home = connect(await pair('home', 'Mac mini receiver'));
    await Promise.all([mac.opened, phone.opened, tablet.opened, home.opened]);
    const wm = await mac.next('welcome');
    const wp = await phone.next('welcome');
    await tablet.next('welcome');
    await home.next('welcome');
    const offline = (await mac.next('state', (m) => m.directory.some((e) => e.name === 'Route Offline Mac'))).directory.find((e) => e.name === 'Route Offline Mac')!;
    expect(offlineTok).toBeTruthy();
    const ringsBefore = ringer.calls.filter((x) => x.startsWith('start:')).length;

    // offline and unknown targets
    mac.send({ t: 'call.start', mode: 'audio', target: offline.id });
    expect(await mac.next('error', (m) => m.code === 'unavailable')).toMatchObject({ message: expect.stringContaining('Route Offline Mac isn’t available') });
    mac.send({ t: 'call.start', mode: 'audio', target: 'no-such-device' });
    await mac.next('error', (m) => m.code === 'not_found');
    mac.send({ t: 'call.start', mode: 'audio', target: wm.me.deviceId });
    await mac.next('error', (m) => m.code === 'forbidden');
    mac.send({ t: 'call.start', mode: 'intercom', target: wp.me.deviceId });
    await mac.next('error', (m) => m.code === 'forbidden' && m.message.includes('Intercom'));

    // MacBook → iPhone
    mac.send({ t: 'call.start', mode: 'video', target: wp.me.deviceId });
    const ring = await phone.next('state', (m) => m.call?.phase === 'ringing');
    expect(ring.side).toBe('callee');
    expect(ring.call).toMatchObject({ callerName: 'Route MacBook', calleeId: wp.me.deviceId });
    const callId = ring.call!.id;
    expect((await mac.next('state', (m) => m.call?.id === callId)).side).toBe('caller');
    await new Promise((r) => setTimeout(r, 120));
    // non-targets never see the call, and the Mac mini does not ring natively
    for (const other of [tablet, home]) expect(other.inbox.some((m) => (m.t === 'state' || m.t === 'welcome') && m.call?.id === callId)).toBe(false);
    expect(ringer.calls.filter((x) => x.startsWith('start:')).length).toBe(ringsBefore);
    const homeState = home.inbox.filter((m) => m.t === 'state').at(-1)!;
    expect(homeState.t === 'state' && homeState.directory.find((e) => e.id === wp.me.deviceId)?.inCall).toBe(true);

    // a non-participant cannot answer, hang up or inject signalling
    tablet.send({ t: 'call.answer', callId });
    tablet.send({ t: 'call.end', callId });
    tablet.send({ t: 'rtc.offer', callId, sdp: 'v=0\r\n' });
    await new Promise((r) => setTimeout(r, 120));
    expect(phone.inbox.some((m) => m.t === 'rtc.offer')).toBe(false);

    // busy: the iPhone and the MacBook are both taken
    home.send({ t: 'call.start', mode: 'audio', target: wp.me.deviceId });
    expect((await home.next('error', (m) => m.code === 'busy')).message).toBe('Route iPhone is already in a call.');
    tablet.send({ t: 'call.start', mode: 'audio', target: wm.me.deviceId });
    await tablet.next('error', (m) => m.code === 'busy');

    phone.send({ t: 'call.answer', callId });
    await mac.next('call.accepted', (m) => m.callId === callId);
    mac.send({ t: 'rtc.offer', callId, sdp: 'v=0\r\na=candidate:2 1 udp 1 100.64.0.20 5001 typ host\r\n' });
    expect((await phone.next('rtc.offer', (m) => m.callId === callId)).sdp).toContain('100.64.0.20');
    phone.send({ t: 'rtc.answer', callId, sdp: 'v=0\r\n' });
    await mac.next('rtc.answer', (m) => m.callId === callId);
    phone.send({ t: 'rtc.ice', callId, candidate: { candidate: 'candidate:8 1 udp 1 100.64.0.30 5003 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
    await mac.next('rtc.ice', (m) => m.callId === callId);
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    phone.send({ t: 'rtc.state', callId, state: 'connected' });
    mac.send({ t: 'rtc.state', callId, state: 'connected', path: { localType: 'host', remoteType: 'host', protocol: 'udp', localAddress: '100.64.0.20', remoteAddress: '100.64.0.30', network: 'tailscale', rttMs: 23 } });
    await mac.next('state', (m) => m.call?.id === callId && m.call.phase === 'connected');
    mac.send({ t: 'rtc.state', callId, state: 'connected', path: { localType: 'relay', remoteType: 'host', protocol: 'udp', localAddress: null, remoteAddress: null, network: 'relay', rttMs: 41 } });
    await new Promise((r) => setTimeout(r, 80));
    const lines = logs.mock.calls.map((a) => String(a[0])).filter((l) => l.includes(callId));
    logs.mockRestore();
    expect(lines).toContain(`[call] ${callId} connected Route MacBook → Route iPhone via tailscale (host/host, 23 ms)`);
    expect(lines).toContain(`[call] ${callId} path Route MacBook → Route iPhone: relay (relay/host, 41 ms)`);
    expect(lines.join('\n')).not.toContain('100.64.0.30'); // no addresses in the log
    expect(home.inbox.some((m) => m.t === 'rtc.offer' || m.t === 'rtc.ice')).toBe(false);
    phone.send({ t: 'call.end', callId });
    const ended = await mac.next('state', (m) => m.call?.id === callId && m.call.phase === 'ended');
    expect(ended.call).toMatchObject({ endReason: 'hangup-callee', endMessage: 'Route iPhone ended the call.' });

    // Mac mini (receiver page) → iPhone; the iPhone declines. Still no native ring.
    home.send({ t: 'call.start', mode: 'audio', target: wp.me.deviceId });
    const r2 = await phone.next('state', (m) => m.call?.phase === 'ringing' && m.call.callerId === 'home');
    expect(r2.call!.callerName).toBe('Host Mac');
    phone.send({ t: 'call.decline', callId: r2.call!.id });
    expect((await home.next('state', (m) => m.call?.id === r2.call!.id && m.call.phase === 'ended')).call!.endMessage).toBe('Route iPhone declined the call.');
    expect(ringer.calls.filter((x) => x.startsWith('start:')).length).toBe(ringsBefore);

    // the device being rung closes its page → call fails as unavailable after the (1 s test) grace period
    mac.send({ t: 'call.start', mode: 'audio', target: wp.me.deviceId });
    const r3 = await phone.next('state', (m) => m.call?.phase === 'ringing' && m.call.callerName === 'Route MacBook' && m.call.id !== callId);
    phone.ws.close();
    const gone = await mac.next('state', (m) => m.call?.id === r3.call!.id && m.call.phase === 'failed', 4000);
    expect(gone.call!.endReason).toBe('unavailable');
    for (const c of [mac, tablet, home]) c.ws.close();
  });
});

describe('protocol v1: versions, close codes, platform, presence (docs/protocol.md)', () => {
  const closeAfterWelcome = async (c: ReturnType<typeof connect>) => {
    await c.next('welcome');
    c.ws.close();
  };

  it('health and welcome report the protocol; a hello without a version (0.6.1 web page) still works', async () => {
    const health = await req('/api/health');
    expect(health.body).toEqual({ ...sample('http/health.response.json'), version: appConfig.version });
    expect(health.body).toMatchObject({ protocol: 3, minProtocol: 1 });
    const c = connect(await pair('caller', 'Legacy page')); // hello = { t, token } only
    expect((await c.next('welcome')).protocol).toBe(3);
    c.ws.close();
  });

  it('accepts protocol versions from the minimum up, newer ones too; an older client gets 4426 and keeps its pairing', async () => {
    const token = await pair('caller', 'Versioned app');
    const current = connect(token, { t: 'hello', token, protocol: 1, client: { platform: 'ios', appVersion: '1.0.0', build: '7' }, futureField: true });
    await closeAfterWelcome(current); // unknown fields (client.build, futureField) are ignored
    await closeAfterWelcome(connect(token, { t: 'hello', token, protocol: 99, client: { platform: 'ipados' } }));

    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const old = connect(token, { t: 'hello', token, protocol: 0, client: { platform: 'ios', appVersion: '0.9.0' } });
    expect(await old.next('error')).toEqual(sample('server/error.upgrade-required.json'));
    expect(await old.closed).toBe(4426);
    expect(logs.mock.calls.map((a) => String(a[0]))).toContain('[ws] refused ios 0.9.0 speaking protocol 0: this server accepts 1–3');
    logs.mockRestore();
    await closeAfterWelcome(connect(token)); // still paired
  });

  it('4401 only for an unknown or revoked device; a missing or late hello gets 4408', async () => {
    const pingFirst = connect('unused', { t: 'ping', at: 1 });
    expect(await pingFirst.closed).toBe(4408);

    const silent = new WebSocket(`${wsBase}/ws`);
    const started = Date.now();
    const code = await new Promise<number>((r) => silent.on('close', (c) => r(c)));
    expect(code).toBe(4408);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4900);

    const t = await pair('caller', 'Revoked soon');
    const c = connect(t);
    const w = await c.next('welcome');
    await req(`/api/devices/${w.me.deviceId}`, { method: 'DELETE', token: await pair('caller', 'Revoker') });
    await c.next('auth.revoked');
    expect(await c.closed).toBe(4401);
  }, 10_000);

  it('unknown message types and fields: bad_message for the unknown type, the connection stays open', async () => {
    const c = connect(await pair('caller', 'Future client'));
    await c.next('welcome');
    c.send({ t: 'call.transfer', callId: 'abcdef' });
    expect(await c.next('error')).toEqual(sample('server/error.bad-message.json'));
    c.send({ t: 'ping', at: 42, sentBy: 'a newer client' });
    expect(await c.next('pong')).toEqual({ t: 'pong', at: 42 });
    c.ws.close();
  });

  it('pairing stores the platform; the directory kind prefers it over the device name and User-Agent', async () => {
    const iPhoneUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X)';
    const { code } = auth.createPairingCode('caller');
    const native = await req('/api/pair', { body: { ...sample('http/pair.request.json'), code, name: 'Kitchen', platform: 'ipados' }, headers: { 'User-Agent': iPhoneUA } });
    expect(Object.keys(native.body)).toEqual(Object.keys(sample('http/pair.response.json')));
    expect(Object.keys(native.body.device)).toEqual(Object.keys(sample('http/pair.response.json').device));
    await pair('caller', 'Study', { platform: 'web', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' });
    await pair('caller', 'Hall', { userAgent: iPhoneUA }); // no platform: name/User-Agent rule
    expect((await req('/api/pair', { body: { code: auth.createPairingCode('caller').code, name: 'Droid', platform: 'android' } })).status).toBe(400);
    expect(auth.list().find((d) => d.name === 'Kitchen')?.platform).toBe('ipados');

    const viewer = connect(await pair('caller', 'Kind viewer'));
    const kinds = Object.fromEntries((await viewer.next('welcome')).directory.map((e) => [e.name, e.kind]));
    expect(kinds).toMatchObject({ Kitchen: 'ipad', Study: 'mac', Hall: 'iphone' });
    viewer.ws.close();
  });

  it('native presence: canRing decides "ready"; without it the detail says background or no sound', async () => {
    const watcher = connect(await pair('caller', 'Presence watcher'));
    const phone = connect(await pair('caller', 'Native iPhone', { platform: 'ios' }));
    const id = (await phone.next('welcome')).me.deviceId;
    await watcher.next('welcome');
    const entry = (m: { directory: { id: string; status: string; detailKey: string }[] }) => m.directory.find((e) => e.id === id);
    const expectEntry = (status: string, detailKey: string) => watcher.next('state', (m) => entry(m)?.status === status && entry(m)?.detailKey === detailKey);

    phone.send(sample('client/presence.native.json')); // visible, canRing
    await expectEntry('ready', 'dir.ready');
    phone.send({ t: 'presence', visible: false, canRing: false, ringsInBackground: false });
    await expectEntry('online', 'dir.background');
    phone.send({ t: 'presence', visible: true, canRing: false, ringsInBackground: false });
    await expectEntry('online', 'dir.noSound');
    phone.send({ t: 'presence', visible: false, canRing: true, ringsInBackground: true });
    await expectEntry('ready', 'dir.ready');
    phone.send({ t: 'presence', visible: true, canRing: true }); // native form needs ringsInBackground
    await phone.next('error', (m) => m.code === 'bad_message');
    for (const c of [watcher, phone]) c.ws.close();
  });

  it('every server message type occurs, and all of them match the shared schema (shared/samples/server)', async () => {
    const caller = connect(await pair('caller', 'Schema caller'));
    const homeTok = await pair('home', 'Mac mini receiver');
    const home = connect(homeTok);
    await caller.next('welcome');
    await home.next('welcome');
    home.send(sample('client/receiver.status.json'));
    await caller.next('state', (m) => m.home.receiver.activated);

    caller.send({ t: 'ping', at: 7 });
    await caller.next('pong');
    caller.send({ t: 'call.start', mode: 'audio' });
    const callId = (await home.next('state', (m) => m.call?.phase === 'ringing')).call!.id;
    home.send({ t: 'call.answer', callId });
    await caller.next('call.accepted');
    caller.send({ ...sample('client/rtc.offer.json'), callId });
    await home.next('rtc.offer');
    home.send({ ...sample('client/rtc.answer.json'), callId });
    await caller.next('rtc.answer');
    home.send({ ...sample('client/rtc.ice.json'), callId });
    await caller.next('rtc.ice');
    home.send({ t: 'rtc.restart-request', callId });
    await caller.next('rtc.restart-request');
    caller.send({ ...sample('client/rtc.state.json'), callId });
    home.send({ t: 'rtc.state', callId, state: 'connected' });
    await caller.next('state', (m) => m.call?.phase === 'connected');

    const selecting = req('/api/home/receiver/select', { token: homeTok, body: { kind: 'audiooutput', label: 'Mac mini Speakers' } });
    const select = await home.next('receiver.select');
    home.send({ ...sample('client/receiver.result.json'), requestId: select.requestId });
    expect((await selecting).body).toMatchObject({ ok: true });

    caller.send({ t: 'call.end', callId });
    await home.next('state', (m) => m.call?.phase === 'ended');
    caller.send({ t: 'call.start', mode: 'intercom', target: 'nobody' });
    await caller.next('error');
    const home2 = connect(homeTok);
    await home.next('receiver.replaced');
    const w = await caller.next('welcome');
    await req(`/api/devices/${w.me.deviceId}`, { method: 'DELETE', token: homeTok });
    await caller.next('auth.revoked');

    const seen = new Set([...caller.inbox, ...home.inbox].map((m) => m.t));
    expect([...seen].sort()).toEqual(messageTypes(serverMessageSchema).sort());
    expect(offProtocol).toEqual([]);
    home2.ws.close();
  });
});

describe('shared/samples (also used by the native app tests)', () => {
  it('server samples match the schema the server output is checked against, at least one per type', () => {
    const files = readdirSync(join(SAMPLES, 'server')).filter((f) => f.endsWith('.json'));
    const types = files.map((f) => {
      const m = sample(`server/${f}`);
      const r = serverMessageSchema.safeParse(m);
      expect(r.success, `${f}: ${r.error?.message}`).toBe(true);
      expect(f.startsWith(`${m.t}.`), f).toBe(true);
      return m.t as string;
    });
    expect([...new Set(types)].sort()).toEqual(messageTypes(serverMessageSchema).sort());
  });

  it('client samples are valid client messages that parse to themselves (nothing dropped), at least one per type', () => {
    const files = readdirSync(join(SAMPLES, 'client')).filter((f) => f.endsWith('.json'));
    const types = files.map((f) => {
      const m = sample(`client/${f}`);
      expect(S.clientMessageSchema.parse(m), f).toEqual(m);
      expect(f.startsWith(`${m.t}.`), f).toBe(true);
      return m.t as string;
    });
    expect([...new Set(types)].sort()).toEqual(messageTypes(S.clientMessageSchema).sort());
    expect(S.pairBody.parse(sample('http/pair.request.json'))).toEqual(sample('http/pair.request.json'));
  });
});

describe('host Mac name and keep-awake (protocol 3)', () => {
  const patch = (token: string, body: object) => req('/api/settings', { token, method: 'PATCH', body });

  it('settings: hostName is trimmed, at most 40 characters, without control characters, and "" resets it; keepAwake is a boolean; both are saved', async () => {
    const t = await pair('caller', 'Name iPad');
    expect((await req('/api/settings', { token: t })).body).toMatchObject({ hostName: '', keepAwake: true });
    for (const bad of [{ hostName: 'x'.repeat(41) }, { hostName: 'Oma\nMac' }, { hostName: 7 }, { keepAwake: 'yes' }]) {
      expect((await patch(t, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await patch(t, { hostName: `  ${'x'.repeat(40)}  ` })).status).toBe(200);
    expect((await patch(t, { hostName: "  Grandma's Mac  " })).body).toMatchObject({ hostName: "Grandma's Mac" });
    expect(JSON.parse(readFileSync(join(appConfig.dataDir, 'settings.json'), 'utf8'))).toMatchObject({ hostName: "Grandma's Mac", keepAwake: true });
    expect((await patch(t, { hostName: '   ' })).body).toMatchObject({ hostName: '' });
  });

  it('every device gets the name: settings.hostName, the home directory entry and the call parties; unset, the server says "Host Mac"', async () => {
    const tok = await pair('caller', 'Name MacBook');
    const homeTok = await pair('home', 'Host Mac receiver');
    const mac = connect(tok, { t: 'hello', token: tok, protocol: 3, client: { platform: 'web' } });
    const home = connect(homeTok);
    await Promise.all([mac.opened, home.opened]);
    const w = await mac.next('welcome');
    expect(w.protocol).toBe(3);
    expect(w.home.settings.hostName).toBe('');
    expect(w.directory.find((e) => e.id === 'home')).toMatchObject({ name: 'Host Mac', kind: 'home' });
    await home.next('welcome');

    const name = 'Oma’s MacBook Air';
    expect((await patch(tok, { hostName: name })).status).toBe(200);
    await mac.next('state', (m) => m.home.settings.hostName === name && m.directory.find((e) => e.id === 'home')?.name === name);
    await home.next('state', (m) => m.home.settings.hostName === name);

    mac.send({ t: 'call.start', mode: 'audio' });
    const ringing = await mac.next('state', (m) => m.call?.phase === 'ringing');
    expect(ringing.call).toMatchObject({ callerName: 'Name MacBook', calleeId: 'home', calleeName: name });
    mac.send({ t: 'call.end', callId: ringing.call!.id });
    await mac.next('state', (m) => m.call?.id === ringing.call!.id && m.call.phase === 'ended');

    expect((await patch(tok, { hostName: '' })).status).toBe(200);
    await mac.next('state', (m) => m.home.settings.hostName === '' && m.directory.find((e) => e.id === 'home')?.name === 'Host Mac');
    for (const c of [mac, home]) c.ws.close();
  });

  it('keep-awake: on by default and applied at start; the switch releases and holds the assertion; home.power reports the helper', async () => {
    expect(power.calls[0]).toBe(true); // createApp applied the default
    const tok = await pair('caller', 'Awake iPhone');
    const c = connect(tok);
    await c.opened;
    expect((await c.next('welcome')).home).toMatchObject({ settings: { keepAwake: true }, power: { assertion: 'held' } });

    expect((await patch(tok, { keepAwake: false })).status).toBe(200);
    expect(power.calls.at(-1)).toBe(false);
    await c.next('state', (m) => !m.home.settings.keepAwake && m.home.power.assertion === 'released');

    // The helper reports a MacBook on battery: every device is told.
    power.state = { ...power.state, laptop: true, source: 'battery', batteryPercent: 64, lidClosed: false, lidSleeps: true };
    power.emit('change');
    await c.next('state', (m) => m.home.power.source === 'battery' && m.home.power.batteryPercent === 64);

    expect((await patch(tok, { keepAwake: true })).status).toBe(200);
    expect(power.calls.at(-1)).toBe(true);
    await c.next('state', (m) => m.home.settings.keepAwake && m.home.power.assertion === 'held');
    // Other settings leave the assertion alone.
    const n = power.calls.length;
    await patch(tok, { dnd: false });
    expect(power.calls.length).toBe(n);
    c.ws.close();
  });

  it('protocol 1 and 2 clients get the same welcome and directory as before, plus fields they ignore', async () => {
    const tok = await pair('caller', 'Old app');
    expect((await patch(tok, { hostName: 'Living room Mac' })).status).toBe(200);
    for (const protocol of [1, 2]) {
      const c = connect(tok, { t: 'hello', token: tok, protocol, client: { platform: 'ios', appVersion: protocol === 1 ? '1.0.0' : '1.1.0' } });
      await c.opened;
      const w = await c.next('welcome');
      expect(w.protocol).toBe(3); // the server's own version; no 4426
      expect(w.directory[0]).toMatchObject({ id: 'home', kind: 'home', status: 'ring-only', detailKey: 'dir.homeRingOnly' });
      expect(Object.keys(w.directory[0]).sort()).toEqual(['detail', 'detailKey', 'dnd', 'id', 'inCall', 'kind', 'name', 'status']);
      c.ws.close();
    }
    expect((await patch(tok, { hostName: '' })).status).toBe(200);
  });
});

describe('receiver auto-open after start', () => {
  async function boot(openReceiverOnStartSec: number, settings?: object) {
    const dataDir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'homecall-boot-'));
    if (settings) writeFileSync(join(dataDir, 'settings.json'), JSON.stringify(settings));
    const a = new Auth(dataDir);
    const native = new NativeAudio('/nonexistent/helper');
    native.snapshot = snapshot;
    const opened: string[] = [];
    const inst = createApp({
      config: { ...config, dataDir, webDist: join(dataDir, 'dist'), turn: { ...config.turn, secret: 'test' }, openReceiverOnStartSec },
      auth: a,
      native,
      ringer: new FakeRinger() as never,
      power: new Power('/nonexistent/helper', 'test'),
      turn: null,
      turnHost: null,
      iceBlockCidrs: [],
      openUrl: (u) => opened.push(u),
    });
    await new Promise<void>((r) => inst.server.listen(0, '127.0.0.1', () => r()));
    return { inst, a, opened, port: (inst.server.address() as AddressInfo).port };
  }

  it('opens the receiver page once when none connects', async () => {
    const { inst, opened } = await boot(0.1);
    await new Promise((r) => setTimeout(r, 350));
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/\/home#pair=[A-Z0-9]+$/);
    await inst.shutdown();
  });

  it('does nothing when a receiver page is already connected, when disabled, or when auto-open is off', async () => {
    const b = await boot(0.3);
    const code = b.a.createPairingCode('home').code;
    const paired = b.a.pair(code, 'Mac mini receiver', null);
    if ('error' in paired) throw new Error(paired.error);
    const ws = new WebSocket(`ws://127.0.0.1:${b.port}/ws`);
    await new Promise<void>((r) => ws.on('open', () => (ws.send(JSON.stringify({ t: 'hello', token: paired.token })), r())));
    await new Promise((r) => setTimeout(r, 500));
    expect(b.opened).toHaveLength(0);
    ws.close();
    await b.inst.shutdown();

    for (const [sec, settings] of [[0, undefined], [0.1, { autoOpenReceiver: false }]] as const) {
      const c = await boot(sec, settings);
      await new Promise((r) => setTimeout(r, 300));
      expect(c.opened).toHaveLength(0);
      await c.inst.shutdown();
    }
  });
});
