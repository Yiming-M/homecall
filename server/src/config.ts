import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Minimal .env loader (KEY=VALUE lines). Real environment variables take precedence. */
export function loadDotEnv(file: string): void {
  if (!existsSync(file)) return;
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv(process.env.HOMECALL_ENV_FILE ?? join(ROOT, '.env'));

const env = (k: string, d = ''): string => process.env[k]?.trim() || d;
const int = (k: string, d: number): number => {
  const v = Number.parseInt(env(k), 10);
  return Number.isFinite(v) ? v : d;
};
const bool = (k: string, d: boolean): boolean => {
  const v = env(k).toLowerCase();
  if (!v) return d;
  return ['1', 'true', 'yes', 'on'].includes(v);
};
const list = (k: string): string[] =>
  env(k)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const port = int('HOMECALL_PORT', 47800);

/**
 * HomeCall's push relay (relay/README.md), used in relay mode, from `shared/push-relay.json`: the one place to set it,
 * also read by the iPhone app's build (VoIPPush.relay). Empty until the relay is deployed (relay/DEPLOY.md): until
 * then a server in relay mode sends no pushes.
 */
export const DEFAULT_PUSH_RELAY_URL: string = JSON.parse(readFileSync(join(ROOT, 'shared', 'push-relay.json'), 'utf8')).url;

export const config = {
  version: '1.0.0',
  hostname: hostname(),
  host: env('HOMECALL_HOST', '127.0.0.1'),
  port,
  dataDir: resolve(env('HOMECALL_DATA_DIR', join(ROOT, 'data'))),
  webDist: join(ROOT, 'web', 'dist'),
  publicUrl: env('HOMECALL_PUBLIC_URL'),
  receiverUrl: `http://127.0.0.1:${port}/home`,
  nativeHelper: env('HOMECALL_NATIVE_HELPER', join(ROOT, 'native', 'bin', 'homecall-audio')),
  sounds: { ring: join(ROOT, 'sounds', 'ringtone.wav'), chime: join(ROOT, 'sounds', 'chime.wav') },
  connectTimeoutSec: int('HOMECALL_CONNECT_TIMEOUT', 30),
  reconnectGraceSec: int('HOMECALL_RECONNECT_GRACE', 30),
  /** How long a device being rung (or calling) may vanish before the call ends as unavailable/cancelled. */
  ringGraceSec: int('HOMECALL_RING_GRACE', 15),
  /**
   * After the backend starts (e.g. at login via the LaunchAgent), open the receiver page if none has
   * connected within this many seconds. 0 disables. Also needs the "auto-open receiver" setting on.
   */
  openReceiverOnStartSec: int('HOMECALL_OPEN_RECEIVER_ON_START', 20),
  /** After a VoIP push for an incoming call, how long the device has to connect before the call ends as unavailable. */
  pushWaitSec: int('HOMECALL_PUSH_WAIT', 10),
  /**
   * How pushes reach APNs (server/src/push.ts): `direct` with this server's own APNs key (below), or `relay` through
   * HomeCall's push relay, which holds the key. Default: direct when a key file is configured, else relay.
   */
  push: {
    mode: env('HOMECALL_PUSH_MODE', env('HOMECALL_APNS_KEY_FILE') ? 'direct' : 'relay'),
    relayUrl: env('HOMECALL_PUSH_RELAY_URL', DEFAULT_PUSH_RELAY_URL),
  },
  /**
   * APNs for VoIP pushes (docs/keys.md). With no key file, no pushes are sent. The key file is a path;
   * the key itself never goes into the environment, a log or git.
   */
  apns: {
    keyFile: env('HOMECALL_APNS_KEY_FILE'),
    keyId: env('HOMECALL_APNS_KEY_ID'),
    teamId: env('HOMECALL_APNS_TEAM_ID'),
    /** The environment the key is for: `sandbox` (staging) or `production`. Tokens of the other environment get no pushes. */
    environment: env('HOMECALL_APNS_ENV'),
    topic: env('HOMECALL_APNS_TOPIC', 'com.example.homecall.voip'),
    /** Overrides the APNs host (tests: a local fake APNs server). */
    url: env('HOMECALL_APNS_URL'),
  },
  /** Disable native audio side-effects entirely (CI / automated tests on shared machines). */
  nativeDryRun: bool('HOMECALL_NATIVE_DRY_RUN', false),
  turn: {
    enabled: bool('HOMECALL_TURN_ENABLED', true),
    binary: env('HOMECALL_TURN_BINARY', ['/opt/homebrew/bin/turnserver', '/usr/local/bin/turnserver'].find(existsSync) ?? ''),
    host: env('HOMECALL_TURN_HOST'), // auto-detected from Tailscale when empty
    port: int('HOMECALL_TURN_PORT', 3478),
    minPort: int('HOMECALL_TURN_MIN_PORT', 49160),
    maxPort: int('HOMECALL_TURN_MAX_PORT', 49200),
    secret: env('HOMECALL_TURN_SECRET'),
    ttlSec: int('HOMECALL_TURN_TTL', 12 * 3600),
  },
  tailscaleBinary: env(
    'HOMECALL_TAILSCALE_BIN',
    ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale'].find(existsSync) ?? 'tailscale',
  ),
  /** ICE candidates from these networks are dropped (e.g. the ZeroTier range) so media prefers Tailscale. */
  iceBlockCidrs: list('HOMECALL_ICE_BLOCK_CIDRS'),
  iceTransportPolicy: (env('HOMECALL_ICE_POLICY', 'all') === 'relay' ? 'relay' : 'all') as RTCIceTransportPolicy,
  /** Optional extra gate: Tailscale logins allowed through Tailscale Serve (Tailscale-User-Login header). */
  allowedTailscaleLogins: list('HOMECALL_ALLOWED_TS_LOGINS'),
  defaults: {
    ringVolume: Math.min(1, Math.max(0, int('HOMECALL_RING_VOLUME', 60) / 100)),
    ringTimeoutSec: int('HOMECALL_RING_TIMEOUT', 45),
    autoOpenReceiver: bool('HOMECALL_AUTO_OPEN_RECEIVER', true),
  },
};

export type Config = typeof config;
