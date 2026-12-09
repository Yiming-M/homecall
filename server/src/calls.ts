import { randomBytes } from 'node:crypto';
import type { CallInfo, CallMode, CallSide, EndReason, PathInfo } from '../../shared/protocol.ts';

export type Side = CallSide;

/** A call participant. key is 'home' for the host Mac's receiver, otherwise the paired device id. */
export interface Party {
  key: string;
  name: string;
}

export const HOME = 'home';

export interface CallHooks {
  isReceiverReady(): boolean;
  /** Whether a call to this party can be delivered at all (some page of it is connected). */
  isReachable(callee: Party): boolean;
  isDnd(callee: Party): boolean;
  ringTimeoutSec(): number;
  onRing(call: CallInfo): void; // start native ringtone (only meaningful when the host Mac is called)
  onStopRing(call: CallInfo): void;
  onAccepted(call: CallInfo): void; // caller should now send the WebRTC offer
  onConnected(call: CallInfo): void;
  onEnded(call: CallInfo): void;
  onChange(): void;
}

export interface CallTimings {
  connectTimeoutSec: number;
  reconnectGraceSec: number;
  /** A participant that disappears while ringing (iPhone locked, tab closed) gets this long to come back. */
  ringGraceSec: number;
  /** A callee woken by a push gets this long to show up before the call ends as unavailable. */
  pushWaitSec: number;
  keepEndedMs: number;
}

const FAILED: EndReason[] = ['media-timeout', 'connection-lost', 'error', 'receiver-unavailable', 'unavailable'];

type Names = Pick<CallInfo, 'calleeId' | 'calleeName' | 'callerName'>;

export function endMessage(reason: EndReason, call: Names): string {
  const home = call.calleeId === HOME;
  const callee = home ? 'Home' : call.calleeName;
  switch (reason) {
    case 'hangup-caller':
      return 'Call ended.';
    case 'hangup-callee':
      return `${callee} ended the call.`;
    case 'declined':
      return `${callee} declined the call.`;
    case 'cancelled':
      return 'Call cancelled.';
    case 'no-answer':
      return home ? 'No answer at home.' : `No answer from ${call.calleeName}.`;
    case 'busy':
      return `${callee} is already in a call.`;
    case 'media-timeout':
      return 'Couldn’t connect audio or video.';
    case 'connection-lost':
      return 'Connection lost.';
    case 'receiver-unavailable':
      return 'The receiver page on the host Mac is closed or not activated.';
    case 'unavailable':
      return `${call.calleeName} isn’t available — HomeCall isn’t open there, or the device is asleep.`;
    case 'do-not-disturb':
      return 'Do Not Disturb is on at home.';
    case 'server-restart':
      return 'HomeCall restarted.';
    case 'error':
      return 'The call failed.';
  }
}

export type StartResult =
  | { ok: true; call: CallInfo }
  | { ok: false; reason: EndReason | 'forbidden'; message: string; key: string; params?: Record<string, string> };

/** i18n key for each end reason (web/src/i18n/en.ts `end.*`). */
export const END_KEYS: Record<EndReason, string> = {
  'hangup-caller': 'end.hangupCaller',
  'hangup-callee': 'end.hangupCallee',
  declined: 'end.declined',
  cancelled: 'end.cancelled',
  'no-answer': 'end.noAnswer',
  busy: 'end.busy',
  'media-timeout': 'end.mediaTimeout',
  'connection-lost': 'end.connectionLost',
  'receiver-unavailable': 'end.receiverUnavailable',
  unavailable: 'end.unavailable',
  'do-not-disturb': 'end.doNotDisturb',
  'server-restart': 'end.serverRestart',
  error: 'end.error',
};

const isOpen = (c: CallInfo) => c.phase !== 'ended' && c.phase !== 'failed';

/**
 * Server-authoritative call state machine. Several calls may run at once, but every
 * participant (a device, or the host Mac as 'home') can be in at most one active call.
 */
export class CallManager {
  readonly calls = new Map<string, CallInfo>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly hooks: CallHooks;
  private readonly t: CallTimings;

  constructor(hooks: CallHooks, timings: Partial<CallTimings> = {}) {
    this.hooks = hooks;
    this.t = { connectTimeoutSec: 30, reconnectGraceSec: 30, ringGraceSec: 15, pushWaitSec: 10, keepEndedMs: 15_000, ...timings };
  }

  get(callId: string): CallInfo | null {
    return this.calls.get(callId) ?? null;
  }

  activeCalls(): CallInfo[] {
    return [...this.calls.values()].filter(isOpen);
  }

  /** The active call this participant is in, if any. */
  activeFor(key: string): CallInfo | null {
    return this.activeCalls().find((c) => c.callerId === key || c.calleeId === key) ?? null;
  }

  /** Active call for this participant, otherwise its most recent (still remembered) ended call. */
  latestFor(key: string): CallInfo | null {
    const mine = [...this.calls.values()].filter((c) => c.callerId === key || c.calleeId === key);
    return mine.find(isOpen) ?? mine.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0] ?? null;
  }

  /** Most relevant call overall (active first, then the latest ended) — for status displays. */
  latest(): CallInfo | null {
    const all = [...this.calls.values()];
    return all.filter(isOpen).at(-1) ?? all.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0] ?? null;
  }

  sideOf(call: CallInfo, key: string): Side | null {
    return call.callerId === key ? 'caller' : call.calleeId === key ? 'callee' : null;
  }

  start(caller: Party, callee: Party, mode: CallMode): StartResult {
    const names: Names = { calleeId: callee.key, calleeName: callee.name, callerName: caller.name };
    const about = { name: callee.name, target: callee.key };
    const refuse = (reason: EndReason) => ({ ok: false as const, reason, message: endMessage(reason, names), key: END_KEYS[reason], params: about });
    if (caller.key === callee.key) return { ok: false, reason: 'forbidden', message: 'This device can’t call itself.', key: 'err.selfCall' };
    if (mode === 'intercom' && callee.key !== HOME) return { ok: false, reason: 'forbidden', message: 'Intercom only works with the host Mac.', key: 'err.intercomHomeOnly' };
    if (this.activeFor(caller.key)) return { ok: false, reason: 'busy', message: 'You’re already in a call.', key: 'err.selfBusy' };
    if (this.activeFor(callee.key)) return refuse('busy');
    if (this.hooks.isDnd(callee)) return refuse('do-not-disturb');
    if (!this.hooks.isReachable(callee)) return refuse('unavailable');
    if (mode === 'intercom' && !this.hooks.isReceiverReady()) return refuse('receiver-unavailable');
    const now = Date.now();
    const call: CallInfo = {
      id: randomBytes(9).toString('base64url'),
      mode,
      phase: mode === 'intercom' ? 'connecting' : 'ringing',
      callerId: caller.key,
      callerName: caller.name,
      calleeId: callee.key,
      calleeName: callee.name,
      createdAt: now,
      answeredAt: mode === 'intercom' ? now : null,
      connectedAt: null,
      endedAt: null,
      endReason: null,
      endMessage: null,
      rtc: { caller: 'new', callee: 'new' },
      media: { caller: { audio: false, video: false }, callee: { audio: false, video: false } },
      path: null,
    };
    this.calls.set(call.id, call);
    this.hooks.onRing(call);
    if (mode === 'intercom') {
      this.hooks.onAccepted(call);
      this.armConnectTimeout(call);
    } else {
      this.setTimer(call.id, 'ring', this.hooks.ringTimeoutSec() * 1000, () => this.end(call.id, 'no-answer'));
    }
    this.hooks.onChange();
    return { ok: true, call };
  }

  answer(callId: string): boolean {
    const c = this.open(callId);
    if (!c || c.phase !== 'ringing') return false;
    this.clearTimer(callId, 'ring');
    this.clearTimer(callId, 'grace-callee');
    this.clearTimer(callId, 'push-wait');
    c.phase = 'connecting';
    c.answeredAt = Date.now();
    this.hooks.onStopRing(c);
    this.hooks.onAccepted(c);
    this.armConnectTimeout(c);
    this.hooks.onChange();
    return true;
  }

  decline(callId: string): boolean {
    const c = this.open(callId);
    if (!c || c.phase !== 'ringing') return false;
    this.end(callId, 'declined');
    return true;
  }

  hangup(callId: string, side: Side): boolean {
    const c = this.open(callId);
    if (!c) return false;
    if (side === 'caller') this.end(callId, c.phase === 'ringing' ? 'cancelled' : 'hangup-caller');
    else this.end(callId, c.phase === 'ringing' ? 'declined' : 'hangup-callee');
    return true;
  }

  rtcState(callId: string, side: Side, state: string, path?: PathInfo | null): void {
    const c = this.open(callId);
    if (!c || c.phase === 'ringing') return;
    c.rtc[side] = state;
    if (path && side === 'caller') c.path = path;
    if (c.rtc.caller === 'connected' && c.rtc.callee === 'connected') {
      if (c.phase === 'connecting' || c.phase === 'reconnecting') {
        const first = c.connectedAt === null;
        c.phase = 'connected';
        c.connectedAt ??= Date.now();
        this.clearTimer(callId, 'connect');
        this.clearTimer(callId, 'grace-rtc');
        if (first) this.hooks.onConnected(c);
      }
    } else if ((state === 'disconnected' || state === 'failed') && c.phase === 'connected') {
      c.phase = 'reconnecting';
      this.setTimer(callId, 'grace-rtc', this.t.reconnectGraceSec * 1000, () => this.end(callId, 'connection-lost'));
    }
    this.hooks.onChange();
  }

  mediaState(callId: string, side: Side, audio: boolean, video: boolean): void {
    const c = this.open(callId);
    if (!c) return;
    c.media[side] = { audio, video };
    this.hooks.onChange();
  }

  /** A participant's signalling connection(s) dropped. */
  participantLeft(callId: string, side: Side): void {
    const c = this.open(callId);
    if (!c) return;
    if (c.phase === 'ringing') {
      // The host Mac keeps ringing natively without its receiver page; anybody else gets a grace period.
      if (side === 'callee' && c.calleeId === HOME) return;
      this.setTimer(callId, `grace-${side}`, this.t.ringGraceSec * 1000, () => this.end(callId, side === 'caller' ? 'cancelled' : 'unavailable'));
      return;
    }
    if (c.phase === 'connected') c.phase = 'reconnecting';
    this.setTimer(callId, `grace-${side}`, this.t.reconnectGraceSec * 1000, () => this.end(callId, 'connection-lost'));
    this.hooks.onChange();
  }

  /** A push went to the ringing callee: it has `pushWaitSec` to show up (`calleeHeard`), or the call ends as unavailable. */
  awaitCallee(callId: string): void {
    const c = this.open(callId);
    if (!c || c.phase !== 'ringing') return;
    this.setTimer(callId, 'push-wait', this.t.pushWaitSec * 1000, () => this.end(callId, 'unavailable'));
  }

  /** The callee device showed a sign of life after the push (a new connection, or traffic on an existing one). */
  calleeHeard(callId: string): void {
    this.clearTimer(callId, 'push-wait');
  }

  isAwaitingCallee(callId: string): boolean {
    return this.timers.has(`${callId}:push-wait`);
  }

  participantReturned(callId: string, side: Side): void {
    const c = this.open(callId);
    if (!c) return;
    this.clearTimer(callId, `grace-${side}`);
    if (side === 'callee') this.clearTimer(callId, 'push-wait');
    if (c.phase === 'reconnecting' && c.rtc.caller === 'connected' && c.rtc.callee === 'connected') c.phase = 'connected';
    this.hooks.onChange();
  }

  end(callId: string, reason: EndReason, message?: string): void {
    const c = this.open(callId);
    if (!c) return;
    this.clearTimer(callId, '*');
    c.phase = FAILED.includes(reason) ? 'failed' : 'ended';
    c.endReason = reason;
    c.endMessage = message ?? endMessage(reason, c);
    c.endedAt = Date.now();
    this.hooks.onStopRing(c);
    this.hooks.onEnded(c);
    this.hooks.onChange();
    this.setTimer(callId, 'forget', this.t.keepEndedMs, () => {
      this.calls.delete(callId);
      this.hooks.onChange();
    });
  }

  private open(callId: string): CallInfo | null {
    const c = this.calls.get(callId);
    return c && isOpen(c) ? c : null;
  }

  private armConnectTimeout(c: CallInfo): void {
    this.setTimer(c.id, 'connect', this.t.connectTimeoutSec * 1000, () => this.end(c.id, 'media-timeout'));
  }

  private setTimer(callId: string, name: string, ms: number, fn: () => void): void {
    this.clearTimer(callId, name);
    const t = setTimeout(fn, ms);
    t.unref?.();
    this.timers.set(`${callId}:${name}`, t);
  }

  private clearTimer(callId: string, name: string): void {
    for (const [k, t] of this.timers) {
      if (k === `${callId}:${name}` || (name === '*' && k.startsWith(`${callId}:`))) {
        clearTimeout(t);
        this.timers.delete(k);
      }
    }
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
