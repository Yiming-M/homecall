import { useSyncExternalStore } from 'react';
import type { BrowserDevice, PermissionValue } from '../../../shared/protocol.ts';
import { t } from '../i18n/index.ts';
import { describeMediaError, listDevices, mediaAvailable, openCamera, openMic, permissionState, platform } from './media.ts';

export interface MediaPrefs {
  mic: string | null; // deviceId, null = system default
  camera: string | null;
  speaker: string | null;
  volume: number;
}

export interface LocalMediaSnapshot {
  devices: BrowserDevice[];
  prefs: MediaPrefs;
  mic: MediaStreamTrack | null;
  camera: MediaStreamTrack | null;
  micMuted: boolean;
  facing: 'user' | 'environment';
  micError: string | null;
  cameraError: string | null;
  permissions: { mic: PermissionValue; camera: PermissionValue };
  notice: string | null;
}

type TrackListener = (kind: 'audio' | 'video', track: MediaStreamTrack | null) => void;

/**
 * Owns this browser's microphone/camera tracks and device preferences. Survives device
 * hot-plugging: if the active device disappears it falls back to the system default and
 * notifies the call so the new track is swapped in with replaceTrack().
 */
export class LocalMedia {
  private s: LocalMediaSnapshot;
  private subs = new Set<() => void>();
  private trackListeners = new Set<TrackListener>();
  private readonly storageKey: string;

  constructor(storageKey: string) {
    this.storageKey = storageKey;
    let prefs: MediaPrefs = { mic: null, camera: null, speaker: null, volume: 1 };
    try {
      prefs = { ...prefs, ...JSON.parse(localStorage.getItem(storageKey) ?? '{}') };
    } catch {
      /* defaults */
    }
    this.s = { devices: [], prefs, mic: null, camera: null, micMuted: false, facing: 'user', micError: null, cameraError: null, permissions: { mic: 'unknown', camera: 'unknown' }, notice: null };
    if (mediaAvailable) {
      navigator.mediaDevices.addEventListener?.('devicechange', () => void this.onDeviceChange());
      // HomeCall Host passes a changed macOS permission (media.ts, permissionState).
      globalThis.addEventListener?.('homecallhost', () => void this.refreshDevices());
      void this.refreshDevices();
    }
  }

  subscribe = (fn: () => void) => {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  };
  getSnapshot = () => this.s;
  get snap() {
    return this.s;
  }

  onTrack(fn: TrackListener): () => void {
    this.trackListeners.add(fn);
    return () => this.trackListeners.delete(fn);
  }

  private set(p: Partial<LocalMediaSnapshot>) {
    this.s = { ...this.s, ...p };
    for (const f of this.subs) f();
  }

  private savePrefs(p: Partial<MediaPrefs>) {
    const prefs = { ...this.s.prefs, ...p };
    localStorage.setItem(this.storageKey, JSON.stringify(prefs));
    this.set({ prefs });
  }

  private emitTrack(kind: 'audio' | 'video', t: MediaStreamTrack | null) {
    for (const f of this.trackListeners) f(kind, t);
  }

  async refreshDevices(): Promise<BrowserDevice[]> {
    const [devices, mic, camera] = await Promise.all([listDevices().catch(() => []), permissionState('microphone'), permissionState('camera')]);
    this.set({ devices, permissions: { mic, camera } });
    return devices;
  }

  has(kind: 'audioinput' | 'videoinput' | 'audiooutput') {
    return this.s.devices.some((d) => d.kind === kind);
  }

  private wire(track: MediaStreamTrack, kind: 'audio' | 'video') {
    track.addEventListener('ended', () => {
      // Device unplugged / revoked by the OS: recover with the default device.
      const current = kind === 'audio' ? this.s.mic : this.s.camera;
      if (current !== track) return;
      this.set(kind === 'audio' ? { mic: null, notice: t('media.micDisconnected') } : { camera: null, notice: t('media.cameraDisconnected') });
      this.emitTrack(kind, null);
      if (kind === 'audio') void this.startMic(true);
      else void this.startCamera(true);
    });
  }

  async startMic(fallbackToDefault = false): Promise<MediaStreamTrack | null> {
    if (!mediaAvailable) {
      this.set({ micError: t('media.noHttps') });
      return null;
    }
    let track: MediaStreamTrack | null = null;
    try {
      track = await openMic(fallbackToDefault ? null : this.s.prefs.mic);
    } catch (err) {
      if (this.s.prefs.mic && !fallbackToDefault && ['OverconstrainedError', 'NotFoundError'].includes((err as DOMException).name)) {
        return this.startMic(true);
      }
      this.set({ micError: describeMediaError(err, 'microphone') });
      void this.refreshDevices();
      return null;
    }
    this.s.mic?.stop();
    track.enabled = !this.s.micMuted;
    this.wire(track, 'audio');
    this.set({ mic: track, micError: null });
    this.emitTrack('audio', track);
    void this.refreshDevices(); // labels become available after permission
    return track;
  }

  async startCamera(fallbackToDefault = false): Promise<MediaStreamTrack | null> {
    if (!mediaAvailable) return null;
    let track: MediaStreamTrack | null = null;
    // iOS cannot run two cameras at once: release the current one before opening the next.
    if (platform.isIOS && this.s.camera) this.s.camera.stop();
    try {
      track = await openCamera(fallbackToDefault ? null : this.s.prefs.camera, this.s.facing);
    } catch (err) {
      if (this.s.prefs.camera && !fallbackToDefault && ['OverconstrainedError', 'NotFoundError'].includes((err as DOMException).name)) {
        return this.startCamera(true);
      }
      this.set({ cameraError: describeMediaError(err, 'camera') });
      void this.refreshDevices();
      return null;
    }
    this.s.camera?.stop();
    this.wire(track, 'video');
    const facing = (track.getSettings().facingMode as 'user' | 'environment' | undefined) ?? this.s.facing;
    this.set({ camera: track, cameraError: null, facing });
    this.emitTrack('video', track);
    void this.refreshDevices();
    return track;
  }

  stopMic() {
    this.s.mic?.stop();
    this.set({ mic: null });
    this.emitTrack('audio', null);
  }

  stopCamera() {
    this.s.camera?.stop();
    this.set({ camera: null });
    this.emitTrack('video', null);
  }

  stopAll() {
    this.s.mic?.stop();
    this.s.camera?.stop();
    this.set({ mic: null, camera: null, micMuted: false });
  }

  setMicMuted(muted: boolean) {
    if (this.s.mic) this.s.mic.enabled = !muted;
    this.set({ micMuted: muted });
  }

  async selectMic(deviceId: string | null) {
    this.savePrefs({ mic: deviceId });
    if (this.s.mic) await this.startMic();
  }

  async selectCamera(deviceId: string | null) {
    this.savePrefs({ camera: deviceId });
    if (this.s.camera) await this.startCamera();
  }

  selectSpeaker(deviceId: string | null) {
    this.savePrefs({ speaker: deviceId });
  }

  setVolume(v: number) {
    this.savePrefs({ volume: Math.min(1, Math.max(0, v)) });
  }

  /** Whether "Switch camera" can do anything here. */
  canSwitchCamera(): boolean {
    if (platform.isIOS) return true; // front / back
    return this.s.devices.filter((d) => d.kind === 'videoinput').length > 1;
  }

  /**
   * iPhone/iPad: toggle front/back with facingMode. Everywhere else cycle through the real
   * devices — a Mac's cameras (built-in, USB, iPhone Continuity Camera) have no facing mode.
   */
  async switchCamera() {
    if (platform.isIOS) {
      this.set({ facing: this.s.facing === 'user' ? 'environment' : 'user' });
      this.savePrefs({ camera: null });
      if (this.s.camera) await this.startCamera();
      return;
    }
    const cams = this.s.devices.filter((d) => d.kind === 'videoinput');
    if (cams.length < 2) return;
    const currentId = this.s.camera?.getSettings().deviceId ?? this.s.prefs.camera;
    const i = cams.findIndex((c) => c.deviceId === currentId);
    await this.selectCamera(cams[(i + 1) % cams.length]!.deviceId);
  }

  clearNotice() {
    this.set({ notice: null });
  }

  private async onDeviceChange() {
    const devices = await this.refreshDevices();
    const { prefs } = this.s;
    const missing = (id: string | null, kind: string) => id && !devices.some((d) => d.kind === kind && d.deviceId === id);
    if (missing(prefs.speaker, 'audiooutput')) {
      this.savePrefs({ speaker: null });
      this.set({ notice: t('media.speakerDisconnected') });
    }
    if (missing(prefs.mic, 'audioinput')) {
      this.savePrefs({ mic: null });
      if (this.s.mic) void this.startMic(true);
    }
    if (missing(prefs.camera, 'videoinput')) {
      this.savePrefs({ camera: null });
      if (this.s.camera) void this.startCamera(true);
    }
  }
}

export function useLocalMedia(m: LocalMedia): LocalMediaSnapshot {
  return useSyncExternalStore(m.subscribe, m.getSnapshot);
}
