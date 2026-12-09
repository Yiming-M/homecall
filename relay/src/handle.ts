// Push handles: the APNs device token sealed with AES-256-GCM under the relay's secret, so a home server can
// ask for pushes to a device without ever seeing its token. Web Crypto only (Workers, Node 22+, Deno).

export type PushEnvironment = 'sandbox' | 'production';

/** What a handle carries. `issuedAt` (ms) lets the relay revoke every handle of a token issued before a time. */
export interface Sealed {
  token: string;
  environment: PushEnvironment;
  topic: string;
  issuedAt: number;
}

export interface HandleKeys {
  seal: CryptoKey;
  id: CryptoKey;
}

const PREFIX = 'v1.';
const AAD = new TextEncoder().encode('homecall-relay handle v1');
const enc = new TextEncoder();

/** Both keys from the relay secret (32 random bytes, base64url), through HKDF with separate labels. */
export async function handleKeys(secret: string): Promise<HandleKeys> {
  const raw = fromB64url(secret);
  if (raw.length < 32) throw new Error('RELAY_SECRET must be at least 32 bytes, base64url');
  const master = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  const hkdf = (info: string) => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(info) });
  return {
    seal: await crypto.subtle.deriveKey(hkdf('homecall-relay seal v1'), master, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
    id: await crypto.subtle.deriveKey(hkdf('homecall-relay id v1'), master, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']),
  };
}

export async function seal(keys: HandleKeys, s: Sealed): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = enc.encode(JSON.stringify({ t: s.token, e: s.environment === 'production' ? 'p' : 's', p: s.topic, i: s.issuedAt }));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, keys.seal, plain));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return PREFIX + toB64url(out);
}

/** The handle's contents, or null if it is malformed or was not sealed with this secret (or was altered). */
export async function open(keys: HandleKeys, handle: string): Promise<Sealed | null> {
  if (!handle.startsWith(PREFIX) || handle.length > 600) return null;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = fromB64url(handle.slice(PREFIX.length));
  } catch {
    return null;
  }
  if (bytes.length < 12 + 16) return null;
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: AAD }, keys.seal, bytes.slice(12));
  } catch {
    return null;
  }
  const o = JSON.parse(new TextDecoder().decode(plain)) as { t: string; e: 's' | 'p'; p: string; i: number };
  return { token: o.t, environment: o.e === 'p' ? 'production' : 'sandbox', topic: o.p, issuedAt: o.i };
}

/**
 * A stable pseudonymous id for a device token (HMAC under the relay secret): the key for its rate limits and its
 * revocation, the same for every handle of the token. Reveals nothing about the token.
 */
export async function tokenId(keys: HandleKeys, s: Pick<Sealed, 'token' | 'environment' | 'topic'>): Promise<string> {
  const mac = await crypto.subtle.sign('HMAC', keys.id, enc.encode(`${s.environment}:${s.topic}:${s.token.toLowerCase()}`));
  return toB64url(new Uint8Array(mac).slice(0, 16));
}

export function toB64url(b: Uint8Array): string {
  let s = '';
  for (const c of b) s += String.fromCharCode(c);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
