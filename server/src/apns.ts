import { createPrivateKey, type KeyObject, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http2 from 'node:http2';
import type { PushEnvironment } from '../../shared/protocol.ts';
import type { Config } from './config.ts';

const HOSTS: Record<PushEnvironment, string> = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
};
/** APNs accepts a provider token for an hour and refuses new ones more often than every 20 minutes. */
const PROVIDER_TOKEN_MS = 40 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** A pooled connection unused this long may have died without notice (dropped by APNs or a NAT): a new one is opened. */
const IDLE_MS = 5 * 60_000;

export interface ApnsOptions {
  key: KeyObject;
  keyId: string;
  teamId: string;
  environment: PushEnvironment;
  topic: string;
  /** Overrides the host for the environment (tests: a fake APNs server, plain HTTP/2). */
  url?: string;
}

/** What APNs answered. `status` 0: no answer (connection failed or timed out), `reason` says why. */
export interface PushResult {
  status: number;
  reason: string | null;
  apnsId: string | null;
}

/** Answers after which the token must be forgotten (Apple: "Handling notification responses from APNs"). */
export const tokenGone = (r: PushResult) => r.status === 410 || (r.status === 400 && r.reason === 'BadDeviceToken');

/**
 * The APNs client from the configuration, or null when no key is configured (test instances,
 * instances without push). Throws if the configuration is incomplete or the key cannot be read.
 */
export function apnsFromConfig(c: Config['apns']): Apns | null {
  if (!c.keyFile) return null;
  if (!c.keyId || !c.teamId) throw new Error('HOMECALL_APNS_KEY_FILE is set but HOMECALL_APNS_KEY_ID or HOMECALL_APNS_TEAM_ID is missing');
  if (c.environment !== 'sandbox' && c.environment !== 'production') throw new Error(`HOMECALL_APNS_ENV must be sandbox or production, not "${c.environment}"`);
  const key = createPrivateKey(readFileSync(c.keyFile));
  return new Apns({ key, keyId: c.keyId, teamId: c.teamId, environment: c.environment, topic: c.topic, url: c.url || undefined });
}

/** Sends VoIP pushes over one HTTP/2 connection with token-based (ES256 JWT) authentication. */
export class Apns {
  readonly environment: PushEnvironment;
  readonly topic: string;
  readonly origin: string;
  private readonly o: ApnsOptions;
  private session: http2.ClientHttp2Session | null = null;
  /** When the session last started a request. */
  private usedAt = 0;
  private providerToken: { value: string; at: number } | null = null;

  constructor(o: ApnsOptions) {
    this.o = o;
    this.environment = o.environment;
    this.topic = o.topic;
    this.origin = o.url ?? HOSTS[o.environment];
  }

  /**
   * Sends one VoIP push to a device token (hex). Never throws: a failure is a result with status 0. A request that
   * fails with its connection before APNs answers (a pooled connection that was reset or closed) is sent once more on
   * a new connection; an answer from APNs, whatever its status, and a timeout are final.
   */
  async send(deviceToken: string, payload: object): Promise<PushResult> {
    const first = await this.attempt(deviceToken, payload);
    return first.connectionLost ? (await this.attempt(deviceToken, payload)).result : first.result;
  }

  private attempt(deviceToken: string, payload: object): Promise<{ result: PushResult; connectionLost: boolean }> {
    return new Promise((resolve) => {
      let done = false;
      let session: http2.ClientHttp2Session | null = null;
      const finish = (r: PushResult, connectionLost = false) => {
        if (done) return;
        done = true;
        if (r.status === 403 && (r.reason === 'ExpiredProviderToken' || r.reason === 'InvalidProviderToken')) this.providerToken = null;
        if (connectionLost && session) this.drop(session);
        resolve({ result: r, connectionLost });
      };
      let req: http2.ClientHttp2Stream;
      try {
        session = this.connect();
        req = session.request({
          ':method': 'POST',
          ':path': `/3/device/${deviceToken}`,
          authorization: `bearer ${this.jwt()}`,
          'apns-topic': this.topic,
          'apns-push-type': 'voip',
          'apns-priority': '10',
          'apns-expiration': '0',
          'content-type': 'application/json',
        });
      } catch (err) {
        return finish({ status: 0, reason: (err as Error).message, apnsId: null }, true);
      }
      let status = 0;
      let apnsId: string | null = null;
      let body = '';
      req.setEncoding('utf8');
      req.setTimeout(REQUEST_TIMEOUT_MS, () => {
        req.close(http2.constants.NGHTTP2_CANCEL);
        finish({ status: 0, reason: 'timeout', apnsId: null });
      });
      req.on('response', (h) => {
        status = Number(h[':status']);
        apnsId = typeof h['apns-id'] === 'string' ? h['apns-id'] : null;
      });
      req.on('data', (chunk: string) => (body += chunk));
      req.on('end', () => {
        let reason: string | null = null;
        if (body) {
          try {
            reason = (JSON.parse(body) as { reason?: string }).reason ?? null;
          } catch {
            reason = body.slice(0, 100);
          }
        }
        finish({ status, reason, apnsId });
      });
      req.on('error', (err) => finish({ status: 0, reason: err.message, apnsId: null }, status === 0));
      // A stream closed with its connection can end without an error (cancelled); after an answer this does nothing.
      req.on('close', () => finish({ status: 0, reason: `stream closed (${req.rstCode})`, apnsId: null }, status === 0));
      req.end(JSON.stringify(payload));
    });
  }

  close(): void {
    this.session?.close();
    this.session = null;
  }

  private connect(): http2.ClientHttp2Session {
    const now = Date.now();
    const idle = now - this.usedAt >= IDLE_MS;
    this.usedAt = now;
    if (this.session && !this.session.closed && !this.session.destroyed && !idle) return this.session;
    if (this.session) this.drop(this.session);
    const s = http2.connect(this.origin);
    const forget = () => {
      if (this.session === s) this.session = null;
    };
    s.on('error', forget);
    s.on('goaway', forget); // Node closes the session once its streams are done
    s.on('close', forget);
    this.session = s;
    return s;
  }

  private drop(s: http2.ClientHttp2Session): void {
    if (this.session === s) this.session = null;
    s.destroy();
  }

  private jwt(): string {
    const now = Date.now();
    if (this.providerToken && now - this.providerToken.at < PROVIDER_TOKEN_MS) return this.providerToken.value;
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'ES256', kid: this.o.keyId })}.${b64({ iss: this.o.teamId, iat: Math.floor(now / 1000) })}`;
    const signature = sign('sha256', Buffer.from(unsigned), { key: this.o.key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    this.providerToken = { value: `${unsigned}.${signature}`, at: now };
    return this.providerToken.value;
  }
}
