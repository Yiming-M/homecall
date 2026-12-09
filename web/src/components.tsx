import { AlertTriangle, X } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import { useT } from './i18n/index.ts';
import { applySink } from './lib/media.ts';

export function Toggle({ checked, onChange, disabled, label }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string }) {
  return (
    <label className="switch">
      <input type="checkbox" role="switch" aria-label={label} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span />
    </label>
  );
}

export function Row({ icon, color, title, detail, children }: { icon: ReactNode; color: string; title: ReactNode; detail?: ReactNode; children?: ReactNode }) {
  return (
    <div className="list-row">
      <div className="icon" style={{ background: color }}>
        {icon}
      </div>
      <div className="label">
        <div className="t">{title}</div>
        {detail ? <div className="d">{detail}</div> : null}
      </div>
      {children}
    </div>
  );
}

export function Sheet({ title, onClose, children, left }: { title: string; onClose: () => void; children: ReactNode; left?: ReactNode }) {
  const t = useT();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <>
      <div className="backdrop" onClick={onClose} />
      <div className="sheet" role="dialog" aria-modal="true" aria-label={title}>
        <div className="sheet-head">
          <div className="side">{left}</div>
          <h3>{title}</h3>
          <div className="side" style={{ textAlign: 'right' }}>
            <button className="btn-plain" onClick={onClose} style={{ fontWeight: 600 }}>
              {t('common.done')}
            </button>
          </div>
        </div>
        <div className="sheet-body">{children}</div>
      </div>
    </>
  );
}

export function Toast({ message, onClose }: { message: string; onClose: () => void }) {
  const t = useT();
  useEffect(() => {
    const t = setTimeout(onClose, 6000);
    return () => clearTimeout(t);
  }, [message, onClose]);
  return (
    <div className="toast bad" role="alert">
      <AlertTriangle size={18} style={{ flex: 'none', marginTop: 1 }} />
      <div style={{ flex: 1 }}>{message}</div>
      <button aria-label={t('common.dismiss')} onClick={onClose}>
        <X size={16} />
      </button>
    </div>
  );
}

export function VideoView({ stream, className, mirror, muted = true }: { stream: MediaStream | null; className?: string; mirror?: boolean; muted?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.srcObject !== stream) el.srcObject = stream;
    if (stream) void el.play().catch(() => {});
  }, [stream]);
  return <video ref={ref} className={`${className ?? ''}${mirror ? ' mirror' : ''}`} autoPlay playsInline muted={muted} />;
}

/**
 * Plays remote call audio. Applies the chosen output device with setSinkId() where the browser
 * supports it, and the playback volume where the platform allows (not on iOS).
 */
export function AudioSink({
  stream,
  sinkId,
  volume,
  elRef,
  onSinkResult,
}: {
  stream: MediaStream | null;
  sinkId: string | null;
  volume: number;
  elRef?: React.RefObject<HTMLAudioElement | null>;
  onSinkResult?: (ok: boolean, err?: string) => void;
}) {
  const local = useRef<HTMLAudioElement>(null);
  const ref = elRef ?? local;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (stream && el.srcObject !== stream) el.srcObject = stream;
    if (stream) void el.play().catch(() => {});
  }, [stream, ref]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    applySink(el, sinkId ?? '')
      .then((ok) => onSinkResult?.(ok))
      .catch((e) => onSinkResult?.(false, (e as Error).message));
  }, [sinkId, ref, onSinkResult]);
  useEffect(() => {
    if (ref.current) ref.current.volume = volume;
  }, [volume, ref]);
  return <audio ref={ref} autoPlay playsInline />;
}

/** Shown when the server refused this page's protocol version (close code 4426): a reload loads the current page. */
export function UpgradeScreen() {
  const t = useT();
  return (
    <div className="page" style={{ justifyContent: 'center', textAlign: 'center' }}>
      <h1 className="title">{t('upgrade.title')}</h1>
      <p className="muted">{t('upgrade.detail')}</p>
      <button className="btn-tinted" onClick={() => location.reload()}>
        {t('upgrade.reload')}
      </button>
    </div>
  );
}

export function Spinner({ size = 18 }: { size?: number }) {
  return (
    <svg className="spin" width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

/** Keeps the screen awake during a call where supported (iOS 16.4+, Chrome, Safari 16.4+). */
export function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let cancelled = false;
    const request = () =>
      navigator.wakeLock
        .request('screen')
        .then((l) => (cancelled ? void l.release() : (lock = l)))
        .catch(() => {});
    void request();
    const onVisible = () => document.visibilityState === 'visible' && void request();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      void lock?.release();
    };
  }, [active]);
}
