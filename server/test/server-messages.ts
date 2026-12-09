// Runtime schema for what the server sends (`ServerMessage` in shared/protocol.ts). The server builds
// these messages itself, so production code does not need it; the tests check the server's real
// output and the sample files in shared/samples/server/ against it. Objects are strict: a field the
// server adds without updating this schema (and the samples, and docs/protocol.md) fails the tests.
import { z } from 'zod';
import type { ServerMessage } from '../../shared/protocol.ts';

const o = z.strictObject;
const str = z.string();
const num = z.number();
const bool = z.boolean();
const nstr = str.nullable();

const level = <T extends z.ZodType>(value: T) => o({ supported: bool, settable: bool, value: value.nullable() });
const nativeSnapshot = o({
  audio: o({
    devices: z.array(
      o({
        id: num,
        uid: str,
        name: str,
        manufacturer: nstr,
        transport: str,
        inputChannels: num,
        outputChannels: num,
        alive: bool,
        running: bool,
        canBeDefaultInput: bool,
        canBeDefaultOutput: bool,
        canBeDefaultSystemOutput: bool,
        outputVolume: level(num).optional(),
        outputMute: level(bool).optional(),
      }),
    ),
    defaultInput: nstr,
    defaultOutput: nstr,
    defaultSystemOutput: nstr,
  }),
  cameras: z.array(o({ uid: str, name: str, model: str, manufacturer: str, connected: bool, suspended: bool, inUse: bool, kind: str, continuity: bool.optional() })),
  updatedAt: num,
});

const mediaKind = z.enum(['audioinput', 'audiooutput', 'videoinput']);
const permission = z.enum(['granted', 'denied', 'prompt', 'unknown']);
const receiverStatus = o({
  connected: bool,
  activated: bool,
  audioUnlocked: bool,
  browser: nstr,
  micPermission: permission,
  cameraPermission: permission,
  devices: z.array(o({ deviceId: str, kind: mediaKind, label: str })),
  sinkSupported: bool,
  selected: o({ audioinput: nstr, videoinput: nstr, audiooutput: nstr }),
  capturing: o({ mic: bool, camera: bool }),
  error: nstr,
  updatedAt: num,
});
const volumeMute = o({ volume: num.nullable(), muted: bool.nullable() });
const ringStatus = o({
  state: z.enum(['idle', 'ringing', 'failed']),
  sound: z.enum(['ring', 'chime']).optional(),
  device: o({ uid: nstr, name: nstr }).optional(),
  startedAt: num.optional(),
  error: nstr.optional(),
  override: o({ deviceName: nstr, original: volumeMute, current: volumeMute, notes: z.array(str) }).nullable().optional(),
});
const homeState = o({
  backend: o({ online: z.literal(true), version: str, startedAt: num, hostname: str }),
  ringer: o({ available: bool, error: nstr }),
  turn: o({ state: z.enum(['running', 'disabled', 'not-installed', 'starting', 'error']), host: nstr, error: nstr }),
  native: nativeSnapshot.nullable(),
  nativeError: nstr,
  receiver: receiverStatus,
  ring: ringStatus,
  settings: o({ ringVolume: num, ensureAudible: bool, ringDevice: str, ringTimeoutSec: num, dnd: bool, autoOpenReceiver: bool, hostName: str, keepAwake: bool }),
  power: o({
    laptop: bool.nullable(),
    source: z.enum(['ac', 'battery', 'ups']).nullable(),
    batteryPercent: num.nullable(),
    lidClosed: bool.nullable(),
    lidSleeps: bool.nullable(),
    assertion: z.enum(['held', 'released', 'failed']),
    error: nstr,
  }),
});

const endReason = z.enum([
  'hangup-caller',
  'hangup-callee',
  'declined',
  'cancelled',
  'no-answer',
  'busy',
  'media-timeout',
  'connection-lost',
  'receiver-unavailable',
  'unavailable',
  'do-not-disturb',
  'server-restart',
  'error',
]);
const path = o({
  localType: str,
  remoteType: str,
  protocol: str,
  localAddress: nstr,
  remoteAddress: nstr,
  network: z.enum(['tailscale', 'lan', 'zerotier', 'relay', 'other']),
  rttMs: num.nullable(),
});
const media = o({ audio: bool, video: bool });
const callInfo = o({
  id: str,
  mode: z.enum(['video', 'audio', 'intercom']),
  phase: z.enum(['ringing', 'connecting', 'connected', 'reconnecting', 'ended', 'failed']),
  callerId: str,
  callerName: str,
  calleeId: str,
  calleeName: str,
  createdAt: num,
  answeredAt: num.nullable(),
  connectedAt: num.nullable(),
  endedAt: num.nullable(),
  endReason: endReason.nullable(),
  endMessage: nstr,
  rtc: o({ caller: str, callee: str }),
  media: o({ caller: media, callee: media }),
  path: path.nullable(),
});
const directoryEntry = o({
  id: str,
  name: str,
  kind: z.enum(['home', 'iphone', 'ipad', 'mac', 'other']),
  status: z.enum(['ready', 'online', 'ring-only', 'push', 'offline']),
  detail: str,
  detailKey: str,
  inCall: bool,
  dnd: bool,
});
const view = { home: homeState, call: callInfo.nullable(), side: z.enum(['caller', 'callee']).nullable(), directory: z.array(directoryEntry) };
const candidate = o({ candidate: str, sdpMid: nstr.optional(), sdpMLineIndex: num.nullable().optional(), usernameFragment: nstr.optional() });

export const serverMessageSchema = z.discriminatedUnion('t', [
  o({ t: z.literal('welcome'), protocol: z.number().int(), me: o({ deviceId: str, name: str, role: z.enum(['caller', 'home']) }), ...view, serverTime: num, push: o({ mode: z.enum(['direct', 'relay', 'off']), relay: str.optional() }).optional() }),
  o({ t: z.literal('state'), ...view }),
  o({ t: z.literal('pong'), at: num }),
  o({ t: z.literal('error'), code: str, message: str, key: str.optional(), params: z.record(str, str).optional() }),
  o({ t: z.literal('call.accepted'), callId: str }),
  o({ t: z.literal('rtc.offer'), callId: str, sdp: str, restart: bool.optional() }),
  o({ t: z.literal('rtc.answer'), callId: str, sdp: str }),
  o({ t: z.literal('rtc.ice'), callId: str, candidate }),
  o({ t: z.literal('rtc.restart-request'), callId: str }),
  o({ t: z.literal('receiver.select'), requestId: str, kind: mediaKind, label: nstr }),
  o({ t: z.literal('receiver.replaced') }),
  o({ t: z.literal('auth.revoked') }),
]);

// Compile-time check: anything the schema accepts is a valid ServerMessage.
true satisfies (z.infer<typeof serverMessageSchema> extends ServerMessage ? true : false);

/** Every message type (`t`) a discriminated-union schema defines. */
export const messageTypes = (schema: { options: readonly { shape: { t: { value: unknown } } }[] }) => schema.options.map((s) => String(s.shape.t.value));
