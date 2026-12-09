import { z } from 'zod';

const callId = z.string().min(4).max(64);
const label = z.string().max(300);
const kind = z.enum(['audioinput', 'audiooutput', 'videoinput']);
const perm = z.enum(['granted', 'denied', 'prompt', 'unknown']);
const platform = z.enum(['ios', 'ipados', 'macos', 'web']);

export const candidateSchema = z.object({
  candidate: z.string().max(2048),
  sdpMid: z.string().max(64).nullable().optional(),
  sdpMLineIndex: z.number().int().min(0).max(64).nullable().optional(),
  usernameFragment: z.string().max(256).nullable().optional(),
});

const pathSchema = z
  .object({
    localType: z.string().max(16),
    remoteType: z.string().max(16),
    protocol: z.string().max(16),
    localAddress: z.string().max(80).nullable(),
    remoteAddress: z.string().max(80).nullable(),
    network: z.enum(['tailscale', 'lan', 'zerotier', 'relay', 'other']),
    rttMs: z.number().min(0).max(60_000).nullable(),
  })
  .nullable()
  .optional();

const selected = z.object({ audioinput: label.nullable(), videoinput: label.nullable(), audiooutput: label.nullable() });

export const clientMessageSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('hello'),
    token: z.string().min(10).max(200),
    resumeCallId: callId.nullable().optional(),
    protocol: z.number().int().min(0).optional(),
    client: z.object({ platform, appVersion: z.string().min(1).max(32).optional() }).optional(),
  }),
  z.object({ t: z.literal('ping'), at: z.number() }),
  z.object({ t: z.literal('call.start'), mode: z.enum(['video', 'audio', 'intercom']), target: z.string().min(1).max(64).optional() }),
  // Two forms (one discriminator value, so one object): browser facts, or native capabilities.
  z
    .object({
      t: z.literal('presence'),
      visible: z.boolean(),
      audioUnlocked: z.boolean().optional(),
      ios: z.boolean().optional(),
      canRing: z.boolean().optional(),
      ringsInBackground: z.boolean().optional(),
    })
    .refine((m) => (m.canRing === undefined ? m.audioUnlocked !== undefined && m.ios !== undefined : m.ringsInBackground !== undefined), {
      message: 'presence needs audioUnlocked + ios (browser) or canRing + ringsInBackground (native)',
    }),
  z.object({ t: z.literal('call.answer'), callId }),
  z.object({ t: z.literal('call.decline'), callId }),
  z.object({ t: z.literal('call.end'), callId }),
  z.object({ t: z.literal('rtc.offer'), callId, sdp: z.string().max(200_000), restart: z.boolean().optional() }),
  z.object({ t: z.literal('rtc.answer'), callId, sdp: z.string().max(200_000) }),
  z.object({ t: z.literal('rtc.ice'), callId, candidate: candidateSchema }),
  z.object({ t: z.literal('rtc.state'), callId, state: z.string().max(20), path: pathSchema }),
  z.object({ t: z.literal('rtc.restart-request'), callId }),
  z.object({ t: z.literal('media.state'), callId, audio: z.boolean(), video: z.boolean() }),
  z.object({
    t: z.literal('receiver.status'),
    status: z.object({
      activated: z.boolean(),
      audioUnlocked: z.boolean(),
      browser: z.string().max(100).nullable(),
      micPermission: perm,
      cameraPermission: perm,
      devices: z.array(z.object({ deviceId: z.string().max(200), kind, label })).max(64),
      sinkSupported: z.boolean(),
      selected,
      capturing: z.object({ mic: z.boolean(), camera: z.boolean() }),
      error: z.string().max(500).nullable(),
    }),
  }),
  z.object({
    t: z.literal('receiver.result'),
    requestId: z.string().max(64),
    ok: z.boolean(),
    message: z.string().max(500).optional(),
    key: z.string().max(64).optional(),
    params: z.record(z.string().max(32), z.string().max(300)).optional(),
    selected: selected.optional(),
  }),
]);

/** An APNs device token: 32 bytes today, as hex; Apple says not to rely on the length. */
export const pushBody = z.union([
  z.object({ token: z.string().regex(/^(?:[0-9a-fA-F]{2}){32,100}$/), environment: z.enum(['sandbox', 'production']) }),
  /** Relay mode: the handle the push relay gave the app (relay/README.md), opaque here. */
  z.object({ handle: z.string().regex(/^v1\.[A-Za-z0-9_-]{40,600}$/), environment: z.enum(['sandbox', 'production']) }),
]);
export const pairBody = z.object({ code: z.string().min(4).max(20), name: z.string().min(1).max(60), platform: platform.optional() });
export const defaultBody = z.object({ scope: z.enum(['output', 'input', 'system']), uid: z.string().min(1).max(300) });
export const volumeBody = z.object({ uid: z.string().min(1).max(300), value: z.number().min(0).max(1) });
export const muteBody = z.object({ uid: z.string().min(1).max(300), muted: z.boolean() });
export const receiverSelectBody = z.object({ kind, label: label.nullable() });
export const ringTestBody = z.object({ seconds: z.number().int().min(1).max(10).default(4) });
export const settingsPatch = z
  .object({
    ringVolume: z.number().min(0).max(1),
    ensureAudible: z.boolean(),
    ringDevice: z.string().min(1).max(300),
    ringTimeoutSec: z.number().int().min(10).max(120),
    dnd: z.boolean(),
    autoOpenReceiver: z.boolean(),
    // '' resets to the default (each client's own word for "host Mac").
    hostName: z.string().trim().max(40).regex(/^[^\p{Cc}]*$/u, 'no control characters'),
    keepAwake: z.boolean(),
  })
  .partial()
  .strict();
/** The host app's own settings (local admin API): the host Mac's name and keep-awake. */
export const adminSettingsPatch = settingsPatch.pick({ hostName: true, keepAwake: true });
export const adminPairBody = z.object({ role: z.enum(['caller', 'home']).default('caller') });
