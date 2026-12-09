// The relay's HTTP API (README.md): register a device token for a handle, push to a handle, revoke a handle.
// Runtime-neutral: Request in, Response out; the Worker entry (worker.ts) supplies keys, APNs and state.
import type { Apns, ApnsResult } from './apns.ts';
import { type HandleKeys, open, seal, tokenId } from './handle.ts';
import type { Limit, RelayState } from './state.ts';

export const RELAY_VERSION = '0.1.0';

/** Limits per fixed window. A family's devices share their home's address; one device registers at every connection. */
export const LIMITS = {
  registerPerSource: [{ windowSec: 600, max: 60 }, { windowSec: 86_400, max: 600 }],
  registerPerToken: [{ windowSec: 3600, max: 60 }],
  pushPerSource: [{ windowSec: 60, max: 60 }, { windowSec: 86_400, max: 2000 }],
  pushPerToken: [{ windowSec: 60, max: 10 }, { windowSec: 86_400, max: 200 }],
  revokePerSource: [{ windowSec: 600, max: 60 }],
} satisfies Record<string, Limit[]>;

const MAX_BODY = 2048;
const TOKEN = /^(?:[0-9a-fA-F]{2}){32,100}$/;
const CALL_ID = /^[A-Za-z0-9_-]{6,64}$/;
const PARTICIPANT = /^(?:home|[A-Za-z0-9_-]{4,64})$/;
const MODES = ['video', 'audio', 'intercom'];
/** How far `ringUntil` may be from the relay's clock: servers' clocks and ring timeouts differ a little. */
const RING_UNTIL_PAST_MS = 2 * 60_000;
const RING_UNTIL_FUTURE_MS = 10 * 60_000;

export interface RelayDeps {
  keys: HandleKeys;
  apns: Pick<Apns, 'send'>;
  state: RelayState;
  /** APNs topics a handle may be for; the first is the default. */
  topics: string[];
  now?: () => number;
  /** One line per request, never with a token, a handle, a payload or an address. */
  log?: (line: string) => void;
}

export interface CallPush {
  callId: string;
  callerId: string;
  mode: string;
  ringUntil: number;
}

class Refused extends Error {
  readonly status: number;
  readonly reason: string;
  constructor(status: number, reason: string) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

const json = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** IPv6 clients are limited per /64, since one host can hold a whole /64. */
export function sourceKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  const parts = ip.split('::')[0]!.split(':');
  return `${parts.slice(0, 4).join(':')}::/64`;
}

export function createRelay(d: RelayDeps) {
  const now = d.now ?? Date.now;
  const log = d.log ?? ((l: string) => console.log(l));

  async function limit(key: string, limits: readonly Limit[]) {
    const r = await d.state.hit(key, limits, now());
    if (!r.allowed) throw new Refused(429, 'TooManyRequests');
    return r;
  }

  async function body(req: Request): Promise<Record<string, unknown>> {
    if (!(req.headers.get('content-type') ?? '').startsWith('application/json')) throw new Refused(415, 'NotJson');
    const text = await req.text();
    if (text.length > MAX_BODY) throw new Refused(413, 'TooLarge');
    let o: unknown;
    try {
      o = JSON.parse(text);
    } catch {
      throw new Refused(400, 'BadJson');
    }
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Refused(400, 'BadJson');
    return o as Record<string, unknown>;
  }

  const exactKeys = (o: object, keys: string[]) => Object.keys(o).length === keys.length && keys.every((k) => k in o);

  /** The only payload the relay sends: HomeCall's incoming-call push (docs/protocol.md section 10), checked field by field. */
  function callPush(p: unknown): CallPush {
    if (!p || typeof p !== 'object' || Array.isArray(p) || !exactKeys(p, ['callId', 'callerId', 'mode', 'ringUntil'])) throw new Refused(400, 'BadPayload');
    const c = p as Record<string, unknown>;
    const t = now();
    if (
      typeof c.callId !== 'string' ||
      !CALL_ID.test(c.callId) ||
      typeof c.callerId !== 'string' ||
      !PARTICIPANT.test(c.callerId) ||
      typeof c.mode !== 'string' ||
      !MODES.includes(c.mode) ||
      typeof c.ringUntil !== 'number' ||
      !Number.isInteger(c.ringUntil) ||
      c.ringUntil < t - RING_UNTIL_PAST_MS ||
      c.ringUntil > t + RING_UNTIL_FUTURE_MS
    )
      throw new Refused(400, 'BadPayload');
    return { callId: c.callId, callerId: c.callerId, mode: c.mode, ringUntil: c.ringUntil };
  }

  async function openHandle(h: unknown) {
    const s = typeof h === 'string' ? await open(d.keys, h) : null;
    // A handle this relay cannot open is gone for good (altered, or sealed under an earlier secret): the server forgets it
    // and the app registers again at its next connection.
    if (!s || !d.topics.includes(s.topic)) throw new Refused(410, 'BadHandle');
    return { sealed: s, id: await tokenId(d.keys, s) };
  }

  async function register(req: Request, source: string) {
    await limit(`r:${source}`, LIMITS.registerPerSource);
    const b = await body(req);
    const topic = b.topic === undefined ? d.topics[0]! : b.topic;
    if (
      !exactKeys(b, b.topic === undefined ? ['token', 'environment'] : ['token', 'environment', 'topic']) ||
      typeof b.token !== 'string' ||
      !TOKEN.test(b.token) ||
      (b.environment !== 'sandbox' && b.environment !== 'production') ||
      typeof topic !== 'string' ||
      !d.topics.includes(topic)
    )
      throw new Refused(400, 'BadRequest');
    const s = { token: b.token.toLowerCase(), environment: b.environment, topic } as const;
    const id = `t:${await tokenId(d.keys, s)}`;
    await limit(id, LIMITS.registerPerToken);
    // Only the newest handle of a token works: one given to a server the app has since left, or leaked, stops working.
    const t = now();
    await d.state.revoke(id, t - 1);
    return json(200, { handle: await seal(d.keys, { ...s, issuedAt: t }) });
  }

  async function push(req: Request, source: string) {
    await limit(`p:${source}`, LIMITS.pushPerSource);
    const b = await body(req);
    if (!exactKeys(b, ['handle', 'push'])) throw new Refused(400, 'BadRequest');
    const payload = callPush(b.push);
    const { sealed, id } = await openHandle(b.handle);
    const r = await limit(`t:${id}`, LIMITS.pushPerToken);
    if (sealed.issuedAt <= r.revokedBefore) throw new Refused(410, 'Revoked');
    const a: ApnsResult = await d.apns.send(sealed.token, sealed.environment, sealed.topic, payload);
    // Apple: forget the token on 410, or on 400 BadDeviceToken (also a sandbox token sent to production).
    if (a.status === 410 || (a.status === 400 && a.reason === 'BadDeviceToken')) {
      await d.state.revoke(`t:${id}`, now());
      return json(410, { reason: a.reason ?? 'Unregistered', apnsId: a.apnsId });
    }
    if (a.status === 200) return json(200, { apnsId: a.apnsId });
    return json(502, { reason: a.reason ?? 'NoAnswer', apnsStatus: a.status, apnsId: a.apnsId });
  }

  async function revoke(req: Request, source: string) {
    await limit(`v:${source}`, LIMITS.revokePerSource);
    const b = await body(req);
    if (!exactKeys(b, ['handle'])) throw new Refused(400, 'BadRequest');
    const { id } = await openHandle(b.handle);
    await d.state.revoke(`t:${id}`, now());
    return json(200, { ok: true });
  }

  return async function handle(req: Request, sourceIp: string): Promise<Response> {
    const route = `${req.method} ${new URL(req.url).pathname}`;
    const source = sourceKey(sourceIp);
    let res: Response;
    try {
      if (route === 'GET /v1/health') res = json(200, { ok: true, app: 'HomeCall push relay', version: RELAY_VERSION });
      else if (route === 'POST /v1/register') res = await register(req, source);
      else if (route === 'POST /v1/push') res = await push(req, source);
      else if (route === 'POST /v1/revoke') res = await revoke(req, source);
      else res = json(404, { reason: 'NotFound' });
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      res = json(err.status, { reason: err.reason });
    }
    if (route !== 'GET /v1/health') log(`${route} ${res.status}${res.status === 200 ? '' : ` ${((await res.clone().json()) as { reason?: string }).reason ?? ''}`}`);
    return res;
  };
}
