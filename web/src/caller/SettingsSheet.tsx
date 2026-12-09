import { BatteryMedium, Bell, BellOff, Camera, Coffee, Headphones, Languages, LogOut, Mic, Monitor, Plug, Radio, RefreshCw, Server, Speaker, Tag, Volume2, VolumeX, Wifi } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { HomeState, I18nParams, NativeAudioDevice, PowerState, Settings } from '../../../shared/protocol.ts';
import { Row, Sheet, Spinner, Toggle } from '../components.tsx';
import { homeName, type MessageKey, t as tNow, useT } from '../i18n/index.ts';
import { serverText } from '../i18n/server.ts';
import { LanguageSelect } from '../LanguagePicker.tsx';
import { api } from '../lib/api.ts';
import { pct, transportLabel } from '../lib/format.ts';
import type { LocalMedia } from '../lib/localMedia.ts';
import { useLocalMedia } from '../lib/localMedia.ts';
import { isContinuityCamera, platform, sinkSupported, volumeControllable } from '../lib/media.ts';

type Note = { kind: 'ok' | 'bad' | 'warn'; text: string } | null;

/** Text of a receiver.select / audio-default result coming back from the receiver page on the host Mac. */
const receiverText = (r: { key?: string; params?: I18nParams; message?: string }, fallback: string) => serverText(r.key, r.params, r.message ?? fallback);

function NoteLine({ note }: { note: Note }) {
  return note ? <div className={`list-note ${note.kind}`}>{note.text}</div> : null;
}

/** Debounced numeric slider that only commits to the server while/after dragging. */
function LiveSlider({ value, disabled, onCommit, label }: { value: number | null; disabled?: boolean; onCommit: (v: number) => void; label: string }) {
  const [local, setLocal] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shown = local ?? value ?? 0;
  return (
    <div className="slider-row">
      <input
        type="range"
        aria-label={label}
        min={0}
        max={100}
        step={1}
        disabled={disabled}
        value={Math.round(shown * 100)}
        onChange={(e) => {
          const v = Number(e.target.value) / 100;
          setLocal(v);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => onCommit(v), 150);
        }}
        onPointerUp={() => setTimeout(() => setLocal(null), 600)}
        onBlur={() => setLocal(null)}
      />
      <span className="value">{value === null && local === null ? '—' : pct(shown)}</span>
    </div>
  );
}

export function SettingsSheet({
  home,
  media,
  token,
  onClose,
  onSignOut,
  inCall,
}: {
  home: HomeState | null;
  media: LocalMedia;
  token: string;
  onClose: () => void;
  onSignOut: () => void;
  inCall: boolean;
}) {
  const t = useT();
  const [tab, setTab] = useState<'mine' | 'home'>('mine');
  return (
    <Sheet title={t('settings.title')} onClose={onClose}>
      <div className="segmented" role="tablist">
        <button role="tab" aria-pressed={tab === 'mine'} onClick={() => setTab('mine')}>
          {t('settings.myDevice')}
        </button>
        <button role="tab" aria-pressed={tab === 'home'} onClick={() => setTab('home')}>
          {homeName()}
        </button>
      </div>
      {tab === 'mine' ? <MyDevice media={media} inCall={inCall} /> : <HostMac home={home} token={token} />}
      {tab === 'mine' ? <PairAnother token={token} /> : null}
      {tab === 'mine' ? (
        <div className="list">
          <button className="list-row" style={{ width: '100%', color: 'var(--red)' }} onClick={onSignOut}>
            <div className="icon" style={{ background: 'var(--red)' }}>
              <LogOut size={16} />
            </div>
            <div className="label t" style={{ textAlign: 'left' }}>
              {t('settings.unpair')}
            </div>
          </button>
        </div>
      ) : null}
    </Sheet>
  );
}

function PairAnother({ token }: { token: string }) {
  const t = useT();
  const [code, setCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!code) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [code]);
  const live = code && code.expiresAt > now;
  return (
    <div className="card stack">
      <b>{t('settings.pairAnother')}</b>
      <span className="muted small">{t('settings.pairAnotherHint', { host: location.host })}</span>
      {live ? (
        <div className="code-input" style={{ fontWeight: 700 }} aria-live="polite">
          {code.code}
          <div className="muted small" style={{ letterSpacing: 0 }}>
            {t('settings.expiresInMin', { minutes: Math.max(0, Math.ceil((code.expiresAt - now) / 60000)) })}
          </div>
        </div>
      ) : (
        <button
          className="btn-tinted"
          onClick={() =>
            api<{ code: string; expiresAt: number }>('/api/pairing-codes', { token, body: {} })
              .then((c) => (setCode(c), setNow(Date.now()), setError(null)))
              .catch((e) => setError((e as Error).message))
          }
        >
          {t('settings.showCode')}
        </button>
      )}
      {error ? <div className="list-note bad" style={{ padding: 0 }}>{error}</div> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------- My Device

function MyDevice({ media, inCall }: { media: LocalMedia; inCall: boolean }) {
  const t = useT();
  const m = useLocalMedia(media);
  const [asking, setAsking] = useState(false);
  const cams = m.devices.filter((d) => d.kind === 'videoinput');
  const mics = m.devices.filter((d) => d.kind === 'audioinput');
  const outs = m.devices.filter((d) => d.kind === 'audiooutput');
  const needsLabels = m.devices.some((d) => !d.label) || m.devices.length === 0;
  const name = (label: string, i: number, kind: MessageKey) => label || t('settings.unnamedDevice', { kind: t(kind), n: i + 1 });

  const askPermission = async () => {
    setAsking(true);
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true, video: true }).catch(() => navigator.mediaDevices.getUserMedia({ audio: true }));
      if (!inCall) s.getTracks().forEach((tr) => tr.stop());
    } catch {
      /* surfaced through permission state */
    }
    await media.refreshDevices();
    setAsking(false);
  };

  return (
    <>
      {needsLabels ? (
        <div className="card stack">
          <div>
            <b>{t('settings.seeNames')}</b>
            <div className="muted small">{t('settings.seeNamesHint')}</div>
          </div>
          <button className="btn-tinted" onClick={askPermission} disabled={asking}>
            {asking ? <Spinner /> : <Mic size={16} />} {t('settings.allowMedia')}
          </button>
          {m.permissions.mic === 'denied' ? <div className="list-note bad" style={{ padding: 0 }}>{t('settings.micBlockedSite')}</div> : null}
        </div>
      ) : null}
      <div className="section-label">{t('settings.media')}</div>
      <div className="list">
        <Row
          icon={<Camera size={16} />}
          color="var(--green)"
          title={t('settings.camera')}
          detail={!platform.isIOS && !cams.some((d) => isContinuityCamera(d.label)) ? t('settings.continuityHint') : undefined}
        >
          <select aria-label={t('settings.camera')} value={m.prefs.camera ?? ''} disabled={!cams.length} onChange={(e) => void media.selectCamera(e.target.value || null)}>
            {cams.length ? <option value="">{t('common.systemDefault')}</option> : <option value="">{t('settings.noCamera')}</option>}
            {cams.map((d, i) => (
              <option key={d.deviceId} value={d.deviceId}>
                {name(d.label, i, 'settings.camera')}
                {isContinuityCamera(d.label) ? ` · ${t('settings.continuity')}` : ''}
              </option>
            ))}
          </select>
        </Row>
        <Row icon={<Mic size={16} />} color="var(--orange)" title={t('settings.microphone')}>
          <select aria-label={t('settings.microphone')} value={m.prefs.mic ?? ''} disabled={!mics.length} onChange={(e) => void media.selectMic(e.target.value || null)}>
            {mics.length ? <option value="">{t('common.systemDefault')}</option> : <option value="">{t('settings.noMic')}</option>}
            {mics.map((d, i) => (
              <option key={d.deviceId} value={d.deviceId}>
                {name(d.label, i, 'settings.microphone')}
              </option>
            ))}
          </select>
        </Row>
        <Row
          icon={<Speaker size={16} />}
          color="var(--blue)"
          title={t('settings.speaker')}
          detail={sinkSupported ? undefined : platform.isIOS ? t('settings.speakerIos') : t('settings.speakerNoSink')}
        >
          {sinkSupported ? (
            <select aria-label={t('settings.speaker')} value={m.prefs.speaker ?? ''} onChange={(e) => media.selectSpeaker(e.target.value || null)}>
              <option value="">{t('common.systemDefault')}</option>
              {outs.map((d, i) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {name(d.label, i, 'settings.speaker')}
                </option>
              ))}
            </select>
          ) : (
            <span className="muted small">{t('settings.system')}</span>
          )}
        </Row>
        <Row icon={<Volume2 size={16} />} color="var(--indigo)" title={t('settings.volume')} detail={volumeControllable ? undefined : t('settings.volumeIos')}>
          {volumeControllable ? null : <span className="muted small">{t('settings.hardwareButtons')}</span>}
        </Row>
        {volumeControllable ? (
          <div className="list-row" style={{ paddingTop: 0 }}>
            <LiveSlider label={t('settings.volume')} value={m.prefs.volume} onCommit={(v) => media.setVolume(v)} />
          </div>
        ) : null}
        <Row icon={<Languages size={16} />} color="var(--gray, #8e8e93)" title={t('lang.label')}>
          <LanguageSelect />
        </Row>
      </div>
      {m.micError ? <div className="list-note bad">{m.micError}</div> : null}
      {m.cameraError ? <div className="list-note bad">{m.cameraError}</div> : null}
    </>
  );
}

// ---------------------------------------------------------------------------- Host Mac

/** How well keep-awake works right now, from the switch and the host's power state. */
function awakeNote(s: Settings, p: PowerState): Note {
  if (!s.keepAwake) return { kind: 'warn', text: tNow('hm.awakeOff') };
  if (p.assertion === 'failed') return { kind: 'bad', text: tNow('hm.awakeFailed', { error: p.error ?? '' }) };
  if (p.assertion !== 'held') return null; // just switched on; the helper has not confirmed yet
  if (p.source === 'battery') return { kind: 'warn', text: tNow('hm.awakeBattery') };
  if (p.lidClosed) return { kind: 'ok', text: tNow('hm.awakeClamshell') };
  if (p.lidSleeps) return { kind: 'warn', text: tNow('hm.awakeLid') };
  return { kind: 'ok', text: tNow('hm.awakeOk') };
}

function powerText(p: PowerState): string {
  const source =
    p.source === 'ac'
      ? tNow('hm.powerAc')
      : p.source === 'battery'
        ? tNow('hm.powerBattery', { percent: pct(p.batteryPercent === null ? null : p.batteryPercent / 100) })
        : p.source === 'ups'
          ? tNow('hm.powerUps')
          : tNow('hm.powerUnknown');
  return p.lidClosed === null ? source : `${source} · ${tNow(p.lidClosed ? 'hm.lidClosed' : 'hm.lidOpen')}`;
}

function HostMac({ home, token }: { home: HomeState | null; token: string }) {
  const t = useT();
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, Note>>({});
  const note = (k: string, n: Note) => setNotes((s) => ({ ...s, [k]: n }));
  /** The name being typed; null = showing the saved one. */
  const [nameDraft, setNameDraft] = useState<string | null>(null);

  const call = useCallback(
    async <T,>(key: string, path: string, body?: unknown, method?: string): Promise<T | null> => {
      setBusy(key);
      try {
        return await api<T>(path, { body, token, method });
      } catch (e) {
        note(key, { kind: 'bad', text: (e as Error).message });
        return null;
      } finally {
        setBusy(null);
      }
    },
    [token],
  );

  useEffect(() => {
    void api('/api/home/refresh', { token, body: {} }).catch(() => {});
  }, [token]);

  if (!home) return <div className="card muted">{t('hm.offline')}</div>;
  const snap = home.native;
  const devices = snap?.audio.devices ?? [];
  const outputs = devices.filter((d) => d.outputChannels > 0 && d.canBeDefaultOutput);
  const inputs = devices.filter((d) => d.inputChannels > 0 && d.canBeDefaultInput);
  const out = devices.find((d) => d.uid === snap?.audio.defaultOutput) ?? null;
  const cams = snap?.cameras ?? [];
  const r = home.receiver;
  const receiverReady = r.connected && r.activated && r.audioUnlocked;
  const s = home.settings;
  const ringOverride = home.ring.state === 'ringing' ? home.ring.override : null;

  const setDefault = async (scope: 'output' | 'input', uid: string) => {
    type Res = { native: { ok: boolean; actual: string }; receiver: { ok: boolean; message?: string; key?: string; params?: I18nParams; selected?: { audiooutput: string | null; audioinput: string | null } } | null };
    const res = await call<Res>(scope, '/api/home/audio/default', { scope, uid });
    if (!res) return;
    const nm = devices.find((d) => d.uid === res.native.actual)?.name ?? res.native.actual;
    const parts = [tNow(scope === 'output' ? 'hm.outputNow' : 'hm.inputNow', { name: nm })];
    if (res.receiver) {
      const sel = (scope === 'output' ? res.receiver.selected?.audiooutput : res.receiver.selected?.audioinput) ?? tNow('hm.systemDefault');
      parts.push(
        res.receiver.ok
          ? tNow(scope === 'output' ? 'hm.receiverOutput' : 'hm.receiverInput', { name: sel })
          : tNow('hm.receiverPage', { message: receiverText(res.receiver, tNow('hm.notUpdated')) }),
      );
    }
    note(scope, { kind: res.native.ok && (!res.receiver || res.receiver.ok) ? 'ok' : 'warn', text: parts.join(' ') });
  };

  const setVolume = async (d: NativeAudioDevice, value: number) => {
    const res = await call<{ ok: boolean; actual: number }>('volume', '/api/home/audio/volume', { uid: d.uid, value });
    if (res) note('volume', res.ok ? null : { kind: 'warn', text: tNow('hm.deviceReported', { value: pct(res.actual) }) });
  };

  const setMute = async (d: NativeAudioDevice, muted: boolean) => {
    const res = await call<{ ok: boolean; actual: boolean }>('mute', '/api/home/audio/mute', { uid: d.uid, muted });
    if (res && !res.ok) note('mute', { kind: 'warn', text: tNow('hm.muteUnchanged') });
  };

  const patch = (p: Partial<HomeState['settings']>) => call('settings', '/api/settings', p, 'PATCH');

  const testRing = async () => {
    const res = await call<{ state: string; device?: { name: string | null }; error?: string }>('ring', '/api/home/ring-test', { seconds: 4 });
    if (res)
      note(
        'ring',
        res.state === 'ringing'
          ? { kind: 'ok', text: res.device?.name ? tNow('hm.ringingOn', { name: res.device.name }) : tNow('hm.ringingOnOutput') }
          : { kind: 'bad', text: res.error ?? tNow('hm.ringFailed') },
      );
  };

  const selectCamera = async (name: string | null) => {
    const res = await call<{ ok: boolean; message?: string; key?: string; params?: I18nParams; selected?: { videoinput: string | null } }>('camera', '/api/home/receiver/select', {
      kind: 'videoinput',
      label: name,
    });
    if (res)
      note(
        'camera',
        res.ok
          ? { kind: 'ok', text: res.selected?.videoinput ? tNow('hm.cameraSet', { name: res.selected.videoinput }) : tNow('hm.cameraSetDefault') }
          : { kind: 'bad', text: receiverText(res, tNow('hm.cameraUnavailable')) },
      );
  };

  const turnState = { running: 'turn.running', disabled: 'turn.disabled', 'not-installed': 'turn.notInstalled', starting: 'turn.starting', error: 'turn.error' } as const;
  const awake = awakeNote(s, home.power);
  const nameChanged = nameDraft !== null && nameDraft.trim() !== s.hostName;
  const saveName = async () => {
    if ((await call('name', '/api/settings', { hostName: (nameDraft ?? '').trim() }, 'PATCH')) !== null) setNameDraft(null);
  };

  return (
    <>
      <div className="section-label">{t('hm.status')}</div>
      <div className="list">
        <Row
          icon={<Server size={16} />}
          color="var(--green)"
          title={t('hm.endpoint')}
          detail={t(home.ringer.available ? 'hm.canRing' : 'hm.cannotRing', { host: home.backend.hostname })}
        >
          <span className={`dot ${home.ringer.available ? 'green' : 'red'}`} />
        </Row>
        <Row
          icon={<Monitor size={16} />}
          color={receiverReady ? 'var(--green)' : 'var(--orange)'}
          title={t('hm.receiver')}
          detail={
            receiverReady
              ? t(r.sinkSupported ? 'hm.receiverActiveSink' : 'hm.receiverActive', { browser: r.browser?.replace(/ on macOS$/, '') ?? t('device.browser') })
              : r.connected
                ? t('hm.receiverNotActivated')
                : t(s.autoOpenReceiver ? 'hm.receiverClosed' : 'hm.receiverClosedNoAutoOpen')
          }
        >
          <span className={`dot ${receiverReady ? 'green' : r.connected ? 'orange' : 'red'}`} />
        </Row>
        <Row
          icon={<Wifi size={16} />}
          color="var(--blue)"
          title={t('hm.turn')}
          detail={home.turn.state === 'running' ? t('hm.turnRunning', { host: home.turn.host ?? '' }) : (home.turn.error ?? t(turnState[home.turn.state]))}
        >
          <span className={`dot ${home.turn.state === 'running' ? 'green' : 'orange'}`} />
        </Row>
      </div>

      <div className="section-label">{t('hm.nameSleep')}</div>
      <div className="list">
        <Row icon={<Tag size={16} />} color="var(--blue)" title={t('hm.name')} detail={t('hm.nameHint', { default: t('home.generic') })} />
        <form
          className="list-row name-row"
          style={{ paddingTop: 0 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (nameChanged) void saveName();
          }}
        >
          <input
            className="text-field"
            aria-label={t('hm.name')}
            value={nameDraft ?? s.hostName}
            placeholder={t('home.generic')}
            maxLength={40}
            onChange={(e) => setNameDraft(e.target.value)}
          />
          {nameChanged ? (
            <button className="btn-tinted" type="submit" disabled={busy === 'name'}>
              {busy === 'name' ? <Spinner /> : null} {t('hm.nameSave')}
            </button>
          ) : null}
        </form>
        <Row icon={<Coffee size={16} />} color="var(--indigo)" title={t('hm.keepAwake')} detail={t('hm.keepAwakeDetail')}>
          <Toggle label={t('hm.keepAwake')} checked={s.keepAwake} onChange={(v) => void call('awake', '/api/settings', { keepAwake: v }, 'PATCH')} />
        </Row>
        <Row icon={home.power.source === 'battery' ? <BatteryMedium size={16} /> : <Plug size={16} />} color="var(--green)" title={t('hm.power')} detail={powerText(home.power)}>
          {awake ? <span className={`dot ${awake.kind === 'ok' ? 'green' : awake.kind === 'warn' ? 'orange' : 'red'}`} /> : <Spinner />}
        </Row>
      </div>
      <NoteLine note={awake} />
      <NoteLine note={notes.name ?? notes.awake ?? null} />

      <div className="section-label row" style={{ marginRight: 8 }}>
        <span className="spacer">{t('hm.audioOutput')}</span>
      </div>
      <div className="list">
        <Row
          icon={<Speaker size={16} />}
          color="var(--blue)"
          title={t('hm.speaker')}
          detail={out ? (out.running ? t('hm.playing', { transport: transportLabel(out.transport) }) : transportLabel(out.transport)) : t('hm.noOutput')}
        >
          {busy === 'output' ? <Spinner /> : null}
          <select aria-label={t('hm.speakerAria')} value={out?.uid ?? ''} disabled={!outputs.length} onChange={(e) => void setDefault('output', e.target.value)}>
            {outputs.map((d) => (
              <option key={d.uid} value={d.uid}>
                {d.name}
              </option>
            ))}
          </select>
        </Row>
        {out?.outputVolume?.settable ? (
          <div className="list-row" style={{ paddingTop: 2 }}>
            <button
              className="icon-btn"
              aria-label={out.outputMute?.value ? t('hm.unmuteAria') : t('hm.muteAria')}
              disabled={!out.outputMute?.settable}
              onClick={() => void setMute(out, !out.outputMute?.value)}
              style={out.outputMute?.value ? { background: 'var(--red)', color: '#fff' } : undefined}
            >
              {out.outputMute?.value ? <VolumeX size={18} /> : <Volume2 size={18} />}
            </button>
            <LiveSlider label={t('hm.volumeAria')} value={out.outputVolume.value} onCommit={(v) => void setVolume(out, v)} />
          </div>
        ) : out ? (
          <div className="list-note warn" style={{ paddingBottom: 12 }}>
            {t(out.transport === 'hdmi' || out.transport === 'displayport' ? 'hm.noSwVolumeDisplay' : 'hm.noSwVolume', { name: out.name })}
          </div>
        ) : null}
      </div>
      {out?.outputMute?.value ? <div className="list-note warn">{t(s.ensureAudible ? 'hm.mutedWillUnmute' : 'hm.muted')}</div> : null}
      {ringOverride ? (
        <div className="list-note">
          {t(ringOverride.original.muted ? 'hm.overrideUnmuted' : 'hm.override', {
            name: ringOverride.deviceName ?? '',
            volume: pct(ringOverride.current.volume),
            original: pct(ringOverride.original.volume),
          })}
        </div>
      ) : null}
      <NoteLine note={notes.output ?? notes.volume ?? notes.mute ?? null} />

      <div className="section-label">{t('hm.micCamera')}</div>
      <div className="list">
        <Row icon={<Mic size={16} />} color="var(--orange)" title={t('hm.microphone')} detail={inputs.length ? undefined : t('hm.micNone')}>
          {busy === 'input' ? <Spinner /> : null}
          <select aria-label={t('hm.micAria')} value={snap?.audio.defaultInput ?? ''} disabled={!inputs.length} onChange={(e) => void setDefault('input', e.target.value)}>
            {!inputs.length ? <option value="">{t('hm.noneConnected')}</option> : null}
            {inputs.map((d) => (
              <option key={d.uid} value={d.uid}>
                {d.name}
              </option>
            ))}
          </select>
        </Row>
        <Row icon={<Camera size={16} />} color="var(--green)" title={t('hm.camera')} detail={cams.length ? undefined : t('hm.noneConnected')}>
          {busy === 'camera' ? <Spinner /> : null}
          <select
            aria-label={t('hm.cameraAria')}
            value={cams.find((c) => r.selected.videoinput && r.selected.videoinput.toLowerCase().includes(c.name.toLowerCase()))?.name ?? ''}
            disabled={!cams.length || !r.connected}
            onChange={(e) => void selectCamera(e.target.value || null)}
          >
            <option value="">{cams.length ? t('hm.defaultCamera') : t('hm.unavailable')}</option>
            {cams.map((c) => (
              <option key={c.uid} value={c.name}>
                {c.name}
                {c.continuity ? ` · ${t('settings.continuity')}` : ''}
              </option>
            ))}
          </select>
        </Row>
      </div>
      <div className="list-note">
        {inputs.length ? t('hm.micNoteYes') : t('hm.micNoteNo')} {cams.length ? t('hm.cameraNoteYes') : t('hm.cameraNoteNo')}
      </div>
      <NoteLine note={notes.input ?? notes.camera ?? null} />

      <div className="section-label">{t('hm.ringing')}</div>
      <div className="list">
        <Row icon={<Bell size={16} />} color="var(--red)" title={t('hm.ringVolume')} />
        <div className="list-row" style={{ paddingTop: 0 }}>
          <LiveSlider label={t('hm.ringVolume')} value={s.ringVolume} onCommit={(v) => void patch({ ringVolume: v })} />
        </div>
        <Row icon={<Volume2 size={16} />} color="var(--indigo)" title={t('hm.ensureAudible')} detail={t('hm.ensureAudibleDetail')}>
          <Toggle label={t('hm.ensureAudible')} checked={s.ensureAudible} onChange={(v) => void patch({ ensureAudible: v })} />
        </Row>
        <Row icon={<Headphones size={16} />} color="var(--blue)" title={t('hm.ringOn')}>
          <select aria-label={t('hm.ringOutputAria')} value={s.ringDevice} onChange={(e) => void patch({ ringDevice: e.target.value })}>
            <option value="system">{t('hm.sameAsSpeaker')}</option>
            {devices
              .filter((d) => d.outputChannels > 0)
              .map((d) => (
                <option key={d.uid} value={d.uid}>
                  {d.name}
                </option>
              ))}
          </select>
        </Row>
        <Row icon={<BellOff size={16} />} color="var(--indigo)" title={t('hm.dnd')} detail={t('hm.dndDetail')}>
          <Toggle label={t('hm.dnd')} checked={s.dnd} onChange={(v) => void patch({ dnd: v })} />
        </Row>
        <Row icon={<Radio size={16} />} color="var(--green)" title={t('hm.autoOpen')}>
          <Toggle label={t('hm.autoOpen')} checked={s.autoOpenReceiver} onChange={(v) => void patch({ autoOpenReceiver: v })} />
        </Row>
        <div className="list-row">
          <button className="btn-tinted" onClick={() => void testRing()} disabled={busy === 'ring' || home.ring.state === 'ringing'}>
            {busy === 'ring' ? <Spinner /> : <Bell size={16} />} {t('hm.testRing')}
          </button>
          {home.ring.state === 'ringing' ? (
            <button className="btn-tinted danger" onClick={() => void call('ring', '/api/home/ring-stop', {})}>
              {t('common.stop')}
            </button>
          ) : null}
        </div>
      </div>
      <NoteLine note={notes.ring ?? notes.settings ?? null} />

      <div className="row" style={{ justifyContent: 'center' }}>
        <button className="btn-plain small" onClick={() => void call('refresh', '/api/home/refresh', {})}>
          <RefreshCw size={14} /> {t('hm.refresh')}
        </button>
      </div>
    </>
  );
}
