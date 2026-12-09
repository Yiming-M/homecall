import { useSyncExternalStore } from 'react';
import type { CallInfo, CallMode, IceConfig, Role, ServerMessage } from '../../../shared/protocol.ts';
import { t } from '../i18n/index.ts';
import { partyName, serverText } from '../i18n/server.ts';
import { api } from './api.ts';
import type { HomeCallClient } from './client.ts';
import type { LocalMedia } from './localMedia.ts';
import { platform } from './media.ts';
import { CallSession } from './rtc.ts';
import { audioReady, onAudioStateChange, Ringback, Ringtone, tryResumeAudio, unlockAudio } from './sounds.ts';

export interface PhoneSnap {
  /** Outgoing call requested; cleared when it ends. `name` is the callee's display name. */
  dialing: { target: string; name: string; mode: CallMode } | null;
  /** The call this page carries (outgoing, answered here, or an intercom to the Mac mini). */
  callId: string | null;
  mode: CallMode;
  ended: CallInfo | null;
  error: string | null;
  audioReady: boolean;
  v: number;
}

const CANCEL_ON = ['busy', 'do-not-disturb', 'receiver-unavailable', 'forbidden', 'unavailable', 'not_found'];

/**
 * One controller per page for both directions of a call. The server tells every page which
 * call (if any) it takes part in and on which side; the caller always offers, the callee answers.
 * The Mac mini (role 'home') rings natively, so its page never plays the in-page ringtone.
 */
export class Phone {
  session: CallSession | null = null;
  audioEl: HTMLAudioElement | null = null;
  private s: PhoneSnap = { dialing: null, callId: null, mode: 'video', ended: null, error: null, audioReady: audioReady(), v: 0 };
  private subs = new Set<() => void>();
  private disposers: (() => void)[] = [];
  private iceP: Promise<IceConfig> | null = null;
  private mediaP: Promise<void> | null = null;
  private answerReady: Promise<void> = Promise.resolve();
  private lastWelcome = 0;
  /**
   * A call hung up here that the server has not shown as over yet. A call.end sent into a dying socket
   * is lost, so it is sent again after every reconnect; meanwhile this page does not take the call up again.
   */
  private endedHere: string | null = null;
  /** Hung up while dialing, before the server announced the call: end the call when it shows up. */
  private abandonedDial = false;
  private readonly ringback = new Ringback();
  private readonly ringtone = new Ringtone();
  private readonly client: HomeCallClient;
  private readonly media: LocalMedia;
  private readonly token: string;
  private readonly role: Role;
  private readonly resumeKey: string;

  constructor(opts: { client: HomeCallClient; media: LocalMedia; token: string; role: Role }) {
    this.client = opts.client;
    this.media = opts.media;
    this.token = opts.token;
    this.role = opts.role;
    this.resumeKey = `homecall.resume.${opts.role}`;
  }

  // ---------------------------------------------------------------- store

  subscribe = (fn: () => void) => {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  };
  getSnapshot = () => this.s;
  get snap() {
    return this.s;
  }
  private set(p: Partial<PhoneSnap>) {
    this.s = { ...this.s, ...p, v: this.s.v + 1 };
    for (const f of this.subs) f();
  }
  private emit = () => this.set({});

  // ---------------------------------------------------------------- lifecycle

  start(): void {
    this.client.resumeCallId = sessionStorage.getItem(this.resumeKey);
    this.disposers.push(this.client.onMessage((m) => void this.onMessage(m)));
    this.disposers.push(this.client.subscribe(() => this.onClient()));
    this.disposers.push(
      this.media.onTrack((kind, track) => {
        const s = this.session;
        if (!s) return;
        void (kind === 'audio' ? s.setAudioTrack(track) : s.setVideoTrack(track)).then(() => this.sendMediaState());
      }),
    );
    this.disposers.push(
      onAudioStateChange(() => {
        this.set({ audioReady: audioReady() });
        this.reportPresence();
      }),
    );
    const onVis = () => {
      if (document.visibilityState === 'visible') tryResumeAudio();
      this.reportPresence();
    };
    document.addEventListener('visibilitychange', onVis);
    this.disposers.push(() => document.removeEventListener('visibilitychange', onVis));
  }

  stop(): void {
    for (const d of this.disposers.splice(0)) d();
    this.ringback.stop();
    this.ringtone.stop();
    this.session?.close();
    this.session = null;
  }

  /** Tells the server whether this page can ring right now (drives "available" for other devices). */
  reportPresence(): void {
    this.client.send({ t: 'presence', visible: document.visibilityState === 'visible', audioUnlocked: audioReady(), ios: platform.isIOS });
  }

  /** User gesture: allow this page to make sound (ringtone, call audio). */
  async enableAudio(): Promise<boolean> {
    const ok = await unlockAudio(this.audioEl);
    this.set({ audioReady: audioReady() || ok });
    this.reportPresence();
    return ok;
  }

  // ---------------------------------------------------------------- actions (call from user gestures)

  async call(target: string, name: string, mode: CallMode): Promise<void> {
    if (this.s.callId || this.s.dialing || this.client.snap.conn !== 'online') return;
    void this.enableAudio(); // synchronous part runs inside the tap: lets ringback/call audio play on iOS
    this.set({ dialing: { target, name, mode }, mode, error: null, ended: null });
    this.iceP = this.fetchIce();
    this.iceP.catch(() => {});
    if (mode === 'intercom') {
      await this.media.startMic();
      if (!this.media.snap.mic) {
        this.set({ error: this.media.snap.micError ?? t('err.intercomNeedsMic') });
        this.cleanup();
        return;
      }
      this.mediaP = Promise.resolve();
    } else {
      this.mediaP = this.acquire(mode).then(() => {
        if (!this.media.snap.mic && this.media.snap.micError) this.set({ error: t('err.micWontHear', { error: this.media.snap.micError, name: partyName(target, name) }) });
      });
    }
    if (!this.client.send({ t: 'call.start', mode, target })) {
      this.set({ error: t('err.notConnected') });
      this.cleanup();
    }
  }

  answer(withVideo: boolean): void {
    const call = this.client.snap.call;
    if (!call || this.client.snap.side !== 'callee' || call.phase !== 'ringing' || this.s.callId) return;
    void this.enableAudio();
    this.ringtone.stop();
    this.engage(call.id, call.mode);
    this.iceP = this.fetchIce();
    this.iceP.catch(() => {});
    this.answerReady = (async () => {
      // The Mac mini may have no microphone at all: don't trigger an error/permission prompt then.
      if (this.role !== 'home' || this.homeHas('audioinput')) await this.media.startMic();
      if (withVideo) await this.media.startCamera();
    })();
    this.client.send({ t: 'call.answer', callId: call.id });
  }

  decline(): void {
    const call = this.client.snap.call;
    this.ringtone.stop();
    if (call && this.client.snap.side === 'callee') this.client.send({ t: 'call.decline', callId: call.id });
  }

  /** Ends the call on this page at once, whatever the signalling connection is doing (see `endedHere`). */
  hangup(): void {
    const id = this.s.callId;
    if (!id) {
      if (this.s.dialing) this.abandonedDial = true;
      this.cleanup();
      return;
    }
    const call = this.client.snap.call?.id === id ? this.client.snap.call : ({ id } as CallInfo);
    this.endedHere = id;
    this.client.send({ t: 'call.end', callId: id });
    this.cleanup(); // keeps resumeCallId: a reconnect re-binds this page to the call, so the server takes the call.end sent again
    this.set({ ended: { ...call, phase: 'ended', endReason: null, endMessage: 'end.hangupCaller', endedAt: Date.now() + this.client.snap.serverOffsetMs } });
  }

  toggleMute(): void {
    this.media.setMicMuted(!this.media.snap.micMuted);
    this.sendMediaState();
  }

  sendMediaState(): void {
    const s = this.session;
    if (!s) return;
    const m = this.media.snap;
    this.client.send({ t: 'media.state', callId: s.callId, audio: Boolean(m.mic) && !m.micMuted, video: Boolean(m.camera) });
  }

  dismissEnded(): void {
    this.set({ ended: null });
  }

  clearError(): void {
    this.set({ error: null });
  }

  // ---------------------------------------------------------------- internals

  private fetchIce(): Promise<IceConfig> {
    return api<IceConfig>('/api/ice', { token: this.token });
  }

  private async acquire(mode: CallMode): Promise<void> {
    await this.media.startMic();
    // The Mac mini may have no camera: a video call from it stays a video call (the other side sends its
    // picture), but don't try to open a camera there and show an error.
    if (mode === 'video' && (this.role !== 'home' || this.homeHas('videoinput'))) await this.media.startCamera();
  }

  /**
   * Whether the host Mac has a microphone or camera to open. Its page lists no devices until a capture has succeeded
   * while its window was visible (WebKit in HomeCall Host, e.g. right after a launch with the window hidden), so the
   * host Mac's own devices (Core Audio and AVFoundation, reported by the server) count too.
   */
  private homeHas(kind: 'audioinput' | 'videoinput'): boolean {
    if (this.media.has(kind)) return true;
    const native = this.client.snap.home?.native;
    return kind === 'audioinput' ? Boolean(native?.audio.defaultInput) : (native?.cameras.length ?? 0) > 0;
  }

  private engage(id: string, mode: CallMode): void {
    this.client.resumeCallId = id;
    sessionStorage.setItem(this.resumeKey, id);
    this.set({ callId: id, mode });
  }

  private cleanup(): void {
    this.session?.close();
    this.session = null;
    this.client.resumeCallId = this.endedHere;
    sessionStorage.removeItem(this.resumeKey);
    this.media.stopAll();
    this.ringback.stop();
    this.ringtone.stop();
    this.iceP = null;
    this.mediaP = null;
    this.answerReady = Promise.resolve();
    this.set({ callId: null, dialing: null });
  }

  private finish(call: CallInfo): void {
    this.cleanup();
    this.set({ ended: call });
  }

  /** Keeps the call hung up here until the server shows it over (or no longer knows it); after a reconnect, ends it again. */
  private settleEndedHere(call: CallInfo | null, welcome: boolean): void {
    const id = this.endedHere;
    if (!id) return;
    if (call?.id === id && call.phase !== 'ended' && call.phase !== 'failed') {
      if (welcome) this.client.send({ t: 'call.end', callId: id });
      return;
    }
    this.endedHere = null;
    if (this.client.resumeCallId === id) this.client.resumeCallId = null;
  }

  private onClient(): void {
    const snap = this.client.snap;
    if (snap.welcomeCount !== this.lastWelcome) {
      const first = this.lastWelcome === 0;
      this.lastWelcome = snap.welcomeCount;
      this.reportPresence();
      if (this.s.callId && (!snap.call || snap.call.id !== this.s.callId)) {
        // The server no longer knows our call (it restarted).
        this.finish({ ...(snap.call ?? ({} as CallInfo)), id: this.s.callId, phase: 'failed', endMessage: 'end.interrupted' } as CallInfo);
      } else if (!first && this.session) {
        // Signalling came back mid-call. What was sent while the old connection was dying is lost, so say
        // again what this page sends (a lost media.state leaves the other side showing no video) and its
        // connection state (a lost rtc.state lets the server end a working call as media-timeout), and
        // renegotiate if media isn't flowing.
        this.sendMediaState();
        this.session.reportState();
        if (this.session.state !== 'connected') this.session.restartIce();
      }
    }
    const call = snap.call;
    if (!call) {
      this.ringtone.stop();
      if (this.s.callId && snap.welcomeCount > 0 && snap.conn === 'online') this.finish({ id: this.s.callId, phase: 'ended', endMessage: 'end.hangupCaller' } as CallInfo);
      return;
    }
    const open = call.phase !== 'ended' && call.phase !== 'failed';
    // An open call this page could take up: not one it already carries, nor one it hung up.
    const free = open && !this.s.callId && call.id !== this.endedHere;
    const resumed = sessionStorage.getItem(this.resumeKey) === call.id;
    if (snap.side === 'caller') {
      if (free && this.abandonedDial && !this.s.dialing) {
        this.abandonedDial = false;
        this.client.send({ t: 'call.end', callId: call.id });
      } else if (free && (this.s.dialing || resumed)) {
        this.engage(call.id, call.mode);
        if (!this.s.dialing) {
          // Reloaded mid-call: re-acquire media and renegotiate from scratch.
          this.set({ dialing: { target: call.calleeId, name: call.calleeName, mode: call.mode } });
          this.mediaP = this.acquire(call.mode);
          this.iceP = this.fetchIce();
          if (call.phase !== 'ringing') void this.startCallerSession(call.id);
        }
      }
      if (call.id === this.s.callId && call.phase === 'ringing') this.ringback.start();
      else this.ringback.stop();
    } else if (snap.side === 'callee') {
      if (open && call.phase === 'ringing' && !this.s.callId && this.role !== 'home') this.ringtone.start();
      else this.ringtone.stop();
      if (free && call.phase !== 'ringing' && (call.mode === 'intercom' || resumed)) {
        // Intercom needs no answer (and never opens the Mac mini's mic); a reloaded callee page re-attaches.
        this.engage(call.id, call.mode);
        this.iceP = this.fetchIce();
        this.answerReady = call.mode === 'intercom' ? Promise.resolve() : this.media.startMic().then(() => {});
      }
    }
    if (!open && this.s.callId === call.id) this.finish(call);
    if (!open) this.ringtone.stop();
  }

  private async startCallerSession(id: string): Promise<void> {
    if (this.session?.callId === id) return;
    this.session?.close();
    try {
      const [ice] = await Promise.all([this.iceP ?? this.fetchIce(), this.mediaP]);
      if (this.s.callId !== id) return;
      const s = new CallSession({ role: 'caller', callId: id, ice, send: (m) => this.client.send(m), onChange: this.emit });
      this.session = s;
      await s.start(this.media.snap.mic, this.s.mode === 'video' ? this.media.snap.camera : null);
      this.sendMediaState();
      this.emit();
    } catch (e) {
      this.set({ error: t('err.startFailed', { error: (e as Error).message }) });
      this.client.send({ t: 'call.end', callId: id });
    }
  }

  private async onMessage(msg: ServerMessage): Promise<void> {
    const s = this.session;
    switch (msg.t) {
      case 'welcome':
      case 'state':
        this.settleEndedHere(msg.call, msg.t === 'welcome');
        break;
      case 'call.accepted':
        // May arrive before the state broadcast that announces the call id (intercom).
        if (!this.s.callId && this.s.dialing) this.engage(msg.callId, this.s.dialing.mode);
        if (msg.callId === this.s.callId) void this.startCallerSession(msg.callId);
        break;
      case 'rtc.answer':
        if (s?.callId === msg.callId) await s.handleAnswer(msg.sdp).catch((e) => console.warn('answer failed', e));
        break;
      case 'rtc.ice':
        if (s?.callId === msg.callId) void s.addIce(msg.candidate);
        break;
      case 'rtc.restart-request':
        if (s?.callId === msg.callId) s.restartIce();
        break;
      case 'rtc.offer': {
        if (msg.callId === this.endedHere) break;
        if (s && s.callId === msg.callId && msg.restart) {
          await s.handleOffer(msg.sdp, null, null);
          this.emit();
          break;
        }
        s?.close();
        if (this.s.callId !== msg.callId) this.engage(msg.callId, this.client.snap.call?.mode ?? 'audio');
        this.iceP ??= this.fetchIce();
        const ice = await this.iceP;
        const next = new CallSession({ role: 'callee', callId: msg.callId, ice, send: (m) => this.client.send(m), onChange: this.emit });
        this.session = next;
        await this.answerReady;
        await next.handleOffer(msg.sdp, this.media.snap.mic, this.media.snap.camera);
        this.sendMediaState();
        this.emit();
        break;
      }
      case 'error':
        if (this.s.dialing && !this.s.callId && CANCEL_ON.includes(msg.code)) {
          this.set({ error: serverText(msg.key, msg.params, msg.message) });
          this.cleanup();
        }
        break;
    }
  }
}

export function usePhone(p: Phone): PhoneSnap {
  return useSyncExternalStore(p.subscribe, p.getSnapshot);
}
