// Types shared by the HomeCall backend and web client, plus the protocol constants. Only types
// and plain constants (no other runtime code), so Node's type stripping and Vite both consume it.
// The protocol is described in docs/protocol.md; message samples are in shared/samples/.

/**
 * Protocol version this build speaks (`hello.protocol`, `welcome.protocol`, `/api/health`). 2 adds push wake-up;
 * 3 adds the host Mac's name (`settings.hostName`) and keep-awake (`settings.keepAwake`, `home.power`).
 */
export const PROTOCOL_VERSION = 3;
/** Oldest client protocol the server still accepts; older clients are closed with `upgradeRequired`. */
export const MIN_PROTOCOL_VERSION = 1;

/** WebSocket close codes sent by the server. Only `unauthorized` means the pairing is gone. */
export const CloseCode = {
  /** Another receiver page took over (role 'home'). Do not reconnect automatically. */
  replaced: 4000,
  /** Token unknown or the device was revoked. Forget the token and pair again. */
  unauthorized: 4401,
  /** No valid `hello` within the hello timeout, or the first message was not `hello`. Reconnect. */
  helloTimeout: 4408,
  /** The client's protocol is older than MIN_PROTOCOL_VERSION. Do not reconnect; ask for an update. */
  upgradeRequired: 4426,
} as const;

export type ClientPlatform = 'ios' | 'ipados' | 'macos' | 'web';

/** APNs environment of a push token: development builds (Xcode) have sandbox tokens, TestFlight and App Store builds production ones. */
export type PushEnvironment = 'sandbox' | 'production';

/**
 * How the server sends VoIP pushes (`welcome.push`, docs/protocol.md section 10). `direct`: it has its own APNs key and
 * takes the app's token. `relay`: the app registers its token with the push relay at `relay` and gives the server the
 * handle it gets back. `off`: no pushes. Absent (servers before 1.0.0): direct, or off when it has no key.
 */
export interface PushInfo {
  mode: 'direct' | 'relay' | 'off';
  relay?: string;
}

/**
 * The VoIP push the server sends for an incoming call (protocol 2, docs/protocol.md section 10). The
 * minimum to show the call: no names, the app looks the caller up in its cached directory.
 */
export interface CallPush {
  callId: string;
  /** Participant key of the caller: 'home' or a device id. */
  callerId: string;
  mode: CallMode;
  /** When the call stops ringing (server clock, ms). */
  ringUntil: number;
}

/** Optional client description in `hello` (logs and diagnostics). */
export interface ClientInfo {
  platform: ClientPlatform;
  appVersion?: string;
}

export type Role = 'caller' | 'home';
export type CallSide = 'caller' | 'callee';
export type CallMode = 'video' | 'audio' | 'intercom';
export type CallPhase = 'ringing' | 'connecting' | 'connected' | 'reconnecting' | 'ended' | 'failed';
export type EndReason =
  | 'hangup-caller'
  | 'hangup-callee'
  | 'declined'
  | 'cancelled'
  | 'no-answer'
  | 'busy'
  | 'media-timeout'
  | 'connection-lost'
  | 'receiver-unavailable'
  | 'unavailable' // target device offline / its HomeCall page closed
  | 'do-not-disturb'
  | 'server-restart'
  | 'error';

// ---- Native (Core Audio / AVFoundation) view of the host Mac ---------------------------

export interface Level<T> {
  supported: boolean;
  settable: boolean;
  value: T | null;
}

export interface NativeAudioDevice {
  id: number;
  uid: string;
  name: string;
  manufacturer: string | null;
  transport: string;
  inputChannels: number;
  outputChannels: number;
  alive: boolean;
  running: boolean;
  canBeDefaultInput: boolean;
  canBeDefaultOutput: boolean;
  canBeDefaultSystemOutput: boolean;
  outputVolume?: Level<number>;
  outputMute?: Level<boolean>;
}

export interface NativeCamera {
  uid: string;
  name: string;
  model: string;
  manufacturer: string;
  connected: boolean;
  suspended: boolean;
  inUse: boolean;
  kind: string;
  continuity?: boolean; // iPhone/iPad used as Continuity Camera
}

export interface NativeSnapshot {
  audio: {
    devices: NativeAudioDevice[];
    defaultInput: string | null;
    defaultOutput: string | null;
    defaultSystemOutput: string | null;
  };
  cameras: NativeCamera[];
  updatedAt: number;
}

// ---- Browser view (the receiver page running on the host Mac) --------------------------

export type MediaKind = 'audioinput' | 'audiooutput' | 'videoinput';
export type PermissionValue = 'granted' | 'denied' | 'prompt' | 'unknown';

export interface BrowserDevice {
  deviceId: string;
  kind: MediaKind;
  label: string;
}

export interface ReceiverStatus {
  connected: boolean;
  activated: boolean; // user clicked "Activate" (audio unlocked + permissions requested)
  audioUnlocked: boolean;
  browser: string | null;
  micPermission: PermissionValue;
  cameraPermission: PermissionValue;
  devices: BrowserDevice[];
  sinkSupported: boolean;
  selected: { audioinput: string | null; videoinput: string | null; audiooutput: string | null }; // labels
  capturing: { mic: boolean; camera: boolean };
  error: string | null;
  updatedAt: number;
}

// ---- Ringing --------------------------------------------------------------------------

export interface RingStatus {
  state: 'idle' | 'ringing' | 'failed';
  sound?: 'ring' | 'chime';
  device?: { uid: string | null; name: string | null };
  startedAt?: number;
  error?: string | null;
  /** Temporary volume/mute override applied so the ring is audible (restored afterwards). */
  override?: {
    deviceName: string | null;
    original: { volume: number | null; muted: boolean | null };
    current: { volume: number | null; muted: boolean | null };
    notes: string[];
  } | null;
}

export interface Settings {
  ringVolume: number; // 0..1
  ensureAudible: boolean; // temporarily unmute / set volume while ringing & in calls
  ringDevice: string; // 'system' (follow default output) or a Core Audio UID
  ringTimeoutSec: number;
  dnd: boolean; // reject incoming calls
  autoOpenReceiver: boolean; // open the receiver page on the host Mac when a call rings
  /** The host Mac's display name, set by its owner; '' = not set: clients show their own word for "host Mac". Protocol 3. */
  hostName: string;
  /** Keep the host Mac awake while HomeCall runs (a power assertion, reported in `HomeState.power`). Protocol 3. */
  keepAwake: boolean;
}

/** The host Mac's power, and HomeCall's keep-awake power assertion (protocol 3). null = no such part, or unknown. */
export interface PowerState {
  /** Has an internal battery or a lid (a MacBook). */
  laptop: boolean | null;
  /** What powers it now. */
  source: 'ac' | 'battery' | 'ups' | null;
  batteryPercent: number | null;
  /** The lid is closed (a MacBook kept running by power and an external display). */
  lidClosed: boolean | null;
  /** Closing the lid now would put it to sleep (no external display or no power). */
  lidSleeps: boolean | null;
  /** The assertion that prevents idle sleep (and sleep on AC power): held, released (keepAwake off), or failed (see `error`). */
  assertion: 'held' | 'released' | 'failed';
  error: string | null;
}

// ---- Calls ----------------------------------------------------------------------------

export interface PathInfo {
  localType: string; // host | srflx | prflx | relay
  remoteType: string;
  protocol: string;
  localAddress: string | null;
  remoteAddress: string | null;
  network: 'tailscale' | 'lan' | 'zerotier' | 'relay' | 'other';
  rttMs: number | null;
}

/** Who can be called. The host Mac is one entry with id 'home'; other devices use their paired id. */
export interface DirectoryEntry {
  id: string;
  name: string;
  kind: 'home' | 'iphone' | 'ipad' | 'mac' | 'other';
  /** ready = will ring and can answer; online = page open but may not ring (sound not enabled / in background);
   *  ring-only = the host Mac rings natively but its receiver page is not ready; push = the app is not connected
   *  (or in the background) and rings through a VoIP push (protocol 2); offline = no HomeCall page open. */
  status: 'ready' | 'online' | 'ring-only' | 'push' | 'offline';
  /** English description (logs, old clients). */
  detail: string;
  /** i18n key for `detail` (web/src/i18n). */
  detailKey: string;
  inCall: boolean;
  dnd: boolean;
}

export interface CallInfo {
  id: string;
  mode: CallMode;
  phase: CallPhase;
  /** Participant keys: 'home' for the host Mac's receiver, otherwise the paired device id. */
  callerId: string;
  callerName: string;
  calleeId: string;
  calleeName: string;
  createdAt: number;
  answeredAt: number | null;
  connectedAt: number | null;
  endedAt: number | null;
  endReason: EndReason | null;
  endMessage: string | null;
  rtc: { caller: string; callee: string };
  media: { caller: { audio: boolean; video: boolean }; callee: { audio: boolean; video: boolean } };
  path: PathInfo | null;
}

export interface HomeState {
  backend: { online: true; version: string; startedAt: number; hostname: string };
  ringer: { available: boolean; error: string | null };
  turn: { state: 'running' | 'disabled' | 'not-installed' | 'starting' | 'error'; host: string | null; error: string | null };
  native: NativeSnapshot | null;
  nativeError: string | null;
  receiver: ReceiverStatus;
  ring: RingStatus;
  settings: Settings;
  /** Protocol 3. */
  power: PowerState;
}

export interface Me {
  deviceId: string;
  name: string;
  role: Role;
}

// ---- WebSocket messages ---------------------------------------------------------------

/**
 * User-visible server texts carry an i18n key (web/src/i18n/en.ts) plus parameters next to the
 * English `message`, so each device renders them in its own language. `target` = the device the
 * text is about ('home' for the host Mac), so clients can substitute its display name.
 */
export type I18nParams = Record<string, string>;

/** Result of asking the receiver page to switch a device (relayed to the caller's settings). */
export interface ReceiverResult {
  ok: boolean;
  message?: string;
  key?: string;
  params?: I18nParams;
  selected?: ReceiverStatus['selected'];
}

export type ClientMessage =
  | { t: 'hello'; token: string; resumeCallId?: string | null; protocol?: number; client?: ClientInfo }
  | { t: 'ping'; at: number }
  | { t: 'call.start'; mode: CallMode; target?: string }
  /** Browser form: page facts, the server derives whether it can ring. */
  | { t: 'presence'; visible: boolean; audioUnlocked: boolean; ios: boolean }
  /** Native form: capabilities stated directly (docs/protocol.md, "Presence"). */
  | { t: 'presence'; visible: boolean; canRing: boolean; ringsInBackground: boolean }
  | { t: 'call.answer'; callId: string }
  | { t: 'call.decline'; callId: string }
  | { t: 'call.end'; callId: string }
  | { t: 'rtc.offer'; callId: string; sdp: string; restart?: boolean }
  | { t: 'rtc.answer'; callId: string; sdp: string }
  | { t: 'rtc.ice'; callId: string; candidate: RTCIceCandidateInit }
  | { t: 'rtc.state'; callId: string; state: string; path?: PathInfo | null }
  | { t: 'rtc.restart-request'; callId: string }
  | { t: 'media.state'; callId: string; audio: boolean; video: boolean }
  | { t: 'receiver.status'; status: Omit<ReceiverStatus, 'connected' | 'updatedAt'> }
  | { t: 'receiver.result'; requestId: string; ok: boolean; message?: string; key?: string; params?: I18nParams; selected?: ReceiverStatus['selected'] };

export type ServerMessage =
  | { t: 'welcome'; protocol: number; me: Me; home: HomeState; call: CallInfo | null; side: CallSide | null; directory: DirectoryEntry[]; serverTime: number; push?: PushInfo }
  | { t: 'state'; home: HomeState; call: CallInfo | null; side: CallSide | null; directory: DirectoryEntry[] }
  | { t: 'pong'; at: number }
  | { t: 'error'; code: string; message: string; key?: string; params?: I18nParams }
  | { t: 'call.accepted'; callId: string }
  | { t: 'rtc.offer'; callId: string; sdp: string; restart?: boolean }
  | { t: 'rtc.answer'; callId: string; sdp: string }
  | { t: 'rtc.ice'; callId: string; candidate: RTCIceCandidateInit }
  | { t: 'rtc.restart-request'; callId: string }
  | { t: 'receiver.select'; requestId: string; kind: MediaKind; label: string | null }
  | { t: 'receiver.replaced' }
  | { t: 'auth.revoked' };

export interface IceConfig {
  iceServers: RTCIceServer[];
  iceTransportPolicy: RTCIceTransportPolicy;
  turn: { enabled: boolean; host: string | null; ttlSec: number };
}
