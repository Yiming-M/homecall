import type { ClientMessage, IceConfig, PathInfo } from '../../../shared/protocol.ts';

export function classifyAddress(ip: string | null, type: string): PathInfo['network'] {
  if (type === 'relay') return 'relay';
  if (!ip) return 'other';
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip) || ip.toLowerCase().startsWith('fd7a:115c:a1e0')) return 'tailscale';
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|fe80:|f[cd][0-9a-f]{2}:|127\.|::1$)/i.test(ip)) return 'lan';
  return 'other';
}

/** Opus bitrate this side asks the other side's encoder for (the default is 32 kbit/s). */
export const OPUS_BITRATE = 40000;

/**
 * The Opus settings this side asks the other side's encoder for, written into the SDP it sends: in-band FEC
 * (WebRTC's default, kept explicit) and 40 kbit/s, so speech stays clear while FEC takes its share on a lossy
 * network. The native app does the same (`MediaTuning.tuneOpus`).
 */
export function tuneOpus(sdp: string): string {
  const pt = /a=rtpmap:(\d+) opus\/48000\/2/.exec(sdp)?.[1];
  if (!pt) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const prefix = `a=fmtp:${pt} `;
  return sdp
    .split(eol)
    .map((line) => {
      if (!line.startsWith(prefix)) return line;
      const params = line.slice(prefix.length).split(';').filter((p) => p && !p.startsWith('useinbandfec=') && !p.startsWith('maxaveragebitrate='));
      return prefix + [...params, 'useinbandfec=1', `maxaveragebitrate=${OPUS_BITRATE}`].join(';');
    })
    .join(eol);
}

/**
 * H.264 first, then the rest in the browser's order. iPhones and iPads encode and decode it in hardware (VP8 would be
 * software there, which limits them well below 1080p), and Safari and Chrome on the Mac do too. Each side sends with
 * the first codec of the other side's description, so both the offer and the answer ask for it.
 */
export function preferH264(tx: RTCRtpTransceiver | null): void {
  const codecs = RTCRtpReceiver.getCapabilities?.('video')?.codecs;
  if (!tx || !codecs?.some((c) => c.mimeType === 'video/H264')) return;
  try {
    tx.setCodecPreferences([...codecs.filter((c) => c.mimeType === 'video/H264'), ...codecs.filter((c) => c.mimeType !== 'video/H264')]);
  } catch (e) {
    console.warn('codec preferences', e);
  }
}

export interface CallStats {
  bytesIn: number;
  bytesOut: number;
  audioIn: boolean;
  videoIn: boolean;
  audioLevel: number | null;
}

/**
 * One RTCPeerConnection for a call. The caller always makes the offer; the callee only
 * answers. Both sides pre-create sendrecv audio+video transceivers so microphones and cameras
 * can be attached, swapped or removed later with replaceTrack() — no renegotiation needed,
 * which is also what makes a camera plugged into the Mac mini "just work" later.
 */
export class CallSession {
  readonly pc: RTCPeerConnection;
  readonly role: 'caller' | 'callee';
  readonly callId: string;
  readonly remoteAudio = new MediaStream();
  readonly remoteVideo = new MediaStream();
  state: RTCPeerConnectionState = 'new';
  path: PathInfo | null = null;
  stats: CallStats = { bytesIn: 0, bytesOut: 0, audioIn: false, videoIn: false, audioLevel: null };
  localAudio: MediaStreamTrack | null = null;
  localVideo: MediaStreamTrack | null = null;
  closed = false;
  private audioTx: RTCRtpTransceiver | null = null;
  private videoTx: RTCRtpTransceiver | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private restarts = 0;
  private lastBytesIn = 0;
  private readonly send: (m: ClientMessage) => void;
  private readonly onChange: () => void;

  constructor(opts: { role: 'caller' | 'callee'; callId: string; ice: IceConfig; send: (m: ClientMessage) => void; onChange: () => void }) {
    this.role = opts.role;
    this.callId = opts.callId;
    this.send = opts.send;
    this.onChange = opts.onChange;
    this.pc = new RTCPeerConnection({ iceServers: opts.ice.iceServers, iceTransportPolicy: opts.ice.iceTransportPolicy, bundlePolicy: 'max-bundle' });
    this.pc.onicecandidate = (e) => {
      if (e.candidate && e.candidate.candidate) this.send({ t: 'rtc.ice', callId: this.callId, candidate: e.candidate.toJSON() });
    };
    this.pc.ontrack = (e) => {
      const target = e.track.kind === 'audio' ? this.remoteAudio : this.remoteVideo;
      for (const t of target.getTracks()) if (t !== e.track) target.removeTrack(t);
      if (!target.getTracks().includes(e.track)) target.addTrack(e.track);
      e.track.onmute = this.onChange;
      e.track.onunmute = this.onChange;
      this.onChange();
    };
    this.pc.onconnectionstatechange = () => this.handleState();
    this.statsTimer = setInterval(() => void this.pollStats(), 2000);
  }

  // ---- caller --------------------------------------------------------------------------

  async start(audio: MediaStreamTrack | null, video: MediaStreamTrack | null): Promise<void> {
    this.localAudio = audio;
    this.localVideo = video;
    const stream = new MediaStream([audio, video].filter((t): t is MediaStreamTrack => Boolean(t)));
    this.audioTx = this.pc.addTransceiver(audio ?? 'audio', { direction: 'sendrecv', streams: [stream] });
    this.videoTx = this.pc.addTransceiver(video ?? 'video', { direction: 'sendrecv', streams: [stream] });
    preferH264(this.videoTx);
    await this.sendOffer(false);
  }

  private async sendOffer(restart: boolean): Promise<void> {
    if (this.closed) return;
    const offer = await this.pc.createOffer(restart ? { iceRestart: true } : undefined);
    await this.pc.setLocalDescription(offer);
    this.send({ t: 'rtc.offer', callId: this.callId, sdp: tuneOpus(this.pc.localDescription!.sdp), restart });
  }

  async handleAnswer(sdp: string): Promise<void> {
    if (this.closed || this.pc.signalingState !== 'have-local-offer') return;
    await this.pc.setRemoteDescription({ type: 'answer', sdp });
    await this.flushIce();
  }

  // ---- callee ----------------------------------------------------------------------------

  async handleOffer(sdp: string, audio: MediaStreamTrack | null, video: MediaStreamTrack | null): Promise<void> {
    if (this.closed) return;
    await this.pc.setRemoteDescription({ type: 'offer', sdp });
    if (!this.audioTx) {
      for (const tx of this.pc.getTransceivers()) {
        const kind = tx.receiver.track.kind;
        if (kind === 'audio' && !this.audioTx) this.audioTx = tx;
        if (kind === 'video' && !this.videoTx) this.videoTx = tx;
        tx.direction = 'sendrecv';
      }
      await this.setAudioTrack(audio);
      await this.setVideoTrack(video);
      preferH264(this.videoTx);
    }
    await this.flushIce();
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    this.send({ t: 'rtc.answer', callId: this.callId, sdp: tuneOpus(this.pc.localDescription!.sdp) });
  }

  // ---- shared --------------------------------------------------------------------------

  async addIce(c: RTCIceCandidateInit): Promise<void> {
    if (this.closed) return;
    if (!this.pc.remoteDescription) {
      this.pendingIce.push(c);
      return;
    }
    await this.pc.addIceCandidate(c).catch(() => {});
  }

  private async flushIce(): Promise<void> {
    const list = this.pendingIce;
    this.pendingIce = [];
    for (const c of list) await this.pc.addIceCandidate(c).catch(() => {});
  }

  async setAudioTrack(track: MediaStreamTrack | null): Promise<void> {
    this.localAudio = track;
    await this.audioTx?.sender.replaceTrack(track);
    this.onChange();
  }

  async setVideoTrack(track: MediaStreamTrack | null): Promise<void> {
    this.localVideo = track;
    await this.videoTx?.sender.replaceTrack(track);
    this.onChange();
  }

  /** Caller re-offers with an ICE restart; the home side asks the caller to do so. */
  restartIce(): void {
    if (this.closed) return;
    if (this.role === 'callee') {
      this.send({ t: 'rtc.restart-request', callId: this.callId });
      return;
    }
    if (this.restarts >= 6) return;
    this.restarts++;
    if (this.pc.signalingState === 'have-local-offer') {
      // A previous offer was never answered (e.g. signalling dropped) — roll it back first.
      void this.pc.setLocalDescription({ type: 'rollback' }).then(() => this.sendOffer(true)).catch(() => {});
    } else {
      void this.sendOffer(true).catch(() => {});
    }
  }

  private handleState(): void {
    const s = this.pc.connectionState;
    this.state = s;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (s === 'connected') {
      this.restarts = 0;
      void this.pollStats();
    } else if (s === 'disconnected') {
      this.restartTimer = setTimeout(() => this.pc.connectionState !== 'connected' && this.restartIce(), 3000);
    } else if (s === 'failed') {
      this.restartIce();
    }
    this.reportState();
    this.onChange();
  }

  /** Tells the server the connection state (again after signalling reconnects: one sent meanwhile may be lost). */
  reportState(): void {
    if (!this.closed) this.send({ t: 'rtc.state', callId: this.callId, state: this.state, path: this.path });
  }

  private async pollStats(): Promise<void> {
    if (this.closed) return;
    let report: RTCStatsReport;
    try {
      report = await this.pc.getStats();
    } catch {
      return;
    }
    const byId = new Map<string, any>();
    report.forEach((s) => byId.set(s.id, s));
    let pair: any = null;
    let bytesIn = 0;
    let bytesOut = 0;
    let audioLevel: number | null = null;
    let videoIn = false;
    let audioIn = false;
    for (const s of byId.values()) {
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = byId.get(s.selectedCandidatePairId) ?? pair;
      if (s.type === 'candidate-pair' && !pair && s.nominated && s.state === 'succeeded') pair = s;
      if (s.type === 'inbound-rtp') {
        bytesIn += s.bytesReceived ?? 0;
        if (s.kind === 'audio') {
          audioLevel = typeof s.audioLevel === 'number' ? s.audioLevel : audioLevel;
          audioIn = (s.bytesReceived ?? 0) > 0;
        }
        if (s.kind === 'video') videoIn = (s.framesDecoded ?? 0) > 0;
      }
      if (s.type === 'outbound-rtp') bytesOut += s.bytesSent ?? 0;
    }
    const growing = bytesIn > this.lastBytesIn;
    this.lastBytesIn = bytesIn;
    this.stats = { bytesIn, bytesOut, audioIn: audioIn && growing, videoIn, audioLevel };
    if (pair) {
      const local = byId.get(pair.localCandidateId);
      const remote = byId.get(pair.remoteCandidateId);
      const localType = local?.candidateType ?? '?';
      const remoteType = remote?.candidateType ?? '?';
      const localAddress = local?.address ?? local?.ip ?? null;
      const remoteAddress = remote?.address ?? remote?.ip ?? null;
      const relay = localType === 'relay' || remoteType === 'relay';
      const path: PathInfo = {
        localType,
        remoteType,
        protocol: local?.relayProtocol ?? local?.protocol ?? '?',
        localAddress,
        remoteAddress,
        network: relay ? 'relay' : classifyAddress(remoteAddress, remoteType),
        rttMs: typeof pair.currentRoundTripTime === 'number' ? Math.round(pair.currentRoundTripTime * 1000) : null,
      };
      const changed = !this.path || this.path.localAddress !== path.localAddress || this.path.remoteAddress !== path.remoteAddress || this.path.localType !== path.localType;
      this.path = path;
      if (changed && this.state === 'connected') this.send({ t: 'rtc.state', callId: this.callId, state: this.state, path });
    }
    this.onChange();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.pc.onicecandidate = null;
    this.pc.ontrack = null;
    this.pc.onconnectionstatechange = null;
    this.pc.close();
  }
}
