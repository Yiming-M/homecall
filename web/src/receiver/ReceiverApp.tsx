import { Bell, BellOff, Camera, CameraOff, House, KeyRound, Languages, Megaphone, Mic, MicOff, Phone, PhoneOff, Power, Speaker, Video, Volume2, VolumeX } from 'lucide-react';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { BrowserDevice, CallInfo, MediaKind, ReceiverStatus } from '../../../shared/protocol.ts';
import { DeviceList, PeerIcon } from '../caller/CallerApp.tsx';
import { AudioSink, Row, Spinner, Toast, Toggle, UpgradeScreen, useWakeLock, VideoView } from '../components.tsx';
import { api, tokens } from '../lib/api.ts';
import { HomeCallClient, useClient } from '../lib/client.ts';
import { homeName, t as tNow, useT } from '../i18n/index.ts';
import { endText, partyName } from '../i18n/server.ts';
import { LanguageSelect } from '../LanguagePicker.tsx';
import { duration, pathLabel, pct, transportLabel } from '../lib/format.ts';
import { LocalMedia, useLocalMedia } from '../lib/localMedia.ts';
import { applySink, matchDevice, platform, sinkSupported } from '../lib/media.ts';
import { Phone as PhoneCtl, usePhone } from '../lib/phone.ts';
import { probeAutoplay, unlockAudio } from '../lib/sounds.ts';
import { PairScreen } from '../PairScreen.tsx';

export function ReceiverApp() {
  const hashCode = useMemo(() => new URLSearchParams(location.hash.slice(1)).get('pair'), []);
  const [token, setToken] = useState(() => tokens.get('home'));
  useEffect(() => {
    if (location.hash) history.replaceState(null, '', location.pathname);
  }, []);
  if (!token) return <PairScreen role="home" autoCode={hashCode} onPaired={setToken} />;
  return (
    <Receiver
      key={token}
      token={token}
      onUnpaired={() => {
        tokens.clear('home');
        setToken(null);
      }}
    />
  );
}

function Receiver({ token, onUnpaired }: { token: string; onUnpaired: () => void }) {
  const client = useMemo(() => new HomeCallClient(token), [token]);
  const media = useMemo(() => new LocalMedia('homecall.media.home'), []);
  const phone = useMemo(() => new PhoneCtl({ client, media, token, role: 'home' }), [client, media, token]);
  const t = useT();
  const snap = useClient(client);
  const m = useLocalMedia(media);
  const p = usePhone(phone);
  const [unlockedHere, setAudioUnlocked] = useState(false);
  const audioUnlocked = unlockedHere || p.audioReady;
  const [activating, setActivating] = useState(false);
  const [replaced, setReplaced] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [sinkError, setSinkError] = useState<string | null>(null);
  const [pairCode, setPairCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const [now, setNow] = useState(Date.now());
  const audioEl = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    phone.start(); // before client.start(): sets resumeCallId for the hello
    client.start();
    (window as unknown as { __homecall: unknown }).__homecall = { role: 'home', session: () => phone.session, media, client, phone };
    void probeAutoplay().then((ok) => ok && setAudioUnlocked(true));
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      phone.stop();
      client.stop();
      clearInterval(t);
    };
  }, [client, media, phone]);

  useEffect(() => {
    phone.audioEl = audioEl.current;
  });

  useEffect(() => {
    if (snap.conn === 'unauthorized') onUnpaired();
  }, [snap.conn, onUnpaired]);

  const activated = audioUnlocked;

  // ---- report receiver status to the backend ------------------------------------------
  const labelOf = useCallback((kind: MediaKind, id: string | null) => (id ? (m.devices.find((d) => d.kind === kind && d.deviceId === id)?.label ?? null) : null), [m.devices]);
  const status = useMemo<Omit<ReceiverStatus, 'connected' | 'updatedAt'>>(
    () => ({
      activated,
      audioUnlocked,
      browser: `${platform.browser} on macOS`,
      micPermission: m.permissions.mic,
      cameraPermission: m.permissions.camera,
      devices: m.devices.map((d: BrowserDevice) => ({ deviceId: d.deviceId.slice(0, 200), kind: d.kind, label: d.label.slice(0, 300) })),
      sinkSupported,
      selected: {
        audioinput: (m.mic?.label || labelOf('audioinput', m.prefs.mic)) ?? null,
        videoinput: (m.camera?.label || labelOf('videoinput', m.prefs.camera)) ?? null,
        audiooutput: labelOf('audiooutput', m.prefs.speaker),
      },
      capturing: { mic: Boolean(m.mic), camera: Boolean(m.camera) },
      error: sinkError ?? m.micError ?? m.cameraError ?? null,
    }),
    [activated, audioUnlocked, m, labelOf, sinkError],
  );
  useEffect(() => {
    if (snap.conn === 'online') client.send({ t: 'receiver.status', status });
  }, [status, snap.conn, snap.welcomeCount, client]);

  // ---- activation (user gesture) -------------------------------------------------------
  const activate = async () => {
    setActivating(true);
    const ok = await unlockAudio(audioEl.current);
    setAudioUnlocked(ok);
    // Ask for permissions once so device names are visible; capture stops immediately.
    try {
      const hasCam = (snap.home?.native?.cameras.length ?? 0) > 0 || media.has('videoinput');
      const s = await navigator.mediaDevices.getUserMedia({ audio: true, video: hasCam }).catch(() => navigator.mediaDevices.getUserMedia({ audio: true }));
      s.getTracks().forEach((t) => t.stop());
    } catch (e) {
      setToast(tNow('rx.toastMicPermission', { error: (e as Error).message || (e as DOMException).name }));
    }
    await media.refreshDevices();
    setActivating(false);
  };

  /** Grants camera permission so names show up and answering with video works; nothing stays on. */
  const allowCamera = async () => {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: true });
      s.getTracks().forEach((t) => t.stop());
    } catch (e) {
      setToast(tNow('rx.toastCameraPermission', { error: (e as Error).message || (e as DOMException).name }));
    }
    await media.refreshDevices();
  };

  // ---- media helpers ---------------------------------------------------------------------
  const call = snap.call;
  const talkBack = async () => {
    await media.startMic();
    phone.sendMediaState();
  };

  // ---- receiver-specific messages (call signalling is handled by the Phone controller) ----
  useEffect(
    () =>
      client.onMessage(async (msg) => {
        switch (msg.t) {
          case 'receiver.replaced':
            setReplaced(true);
            phone.stop();
            client.stop();
            break;
          case 'receiver.select': {
            const result = await handleSelect(msg.kind, msg.label);
            client.send({ t: 'receiver.result', requestId: msg.requestId, ...result });
            break;
          }
        }
      }),
    [client, phone], // eslint-disable-line react-hooks/exhaustive-deps
  );

  /** Remote device selection from a caller's host Mac settings panel. */
  const handleSelect = async (kind: MediaKind, label: string | null) => {
    const devices = await media.refreshDevices();
    const dev = matchDevice(devices, kind, label);
    const selected = () => ({
      audioinput: media.snap.mic?.label || labelOf('audioinput', media.snap.prefs.mic),
      videoinput: media.snap.camera?.label || (devices.find((d) => d.deviceId === media.snap.prefs.camera)?.label ?? null),
      audiooutput: devices.find((d) => d.deviceId === media.snap.prefs.speaker)?.label ?? null,
    });
    if (label && !dev) {
      if (kind === 'audiooutput') {
        media.selectSpeaker(null);
        return { ok: true, message: 'Browser cannot address this output directly; following the macOS default.', key: 'rx.sel.followDefault', selected: selected() };
      }
      const noPerm = m.permissions.mic !== 'granted';
      return {
        ok: false,
        message: `The receiver browser does not see “${label}”${noPerm ? ' (permission not granted yet)' : ''}.`,
        key: noPerm ? 'rx.sel.notSeenNoPermission' : 'rx.sel.notSeen',
        params: { name: label },
        selected: selected(),
      };
    }
    if (kind === 'audiooutput') {
      if (!sinkSupported) {
        media.selectSpeaker(null);
        return { ok: true, message: 'This browser always uses the macOS default output.', key: 'rx.sel.alwaysDefault', selected: selected() };
      }
      media.selectSpeaker(dev?.deviceId ?? null);
      // Apply directly (no timers: background tabs throttle them) and read back the real sink.
      if (audioEl.current) await applySink(audioEl.current, dev?.deviceId ?? '').catch(() => {});
      const actual = (audioEl.current as (HTMLAudioElement & { sinkId?: string }) | null)?.sinkId ?? '';
      const ok = (dev?.deviceId ?? '') === actual;
      return { ok, message: ok ? undefined : 'Output switch did not take effect.', key: ok ? undefined : 'rx.sel.noEffect', selected: selected() };
    }
    if (kind === 'audioinput') await media.selectMic(dev?.deviceId ?? null);
    if (kind === 'videoinput') await media.selectCamera(dev?.deviceId ?? null);
    return { ok: true, selected: selected() };
  };

  const generatePairCode = async () => {
    try {
      setPairCode(await api('/api/pairing-codes', { token, body: { role: 'caller' } }));
    } catch (e) {
      setToast((e as Error).message);
    }
  };

  const s = phone.session;
  const home = snap.home;
  const devs = home?.native?.audio.devices ?? [];
  const out = devs.find((d) => d.uid === home?.native?.audio.defaultOutput);
  const nativeMic = devs.find((d) => d.uid === home?.native?.audio.defaultInput);
  const open = call && call.phase !== 'ended' && call.phase !== 'failed' ? call : null;
  const side = snap.side;
  const incoming = open && side === 'callee' && open.phase === 'ringing' && !p.callId ? open : null;
  const outgoing = (open && side === 'caller' && open.phase === 'ringing') || (p.dialing && !open) ? true : false;
  const active = open && p.callId === open.id && open.phase !== 'ringing' ? open : null;
  const peerId = open ? (side === 'caller' ? open.calleeId : open.callerId) : (p.dialing?.target ?? '');
  const peerName = partyName(peerId, open ? (side === 'caller' ? open.calleeName : open.callerName) : (p.dialing?.name ?? ''));
  const peerKind = snap.directory.find((e) => e.id === peerId)?.kind ?? 'other';
  const peerMedia = open ? (side === 'caller' ? open.media.callee : open.media.caller) : null;
  const remoteVideoLive = Boolean(active && peerMedia?.video && s?.remoteVideo.getVideoTracks().some((t) => !t.muted));
  // Cameras seen by AVFoundation and/or this browser (Continuity Camera may show in only one of them).
  const browserCams = m.devices.filter((d) => d.kind === 'videoinput');
  const cameraNames = [
    ...(home?.native?.cameras ?? []).map((c) => (c.continuity ? t('rx.continuityCamera', { name: c.name }) : c.name)),
    ...browserCams.filter((d) => d.label && !(home?.native?.cameras ?? []).some((c) => d.label.toLowerCase().includes(c.name.toLowerCase()))).map((d) => d.label),
  ];
  const hasCamera = (home?.native?.cameras.length ?? 0) > 0 || browserCams.length > 0;
  useWakeLock(Boolean(open || p.dialing));

  if (snap.conn === 'upgrade') return <UpgradeScreen />;

  if (replaced) {
    return (
      <div className="page receiver" style={{ justifyContent: 'center', textAlign: 'center' }}>
        <h1 className="title">{t('rx.movedTitle')}</h1>
        <p className="muted">{t('rx.movedDetail')}</p>
        <button className="btn-tinted" onClick={() => location.reload()}>
          {t('rx.useThisWindow')}
        </button>
      </div>
    );
  }

  return (
    <>
      <AudioSink stream={s?.remoteAudio ?? null} sinkId={m.prefs.speaker} volume={1} elRef={audioEl} onSinkResult={(ok, err) => setSinkError(ok || !err ? null : tNow('rx.outputError', { error: err }))} />

      {incoming ? (
        <div className="call">
          <div className="ambient">
            <div className="avatar big online pulse">
              <PeerIcon kind={peerKind} size={52} />
            </div>
            <h2>{peerName}</h2>
            <div className="sub">{t(`incoming.${incoming.mode}`)}</div>
            <div className="incoming-actions">
              <div className="ctl-label">
                <button className="ctl end xl" aria-label={t('call.decline')} onClick={() => phone.decline()}>
                  <PhoneOff size={32} />
                </button>
                {t('call.decline')}
              </div>
              {incoming.mode === 'video' && hasCamera ? (
                <div className="ctl-label">
                  <button className="ctl answer xl" aria-label={t('call.answerVideo')} onClick={() => phone.answer(true)}>
                    <Video size={32} />
                  </button>
                  {t('call.videoLabel')}
                </div>
              ) : null}
              <div className="ctl-label">
                <button className="ctl answer xl" aria-label={t('call.answer')} onClick={() => phone.answer(false)}>
                  <Phone size={32} />
                </button>
                {nativeMic ? t('call.answer') : t('call.answerListenOnly')}
              </div>
            </div>
          </div>
        </div>
      ) : outgoing ? (
        <div className={`call ${m.mic && !m.micMuted ? 'mic-live' : ''}`}>
          <div className="ambient">
            <div className="avatar big online pulse">
              <PeerIcon kind={peerKind} size={52} />
            </div>
            <h2>{peerName}</h2>
            <div className="sub">{open ? t('call.sub.ringing') : t('call.sub.calling')}</div>
            <div className="incoming-actions">
              <div className="ctl-label">
                <button className="ctl end xl" aria-label={t('call.ctl.end')} onClick={() => phone.hangup()}>
                  <PhoneOff size={32} />
                </button>
                {t('common.cancel')}
              </div>
            </div>
          </div>
        </div>
      ) : active ? (
        <div className={`call ${m.mic && !m.micMuted ? 'mic-live' : ''}`}>
          {remoteVideoLive ? (
            <VideoView stream={s!.remoteVideo} className="remote-video contain" />
          ) : (
            <div className="ambient">
              <div className="avatar big online">{active.mode === 'intercom' ? <Megaphone size={52} /> : <PeerIcon kind={peerKind} size={52} />}</div>
              <h2>{peerName}</h2>
              <div className="sub">{active.mode === 'intercom' ? t('rx.intercomSpeaking') : peerMedia?.video ? t('call.sub.cameraPaused') : t('call.sub.audio')}</div>
            </div>
          )}
          <div className="call-top" style={{ pointerEvents: 'auto' }}>
            <span className="pill">
              {active.phase === 'connected' && active.connectedAt
                ? duration(now + snap.serverOffsetMs - active.connectedAt)
                : active.phase === 'reconnecting'
                  ? t('call.sub.reconnecting')
                  : t('call.sub.connecting')}
            </span>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
              {m.mic && !m.micMuted ? (
                <span className="live-badge">
                  <span className="dot" /> {t('rx.micLive')}
                </span>
              ) : (
                <span className="pill">
                  <MicOff size={14} /> {t('rx.micOff')}
                </span>
              )}
              {m.camera ? (
                <span className="live-badge">
                  <span className="dot" /> {t('rx.cameraLive')}
                </span>
              ) : null}
            </div>
            {s ? <span className="path">{pathLabel(s.path)}</span> : null}
          </div>
          {m.camera ? (
            <div className="pip">
              <VideoView stream={new MediaStream([m.camera])} mirror />
            </div>
          ) : null}
          <div className="controls">
            {active.mode === 'intercom' && !m.mic ? (
              <button className="ctl" aria-label={t('call.ctl.talkBack')} title={t('call.ctl.talkBack')} disabled={!nativeMic} onClick={() => void talkBack()}>
                <Mic size={24} />
              </button>
            ) : (
              <button className={`ctl ${m.micMuted ? 'on' : ''}`} aria-label={m.micMuted ? t('call.ctl.unmute') : t('call.ctl.mute')} disabled={!m.mic} onClick={() => phone.toggleMute()}>
                {m.micMuted ? <MicOff size={24} /> : <Mic size={24} />}
              </button>
            )}
            <button className={`ctl ${!m.camera ? 'on' : ''}`} aria-label={m.camera ? t('rx.cameraOff') : t('rx.cameraOn')} disabled={!media.has('videoinput')} onClick={() => (m.camera ? media.stopCamera() : void media.startCamera())}>
              {m.camera ? <Camera size={24} /> : <CameraOff size={24} />}
            </button>
            <button className="ctl end" aria-label={t('call.ctl.end')} onClick={() => phone.hangup()}>
              <PhoneOff size={26} />
            </button>
          </div>
        </div>
      ) : null}

      <div className="page receiver">
        <div className="topbar">
          <div>
            <h1 className="title">{t('rx.title')}</h1>
            <p className="muted" style={{ margin: '4px 4px 0' }}>
              {t('rx.keepOpen', { host: home?.backend.hostname ?? homeName() })}
            </p>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            <label className="lang-inline">
              <Languages size={15} aria-hidden="true" />
              <LanguageSelect />
            </label>
            <span className={`chip ${snap.conn === 'online' ? 'ok' : 'bad'}`}>
              <span className={`dot ${snap.conn === 'online' ? 'green' : 'red'}`} /> {snap.conn === 'online' ? t('rx.connected') : t(`conn.${snap.conn}`)}
            </span>
          </div>
        </div>

        <div className="card hero">
          <div className={`avatar ${activated ? 'online' : ''}`}>
            <House size={42} strokeWidth={1.8} />
          </div>
          <h2>{activated ? t('rx.ready') : t('rx.activateTitle')}</h2>
          <p className="muted" style={{ margin: 0, maxWidth: 520 }}>
            {activated ? t('rx.readyDetail') : t('rx.activateDetail')}
          </p>
          {!activated ? (
            <button id="rx-activate" className="btn-call" style={{ maxWidth: 320 }} onClick={() => void activate()} disabled={activating}>
              {activating ? <Spinner /> : <Power size={22} />} {t('rx.activate')}
            </button>
          ) : (
            <div className="chips">
              <span className="chip ok">
                <Volume2 size={13} /> {t('rx.soundEnabled')}
              </span>
              <span className={`chip ${m.permissions.mic === 'granted' ? 'ok' : 'warn'}`}>
                <Mic size={13} />{' '}
                {m.permissions.mic === 'granted'
                  ? t('rx.micAllowed')
                  : m.permissions.mic === 'denied'
                    ? t('rx.micDenied')
                    : m.permissions.mic === 'prompt'
                      ? t('rx.micPrompt')
                      : t('rx.micUnknown')}
              </span>
              <span className={`chip ${sinkSupported ? 'ok' : ''}`}>
                <Speaker size={13} /> {sinkSupported ? t('rx.outputSelectable') : t('rx.systemOutput')}
              </span>
            </div>
          )}
        </div>

        <DeviceList
          directory={snap.directory}
          disabled={snap.conn !== 'online' || Boolean(open) || !activated}
          audioReady={audioUnlocked}
          showReceiveRow={false}
          onCall={(target, name, mode) => void phone.call(target, name, mode)}
          onEnableAudio={() => void activate()}
        />
        {p.error ? <div className="list-note bad">{p.error}</div> : null}

        <div className="grid">
          <div className="list">
            <Row icon={<Speaker size={16} />} color="var(--blue)" title={t('rx.speaker')} detail={out ? `${out.name} · ${transportLabel(out.transport)}` : t('common.none')}>
              {out?.outputMute?.value ? (
                <VolumeX size={18} color="var(--orange)" />
              ) : (
                <span className="value">{out?.outputVolume?.supported ? pct(out.outputVolume.value) : t('rx.volumeFixed')}</span>
              )}
            </Row>
            <Row icon={<Mic size={16} />} color="var(--orange)" title={t('rx.microphone')} detail={nativeMic?.name ?? t('rx.micNone')} />
            <Row
              icon={<Camera size={16} />}
              color="var(--green)"
              title={t('rx.camera')}
              detail={cameraNames.join(', ') || (browserCams.length ? t('rx.cameraCountNoNames', { count: browserCams.length }) : t('rx.cameraNone'))}
            >
              {hasCamera && m.permissions.camera !== 'granted' ? (
                <button className="btn-tinted" onClick={() => void allowCamera()}>
                  {t('rx.allowCamera')}
                </button>
              ) : null}
            </Row>
            <Row icon={home?.settings.dnd ? <BellOff size={16} /> : <Bell size={16} />} color="var(--indigo)" title={t('rx.dnd')} detail={t('rx.dndDetail')}>
              <Toggle label={t('rx.dnd')} checked={Boolean(home?.settings.dnd)} onChange={(v) => void api('/api/settings', { token, method: 'PATCH', body: { dnd: v } })} />
            </Row>
          </div>
          <div className="card stack">
            <b>{t('rx.pairTitle')}</b>
            <span className="muted small">{t('rx.pairHint', { where: location.protocol === 'http:' ? t('rx.tailscaleUrl') : location.host })}</span>
            {pairCode && pairCode.expiresAt > now ? (
              <div className="code-input" style={{ fontWeight: 700 }}>
                {pairCode.code}
                <div className="muted small" style={{ letterSpacing: 0 }}>
                  {t('rx.expiresIn', { time: duration(pairCode.expiresAt - now) })}
                </div>
              </div>
            ) : (
              <button className="btn-tinted" onClick={() => void generatePairCode()}>
                <KeyRound size={16} /> {t('rx.showCode')}
              </button>
            )}
          </div>
          {call?.path || s?.path ? (
            <div className="card">
              <b>{t('rx.lastConnection')}</b>
              <div className="muted small">{pathLabel(s?.path ?? call?.path ?? null)}</div>
            </div>
          ) : null}
          {call && !active ? <LastCall call={call} /> : null}
        </div>
      </div>
      {toast ? <Toast message={toast} onClose={() => setToast(null)} /> : null}
      {m.notice ? <Toast message={m.notice} onClose={() => media.clearNotice()} /> : null}
    </>
  );
}

function LastCall({ call }: { call: CallInfo }) {
  const t = useT();
  return (
    <div className="card">
      <b>{call.phase === 'failed' ? t('rx.lastCallFailed') : t('rx.lastCallEnded')}</b>
      <div className="muted small">
        {call.callerId === 'home' ? t('rx.to', { name: call.calleeName }) : t('rx.from', { name: call.callerName })} · {endText(call)}
      </div>
    </div>
  );
}
