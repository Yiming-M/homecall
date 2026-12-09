// How VoIP pushes leave this server (docs/protocol.md section 10): `direct` to APNs with this server's own key, or
// `relay` through HomeCall's push relay (relay/README.md), which holds the key. In relay mode the app registers its
// token with the relay and gives this server only a sealed handle.
import type { CallPush, PushEnvironment, PushInfo } from '../../shared/protocol.ts';
import { type Apns, apnsFromConfig, type PushResult } from './apns.ts';
import type { Config } from './config.ts';

/** A device's push registration as stored: an APNs token (direct mode) or a relay handle (relay mode). */
export interface PushRegistration {
  token?: string;
  handle?: string;
  environment: PushEnvironment;
}

export interface PushSender {
  readonly mode: 'direct' | 'relay';
  /** What the app is told in `welcome` (protocol 3). */
  readonly info: PushInfo;
  /** For the startup log line and the admin status. */
  readonly description: string;
  /** Whether this sender can push to the registration. */
  accepts(r: PushRegistration): boolean;
  /** Never throws: a failure is a result with status 0. Status 410 means the registration is gone. */
  send(r: PushRegistration, payload: CallPush): Promise<PushResult>;
  close(): void;
}

export class DirectPush implements PushSender {
  readonly mode = 'direct';
  readonly info: PushInfo = { mode: 'direct' };
  readonly description: string;
  readonly apns: Apns;
  constructor(apns: Apns) {
    this.apns = apns;
    this.description = `direct, ${apns.environment}, topic ${apns.topic}, ${apns.origin}`;
  }
  accepts(r: PushRegistration) {
    return Boolean(r.token) && r.environment === this.apns.environment;
  }
  send(r: PushRegistration, payload: CallPush) {
    return this.apns.send(r.token!, payload);
  }
  close() {
    this.apns.close();
  }
}

const RELAY_TIMEOUT_MS = 10_000;

export class RelayPush implements PushSender {
  readonly mode = 'relay';
  readonly info: PushInfo;
  readonly description: string;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    this.info = { mode: 'relay', relay: url };
    this.description = `relay ${url}`;
  }
  accepts(r: PushRegistration) {
    return Boolean(r.handle);
  }
  async send(r: PushRegistration, payload: CallPush): Promise<PushResult> {
    try {
      const res = await fetch(`${this.url}/v1/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ handle: r.handle, push: payload }),
        signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
      });
      const b = (await res.json().catch(() => ({}))) as { reason?: string; apnsId?: string };
      return { status: res.status, reason: b.reason ?? null, apnsId: b.apnsId ?? null };
    } catch (err) {
      return { status: 0, reason: (err as Error).name === 'TimeoutError' ? 'timeout' : (err as Error).message, apnsId: null };
    }
  }
  close() {}
}

/**
 * The sender from the configuration, or null when there is none: direct mode without a key file, relay mode without a
 * relay URL. Throws if the configuration is invalid or the key cannot be read.
 */
export function pushFromConfig(c: Pick<Config, 'apns' | 'push'>): PushSender | null {
  if (c.push.mode === 'direct') {
    const apns = apnsFromConfig(c.apns);
    return apns && new DirectPush(apns);
  }
  if (c.push.mode !== 'relay') throw new Error(`HOMECALL_PUSH_MODE must be direct or relay, not "${c.push.mode}"`);
  if (!c.push.relayUrl) return null;
  const u = new URL(c.push.relayUrl);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)))
    throw new Error('HOMECALL_PUSH_RELAY_URL must be https (http only on this Mac, for tests)');
  return new RelayPush(c.push.relayUrl.replace(/\/+$/, ''));
}
