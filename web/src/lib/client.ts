import { useSyncExternalStore } from 'react';
import { type CallInfo, type CallSide, type ClientMessage, CloseCode, type DirectoryEntry, type HomeState, type Me, PROTOCOL_VERSION, type ServerMessage } from '../../../shared/protocol.ts';
import { setHostName } from '../i18n/index.ts';

/** 'unauthorized': not paired (or revoked), forget the token. 'upgrade': this page is too old for the server. */
export type ConnState = 'connecting' | 'online' | 'offline' | 'unauthorized' | 'upgrade';

export interface ClientSnapshot {
  conn: ConnState;
  me: Me | null;
  home: HomeState | null;
  call: CallInfo | null;
  /** This device's side of `call` (caller or callee). */
  side: CallSide | null;
  /** Other paired endpoints (never this device), with reachability. */
  directory: DirectoryEntry[];
  latencyMs: number | null;
  lastError: { code: string; message: string; at: number } | null;
  serverOffsetMs: number;
  welcomeCount: number;
}

type Handler = (msg: ServerMessage) => void;

/** WebSocket signalling/control client with automatic reconnect and call resumption. */
export class HomeCallClient {
  snap: ClientSnapshot = { conn: 'connecting', me: null, home: null, call: null, side: null, directory: [], latencyMs: null, lastError: null, serverOffsetMs: 0, welcomeCount: 0 };
  resumeCallId: string | null = null;
  private ws: WebSocket | null = null;
  private subs = new Set<() => void>();
  private handlers = new Set<Handler>();
  private retry = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = true;
  private readonly token: string;

  constructor(token: string) {
    this.token = token;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    document.addEventListener('visibilitychange', this.onVisible);
    window.addEventListener('online', this.onVisible);
    this.open();
  }

  stop(): void {
    this.stopped = true;
    document.removeEventListener('visibilitychange', this.onVisible);
    window.removeEventListener('online', this.onVisible);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.ws?.close(1000);
  }

  private onVisible = () => {
    // iOS suspends sockets in the background; reconnect immediately when we come back.
    if (document.visibilityState === 'visible' && (!this.ws || this.ws.readyState > WebSocket.OPEN)) {
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.retry = 0;
      this.open();
    }
  };

  private set(p: Partial<ClientSnapshot>): void {
    this.snap = { ...this.snap, ...p };
    for (const s of this.subs) s();
  }

  private open(): void {
    if (this.stopped) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    if (this.snap.conn !== 'online') this.set({ conn: 'connecting' });
    ws.onopen = () => {
      this.retry = 0;
      ws.send(JSON.stringify({ t: 'hello', token: this.token, resumeCallId: this.resumeCallId, protocol: PROTOCOL_VERSION, client: { platform: 'web' } } satisfies ClientMessage));
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => this.send({ t: 'ping', at: performance.now() }), 10_000);
    };
    ws.onmessage = (e) => {
      let msg: ServerMessage;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      switch (msg.t) {
        case 'welcome':
          setHostName(msg.home.settings.hostName);
          this.set({ conn: 'online', me: msg.me, home: msg.home, call: msg.call, side: msg.side, directory: msg.directory, serverOffsetMs: msg.serverTime - Date.now(), welcomeCount: this.snap.welcomeCount + 1 });
          this.send({ t: 'ping', at: performance.now() });
          break;
        case 'state':
          setHostName(msg.home.settings.hostName);
          this.set({ home: msg.home, call: msg.call, side: msg.side, directory: msg.directory });
          break;
        case 'pong':
          this.set({ latencyMs: Math.round(performance.now() - msg.at) });
          break;
        case 'error':
          this.set({ lastError: { code: msg.code, message: msg.message, at: Date.now() } });
          break;
        case 'auth.revoked':
          this.set({ conn: 'unauthorized' });
          break;
      }
      for (const h of this.handlers) h(msg);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      if (this.pingTimer) clearInterval(this.pingTimer);
      // 4401: the pairing is gone. 4426: this page is too old. Anything else (hello timeout, restart, network) reconnects.
      if (e.code === CloseCode.unauthorized || e.code === CloseCode.upgradeRequired) {
        this.stopped = true;
        this.set({ conn: e.code === CloseCode.unauthorized ? 'unauthorized' : 'upgrade' });
        return;
      }
      this.set({ conn: 'offline', latencyMs: null });
      if (this.stopped) return;
      const delay = Math.min(500 * 2 ** this.retry++, 5000);
      this.reconnectTimer = setTimeout(() => this.open(), delay);
    };
  }

  send(msg: ClientMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  onMessage(h: Handler): () => void {
    this.handlers.add(h);
    return () => this.handlers.delete(h);
  }

  subscribe = (fn: () => void): (() => void) => {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  };

  getSnapshot = (): ClientSnapshot => this.snap;

  clearError(): void {
    this.set({ lastError: null });
  }
}

export function useClient(client: HomeCallClient): ClientSnapshot {
  return useSyncExternalStore(client.subscribe, client.getSnapshot);
}
