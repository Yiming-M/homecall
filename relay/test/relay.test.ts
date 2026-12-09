// The push relay with APNs mocked: provider token (ES256 JWT), handle sealing, the fixed payload schema, rate limits,
// revocation. Runs in Node (Web Crypto, fetch types); the Worker entry only wires these to Durable Objects.
import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { Apns, PROVIDER_TOKEN_PERIOD_MS } from '../src/apns.ts';
import { fromB64url, handleKeys, open, seal, toB64url, tokenId } from '../src/handle.ts';
import { createRelay, LIMITS, sourceKey } from '../src/relay.ts';
import { MemoryState } from '../src/state.ts';

const TOPIC = 'com.example.homecall.voip';
const SECRET = toB64url(crypto.getRandomValues(new Uint8Array(32)));
const token = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

let clock = 1_800_000_000_000;
let sent: Sent[] = [];
let answer: (url: string) => Response = () => new Response(null, { status: 200, headers: { 'apns-id': 'fake-id' } });
const fakeFetch = (async (url: string, init: RequestInit) => {
  sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
  return answer(url);
}) as typeof fetch;

let state: MemoryState;
let logs: string[];
let relay: ReturnType<typeof createRelay>;

beforeEach(async () => {
  sent = [];
  logs = [];
  answer = () => new Response(null, { status: 200, headers: { 'apns-id': 'fake-id' } });
  state = new MemoryState();
  const apns = new Apns({ key: { keyPem, keyId: 'KEYID12345' }, teamId: 'TEAM123456', fetch: fakeFetch, now: () => clock, urls: { sandbox: 'http://fake-sandbox', production: 'http://fake-production' } });
  relay = createRelay({ keys: await handleKeys(SECRET), apns, state, topics: [TOPIC], now: () => clock, log: (l) => logs.push(l) });
});

const post = (path: string, body: unknown, ip = '203.0.113.7') =>
  relay(new Request(`https://relay.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), ip);
const register = async (t = token(1), environment = 'sandbox', ip?: string) => {
  const r = await post('/v1/register', { token: t, environment }, ip);
  expect(r.status).toBe(200);
  return ((await r.json()) as { handle: string }).handle;
};
const call = (over: Record<string, unknown> = {}) => ({ callId: 'kX3v9QpL2mTa', callerId: 'a41d07c95e2b8f63', mode: 'video', ringUntil: clock + 45_000, ...over });

describe('provider token (ES256 JWT, Web Crypto)', () => {
  it('is signed with the key, names the key and team, and is shared for a 40-minute period', async () => {
    const apns = new Apns({ key: { keyPem, keyId: 'KEYID12345' }, teamId: 'TEAM123456', fetch: fakeFetch, now: () => clock });
    const jwt = await apns.providerToken('production');
    const [h, p, s] = jwt.split('.') as [string, string, string];
    expect(JSON.parse(new TextDecoder().decode(fromB64url(h)))).toEqual({ alg: 'ES256', kid: 'KEYID12345' });
    const claims = JSON.parse(new TextDecoder().decode(fromB64url(p))) as { iss: string; iat: number };
    expect(claims.iss).toBe('TEAM123456');
    expect(claims.iat * 1000).toBe(Math.floor(clock / PROVIDER_TOKEN_PERIOD_MS) * PROVIDER_TOKEN_PERIOD_MS);
    const pub = await crypto.subtle.importKey('spki', publicKey.export({ type: 'spki', format: 'der' }), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, fromB64url(s), new TextEncoder().encode(`${h}.${p}`))).toBe(true);
    // Node's own verifier, with JOSE's r||s encoding, agrees.
    const { verify } = await import('node:crypto');
    expect(verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(fromB64url(s)))).toBe(true);
    expect(await apns.providerToken('production')).toBe(jwt);
    expect(await apns.providerToken('sandbox')).toBe(jwt.split('.')[0] + '.' + jwt.split('.')[1] + '.' + (await apns.providerToken('sandbox')).split('.')[2]); // same key, same claims
    clock += PROVIDER_TOKEN_PERIOD_MS;
    expect(await apns.providerToken('production')).not.toBe(jwt);
  });

  it('a sandbox-only key signs for sandbox, the main key for production', async () => {
    const sandboxPem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const apns = new Apns({ key: { keyPem, keyId: 'PRODKEY001' }, sandboxKey: { keyPem: sandboxPem, keyId: 'SANDKEY001' }, teamId: 'T', fetch: fakeFetch, now: () => clock });
    const kid = async (env: 'sandbox' | 'production') => JSON.parse(new TextDecoder().decode(fromB64url((await apns.providerToken(env)).split('.')[0]!))).kid;
    expect([await kid('production'), await kid('sandbox')]).toEqual(['PRODKEY001', 'SANDKEY001']);
  });

  it('sends a VoIP push with the documented headers', async () => {
    const apns = new Apns({ key: { keyPem, keyId: 'K' }, teamId: 'T', fetch: fakeFetch, now: () => clock });
    expect(await apns.send(token(2), 'production', TOPIC, { a: 1 })).toEqual({ status: 200, reason: null, apnsId: 'fake-id' });
    expect(sent[0]!.url).toBe(`https://api.push.apple.com/3/device/${token(2)}`);
    expect(sent[0]!.headers).toMatchObject({ 'apns-topic': TOPIC, 'apns-push-type': 'voip', 'apns-priority': '10', 'apns-expiration': '0' });
    expect(sent[0]!.headers.authorization).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    await apns.send(token(2), 'sandbox', TOPIC, {});
    expect(sent[1]!.url).toBe(`https://api.sandbox.push.apple.com/3/device/${token(2)}`);
  });

  it('reports a network failure as status 0', async () => {
    const apns = new Apns({ key: { keyPem, keyId: 'K' }, teamId: 'T', fetch: (async () => { throw new Error('Network connection lost'); }) as typeof fetch });
    expect(await apns.send(token(2), 'sandbox', TOPIC, {})).toEqual({ status: 0, reason: 'Network connection lost', apnsId: null });
  });
});

describe('handles', () => {
  it('seal the token, environment and topic; altered or foreign handles do not open', async () => {
    const keys = await handleKeys(SECRET);
    const h = await seal(keys, { token: token(3), environment: 'production', topic: TOPIC, issuedAt: 5 });
    expect(h).toMatch(/^v1\.[\w-]+$/);
    expect(h).not.toContain(token(3).slice(0, 8));
    expect(await open(keys, h)).toEqual({ token: token(3), environment: 'production', topic: TOPIC, issuedAt: 5 });
    const flipped = h.slice(0, 20) + (h[20] === 'A' ? 'B' : 'A') + h.slice(21);
    expect(await open(keys, flipped)).toBeNull();
    expect(await open(await handleKeys(toB64url(crypto.getRandomValues(new Uint8Array(32)))), h)).toBeNull();
    expect(await open(keys, 'v1.!!')).toBeNull();
    expect(await open(keys, token(3))).toBeNull();
  });

  it('differ per registration, but share one token id', async () => {
    const keys = await handleKeys(SECRET);
    const a = await register();
    const b = await register();
    expect(a).not.toBe(b);
    expect(await tokenId(keys, (await open(keys, a))!)).toBe(await tokenId(keys, (await open(keys, b))!));
  });

  it('refuses a short secret', async () => {
    await expect(handleKeys(toB64url(new Uint8Array(16)))).rejects.toThrow(/32 bytes/);
  });
});

describe('register', () => {
  it('accepts only a hex token, an environment and a known topic', async () => {
    expect((await post('/v1/register', { token: token(1), environment: 'sandbox', topic: TOPIC })).status).toBe(200);
    for (const bad of [
      { token: 'zz'.repeat(32), environment: 'sandbox' },
      { token: 'ab', environment: 'sandbox' },
      { token: token(1), environment: 'staging' },
      { token: token(1), environment: 'sandbox', topic: 'com.example.other.voip' },
      { token: token(1), environment: 'sandbox', extra: 1 },
      [token(1)],
    ])
      expect((await post('/v1/register', bad)).status).toBe(400);
    const notJson = await relay(new Request('https://relay.test/v1/register', { method: 'POST', body: 'token=1' }), '203.0.113.7');
    expect(notJson.status).toBe(415);
  });
});

describe('push', () => {
  it('forwards exactly the call fields to APNs, for the sealed token and environment', async () => {
    const h = await register(token(4), 'production');
    const r = await post('/v1/push', { handle: h, push: call() });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ apnsId: 'fake-id' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(`http://fake-production/3/device/${token(4)}`);
    expect(sent[0]!.body).toEqual(call());
    expect(sent[0]!.headers['apns-topic']).toBe(TOPIC);
  });

  it('refuses anything but a HomeCall incoming-call payload', async () => {
    const h = await register();
    const bad = [
      call({ aps: { alert: 'Buy now' } }),
      call({ mode: 'alert' }),
      call({ callId: 'x' }),
      call({ callerId: 'Grandma <script>' }),
      call({ ringUntil: String(clock + 45_000) }),
      call({ ringUntil: clock + 3_600_000 }),
      call({ ringUntil: clock - 3_600_000 }),
      { callId: 'kX3v9QpL2mTa', callerId: 'home', mode: 'audio' },
      'ring',
    ];
    for (const push of bad) expect((await post('/v1/push', { handle: h, push })).status).toBe(400);
    expect((await post('/v1/push', { handle: h, push: call(), extra: true })).status).toBe(400);
    expect(sent).toHaveLength(0);
    expect((await post('/v1/push', { handle: h, push: call({ callerId: 'home', mode: 'intercom' }) })).status).toBe(200);
  });

  it('answers 410 for a handle it cannot open', async () => {
    const r = await post('/v1/push', { handle: `v1.${toB64url(crypto.getRandomValues(new Uint8Array(60)))}`, push: call() });
    expect(r.status).toBe(410);
    expect(await r.json()).toEqual({ reason: 'BadHandle' });
    expect(sent).toHaveLength(0);
  });

  it('revokes every handle of a token APNs calls unregistered; a later registration works', async () => {
    const old = await register(token(5));
    const h = await register(token(5));
    answer = () => new Response(JSON.stringify({ reason: 'Unregistered' }), { status: 410, headers: { 'apns-id': 'x' } });
    expect((await post('/v1/push', { handle: h, push: call() })).status).toBe(410);
    answer = () => new Response(null, { status: 200 });
    clock += 1000;
    const r = await post('/v1/push', { handle: old, push: call() });
    expect(r.status).toBe(410);
    expect(await r.json()).toEqual({ reason: 'Revoked' });
    expect(sent).toHaveLength(1);
    const fresh = await register(token(5));
    expect((await post('/v1/push', { handle: fresh, push: call() })).status).toBe(200);
  });

  it('treats BadDeviceToken like unregistered, and passes other APNs refusals on as 502', async () => {
    const h = await register(token(6));
    answer = () => new Response(JSON.stringify({ reason: 'BadDeviceToken' }), { status: 400 });
    expect((await post('/v1/push', { handle: h, push: call() })).status).toBe(410);
    const h2 = await register(token(7));
    answer = () => new Response(JSON.stringify({ reason: 'InternalServerError' }), { status: 500 });
    const r = await post('/v1/push', { handle: h2, push: call() });
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ reason: 'InternalServerError', apnsStatus: 500, apnsId: null });
    answer = () => new Response(null, { status: 200 });
    expect((await post('/v1/push', { handle: h2, push: call() })).status).toBe(200);
  });

  it('only the newest handle of a token works: registering again revokes the earlier ones', async () => {
    const first = await register(token(13));
    clock += 1;
    const second = await register(token(13));
    const r = await post('/v1/push', { handle: first, push: call() });
    expect(r.status).toBe(410);
    expect(await r.json()).toEqual({ reason: 'Revoked' });
    expect((await post('/v1/push', { handle: second, push: call() })).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it('revoke: a handle the app or server gives up stops working', async () => {
    const h = await register(token(8));
    expect((await post('/v1/revoke', { handle: h })).status).toBe(200);
    clock += 1;
    expect((await post('/v1/push', { handle: h, push: call() })).status).toBe(410);
    expect((await post('/v1/revoke', { handle: 'v1.AAAA' })).status).toBe(410);
  });
});

describe('rate limits', () => {
  it('per token: 10 pushes a minute, again after the window', async () => {
    const max = LIMITS.pushPerToken[0]!.max;
    const handles = [await register(token(9)), await register(token(9))];
    for (let i = 0; i < max; i++) expect((await post('/v1/push', { handle: handles[i % 2], push: call() }, `198.51.100.${i}`)).status).toBe(200);
    // Another handle of the same token, from another address: still the same token's limit.
    const r = await post('/v1/push', { handle: handles[0], push: call() }, '192.0.2.99');
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual({ reason: 'TooManyRequests' });
    expect((await post('/v1/push', { handle: await register(token(10)), push: call() })).status).toBe(200);
    clock += 60_000;
    expect((await post('/v1/push', { handle: handles[0], push: call() })).status).toBe(200);
  });

  it('per source address (IPv6 per /64), before anything else is read', async () => {
    const max = LIMITS.pushPerSource[0]!.max;
    for (let i = 0; i < max; i++) expect((await post('/v1/push', { handle: 'v1.AAAA', push: call() }, `2001:db8:1:2::${i.toString(16)}`)).status).toBe(410);
    expect((await post('/v1/push', { handle: 'v1.AAAA', push: call() }, '2001:db8:1:2:ffff::1')).status).toBe(429);
    expect((await post('/v1/push', { handle: 'v1.AAAA', push: call() }, '2001:db8:1:3::1')).status).toBe(410);
    expect(sourceKey('203.0.113.7')).toBe('203.0.113.7');
    expect(sourceKey('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
  });

  it('registrations per source', async () => {
    const max = LIMITS.registerPerSource[0]!.max;
    for (let i = 0; i < max; i++) await register(token(100 + i), 'sandbox', '203.0.113.50');
    expect((await post('/v1/register', { token: token(11), environment: 'sandbox' }, '203.0.113.50')).status).toBe(429);
  });
});

describe('logging', () => {
  it('never logs a token, a handle, a payload or an address', async () => {
    const h = await register(token(12));
    await post('/v1/push', { handle: h, push: call() });
    await post('/v1/push', { handle: h, push: call({ mode: 'x' }) });
    const all = logs.join('\n');
    expect(logs).toEqual(['POST /v1/register 200', 'POST /v1/push 200', 'POST /v1/push 400 BadPayload']);
    for (const secret of [token(12), h, 'kX3v9QpL2mTa', 'a41d07c95e2b8f63', '203.0.113.7']) expect(all).not.toContain(secret);
  });

  it('health answers without touching state', async () => {
    const r = await relay(new Request('https://relay.test/v1/health'), '203.0.113.7');
    expect(await r.json()).toMatchObject({ ok: true, app: 'HomeCall push relay' });
    expect(state.records.size).toBe(0);
    expect((await relay(new Request('https://relay.test/other'), '1.2.3.4')).status).toBe(404);
  });
});
