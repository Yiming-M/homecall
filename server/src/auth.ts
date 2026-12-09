import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ClientPlatform, PushEnvironment, Role } from '../../shared/protocol.ts';
import type { PushRegistration } from './push.ts';
import { JsonFile } from './store.ts';

export interface PairedDevice {
  id: string;
  name: string;
  role: Role;
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number | null;
  userAgent: string | null;
  /** Sent by the client at pairing; absent when it sent none (every device paired before protocol 1 is web). */
  platform?: ClientPlatform;
  /**
   * The app's VoIP push registration from PUT /api/push (protocol 2): its APNs token (hex, direct mode) or the push
   * relay's handle for it (relay mode, server/src/push.ts). Never logged or listed.
   */
  push?: PushRegistration & { updatedAt: number };
}

/** A device as listed to the admin API and the app: no token hash, and of the push token only whether there is one. */
export type ListedDevice = Omit<PairedDevice, 'tokenHash' | 'push'> & { push?: { environment: PushEnvironment; updatedAt: number } };

interface PairingCode {
  role: Role;
  expiresAt: number;
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L ambiguity
const CODE_LENGTH = 8;
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_FAILURES = 20;
const FAILURE_WINDOW_MS = 10 * 60 * 1000;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function normaliseCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export class Auth {
  private readonly store: JsonFile<{ devices: PairedDevice[] }>;
  private devices: PairedDevice[];
  private readonly codes = new Map<string, PairingCode>();
  private failures: number[] = [];
  readonly adminKey: string;
  private lastSeenDirty = false;

  constructor(dataDir: string) {
    this.store = new JsonFile(dataDir, 'devices.json', () => ({ devices: [] }));
    this.devices = this.store.read().devices;
    // Local admin key: lets the CLI on this Mac create pairing codes. Never sent to browsers.
    const keyFile = join(dataDir, 'admin.key');
    if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString('base64url'), { mode: 0o600 });
    this.adminKey = readFileSync(keyFile, 'utf8').trim();
    setInterval(() => this.flushLastSeen(), 60_000).unref();
  }

  createPairingCode(role: Role): { code: string; expiresAt: number } {
    let code = '';
    for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    const expiresAt = Date.now() + CODE_TTL_MS;
    this.codes.set(code, { role, expiresAt });
    return { code, expiresAt };
  }

  /** Exchanges a one-time pairing code for a long-lived device token. */
  pair(rawCode: string, name: string, userAgent: string | null, platform?: ClientPlatform): { token: string; device: PairedDevice } | { error: string; key: string } {
    const now = Date.now();
    this.failures = this.failures.filter((t) => now - t < FAILURE_WINDOW_MS);
    if (this.failures.length >= MAX_FAILURES) return { error: 'Too many failed attempts. Try again in a few minutes.', key: 'err.pairTooMany' };
    for (const [c, v] of this.codes) if (v.expiresAt < now) this.codes.delete(c);
    const code = normaliseCode(rawCode);
    const entry = this.codes.get(code);
    if (!entry) {
      this.failures.push(now);
      return { error: 'Invalid or expired pairing code.', key: 'err.pairInvalid' };
    }
    this.codes.delete(code);
    const token = randomBytes(32).toString('base64url');
    const device: PairedDevice = {
      id: randomBytes(8).toString('hex'),
      name: name.trim().slice(0, 60) || (entry.role === 'home' ? 'Host Mac receiver' : 'Caller'),
      role: entry.role,
      tokenHash: sha256(token),
      createdAt: now,
      lastSeenAt: now,
      userAgent: userAgent?.slice(0, 300) ?? null,
      ...(platform ? { platform } : {}),
    };
    this.devices.push(device);
    this.save();
    return { token, device };
  }

  verify(token: string | null | undefined): PairedDevice | null {
    if (!token || token.length > 200) return null;
    const hash = Buffer.from(sha256(token), 'hex');
    for (const d of this.devices) {
      const candidate = Buffer.from(d.tokenHash, 'hex');
      if (candidate.length === hash.length && timingSafeEqual(candidate, hash)) {
        d.lastSeenAt = Date.now();
        this.lastSeenDirty = true;
        return d;
      }
    }
    return null;
  }

  verifyAdmin(key: string | null | undefined): boolean {
    if (!key) return false;
    const a = Buffer.from(sha256(key));
    const b = Buffer.from(sha256(this.adminKey));
    return timingSafeEqual(a, b);
  }

  list(): ListedDevice[] {
    return this.devices.map(({ tokenHash: _t, push, ...rest }) => ({ ...rest, ...(push ? { push: { environment: push.environment, updatedAt: push.updatedAt } } : {}) }));
  }

  /** The device's push registration (token or relay handle) and its environment, if it registered one. */
  pushTarget(id: string): PushRegistration | null {
    const push = this.devices.find((d) => d.id === id)?.push;
    if (!push) return null;
    const { updatedAt: _u, ...target } = push;
    return target;
  }

  /**
   * Stores a device's push token, or relay handle (`{ handle }`). The same token on another device record (the phone
   * was paired again without revoking the old pairing) is removed there, so the phone is not woken for calls to the
   * old record; relay handles differ at every registration, so this applies to tokens only.
   * Returns the ids of the records it was removed from.
   */
  setPush(id: string, token: string | { handle: string }, environment: PushEnvironment): string[] {
    const device = this.devices.find((d) => d.id === id);
    if (!device) return [];
    const reg: PushRegistration = typeof token === 'string' ? { token, environment } : { handle: token.handle, environment };
    const others = reg.token ? this.devices.filter((d) => d !== device && d.push?.token === reg.token) : [];
    for (const d of others) delete d.push;
    if (device.push && device.push.token === reg.token && device.push.handle === reg.handle && device.push.environment === environment && !others.length) return [];
    device.push = { ...reg, updatedAt: Date.now() };
    this.save();
    return others.map((d) => d.id);
  }

  /** Removes a device's push registration; with `target`, only if it is still that one (APNs or the relay said it is gone). */
  clearPush(id: string, target?: string): boolean {
    const device = this.devices.find((d) => d.id === id);
    if (!device?.push || (target !== undefined && (device.push.token ?? device.push.handle) !== target)) return false;
    delete device.push;
    this.save();
    return true;
  }

  revoke(id: string): boolean {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => d.id !== id);
    if (this.devices.length === before) return false;
    this.save();
    return true;
  }

  private flushLastSeen(): void {
    if (this.lastSeenDirty) this.save();
  }

  private save(): void {
    this.lastSeenDirty = false;
    this.store.write({ devices: this.devices });
  }
}
