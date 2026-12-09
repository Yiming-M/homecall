import type { CallInfo, PathInfo } from '../../../shared/protocol.ts';
import { formatPercent, type MessageKey, t } from '../i18n/index.ts';

export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? `${h}:` : ''}${mm}:${String(sec).padStart(2, '0')}`;
}

export const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : formatPercent(v));

export function pathLabel(p: PathInfo | null): string {
  if (!p) return t('path.negotiating');
  const net = t(`path.${p.network}` as MessageKey);
  return `${net}${p.rttMs !== null ? ` · ${t('path.rtt', { ms: p.rttMs })}` : ''}`;
}

/** Localized label for a call-state pill. */
export const stateLabel = (s: UiCallState) => t(`state.${s}` as MessageKey);

export type UiCallState = 'Offline' | 'Available' | 'Calling' | 'Ringing' | 'Connecting' | 'Connected' | 'Reconnecting' | 'Ended' | 'Failed';

export function uiState(online: boolean, call: CallInfo | null, starting: boolean, pcState: RTCPeerConnectionState | null): UiCallState {
  if (!call) return starting ? 'Calling' : online ? 'Available' : 'Offline';
  switch (call.phase) {
    case 'ringing':
      return 'Ringing';
    case 'connecting':
      return pcState === 'connected' ? 'Connected' : 'Connecting';
    case 'connected':
      return pcState === 'connected' || pcState === null ? 'Connected' : 'Reconnecting';
    case 'reconnecting':
      return 'Reconnecting';
    case 'ended':
      return 'Ended';
    case 'failed':
      return 'Failed';
  }
}

const TRANSPORTS: Record<string, MessageKey | string> = {
  'built-in': 'transport.builtIn',
  usb: 'USB',
  hdmi: 'HDMI',
  displayport: 'DisplayPort',
  bluetooth: 'Bluetooth',
  airplay: 'AirPlay',
  virtual: 'transport.virtual',
  aggregate: 'transport.aggregate',
  thunderbolt: 'Thunderbolt',
};

/** Core Audio transport type as a label (brand names stay as-is). */
export function transportLabel(transport: string): string {
  const v = TRANSPORTS[transport];
  if (!v) return transport;
  return v.startsWith('transport.') ? t(v as MessageKey) : v;
}
