import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clientMessageSchema } from '../../server/src/schemas.ts';
import { HomeCallClient } from '../src/lib/client.ts';

/** Minimal stand-in for the browser WebSocket: the test opens and closes it by hand. */
class FakeSocket {
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readonly url: string;
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {}
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  closeWith(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const TOKEN = 'SAMPLE_not-a-real-token_0123456789abcdefghi';

beforeEach(() => {
  FakeSocket.all = [];
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('location', { protocol: 'https:', host: 'mini.example.ts.net:7443' });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function started() {
  const client = new HomeCallClient(TOKEN);
  client.start();
  const ws = FakeSocket.all[0]!;
  ws.open();
  return { client, ws };
}

describe('web client: hello and close codes', () => {
  it('sends a protocol-3 hello that the server schema accepts as is', () => {
    const { ws } = started();
    const hello = JSON.parse(ws.sent[0]!);
    expect(hello).toEqual({ t: 'hello', token: TOKEN, resumeCallId: null, protocol: 3, client: { platform: 'web' } });
    expect(clientMessageSchema.parse(hello)).toEqual(hello);
  });

  it('only 4401 means "not paired"; 4426 asks for a reload; neither reconnects', () => {
    for (const [code, conn] of [[4401, 'unauthorized'], [4426, 'upgrade']] as const) {
      FakeSocket.all = [];
      const { client, ws } = started();
      ws.closeWith(code);
      expect(client.snap.conn).toBe(conn);
      vi.advanceTimersByTime(10_000);
      expect(FakeSocket.all).toHaveLength(1);
    }
  });

  it('a hello timeout (4408), a server restart (1012) or a dropped connection reconnects', () => {
    for (const code of [4408, 1012, 1006]) {
      FakeSocket.all = [];
      const { client, ws } = started();
      ws.closeWith(code);
      expect(client.snap.conn).toBe('offline');
      vi.advanceTimersByTime(500);
      expect(FakeSocket.all, String(code)).toHaveLength(2);
      client.stop();
    }
  });
});
