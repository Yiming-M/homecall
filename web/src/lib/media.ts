import type { BrowserDevice, MediaKind, PermissionValue } from '../../../shared/protocol.ts';
import { t } from '../i18n/index.ts';

export const mediaAvailable = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);

export const sinkSupported = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;

const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
export const platform = {
  isIOS: /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1),
  isSafari: /Safari/.test(ua) && !/Chrome|CriOS|Chromium|Edg|FxiOS/.test(ua),
  browser: /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser',
};

/** iOS ignores HTMLMediaElement.volume (always 1) — detect instead of pretending. */
export const volumeControllable = (() => {
  if (typeof Audio === 'undefined') return false;
  const a = new Audio();
  a.volume = 0.5;
  return Math.abs(a.volume - 0.5) < 0.01;
})();

export function suggestedDeviceName(): string {
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (platform.isIOS && /Macintosh/.test(ua))) return 'iPad';
  if (/Macintosh/.test(ua)) return 'Mac';
  return t('device.browser');
}

export async function listDevices(): Promise<BrowserDevice[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const all = await navigator.mediaDevices.enumerateDevices();
  const seen = new Set<string>();
  const out: BrowserDevice[] = [];
  for (const d of all) {
    if (!d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') continue;
    const key = `${d.kind}:${d.deviceId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ deviceId: d.deviceId, kind: d.kind as MediaKind, label: d.label });
  }
  return out;
}

export async function openMic(deviceId?: string | null): Promise<MediaStreamTrack> {
  const s = await navigator.mediaDevices.getUserMedia({
    audio: { deviceId: deviceId ? { exact: deviceId } : undefined, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  return s.getAudioTracks()[0]!;
}

export async function openCamera(deviceId?: string | null, facing: 'user' | 'environment' = 'user'): Promise<MediaStreamTrack> {
  const s = await navigator.mediaDevices.getUserMedia({
    video: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      facingMode: deviceId ? undefined : facing,
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 },
    },
  });
  return s.getVideoTracks()[0]!;
}

export function describeMediaError(err: unknown, what: 'microphone' | 'camera'): string {
  const name = (err as DOMException)?.name;
  const k = what === 'microphone' ? 'mic' : 'camera';
  switch (name) {
    case 'NotAllowedError':
      return platform.isIOS ? t(`media.${k}.blockedIos`) : t(`media.${k}.blocked`);
    case 'NotFoundError':
    case 'OverconstrainedError':
      return t(`media.${k}.notFound`);
    case 'NotReadableError':
    case 'AbortError':
      return t(`media.${k}.busy`);
    case 'SecurityError':
      return t(`media.${k}.insecure`);
    default:
      return t(`media.${k}.failed`, { error: (err as Error)?.message || name || '?' });
  }
}

export async function permissionState(name: 'microphone' | 'camera'): Promise<PermissionValue> {
  // In HomeCall Host's receiver window the app answers the page's requests itself and passes macOS's permission for the
  // app, the page's real state. WebKit's own query there says "prompt" until a capture succeeds while the window is visible.
  const host = (globalThis as { homecallHost?: { permissions?: Partial<Record<string, PermissionValue>> } }).homecallHost?.permissions?.[name];
  if (host) return host;
  try {
    const r = await navigator.permissions.query({ name: name as PermissionName });
    return r.state as PermissionValue;
  } catch {
    return 'unknown';
  }
}

/** Normalises browser/OS device names: drops "Default - ", USB "(046d:0825)" suffixes, case. */
export function normaliseLabel(s: string): string {
  return s
    .replace(/^(default|communications)\s*-\s*/i, '')
    .replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*/gi, ' ')
    .replace(/\s*\((built-in|usb|bluetooth|virtual|hdmi|displayport)\)\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Maps a native (Core Audio / AVFoundation) device name to the browser's device of that kind. */
export function matchDevice(devices: BrowserDevice[], kind: MediaKind, name: string | null): BrowserDevice | null {
  if (!name) return null;
  const n = normaliseLabel(name);
  const pool = devices.filter((d) => d.kind === kind && d.label);
  return (
    pool.find((d) => normaliseLabel(d.label) === n) ??
    pool.find((d) => normaliseLabel(d.label).includes(n) || n.includes(normaliseLabel(d.label))) ??
    null
  );
}

/** macOS exposes an iPhone/iPad used as Continuity Camera as e.g. "Alex’s iPhone Camera". */
export function isContinuityCamera(label: string): boolean {
  return !platform.isIOS && /\b(iPhone|iPad)\b/i.test(label);
}

export async function applySink(el: HTMLMediaElement, deviceId: string): Promise<boolean> {
  if (!sinkSupported) return false;
  await (el as HTMLMediaElement & { setSinkId(id: string): Promise<void> }).setSinkId(deviceId);
  return true;
}
