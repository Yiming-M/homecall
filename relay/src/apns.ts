// APNs with token authentication (ES256 JWT signed with Web Crypto) over fetch. In a deployed Worker, fetch reaches
// APNs over HTTP/2 through Cloudflare's proxy; local workerd (wrangler dev) speaks HTTP/1.1 only, which APNs
// refuses, so local runs point APNS_URL_* at a fake APNs (README, "Does a Worker reach APNs?").
import { type PushEnvironment, toB64url } from './handle.ts';

export const APNS_HOSTS: Record<PushEnvironment, string> = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
};

/**
 * Provider tokens are issued for fixed 40-minute periods (`iat` rounded down), so every Worker isolate signs the
 * same `iat`: APNs refuses tokens renewed more often than every 20 minutes and accepts one for 60.
 */
export const PROVIDER_TOKEN_PERIOD_MS = 40 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

/** What APNs answered. `status` 0: no answer (network error or timeout), `reason` says why. */
export interface ApnsResult {
  status: number;
  reason: string | null;
  apnsId: string | null;
}

export interface ApnsKey {
  /** The .p8 key: PKCS#8 PEM. */
  keyPem: string;
  keyId: string;
}

export interface ApnsOptions {
  /** The key for production; also for sandbox unless `sandboxKey` is given (a key for both environments). */
  key: ApnsKey;
  /** A key restricted to the sandbox environment (development builds), if the main key is production only. */
  sandboxKey?: ApnsKey;
  teamId: string;
  /** Overrides per environment (tests: a fake APNs). */
  urls?: Partial<Record<PushEnvironment, string>>;
  fetch?: typeof fetch;
  now?: () => number;
}

export async function importApnsKey(pem: string): Promise<CryptoKey> {
  const b64 = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
}

export class Apns {
  private readonly keys: Record<PushEnvironment, ApnsKey & { crypto: Promise<CryptoKey> }>;
  private readonly jwt = new Map<PushEnvironment, { value: string; period: number }>();
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly o: ApnsOptions;

  constructor(o: ApnsOptions) {
    this.o = o;
    const production = { ...o.key, crypto: importApnsKey(o.key.keyPem) };
    this.keys = { production, sandbox: o.sandboxKey ? { ...o.sandboxKey, crypto: importApnsKey(o.sandboxKey.keyPem) } : production };
    this.fetch = o.fetch ?? ((...a) => fetch(...a));
    this.now = o.now ?? Date.now;
  }

  /** One VoIP push. Never throws: a failure is a result with status 0. */
  async send(token: string, environment: PushEnvironment, topic: string, payload: object): Promise<ApnsResult> {
    try {
      const res = await this.fetch(`${this.o.urls?.[environment] ?? APNS_HOSTS[environment]}/3/device/${token}`, {
        method: 'POST',
        headers: {
          authorization: `bearer ${await this.providerToken(environment)}`,
          'apns-topic': topic,
          'apns-push-type': 'voip',
          'apns-priority': '10',
          'apns-expiration': '0',
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await res.text();
      let reason: string | null = null;
      if (text) {
        try {
          reason = (JSON.parse(text) as { reason?: string }).reason ?? null;
        } catch {
          reason = text.slice(0, 100);
        }
      }
      if (res.status === 403 && (reason === 'ExpiredProviderToken' || reason === 'InvalidProviderToken')) this.jwt.delete(environment);
      return { status: res.status, reason, apnsId: res.headers.get('apns-id') };
    } catch (err) {
      return { status: 0, reason: (err as Error).name === 'TimeoutError' ? 'timeout' : (err as Error).message, apnsId: null };
    }
  }

  async providerToken(environment: PushEnvironment): Promise<string> {
    const period = Math.floor(this.now() / PROVIDER_TOKEN_PERIOD_MS);
    const cached = this.jwt.get(environment);
    if (cached?.period === period) return cached.value;
    const key = this.keys[environment];
    const b64 = (o: object) => toB64url(new TextEncoder().encode(JSON.stringify(o)));
    const unsigned = `${b64({ alg: 'ES256', kid: key.keyId })}.${b64({ iss: this.o.teamId, iat: (period * PROVIDER_TOKEN_PERIOD_MS) / 1000 })}`;
    // Web Crypto's ECDSA signature is r || s (IEEE P1363), exactly what JWS ES256 wants.
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await key.crypto, new TextEncoder().encode(unsigned));
    const value = `${unsigned}.${toB64url(new Uint8Array(sig))}`;
    this.jwt.set(environment, { value, period });
    return value;
  }
}
