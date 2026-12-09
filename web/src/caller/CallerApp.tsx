import {
  Bell,
  BellRing,
  Camera,
  CameraOff,
  House,
  Laptop,
  Megaphone,
  Mic,
  MicOff,
  Phone as PhoneIcon,
  PhoneOff,
  Settings,
  Smartphone,
  Speaker,
  SwitchCamera,
  Tablet,
  Video,
  VideoOff,
  VolumeX,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CallInfo, CallMode, CallSide, DirectoryEntry, HomeState } from '../../../shared/protocol.ts';
import { AudioSink, Row, Spinner, Toast, UpgradeScreen, useWakeLock, VideoView } from '../components.tsx';
import { api, tokens } from '../lib/api.ts';
import { HomeCallClient, useClient } from '../lib/client.ts';
import { homeName, isMessageKey, type MessageKey, useT } from '../i18n/index.ts';
import { endText, partyName } from '../i18n/server.ts';
import { duration, pathLabel, pct, stateLabel, uiState } from '../lib/format.ts';
import { LocalMedia, useLocalMedia } from '../lib/localMedia.ts';
import { platform } from '../lib/media.ts';
import { Phone, type PhoneSnap, usePhone } from '../lib/phone.ts';
import type { CallSession } from '../lib/rtc.ts';
import { PairScreen } from '../PairScreen.tsx';
import { SettingsSheet } from './SettingsSheet.tsx';

const TURN_STATE = { running: 'turn.running', disabled: 'turn.disabled', 'not-installed': 'turn.notInstalled', starting: 'turn.starting', error: 'turn.error' } as const;

export function CallerApp() {
  const [token, setToken] = useState(() => tokens.get('caller'));
  if (!token) return <PairScreen role="caller" onPaired={setToken} />;
  return (
    <CallerMain
      key={token}
      token={token}
      onUnpaired={() => {
        tokens.clear('caller');
        setToken(null);
      }}
    />
  );
}

export function PeerIcon({ kind, size = 20 }: { kind: DirectoryEntry['kind']; size?: number }) {
  if (kind === 'home') return <House size={size} strokeWidth={1.8} />;
  if (kind === 'iphone') return <Smartphone size={size} />;
  if (kind === 'ipad') return <Tablet size={size} />;
  if (kind === 'mac') return <Laptop size={size} />;
  return <Smartphone size={size} />;
}

const kindOf = (directory: DirectoryEntry[], id: string): DirectoryEntry['kind'] =>
  id === 'home' ? 'home' : (directory.find((e) => e.id === id)?.kind ?? 'other');

function CallerMain({ token, onUnpaired }: { token: string; onUnpaired: () => void }) {
  const client = useMemo(() => new HomeCallClient(token), [token]);
  const media = useMemo(() => new LocalMedia('homecall.media.caller'), []);
  const phone = useMemo(() => new Phone({ client, media, token, role: 'caller' }), [client, media, token]);
  const t = useT();
  const snap = useClient(client);
  const m = useLocalMedia(media);
  const p = usePhone(phone);
  const [mode, setMode] = useState<'video' | 'audio'>(() => (localStorage.getItem('homecall.mode') === 'audio' ? 'audio' : 'video'));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [now, setNow] = useState(Date.now());
  const audioEl = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    phone.start(); // before client.start(): sets resumeCallId for the hello
    client.start();
    // Diagnostics hook (used by the automated end-to-end tests and for debugging in DevTools).
    (window as unknown as { __homecall: unknown }).__homecall = { role: 'caller', session: () => phone.session, media, client, phone };
    return () => {
      phone.stop();
      client.stop();
    };
  }, [client, media, phone]);

  useEffect(() => {
    phone.audioEl = audioEl.current;
  });

  useEffect(() => {
    if (snap.conn === 'unauthorized') onUnpaired();
  }, [snap.conn, onUnpaired]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // The "Call Ended" screen dismisses itself (own effect, so call-state changes can't cancel it).
  useEffect(() => {
    if (!p.ended) return;
    const t = setTimeout(() => phone.dismissEnded(), 2600);
    return () => clearTimeout(t);
  }, [p.ended, phone]);

  const call = snap.call;
  const open = Boolean(call && call.phase !== 'ended' && call.phase !== 'failed');
  const incoming = call && open && snap.side === 'callee' && call.phase === 'ringing' && !p.callId ? call : null;
  const myCall = call && p.callId === call.id ? call : null;
  const inCall = Boolean(p.dialing || p.callId);
  const home = snap.home;
  useWakeLock(inCall || Boolean(incoming));

  if (snap.conn === 'upgrade') return <UpgradeScreen />;

  return (
    <>
      <AudioSink stream={phone.session?.remoteAudio ?? null} sinkId={m.prefs.speaker} volume={m.prefs.volume} elRef={audioEl} />
      {incoming ? (
        <IncomingScreen
          call={incoming}
          kind={kindOf(snap.directory, incoming.callerId)}
          canVideo={incoming.mode === 'video' && (media.has('videoinput') || platform.isIOS)}
          audioReady={p.audioReady}
          onAnswer={(v) => phone.answer(v)}
          onDecline={() => phone.decline()}
        />
      ) : inCall ? (
        <CallScreen
          call={myCall}
          side={snap.side ?? 'caller'}
          dialing={p.dialing}
          mode={p.mode}
          directory={snap.directory}
          home={home}
          session={phone.session}
          media={media}
          online={snap.conn === 'online'}
          now={now + snap.serverOffsetMs}
          onEnd={() => phone.hangup()}
          onSettings={() => setSettingsOpen(true)}
          onToggleCamera={() => (media.snap.camera ? media.stopCamera() : void media.startCamera())}
          onToggleMute={() => phone.toggleMute()}
          token={token}
        />
      ) : p.ended ? (
        <EndedScreen call={p.ended} />
      ) : (
        <HomeScreen
          snap={snap}
          phone={p}
          mode={mode}
          setMode={(v) => (setMode(v), localStorage.setItem('homecall.mode', v))}
          onCall={(target, name, mode) => void phone.call(target, name, mode)}
          onEnableAudio={() => void phone.enableAudio()}
          onSettings={() => setSettingsOpen(true)}
        />
      )}
      {settingsOpen ? (
        <SettingsSheet
          home={home}
          media={media}
          token={token}
          inCall={inCall}
          onClose={() => setSettingsOpen(false)}
          onSignOut={() => {
            if (confirm(t('caller.unpairConfirm'))) {
              void api(`/api/devices/${snap.me?.deviceId}`, { token, method: 'DELETE' }).finally(onUnpaired);
            }
          }}
        />
      ) : null}
      {p.error ? <Toast message={p.error} onClose={() => phone.clearError()} /> : null}
      {m.notice ? <Toast message={m.notice} onClose={() => media.clearNotice()} /> : null}
    </>
  );
}

// ---------------------------------------------------------------------------- Home screen

function HomeScreen({
  snap,
  phone,
  mode,
  setMode,
  onCall,
  onEnableAudio,
  onSettings,
}: {
  snap: ReturnType<typeof useClient>;
  phone: PhoneSnap;
  mode: 'video' | 'audio';
  setMode: (m: 'video' | 'audio') => void;
  onCall: (target: string, name: string, m: CallMode) => void;
  onEnableAudio: () => void;
  onSettings: () => void;
}) {
  const t = useT();
  const home = snap.home;
  const online = snap.conn === 'online' && Boolean(home);
  const r = home?.receiver;
  const receiverReady = Boolean(r?.connected && r.activated && r.audioUnlocked);
  const busy = Boolean(snap.call && snap.call.phase !== 'ended' && snap.call.phase !== 'failed');
  const homeEntry = snap.directory.find((e) => e.id === 'home');
  const homeBusy = Boolean(homeEntry?.inCall);
  const dnd = home?.settings.dnd;
  const devs = home?.native?.audio.devices ?? [];
  const out = devs.find((d) => d.uid === home?.native?.audio.defaultOutput);
  const mic = devs.find((d) => d.uid === home?.native?.audio.defaultInput);
  const cams = home?.native?.cameras ?? [];

  let status = t('caller.status.offline');
  let dot = 'red';
  if (snap.conn === 'connecting') {
    status = t('caller.status.connecting');
    dot = 'orange';
  } else if (online && homeBusy) {
    status = t('caller.status.inCall');
    dot = 'orange';
  } else if (online && dnd) {
    status = t('caller.status.dnd');
    dot = 'orange';
  } else if (online) {
    status = home!.ringer.available ? t('caller.status.ready') : t('caller.status.cannotRing');
    dot = 'green';
  }

  return (
    <div className="page">
      <div className="topbar">
        <h1 className="title">HomeCall</h1>
        <button className="icon-btn" aria-label={t('caller.deviceSettings')} onClick={onSettings}>
          <Settings size={20} />
        </button>
      </div>

      <div className="card hero">
        <div className={`avatar ${online ? 'online' : ''}`}>
          <House size={42} strokeWidth={1.8} />
        </div>
        <h2>{homeName()}</h2>
        <div className="status-line" aria-live="polite">
          <span className={`dot ${dot}`} />
          {status}
        </div>
        {online ? (
          <div className="chips">
            <span className={`chip ${receiverReady ? 'ok' : 'warn'}`}>
              <Video size={13} />
              <span>{receiverReady ? t('caller.chip.receiverReady') : r?.connected ? t('caller.chip.receiverNotActivated') : t('caller.chip.receiverClosed')}</span>
            </span>
            <span className={`chip ${mic ? '' : 'warn'}`}>
              <Mic size={13} />
              <span>{mic ? mic.name : t('caller.chip.noMic')}</span>
            </span>
            <span className="chip">
              {cams.length ? <Camera size={13} /> : <CameraOff size={13} />}
              <span>{cams.length ? cams.map((c) => c.name).join(', ') : t('caller.chip.noCamera')}</span>
            </span>
            {out ? (
              <span className={`chip ${out.outputMute?.value ? 'warn' : ''}`}>
                {out.outputMute?.value ? <VolumeX size={13} /> : <Speaker size={13} />}
                <span>
                  {out.name}
                  {out.outputVolume?.supported ? ` · ${pct(out.outputVolume.value)}` : ''}
                  {out.outputMute?.value ? ` · ${t('caller.chip.muted')}` : ''}
                </span>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="segmented" role="group" aria-label={t('caller.callType')}>
        <button aria-pressed={mode === 'video'} onClick={() => setMode('video')}>
          <Video size={16} /> {t('caller.modeVideo')}
        </button>
        <button aria-pressed={mode === 'audio'} onClick={() => setMode('audio')}>
          <PhoneIcon size={16} /> {t('caller.modeAudio')}
        </button>
      </div>
      <button className="btn-call" disabled={!online || busy || homeBusy || dnd} onClick={() => onCall('home', homeName(), mode)}>
        {mode === 'video' ? <Video size={24} /> : <PhoneIcon size={22} />} {t('caller.callHome')}
      </button>
      <button className="btn-secondary" disabled={!online || busy || homeBusy || !receiverReady} onClick={() => onCall('home', homeName(), 'intercom')}>
        <Megaphone size={20} /> {t('caller.intercom')}
      </button>
      <p className="hint">
        {!online ? t('caller.hint.offline') : receiverReady ? t('caller.hint.intercom') : t('caller.hint.receiverNotReady')}
      </p>

      <DeviceList directory={snap.directory} disabled={!online || busy} audioReady={phone.audioReady} onCall={onCall} onEnableAudio={onEnableAudio} />

      <div className="section-label">{t('caller.connection')}</div>
      <div className="card">
        <dl className="kv" style={{ margin: 0 }}>
          <dt>{t('caller.signalling')}</dt>
          <dd>
            <span className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
              {snap.conn === 'online' ? <Wifi size={14} /> : <WifiOff size={14} />}
              {t(`conn.${snap.conn}` as MessageKey)}
              {snap.latencyMs !== null ? ` · ${t('path.rtt', { ms: snap.latencyMs })}` : ''}
            </span>
          </dd>
          <dt>{t('caller.address')}</dt>
          <dd>{location.host}</dd>
          <dt>{t('caller.thisDevice')}</dt>
          <dd>{snap.me?.name ?? '—'}</dd>
          <dt>{t('caller.mediaRelay')}</dt>
          <dd>{home ? (home.turn.state === 'running' ? t('caller.turnReady', { host: home.turn.host ?? '' }) : t(TURN_STATE[home.turn.state])) : '—'}</dd>
          {snap.call?.path ? (
            <>
              <dt>{t('caller.lastPath')}</dt>
              <dd>{pathLabel(snap.call.path)}</dd>
            </>
          ) : null}
        </dl>
      </div>
    </div>
  );
}

/** Every other paired device, with reachability; also shared by the receiver page on the host Mac. */
export function DeviceList({
  directory,
  disabled,
  audioReady,
  onCall,
  onEnableAudio,
  showReceiveRow = true,
}: {
  directory: DirectoryEntry[];
  disabled: boolean;
  audioReady: boolean;
  onCall: (target: string, name: string, mode: CallMode) => void;
  onEnableAudio: () => void;
  showReceiveRow?: boolean;
}) {
  const t = useT();
  return (
    <>
      <div className="section-label">{t('devices.title')}</div>
      <div className="list" aria-label={t('devices.title')}>
        {showReceiveRow ? (
          audioReady ? (
            <Row
              icon={<BellRing size={16} />}
              color="var(--green)"
              title={t('devices.canReceive')}
              detail={platform.isIOS ? t('devices.canReceiveIos') : t('devices.canReceiveMac')}
            />
          ) : (
            <Row
              icon={<BellRing size={16} />}
              color="var(--orange)"
              title={t('devices.receiveHere')}
              detail={platform.isIOS ? t('devices.enableIos') : t('devices.enableMac')}
            >
              <button className="btn-tinted" aria-label={t('devices.enableAria')} onClick={onEnableAudio}>
                {t('devices.enable')}
              </button>
            </Row>
          )
        ) : null}
        {directory.map((e) => {
          const blocked = disabled || e.status === 'offline' || e.inCall || e.dnd;
          // 'push': the app is asleep but rings through a VoIP push, so it is shown like a device that will ring.
          const dot = e.inCall || e.dnd ? 'orange' : e.status === 'ready' || e.status === 'push' ? 'green' : e.status === 'offline' ? '' : 'orange';
          const note = e.inCall ? t('devices.inCall') : e.dnd ? t('devices.dnd') : isMessageKey(e.detailKey) ? t(e.detailKey) : e.detail;
          const name = partyName(e.id, e.name);
          return (
            <div className="list-row device-row" key={e.id} data-device={e.id} data-status={e.status}>
              <div className="icon" style={{ background: e.status === 'offline' ? 'var(--fill-strong)' : e.kind === 'home' ? 'var(--green)' : 'var(--blue)' }}>
                <PeerIcon kind={e.kind} size={16} />
              </div>
              <div className="label">
                <div className="t">{name}</div>
                <div className="d">
                  <span className={`dot ${dot}`} /> {note}
                </div>
              </div>
              <button className="icon-btn call-btn" aria-label={t('devices.audioCall', { name })} disabled={blocked} onClick={() => onCall(e.id, e.name, 'audio')}>
                <PhoneIcon size={18} />
              </button>
              <button className="icon-btn call-btn" aria-label={t('devices.videoCall', { name })} disabled={blocked} onClick={() => onCall(e.id, e.name, 'video')}>
                <Video size={18} />
              </button>
            </div>
          );
        })}
        {!directory.length ? <div className="list-row muted small">{t('devices.none')}</div> : null}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------- Incoming call

function IncomingScreen({
  call,
  kind,
  canVideo,
  audioReady,
  onAnswer,
  onDecline,
}: {
  call: CallInfo;
  kind: DirectoryEntry['kind'];
  canVideo: boolean;
  audioReady: boolean;
  onAnswer: (video: boolean) => void;
  onDecline: () => void;
}) {
  const t = useT();
  return (
    <div className="call">
      <div className="ambient">
        <div className="avatar big online pulse">
          <PeerIcon kind={kind} size={52} />
        </div>
        <h2>{partyName(call.callerId, call.callerName)}</h2>
        <div className="sub">{t(`incoming.${call.mode}`)}</div>
        {!audioReady ? <div className="sub small">{t('incoming.soundOff')}</div> : null}
        <div className="incoming-actions">
          <div className="ctl-label">
            <button className="ctl end xl" aria-label={t('call.decline')} onClick={onDecline}>
              <PhoneOff size={32} />
            </button>
            {t('call.decline')}
          </div>
          {canVideo ? (
            <div className="ctl-label">
              <button className="ctl answer xl" aria-label={t('call.answerVideo')} onClick={() => onAnswer(true)}>
                <Video size={32} />
              </button>
              {t('call.videoLabel')}
            </div>
          ) : null}
          <div className="ctl-label">
            <button className="ctl answer xl" aria-label={t('call.answer')} onClick={() => onAnswer(false)}>
              <PhoneIcon size={32} />
            </button>
            {t('call.answer')}
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------- Call screen

function CallScreen({
  call,
  side,
  dialing,
  mode,
  directory,
  home,
  session,
  media,
  online,
  now,
  onEnd,
  onSettings,
  onToggleCamera,
  onToggleMute,
  token,
}: {
  call: CallInfo | null;
  side: CallSide;
  dialing: PhoneSnap['dialing'];
  mode: CallMode;
  directory: DirectoryEntry[];
  home: HomeState | null;
  session: CallSession | null;
  media: LocalMedia;
  online: boolean;
  now: number;
  onEnd: () => void;
  onSettings: () => void;
  onToggleCamera: () => void;
  onToggleMute: () => void;
  token: string;
}) {
  const t = useT();
  const m = useLocalMedia(media);
  const state = uiState(online, call, true, session?.state ?? null);
  const localStream = useMemo(() => (m.camera ? new MediaStream([m.camera]) : null), [m.camera]);
  const peerId = call ? (side === 'caller' ? call.calleeId : call.callerId) : (dialing?.target ?? 'home');
  const peerIsHome = peerId === 'home';
  const peerName = partyName(peerId, call ? (side === 'caller' ? call.calleeName : call.callerName) : (dialing?.name ?? ''));
  const peerMedia = call ? (side === 'caller' ? call.media.callee : call.media.caller) : null;
  const remoteVideoLive = Boolean(peerMedia?.video && session && session.remoteVideo.getVideoTracks().some((t) => !t.muted));
  const out = home?.native?.audio.devices.find((d) => d.uid === home.native?.audio.defaultOutput);
  const level = session?.stats.audioLevel ?? 0;
  const connectedAt = call?.connectedAt;
  const ring = peerIsHome ? home?.ring : null;
  const intercom = mode === 'intercom';
  // The other side turned its camera on while this one is off (an audio call turning into video): offer to
  // turn it on too, as FaceTime does. Shown once per change, until answered or dismissed.
  const peerVideo = Boolean(peerMedia?.video);
  const [videoInvite, setVideoInvite] = useState(false);
  const lastPeerVideo = useRef(peerVideo);
  useEffect(() => {
    if (peerVideo === lastPeerVideo.current) return;
    lastPeerVideo.current = peerVideo;
    setVideoInvite(peerVideo && !media.snap.camera && !intercom);
  }, [peerVideo, media, intercom]);

  let pill = stateLabel(state);
  if (state === 'Connected' && connectedAt) pill = duration(now - connectedAt);
  if (state === 'Ringing' && ring?.state === 'failed') pill = t('call.ringingReceiverOnly');

  let banner: { text: string; action?: { label: string; run: () => void } } | null = null;
  if (state === 'Ringing' && ring?.state === 'failed') banner = { text: t('call.banner.ringFailed', { error: ring.error ?? '' }) };
  else if (state === 'Ringing' && peerIsHome && !home?.receiver.connected)
    banner = { text: t(home?.settings.autoOpenReceiver === false ? 'call.banner.receiverClosed' : 'call.banner.receiverWillOpen') };
  else if (peerIsHome && (state === 'Connected' || state === 'Connecting') && out?.outputMute?.value && out.outputMute.settable)
    banner = {
      text: t('call.banner.speakerMuted', { name: out.name }),
      action: { label: t('call.banner.unmute'), run: () => void api('/api/home/audio/mute', { token, body: { uid: out.uid, muted: false } }) },
    };
  else if (videoInvite && !m.camera && state === 'Connected')
    banner = {
      text: t('call.videoInvite', { name: partyName(peerId, peerName, true) }),
      action: {
        label: t('call.ctl.cameraOn'),
        run: () => {
          setVideoInvite(false);
          onToggleCamera();
        },
      },
    };
  else if (state === 'Connected' && !peerMedia?.audio && !intercom) banner = { text: t('call.banner.peerNoMic', { name: partyName(peerId, peerName, true) }) };
  else if (m.micMuted) banner = { text: t('call.banner.youMuted') };

  const showPip = Boolean(localStream) || (mode === 'video' && side === 'caller');

  return (
    <div className="call" data-state={state}>
      {remoteVideoLive ? (
        <VideoView stream={session!.remoteVideo} className="remote-video" />
      ) : (
        <div className="ambient">
          <div className={`avatar big online ${state === 'Ringing' || state === 'Calling' || state === 'Connecting' ? 'pulse' : ''}`}>
            {intercom ? <Megaphone size={52} /> : <PeerIcon kind={kindOf(directory, peerId)} size={56} />}
            <div className="level" style={{ opacity: state === 'Connected' ? Math.min(1, level * 4) : 0, transform: `scale(${1 + Math.min(0.25, level)})` }} />
          </div>
          <h2>{intercom ? t('call.intercom') : peerName}</h2>
          <div className="sub">
            {state === 'Calling' && t('call.sub.calling')}
            {state === 'Ringing' &&
              (ring?.state === 'ringing'
                ? ring.device?.name
                  ? t('call.sub.ringingOn', { device: ring.device.name })
                  : t('call.sub.ringingOnSpeaker')
                : t('call.sub.ringing'))}
            {state === 'Connecting' && t('call.sub.connecting')}
            {state === 'Reconnecting' && t('call.sub.reconnecting')}
            {state === 'Connected' &&
              (intercom ? t('call.sub.intercomLive') : peerMedia?.video ? t('call.sub.cameraPaused') : peerIsHome ? t('call.sub.audioNoCameraHome') : t('call.sub.audio'))}
            {state === 'Offline' && t('call.sub.waitingNetwork')}
          </div>
        </div>
      )}

      <div className="call-top">
        <span className={`pill ${state === 'Reconnecting' || state === 'Offline' ? 'warn' : state === 'Failed' ? 'bad' : ''}`}>
          {state === 'Connecting' || state === 'Reconnecting' || state === 'Calling' ? <Spinner size={14} /> : state === 'Ringing' ? <Bell size={14} /> : null}
          {pill}
        </span>
        {session && (state === 'Connected' || state === 'Reconnecting') ? <span className="path">{pathLabel(session.path)}</span> : null}
      </div>

      {showPip ? (
        <div className="pip">
          {localStream ? <VideoView stream={localStream} mirror={m.facing === 'user'} /> : <div className="off">{m.cameraError ? <CameraOff /> : <Spinner />}</div>}
        </div>
      ) : null}

      {banner ? (
        <div className="banner" role="status">
          <span style={{ flex: 1 }}>{banner.text}</span>
          {banner.action ? <button onClick={banner.action.run}>{banner.action.label}</button> : null}
        </div>
      ) : null}

      <div className="controls">
        <button className={`ctl ${m.micMuted ? 'on' : ''}`} aria-label={m.micMuted ? t('call.ctl.unmuteMic') : t('call.ctl.muteMic')} aria-pressed={m.micMuted} disabled={!m.mic} onClick={onToggleMute}>
          {m.micMuted ? <MicOff size={24} /> : <Mic size={24} />}
        </button>
        {!intercom ? (
          <>
            <button className={`ctl ${!m.camera ? 'on' : ''}`} aria-label={m.camera ? t('call.ctl.cameraOff') : t('call.ctl.cameraOn')} aria-pressed={!m.camera} onClick={onToggleCamera}>
              {m.camera ? <Video size={24} /> : <VideoOff size={24} />}
            </button>
            <button className="ctl" aria-label={t('call.ctl.switchCamera')} disabled={!m.camera || !media.canSwitchCamera()} onClick={() => void media.switchCamera()}>
              <SwitchCamera size={24} />
            </button>
          </>
        ) : null}
        <button className="ctl" aria-label={t('caller.deviceSettings')} onClick={onSettings}>
          <Settings size={24} />
        </button>
        <button className="ctl end" aria-label={t('call.ctl.end')} onClick={onEnd}>
          <PhoneOff size={26} />
        </button>
      </div>
    </div>
  );
}

function EndedScreen({ call }: { call: CallInfo }) {
  const t = useT();
  const failed = call.phase === 'failed';
  return (
    <div className="call">
      <div className="ambient">
        <div className="avatar big" style={{ background: failed ? 'var(--red)' : undefined }}>
          <PhoneOff size={48} />
        </div>
        <h2>{failed ? t('call.failedTitle') : t('call.endedTitle')}</h2>
        <div className="sub">{endText(call)}</div>
        {call.connectedAt && call.endedAt ? <div className="sub">{duration(call.endedAt - call.connectedAt)}</div> : null}
      </div>
    </div>
  );
}
