// Cloudflare Worker entry: secrets and bindings from wrangler.toml (DEPLOY.md), state in Durable Objects.
import { DurableObject } from 'cloudflare:workers';
import { Apns } from './apns.ts';
import { handleKeys } from './handle.ts';
import { createRelay } from './relay.ts';
import { applyHit, emptyRecord, type HitResult, type KeyRecord, type Limit, type RelayState } from './state.ts';

export interface Env {
  /** 32 random bytes, base64url (`wrangler secret put RELAY_SECRET`). Seals every handle: changing it voids them all. */
  RELAY_SECRET: string;
  /** The APNs .p8 key, PEM (`wrangler secret put APNS_KEY_P8`): production, and sandbox unless a sandbox key is set. */
  APNS_KEY_P8: string;
  APNS_KEY_ID: string;
  /** Optional: a sandbox-only key, when APNS_KEY_P8 is for production only. */
  APNS_SANDBOX_KEY_P8?: string;
  APNS_SANDBOX_KEY_ID?: string;
  APNS_TEAM_ID: string;
  /** Comma-separated APNs topics handles may be for; the first is the default. */
  APNS_TOPICS: string;
  /** Local runs only: a fake APNs instead of Apple's hosts. */
  APNS_URL_SANDBOX?: string;
  APNS_URL_PRODUCTION?: string;
  COUNTERS: DurableObjectNamespace<Counter>;
}

/** One rate-limit key (a source address or a token id): its counters and revocation, strongly consistent. */
export class Counter extends DurableObject<Env> {
  async hit(limits: Limit[], now: number): Promise<HitResult> {
    const r = (await this.ctx.storage.get<KeyRecord>('r')) ?? emptyRecord();
    const out = applyHit(r, limits, now);
    if (out.allowed) await this.ctx.storage.put('r', r);
    return out;
  }
  async revoke(at: number): Promise<void> {
    const r = (await this.ctx.storage.get<KeyRecord>('r')) ?? emptyRecord();
    r.revokedBefore = Math.max(r.revokedBefore, at);
    await this.ctx.storage.put('r', r);
  }
}

class DurableState implements RelayState {
  constructor(private readonly ns: DurableObjectNamespace<Counter>) {}
  private stub(key: string) {
    return this.ns.get(this.ns.idFromName(key));
  }
  hit(key: string, limits: readonly Limit[], now: number) {
    return this.stub(key).hit([...limits], now);
  }
  revoke(key: string, at: number) {
    return this.stub(key).revoke(at);
  }
}

let relay: { secret: string; handle: ReturnType<typeof createRelay> } | null = null;

async function relayFor(env: Env) {
  if (relay?.secret === env.RELAY_SECRET) return relay.handle;
  // `wrangler secret put NAME < file` keeps the file's final newline.
  const secret = env.RELAY_SECRET.trim();
  const apns = new Apns({
    key: { keyPem: env.APNS_KEY_P8, keyId: env.APNS_KEY_ID.trim() },
    sandboxKey: env.APNS_SANDBOX_KEY_P8 && env.APNS_SANDBOX_KEY_ID ? { keyPem: env.APNS_SANDBOX_KEY_P8, keyId: env.APNS_SANDBOX_KEY_ID.trim() } : undefined,
    teamId: env.APNS_TEAM_ID,
    urls: { sandbox: env.APNS_URL_SANDBOX || undefined, production: env.APNS_URL_PRODUCTION || undefined },
  });
  const topics = env.APNS_TOPICS.split(',').map((s) => s.trim()).filter(Boolean);
  relay = { secret: env.RELAY_SECRET, handle: createRelay({ keys: await handleKeys(secret), apns, state: new DurableState(env.COUNTERS), topics }) };
  return relay.handle;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return (await relayFor(env))(req, req.headers.get('cf-connecting-ip') ?? 'unknown');
  },
} satisfies ExportedHandler<Env>;
