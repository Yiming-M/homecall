import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { type WebSocket, WebSocketServer } from 'ws';
import type { z } from 'zod';
import {
  type CallInfo,
  type CallPush,
  type PushInfo,
  CloseCode,
  type DirectoryEntry,
  type HomeState,
  type IceConfig,
  MIN_PROTOCOL_VERSION,
  type MediaKind,
  type PathInfo,
  PROTOCOL_VERSION,
  type ReceiverResult,
  type ReceiverStatus,
  type ServerMessage,
  type Settings,
} from '../../shared/protocol.ts';
import { type Apns, tokenGone } from './apns.ts';
import { DirectPush, type PushSender, RelayPush } from './push.ts';
import type { Auth, ListedDevice, PairedDevice } from './auth.ts';
import { CallManager, HOME, type Party, type Side } from './calls.ts';
import type { Config } from './config.ts';
import { filterSdpCandidates, isBlockedCandidate, turnCredentials } from './ice.ts';
import { HttpError, type NativeAudio } from './native.ts';
import type { Power } from './power.ts';
import type { Ringer } from './ringer.ts';
import * as S from './schemas.ts';
import { JsonFile } from './store.ts';
import type { TurnServer } from './turn.ts';

/** The last `presence` message: browser facts (audioUnlocked, ios) or native capabilities (canRing, ringsInBackground). */
type Presence = Omit<Extract<z.infer<typeof S.clientMessageSchema>, { t: 'presence' }>, 't'>;

interface Conn {
  id: string;
  ws: WebSocket;
  device: PairedDevice | null;
  alive: boolean;
  presence: Presence | null;
}

/** Which connection carries each side of a call (signalling is routed only between these two). */
interface Binding {
  caller: Conn | null;
  callee: Conn | null;
}

/** The host Mac's English name when its owner has not set one (clients show their own language's word instead). */
const DEFAULT_HOME_NAME = 'Host Mac';
/** A new connection must send a valid `hello` within this time, or it is closed with CloseCode.helloTimeout. */
const HELLO_TIMEOUT_MS = 5000;
/** Directory kind for a stored platform; web (and devices paired without one) use the name/User-Agent rule. */
const PLATFORM_KIND = { ios: 'iphone', ipados: 'ipad', macos: 'mac' } as const;

export interface AppDeps {
  config: Config;
  auth: Auth;
  native: NativeAudio;
  ringer: Ringer;
  /** Keep-awake: the power assertion and the power state (settings.keepAwake). */
  power: Power;
  turn: TurnServer | null;
  turnHost: string | null;
  iceBlockCidrs: string[];
  /** Opens a URL on the host Mac (used to bring up the receiver page for an incoming call). */
  openUrl?: (url: string) => void;
  /** VoIP pushes (docs/protocol.md section 10); null or absent: no pushes, push tokens are only stored. */
  apns?: Apns | null;
  /** Why push is off although a key file is configured (shown in the admin status). */
  apnsError?: string | null;
  /** How pushes are sent (server/src/push.ts); takes the place of `apns`. */
  push?: PushSender | null;
  /** Why push is off although it is configured (shown in the admin status). */
  pushError?: string | null;
}

const emptyReceiver = (): ReceiverStatus => ({
  connected: false,
  activated: false,
  audioUnlocked: false,
  browser: null,
  micPermission: 'unknown',
  cameraPermission: 'unknown',
  devices: [],
  sinkSupported: false,
  selected: { audioinput: null, videoinput: null, audiooutput: null },
  capturing: { mic: false, camera: false },
  error: null,
  updatedAt: Date.now(),
});

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.wav': 'audio/wav',
  '.woff2': 'font/woff2',
};

export function createApp(deps: AppDeps) {
  const { config, auth, native, ringer, power, turn } = deps;
  // Prefer a dedicated Chrome app window (no tabs → not throttled as a background tab).
  const chrome = '/Applications/Google Chrome.app';
  const openUrl =
    deps.openUrl ??
    ((url: string) => {
      const args = existsSync(chrome) ? ['-na', chrome, '--args', `--app=${url}`] : [url];
      execFile('/usr/bin/open', args, (err) => err && console.error('[app] open failed:', err.message));
    });

  const defaults: Settings = {
    ringVolume: config.defaults.ringVolume,
    ensureAudible: true,
    ringDevice: 'system',
    ringTimeoutSec: config.defaults.ringTimeoutSec,
    dnd: false,
    autoOpenReceiver: config.defaults.autoOpenReceiver,
    hostName: '',
    // On for every host, desktop or laptop: a sleeping Mac can neither ring nor be reached (README, "Keep the host Mac awake").
    keepAwake: true,
  };
  const settingsStore = new JsonFile<Partial<Settings>>(config.dataDir, 'settings.json', () => ({}));
  let settings: Settings = { ...defaults, ...settingsStore.read() };
  const homeName = () => settings.hostName || DEFAULT_HOME_NAME;
  power.keepAwake(settings.keepAwake);

  const conns = new Set<Conn>();
  let receiverConn: Conn | null = null;
  let receiver: ReceiverStatus = emptyReceiver();
  const startedAt = Date.now();
  const pending = new Map<string, (r: ReceiverResult) => void>();
  const bindings = new Map<string, Binding>();
  /** The connection currently inside calls.start() (intercom is accepted synchronously). */
  let startingConn: Conn | null = null;

  /** Participant key: every home-role pairing is the one host Mac endpoint ('home'). */
  const keyOf = (dev: PairedDevice) => (dev.role === 'home' ? HOME : dev.id);
  const connsOf = (key: string) => [...conns].filter((c) => c.device && keyOf(c.device) === key);
  const bind = (callId: string): Binding => {
    let b = bindings.get(callId);
    if (!b) bindings.set(callId, (b = { caller: null, callee: null }));
    return b;
  };
  const involvesHome = (call: CallInfo) => call.callerId === HOME || call.calleeId === HOME;

  // ---------------------------------------------------------------- state & broadcast

  const homeState = (): HomeState => ({
    backend: { online: true, version: config.version, startedAt, hostname: config.hostname },
    ringer: { available: ringer.available, error: ringer.available ? null : 'Native helper missing' },
    turn: turn ? turn.status : { state: 'disabled', host: null, error: null },
    native: native.snapshot,
    nativeError: native.error,
    receiver,
    ring: ringer.status,
    settings,
    power: power.state,
  });

  const receiverReady = () => receiver.connected && receiver.activated && receiver.audioUnlocked;

  /** Native presence states `canRing`; for a browser page it follows from sound unlocked and (on iOS) visible. */
  const canRing = (p: Presence) => p.canRing ?? Boolean(p.audioUnlocked && (p.visible || !p.ios));
  const isReady = (c: Conn) => Boolean(c.presence && canRing(c.presence));
  /** Why a connected device may not ring: in the background (native app, or iOS Safari), else sound not enabled. */
  const inBackground = (p: Presence) => !p.visible && (p.canRing !== undefined || Boolean(p.ios));

  // ---------------------------------------------------------------- push wake-up (docs/protocol.md section 10)

  const push = deps.push ?? (deps.apns ? new DirectPush(deps.apns) : null);
  const pushInfo: PushInfo = push?.info ?? { mode: 'off' };
  /** The device has a push registration this instance can send to (direct: a token for its key's environment; relay: a handle). */
  const pushableId = (id: string) => {
    const target = auth.pushTarget(id);
    return Boolean(push && target && push.accepts(target));
  };
  const pushable = (d: Pick<ListedDevice, 'id'>) => pushableId(d.id);
  const pushableKey = (key: string) => {
    const d = auth.list().find((x) => x.id === key);
    return Boolean(d && d.role !== 'home' && pushable(d));
  };

  /** One VoIP push per incoming call; cancel, timeout and answer go over the WebSocket only. */
  function pushCall(call: CallInfo) {
    const target = push && auth.pushTarget(call.calleeId);
    if (!push || !target || !push.accepts(target)) return;
    const payload: CallPush = { callId: call.id, callerId: call.callerId, mode: call.mode, ringUntil: call.createdAt + settings.ringTimeoutSec * 1000 };
    calls.awaitCallee(call.id);
    // Existing connections may be dead (a locked phone's is noticed only after 15–30 s): any frame back from one, or a
    // new connection, shows the device is there.
    for (const c of connsOf(call.calleeId)) c.ws.ping();
    void push.send(target, payload).then((r) => {
      const gone = tokenGone(r);
      if (gone) auth.clearPush(call.calleeId, target.token ?? target.handle);
      const result = r.status === 200 ? `200 apns-id ${r.apnsId ?? '-'}` : `${r.status || 'no answer'} ${r.reason ?? ''}`.trim();
      console.log(`[push] ${call.id} ${who(call)} (${target.environment}${push.mode === 'relay' ? ', relay' : ''}): ${result}${gone ? ' (token removed)' : ''}`);
      // Nothing will wake the device: end now rather than after the wait (after the caller has seen it ringing).
      if (r.status !== 200 && calls.isAwaitingCallee(call.id) && !connsOf(call.calleeId).length) {
        flushBroadcast();
        calls.end(call.id, 'unavailable');
      }
      if (gone) broadcast();
    });
  }

  /** Traffic from a connection: if its device is a callee waiting to show up after a push, it has. */
  function heard(c: Conn) {
    if (!c.device) return;
    const key = keyOf(c.device);
    for (const call of calls.activeCalls()) if (call.calleeId === key && call.phase === 'ringing') calls.calleeHeard(call.id);
  }

  function deviceKind(d: Pick<PairedDevice, 'name' | 'userAgent' | 'platform'>): DirectoryEntry['kind'] {
    if (d.platform && d.platform !== 'web') return PLATFORM_KIND[d.platform];
    const s = `${d.name} ${d.userAgent ?? ''}`;
    if (/ipad/i.test(s)) return 'ipad';
    if (/iphone/i.test(s)) return 'iphone';
    if (/mac/i.test(s)) return 'mac';
    return 'other';
  }

  /** Every paired endpoint except `selfKey`, with live reachability. Only sent to paired devices. */
  function directoryFor(selfKey: string): DirectoryEntry[] {
    const out: DirectoryEntry[] = [];
    if (selfKey !== HOME) {
      const ready = receiverReady();
      out.push({
        id: HOME,
        name: homeName(),
        kind: 'home',
        status: ready ? 'ready' : 'ring-only',
        detailKey: ready ? 'dir.homeReady' : !ringer.available ? 'dir.homeUnavailable' : settings.autoOpenReceiver ? 'dir.homeRingOnly' : 'dir.homeRingNoAutoOpen',
        detail: ready
          ? 'Rings at home · receiver page ready'
          : !ringer.available
            ? 'Receiver page closed · the host Mac can’t ring on its own'
            : settings.autoOpenReceiver
              ? 'Rings at home · receiver page opens to answer'
              : 'Rings at home · receiver page doesn’t open automatically',
        inCall: Boolean(calls.activeFor(HOME)),
        dnd: settings.dnd,
      });
    }
    const rank = { ready: 0, push: 1, online: 1, 'ring-only': 1, offline: 2 } as const;
    const others: DirectoryEntry[] = auth
      .list()
      .filter((d) => d.role !== 'home' && d.id !== selfKey)
      .map((d) => {
        const cs = connsOf(d.id);
        // A device that rings through push is reachable without a connection, and rings although its app is in the background.
        const status: DirectoryEntry['status'] = cs.some(isReady) ? 'ready' : pushable(d) ? 'push' : cs.length ? 'online' : 'offline';
        const p = cs[0]?.presence;
        const detail =
          status === 'offline'
            ? 'HomeCall not open (or asleep)'
            : status === 'ready'
              ? 'HomeCall open · will ring'
              : status === 'push'
                ? 'Will ring · HomeCall wakes up for calls'
                : p && inBackground(p)
                  ? 'In the background · may not ring'
                  : 'Open · sound not enabled, calls may be silent';
        const detailKey =
          status === 'offline' ? 'dir.offline' : status === 'ready' ? 'dir.ready' : status === 'push' ? 'dir.push' : p && inBackground(p) ? 'dir.background' : 'dir.noSound';
        return { id: d.id, name: d.name, kind: deviceKind(d), status, detail, detailKey, inCall: Boolean(calls.activeFor(d.id)), dnd: false };
      })
      .sort((a, b) => rank[a.status] - rank[b.status] || a.name.localeCompare(b.name));
    return [...out, ...others];
  }

  function stateForKey(key: string) {
    const call = calls.latestFor(key);
    return { call, side: call ? calls.sideOf(call, key) : null, directory: directoryFor(key) };
  }

  const send = (c: Conn | null, msg: ServerMessage) => {
    if (c && c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(msg));
  };

  let broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  const sendStates = () => {
    broadcastTimer = null;
    for (const id of bindings.keys()) if (!calls.get(id)) bindings.delete(id);
    const home = homeState();
    // Per connection: each device only ever sees calls it takes part in.
    for (const c of conns) if (c.device) send(c, { t: 'state', home, ...stateForKey(keyOf(c.device)) });
  };
  const broadcast = () => {
    if (!broadcastTimer) broadcastTimer = setTimeout(sendStates, 25);
  };
  /** Sends a pending `state` now. Clients only take up a call they have seen open, so one that ends within the debounce must be shown first. */
  const flushBroadcast = () => {
    if (!broadcastTimer) return;
    clearTimeout(broadcastTimer);
    sendStates();
  };

  native.on('change', broadcast);
  ringer.on('change', broadcast);
  power.on('change', broadcast);
  turn?.on('change', broadcast);

  const ringDeviceUid = () =>
    settings.ringDevice !== 'system' && native.device(settings.ringDevice)?.outputChannels ? settings.ringDevice : null;

  let openedForCall: string | null = null;
  const openReceiver = (callId: string) => {
    if (openedForCall === callId) return;
    openedForCall = callId;
    const { code } = auth.createPairingCode('home');
    openUrl(`${config.receiverUrl}#pair=${code}`);
  };

  // ---------------------------------------------------------------- calls

  // Log lines name both parties and the media path (network + candidate types + RTT only; no addresses).
  const who = (c: CallInfo) => `${c.callerName} → ${c.calleeName}`;
  const pathText = (p: PathInfo) => `${p.network} (${p.localType}/${p.remoteType}${p.rttMs !== null ? `, ${p.rttMs} ms` : ''})`;
  const pathKey = (p: PathInfo | null) => (p ? `${p.network}|${p.localType}|${p.remoteType}` : '');

  const calls = new CallManager(
    {
      isReceiverReady: receiverReady,
      isReachable: (p) => p.key === HOME || connsOf(p.key).length > 0 || pushableKey(p.key),
      isDnd: (p) => p.key === HOME && settings.dnd,
      ringTimeoutSec: () => settings.ringTimeoutSec,
      onRing: (call) => {
        console.log(`[call] ${call.id} ${call.mode} ${who(call)}: ${call.mode === 'intercom' ? 'intercom started' : 'ringing'}`);
        // Native ringing is only for calls *to* the host Mac. Other devices ring in their own page or app.
        if (call.calleeId !== HOME) return pushCall(call);
        void ringer.start({
          sound: call.mode === 'intercom' ? 'chime' : 'ring',
          deviceUid: call.mode === 'intercom' ? null : ringDeviceUid(),
          volume: settings.ringVolume,
          ensureAudible: settings.ensureAudible,
          timeoutSec: settings.ringTimeoutSec,
        });
        if (call.mode !== 'intercom' && !receiver.connected && settings.autoOpenReceiver) openReceiver(call.id);
      },
      onStopRing: (call) => {
        if (call.calleeId === HOME) void ringer.stopRing();
      },
      onAccepted: (call) => {
        const b = bind(call.id);
        b.caller ??= startingConn;
        if (call.calleeId === HOME) b.callee ??= receiverConn;
        send(b.caller, { t: 'call.accepted', callId: call.id });
        if (involvesHome(call) && settings.ensureAudible) void ringer.holdForCall(native.snapshot?.audio.defaultOutput ?? null);
      },
      onConnected: (call) => console.log(`[call] ${call.id} connected ${who(call)}${call.path ? ` via ${pathText(call.path)}` : ''}`),
      onEnded: (call) => {
        console.log(`[call] ${call.id} ${call.phase}: ${call.endReason} (${who(call)})`);
        if (call.calleeId === HOME) void ringer.stopRing();
        if (involvesHome(call)) void ringer.releaseAudible();
      },
      onChange: broadcast,
    },
    { connectTimeoutSec: config.connectTimeoutSec, reconnectGraceSec: config.reconnectGraceSec, ringGraceSec: config.ringGraceSec, pushWaitSec: config.pushWaitSec },
  );

  const sideOf = (c: Conn, callId: string): Side | null => {
    const b = bindings.get(callId);
    return b?.caller === c ? 'caller' : b?.callee === c ? 'callee' : null;
  };
  const peerOf = (callId: string, side: Side) => {
    const b = bindings.get(callId);
    return (side === 'caller' ? b?.callee : b?.caller) ?? null;
  };
  /** Is this connection's device the callee of the call? (Home must be the active receiver page.) */
  const isCalleeConn = (c: Conn, call: CallInfo) =>
    Boolean(c.device && keyOf(c.device) === call.calleeId && (call.calleeId !== HOME || c === receiverConn));

  // ---------------------------------------------------------------- receiver requests

  function askReceiver(kind: MediaKind, label: string | null) {
    const target = receiverConn;
    if (!target) throw new HttpError(409, 'receiver_offline', 'The receiver page isn’t open on the host Mac.', 'err.receiverOffline');
    const requestId = randomBytes(6).toString('hex');
    return new Promise<ReceiverResult>((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        resolve({ ok: false, message: 'The receiver page didn’t respond.', key: 'err.receiverTimeout' });
      }, 6000);
      pending.set(requestId, (r) => {
        clearTimeout(timer);
        pending.delete(requestId);
        resolve(r);
      });
      send(target, { t: 'receiver.select', requestId, kind, label });
    });
  }

  // ---------------------------------------------------------------- websocket

  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });

  function handleHello(c: Conn, dev: PairedDevice, resumeCallId: string | null | undefined) {
    c.device = dev;
    const key = keyOf(dev);
    if (dev.role === 'home') {
      if (receiverConn && receiverConn !== c) {
        send(receiverConn, { t: 'receiver.replaced' });
        receiverConn.ws.close(CloseCode.replaced, 'replaced');
      }
      receiverConn = c;
      receiver = { ...emptyReceiver(), connected: true };
    }
    // Re-attach to calls this device takes part in (page reload, network blip, backend reconnect).
    for (const call of calls.activeCalls()) {
      const side = calls.sideOf(call, key);
      if (!side) continue;
      const b = bind(call.id);
      if (side === 'caller' && resumeCallId === call.id) {
        b.caller = c;
        calls.participantReturned(call.id, 'caller');
      } else if (side === 'callee') {
        if (call.phase === 'ringing') calls.participantReturned(call.id, 'callee');
        else if (resumeCallId === call.id || dev.role === 'home') {
          b.callee = c;
          calls.participantReturned(call.id, 'callee');
        }
      }
    }
    send(c, {
      t: 'welcome',
      protocol: PROTOCOL_VERSION,
      me: { deviceId: dev.id, name: dev.name, role: dev.role },
      home: homeState(),
      ...stateForKey(key),
      serverTime: Date.now(),
      push: pushInfo,
    });
    broadcast();
  }

  function handleMessage(c: Conn, raw: string) {
    let parsed: z.infer<typeof S.clientMessageSchema>;
    try {
      parsed = S.clientMessageSchema.parse(JSON.parse(raw));
    } catch {
      return send(c, { t: 'error', code: 'bad_message', message: 'Malformed message' });
    }
    const msg = parsed;
    if (!c.device) {
      if (msg.t !== 'hello') return c.ws.close(CloseCode.helloTimeout, 'hello required');
      // A hello without `protocol` (web pages from 0.6.1 and earlier) speaks protocol 1.
      const protocol = msg.protocol ?? 1;
      if (protocol < MIN_PROTOCOL_VERSION) {
        const client = msg.client ? `${msg.client.platform} ${msg.client.appVersion ?? ''}`.trim() : 'unknown client';
        console.log(`[ws] refused ${client} speaking protocol ${protocol}: this server accepts ${MIN_PROTOCOL_VERSION}–${PROTOCOL_VERSION}`);
        send(c, { t: 'error', code: 'upgrade_required', message: 'This version of HomeCall is too old for the host Mac. Update it to continue.', key: 'err.upgradeRequired' });
        return c.ws.close(CloseCode.upgradeRequired, 'upgrade required');
      }
      const dev = auth.verify(msg.token);
      if (!dev) {
        send(c, { t: 'error', code: 'unauthorized', message: 'This device isn’t paired (or was removed).', key: 'err.unauthorized' });
        return c.ws.close(CloseCode.unauthorized, 'unauthorized');
      }
      return handleHello(c, dev, msg.resumeCallId);
    }
    const dev = c.device;
    const isHome = dev.role === 'home' && c === receiverConn;
    switch (msg.t) {
      case 'hello':
        return;
      case 'ping':
        return send(c, { t: 'pong', at: msg.at });
      case 'presence':
        c.presence = { visible: msg.visible, audioUnlocked: msg.audioUnlocked, ios: msg.ios, canRing: msg.canRing, ringsInBackground: msg.ringsInBackground };
        broadcast();
        return;
      case 'call.start': {
        if (dev.role === 'home' && !isHome) return send(c, { t: 'error', code: 'forbidden', message: 'Use the active receiver window to call from the host Mac.', key: 'err.useReceiver' });
        const target = msg.target ?? HOME;
        let callee: Party;
        if (target === HOME) callee = { key: HOME, name: homeName() };
        else {
          // Only paired (non-revoked) devices can be called.
          const d = auth.list().find((x) => x.id === target && x.role !== 'home');
          if (!d) return send(c, { t: 'error', code: 'not_found', message: 'That device isn’t paired with HomeCall.', key: 'err.targetNotPaired' });
          callee = { key: d.id, name: d.name };
        }
        const caller: Party = { key: keyOf(dev), name: dev.role === 'home' ? homeName() : dev.name };
        startingConn = c;
        const r = calls.start(caller, callee, msg.mode);
        startingConn = null;
        if (!r.ok) return send(c, { t: 'error', code: r.reason, message: r.message, key: r.key, params: r.params });
        bind(r.call.id).caller = c;
        return;
      }
      case 'call.answer': {
        const call = calls.get(msg.callId);
        if (!call || call.phase !== 'ringing' || !isCalleeConn(c, call)) return;
        bind(call.id).callee = c; // this page carries the call; other pages of the device stop ringing
        calls.answer(call.id);
        return;
      }
      case 'call.decline': {
        const call = calls.get(msg.callId);
        if (call && isCalleeConn(c, call)) calls.decline(call.id);
        return;
      }
      case 'call.end': {
        const call = calls.get(msg.callId);
        if (!call) return;
        const side = sideOf(c, call.id) ?? (call.phase === 'ringing' && isCalleeConn(c, call) ? 'callee' : null);
        if (side) calls.hangup(call.id, side);
        return;
      }
      case 'rtc.offer':
      case 'rtc.answer': {
        const side = sideOf(c, msg.callId);
        if (!side) return;
        if ((msg.t === 'rtc.offer') !== (side === 'caller')) return; // caller offers, callee answers
        const sdp = filterSdpCandidates(msg.sdp, deps.iceBlockCidrs);
        const peer = peerOf(msg.callId, side);
        if (!peer) return send(c, { t: 'error', code: 'peer_offline', message: 'The other side isn’t connected.', key: 'err.peerOffline' });
        return send(peer, msg.t === 'rtc.offer' ? { t: 'rtc.offer', callId: msg.callId, sdp, restart: msg.restart } : { t: 'rtc.answer', callId: msg.callId, sdp });
      }
      case 'rtc.ice': {
        const side = sideOf(c, msg.callId);
        if (!side) return;
        if (isBlockedCandidate(msg.candidate.candidate, deps.iceBlockCidrs)) return;
        return send(peerOf(msg.callId, side), { t: 'rtc.ice', callId: msg.callId, candidate: msg.candidate });
      }
      case 'rtc.state': {
        const side = sideOf(c, msg.callId);
        if (!side) return;
        const before = pathKey(calls.get(msg.callId)?.path ?? null);
        calls.rtcState(msg.callId, side, msg.state, msg.path ?? null);
        const after = calls.get(msg.callId);
        // The path is measured after ICE connects, so it is logged when first known and on every change.
        if (after?.path && pathKey(after.path) !== before && after.connectedAt !== null) console.log(`[call] ${after.id} path ${who(after)}: ${pathText(after.path)}`);
        return;
      }
      case 'rtc.restart-request':
        if (sideOf(c, msg.callId) === 'callee') send(peerOf(msg.callId, 'callee'), { t: 'rtc.restart-request', callId: msg.callId });
        return;
      case 'media.state': {
        const side = sideOf(c, msg.callId);
        if (side) calls.mediaState(msg.callId, side, msg.audio, msg.video);
        return;
      }
      case 'receiver.status':
        if (!isHome) return;
        receiver = { ...msg.status, connected: true, updatedAt: Date.now() };
        broadcast();
        return;
      case 'receiver.result':
        if (isHome) pending.get(msg.requestId)?.({ ok: msg.ok, message: msg.message, key: msg.key, params: msg.params, selected: msg.selected });
        return;
    }
  }

  function onConnection(ws: WebSocket) {
    const c: Conn = { id: randomBytes(4).toString('hex'), ws, device: null, alive: true, presence: null };
    conns.add(c);
    const helloTimer = setTimeout(() => !c.device && ws.close(CloseCode.helloTimeout, 'hello timeout'), HELLO_TIMEOUT_MS);
    ws.on('pong', () => {
      c.alive = true;
      heard(c);
    });
    ws.on('message', (data) => {
      heard(c);
      handleMessage(c, data.toString());
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      conns.delete(c);
      if (c === receiverConn) {
        receiverConn = null;
        receiver = { ...receiver, connected: false, activated: false, audioUnlocked: false, capturing: { mic: false, camera: false } };
      }
      for (const [callId, b] of bindings) {
        if (b.caller === c) {
          b.caller = null;
          calls.participantLeft(callId, 'caller');
        }
        if (b.callee === c) {
          b.callee = null;
          calls.participantLeft(callId, 'callee');
        }
      }
      // A device being rung that just closed its last HomeCall page can no longer answer.
      if (c.device) {
        const key = keyOf(c.device);
        if (!connsOf(key).length) {
          for (const call of calls.activeCalls()) if (call.calleeId === key && call.phase === 'ringing') calls.participantLeft(call.id, 'callee');
        }
      }
      broadcast();
    });
    ws.on('error', () => {});
  }
  wss.on('connection', onConnection);

  const heartbeat = setInterval(() => {
    for (const c of conns) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      c.ws.ping();
    }
  }, 15_000);
  heartbeat.unref();

  // Bring the receiver back after a reboot/restart: an already-open page reconnects within seconds,
  // so this only fires when no receiver page exists. A saved receiver token ignores the code.
  const startupOpen =
    config.openReceiverOnStartSec > 0
      ? setTimeout(() => {
          if (receiver.connected || !settings.autoOpenReceiver) return;
          console.log(`[receiver] no receiver page ${config.openReceiverOnStartSec}s after start — opening it`);
          const { code } = auth.createPairingCode('home');
          openUrl(`${config.receiverUrl}#pair=${code}`);
        }, config.openReceiverOnStartSec * 1000)
      : null;
  startupOpen?.unref();

  // ---------------------------------------------------------------- HTTP

  const isProxied = (req: IncomingMessage) => Boolean(req.headers['x-forwarded-for'] || req.headers['tailscale-user-login']);

  function securityHeaders(req: IncomingMessage, res: ServerResponse) {
    const host = String(req.headers.host ?? '').replace(/[^a-zA-Z0-9.:\-[\]]/g, '');
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; connect-src 'self' wss://${host} ws://${host}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), speaker-selection=(self), autoplay=(self)');
  }

  function json(res: ServerResponse, status: number, body: unknown) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(body));
  }

  async function body<T extends z.ZodType>(req: IncomingMessage, schema: T): Promise<z.infer<T>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > 64 * 1024) throw new HttpError(413, 'too_large', 'Request too large');
      chunks.push(chunk as Buffer);
    }
    let data: unknown = {};
    try {
      data = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    } catch {
      throw new HttpError(400, 'bad_json', 'Invalid JSON');
    }
    const r = schema.safeParse(data);
    if (!r.success) throw new HttpError(400, 'invalid', r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    return r.data;
  }

  function requireDevice(req: IncomingMessage): PairedDevice {
    const h = String(req.headers.authorization ?? '');
    const dev = auth.verify(h.startsWith('Bearer ') ? h.slice(7) : null);
    if (!dev) throw new HttpError(401, 'unauthorized', 'This device isn’t paired.', 'err.unauthorized');
    return dev;
  }

  function requireAdmin(req: IncomingMessage) {
    if (isProxied(req) || !auth.verifyAdmin(String(req.headers['x-homecall-admin'] ?? ''))) {
      throw new HttpError(403, 'forbidden', 'Admin endpoints are only available locally on the host Mac.');
    }
  }

  function saveSettings(patch: Partial<Settings>) {
    settings = { ...settings, ...patch };
    settingsStore.write(settings);
    if (patch.keepAwake !== undefined) power.keepAwake(settings.keepAwake);
    broadcast();
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /api/health') return json(res, 200, { ok: true, app: 'HomeCall', version: config.version, protocol: PROTOCOL_VERSION, minProtocol: MIN_PROTOCOL_VERSION });

    if (config.allowedTailscaleLogins.length && isProxied(req)) {
      const login = String(req.headers['tailscale-user-login'] ?? '');
      if (!config.allowedTailscaleLogins.includes(login)) throw new HttpError(403, 'forbidden', 'This Tailscale user isn’t allowed.', 'err.tsUserNotAllowed');
    }

    if (route === 'POST /api/pair') {
      const b = await body(req, S.pairBody);
      const r = auth.pair(b.code, b.name, String(req.headers['user-agent'] ?? '') || null, b.platform);
      if ('error' in r) throw new HttpError(400, 'pair_failed', r.error, r.key);
      logPairing(`paired ${deviceText(r.device)}`);
      broadcast();
      return json(res, 200, { token: r.token, device: { id: r.device.id, name: r.device.name, role: r.device.role } });
    }

    if (url.pathname.startsWith('/api/admin/')) {
      requireAdmin(req);
      if (route === 'POST /api/admin/pair') {
        const b = await body(req, S.adminPairBody);
        return json(res, 200, auth.createPairingCode(b.role));
      }
      if (route === 'GET /api/admin/devices') return json(res, 200, { devices: auth.list() });
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/admin/devices/')) {
        const ok = revoke(url.pathname.split('/').pop() ?? '', 'admin CLI');
        return json(res, ok ? 200 : 404, { ok });
      }
      if (route === 'PATCH /api/admin/settings') {
        saveSettings(await body(req, S.adminSettingsPatch));
        return json(res, 200, settings);
      }
      if (route === 'GET /api/admin/status')
        return json(res, 200, {
          home: homeState(),
          call: calls.latest(),
          calls: [...calls.calls.values()],
          directory: directoryFor(''),
          connections: conns.size,
          push: {
            enabled: Boolean(push),
            mode: push?.mode ?? null,
            environment: push instanceof DirectPush ? push.apns.environment : null,
            topic: push instanceof DirectPush ? push.apns.topic : null,
            relay: push instanceof RelayPush ? push.url : null,
            error: deps.pushError ?? deps.apnsError ?? null,
          },
        });
      throw new HttpError(404, 'not_found', 'Unknown admin endpoint');
    }

    const dev = requireDevice(req);

    switch (route) {
      case 'GET /api/session':
        return json(res, 200, { me: { deviceId: dev.id, name: dev.name, role: dev.role }, home: homeState(), ...stateForKey(keyOf(dev)) });
      case 'GET /api/ice': {
        const ice: IceConfig = { iceServers: [], iceTransportPolicy: config.iceTransportPolicy, turn: { enabled: false, host: null, ttlSec: config.turn.ttlSec } };
        const host = deps.turnHost;
        if (host && turn && turn.status.state === 'running' && config.turn.secret) {
          const cred = turnCredentials(config.turn.secret, dev.id, config.turn.ttlSec);
          ice.iceServers.push(
            { urls: [`stun:${host}:${config.turn.port}`] },
            { urls: [`turn:${host}:${config.turn.port}?transport=udp`, `turn:${host}:${config.turn.port}?transport=tcp`], ...cred },
          );
          ice.turn = { enabled: true, host, ttlSec: config.turn.ttlSec };
        }
        return json(res, 200, ice);
      }
      case 'PUT /api/push': {
        // The app's VoIP push token (protocol 2). `active`: this instance will push to it.
        const b = await body(req, S.pushBody);
        if (dev.role !== 'caller') throw new HttpError(400, 'invalid', 'Only caller devices can register for push.');
        for (const id of auth.setPush(dev.id, 'token' in b ? b.token.toLowerCase() : { handle: b.handle }, b.environment))
          console.log(`[push] token moved from device ${id} to ${dev.id}`);
        broadcast();
        return json(res, 200, { ok: true, active: pushableId(dev.id) });
      }
      case 'DELETE /api/push':
        auth.clearPush(dev.id);
        broadcast();
        return json(res, 200, { ok: true });
      case 'GET /api/settings':
        return json(res, 200, settings);
      case 'PATCH /api/settings': {
        const patch = await body(req, S.settingsPatch);
        if (patch.ringDevice && patch.ringDevice !== 'system' && !native.device(patch.ringDevice)?.outputChannels) {
          throw new HttpError(400, 'not_found', 'That output device isn’t connected.', 'err.outputGone');
        }
        saveSettings(patch);
        return json(res, 200, settings);
      }
      case 'POST /api/home/refresh':
        return json(res, 200, await native.refresh());
      case 'POST /api/home/audio/default': {
        const b = await body(req, S.defaultBody);
        if (config.nativeDryRun) throw new HttpError(409, 'dry_run', 'Native changes disabled (HOMECALL_NATIVE_DRY_RUN).', 'err.nativeDryRun');
        const result = await native.setDefault(b.scope, b.uid);
        const name = native.device(b.uid)?.name ?? null;
        let receiverResult = null;
        // Keep the live call's browser media in step with the macOS selection.
        if (receiverConn && receiver.activated && b.scope !== 'system') {
          receiverResult = await askReceiver(b.scope === 'output' ? 'audiooutput' : 'audioinput', name);
        }
        if (b.scope === 'output' && calls.activeFor(HOME) && settings.ensureAudible) void ringer.holdForCall(b.uid);
        return json(res, result.ok ? 200 : 502, { native: result, receiver: receiverResult });
      }
      case 'POST /api/home/audio/volume': {
        const b = await body(req, S.volumeBody);
        if (config.nativeDryRun) throw new HttpError(409, 'dry_run', 'Native changes disabled (HOMECALL_NATIVE_DRY_RUN).', 'err.nativeDryRun');
        ringer.userChanged(b.uid, 'volume');
        const r = await native.setVolume(b.uid, b.value);
        return json(res, r.ok ? 200 : 502, r);
      }
      case 'POST /api/home/audio/mute': {
        const b = await body(req, S.muteBody);
        if (config.nativeDryRun) throw new HttpError(409, 'dry_run', 'Native changes disabled (HOMECALL_NATIVE_DRY_RUN).', 'err.nativeDryRun');
        ringer.userChanged(b.uid, 'mute');
        const r = await native.setMute(b.uid, b.muted);
        return json(res, r.ok ? 200 : 502, r);
      }
      case 'POST /api/home/receiver/select': {
        const b = await body(req, S.receiverSelectBody);
        return json(res, 200, await askReceiver(b.kind, b.label));
      }
      case 'POST /api/home/ring-test': {
        const b = await body(req, S.ringTestBody);
        if (calls.activeFor(HOME)) throw new HttpError(409, 'busy', 'The host Mac is in a call.', 'err.homeBusy');
        const status = await ringer.start({
          sound: 'ring',
          deviceUid: ringDeviceUid(),
          volume: settings.ringVolume,
          ensureAudible: settings.ensureAudible,
          timeoutSec: b.seconds,
        });
        setTimeout(() => {
          if (!calls.activeFor(HOME)) {
            void ringer.stopRing();
            void ringer.releaseAudible();
          }
        }, b.seconds * 1000).unref();
        return json(res, status.state === 'ringing' ? 200 : 502, status);
      }
      case 'POST /api/home/ring-stop':
        if (!calls.activeFor(HOME)) {
          await ringer.stopRing();
          await ringer.releaseAudible();
        }
        return json(res, 200, ringer.status);
      case 'POST /api/pairing-codes':
        // Any paired device may invite another *caller* device (e.g. iPhone -> new iPad).
        return json(res, 200, auth.createPairingCode('caller'));
      case 'GET /api/devices':
        return json(res, 200, { devices: auth.list().map(({ id, name, role, createdAt, lastSeenAt }) => ({ id, name, role, createdAt, lastSeenAt, you: id === dev.id })) });
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/devices/')) {
      const ok = revoke(url.pathname.split('/').pop() ?? '', `device ${dev.id} ${JSON.stringify(dev.name)}`);
      return json(res, ok ? 200 : 404, { ok });
    }
    throw new HttpError(404, 'not_found', 'Unknown endpoint');
  }

  // One log line per pairing and revocation, with the time (the log adds none). Never a token or pairing code.
  const deviceText = (d: Pick<PairedDevice, 'id' | 'name' | 'role' | 'platform'>) => `${d.id} ${JSON.stringify(d.name)} role=${d.role} platform=${d.platform ?? 'none'}`;
  const logPairing = (text: string) => console.log(`[pair] ${new Date().toISOString()} ${text}`);

  /** Removes a pairing (`by`: who asked, for the log) and closes the device's connections. */
  function revoke(id: string, by: string): boolean {
    const device = auth.list().find((d) => d.id === id);
    const ok = auth.revoke(id);
    if (ok && device) logPairing(`revoked ${deviceText(device)} by ${by}`);
    kickRevoked();
    return ok;
  }

  function kickRevoked() {
    for (const c of conns) {
      if (c.device && !auth.list().some((d) => d.id === c.device?.id)) {
        // (its calls end via the normal disconnect path)
        send(c, { t: 'auth.revoked' });
        c.ws.close(CloseCode.unauthorized, 'revoked');
      }
    }
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
    let rel = pathname;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return json(res, 400, { error: 'bad path' });
    }
    const root = config.webDist;
    let file = normalize(join(root, rel));
    if (!file.startsWith(root)) return json(res, 404, { error: 'not found' });
    if (!existsSync(file) || statSync(file).isDirectory()) {
      if (extname(rel)) return json(res, 404, { error: 'not found' });
      file = join(root, 'index.html'); // SPA routes: /, /home
    }
    if (!existsSync(file)) {
      res.statusCode = 503;
      return res.end('HomeCall web UI not built. Run: npm run build:web');
    }
    const immutable = file.includes(`${join(root, 'assets')}`);
    res.setHeader('Content-Type', MIME[extname(file)] ?? 'application/octet-stream');
    res.setHeader('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
    createReadStream(file).pipe(res);
  }

  const server: Server = createServer(async (req, res) => {
    securityHeaders(req, res);
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) await api(req, res, url);
      else serveStatic(req, res, url.pathname);
    } catch (err) {
      if (err instanceof HttpError) return json(res, err.status, { error: err.code, message: err.message, ...(err.key ? { key: err.key } : {}) });
      console.error('[http]', err);
      json(res, 500, { error: 'internal', message: (err as Error).message });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws') return socket.destroy();
    if (config.allowedTailscaleLogins.length && isProxied(req)) {
      const login = String(req.headers['tailscale-user-login'] ?? '');
      if (!config.allowedTailscaleLogins.includes(login)) return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  async function shutdown() {
    for (const call of calls.activeCalls()) calls.end(call.id, 'server-restart');
    await new Promise((r) => setTimeout(r, 100)); // let the final state flush
    for (const c of conns) c.ws.close(1012, 'restarting');
    calls.dispose();
    clearInterval(heartbeat);
    if (startupOpen) clearTimeout(startupOpen);
    await ringer.shutdown();
    push?.close();
    await new Promise<void>((r) => server.close(() => r()));
  }

  return {
    server,
    calls,
    shutdown,
    get settings() {
      return settings;
    },
    get receiver() {
      return receiver;
    },
    homeState,
  } as const;
}

export type App = ReturnType<typeof createApp>;
export type { CallInfo };
