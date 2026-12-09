import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallInfo } from '../../shared/protocol.ts';
import { type CallHooks, CallManager, HOME, type Party } from '../src/calls.ts';

function setup(over: Partial<CallHooks> = {}) {
  const events: string[] = [];
  const hooks: CallHooks = {
    isReceiverReady: () => true,
    isReachable: () => true,
    isDnd: () => false,
    ringTimeoutSec: () => 45,
    onRing: (c: CallInfo) => events.push(`ring:${c.calleeId}:${c.mode}`),
    onStopRing: (c) => events.push(`stopRing:${c.calleeId}`),
    onAccepted: () => events.push('accepted'),
    onConnected: () => events.push('connected'),
    onEnded: (c) => events.push(`ended:${c.endReason}`),
    onChange: () => {},
    ...over,
  };
  const m = new CallManager(hooks, { connectTimeoutSec: 30, reconnectGraceSec: 20, ringGraceSec: 10, keepEndedMs: 5000 });
  return { m, events };
}
const iphone: Party = { key: 'dev-iphone', name: 'iPhone' };
const macbook: Party = { key: 'dev-macbook', name: 'MacBook' };
const ipad: Party = { key: 'dev-ipad', name: 'iPad' };
const home: Party = { key: HOME, name: 'Home Mac mini' };

function started(r: ReturnType<CallManager['start']>): CallInfo {
  if (!r.ok) throw new Error(r.message);
  return r.call;
}

describe('CallManager — calls to the Mac mini (existing flow)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('rings, answers, connects only when both sides report connected, and hangs up', () => {
    const { m, events } = setup();
    const id = started(m.start(iphone, home, 'video')).id;
    expect(m.get(id)!.phase).toBe('ringing');
    expect(m.answer(id)).toBe(true);
    expect(m.get(id)!.phase).toBe('connecting');
    m.rtcState(id, 'caller', 'connected');
    expect(m.get(id)!.phase).toBe('connecting');
    m.rtcState(id, 'callee', 'connected');
    expect(m.get(id)!.phase).toBe('connected');
    m.hangup(id, 'caller');
    expect(m.get(id)!.endReason).toBe('hangup-caller');
    expect(events).toEqual(['ring:home:video', 'stopRing:home', 'accepted', 'connected', 'stopRing:home', 'ended:hangup-caller']);
  });

  it('DND only applies to home', () => {
    const { m } = setup({ isDnd: (p) => p.key === HOME });
    expect(m.start(iphone, home, 'video')).toMatchObject({ ok: false, reason: 'do-not-disturb' });
    expect(m.start(iphone, macbook, 'video').ok).toBe(true);
  });

  it('no-answer timeout, cancel vs decline, media timeout', () => {
    const a = setup({ ringTimeoutSec: () => 30 });
    const c0 = started(a.m.start(iphone, home, 'video'));
    vi.advanceTimersByTime(29_000);
    expect(a.m.get(c0.id)!.phase).toBe('ringing');
    vi.advanceTimersByTime(1_500);
    expect(a.m.get(c0.id)).toMatchObject({ endReason: 'no-answer', endMessage: 'No answer at home.' });

    const b = setup();
    const c1 = started(b.m.start(iphone, home, 'video'));
    b.m.hangup(c1.id, 'caller');
    expect(b.m.get(c1.id)!.endReason).toBe('cancelled');
    const c2 = started(b.m.start(iphone, home, 'video'));
    b.m.decline(c2.id);
    expect(b.m.get(c2.id)!.endMessage).toBe('Home declined the call.');
    const c3 = started(b.m.start(iphone, home, 'audio'));
    b.m.answer(c3.id);
    vi.advanceTimersByTime(31_000);
    expect(b.m.get(c3.id)).toMatchObject({ phase: 'failed', endReason: 'media-timeout' });
  });

  it('intercom: only to home, needs a ready receiver, skips ringing', () => {
    expect(setup({ isReceiverReady: () => false }).m.start(iphone, home, 'intercom')).toMatchObject({ ok: false, reason: 'receiver-unavailable' });
    expect(setup().m.start(iphone, macbook, 'intercom')).toMatchObject({ ok: false, reason: 'forbidden' });
    const { m, events } = setup();
    expect(started(m.start(iphone, home, 'intercom')).phase).toBe('connecting');
    expect(events).toEqual(['ring:home:intercom', 'accepted']);
  });

  it('home leaving while ringing keeps ringing (native ring); reconnecting after answer', () => {
    const { m } = setup();
    const id = started(m.start(iphone, home, 'video')).id;
    m.participantLeft(id, 'callee');
    vi.advanceTimersByTime(20_000);
    expect(m.get(id)!.phase).toBe('ringing');
    m.answer(id);
    m.rtcState(id, 'caller', 'connected');
    m.rtcState(id, 'callee', 'connected');
    m.participantLeft(id, 'caller');
    expect(m.get(id)!.phase).toBe('reconnecting');
    m.participantReturned(id, 'caller');
    expect(m.get(id)!.phase).toBe('connected');
    m.rtcState(id, 'callee', 'disconnected');
    expect(m.get(id)!.phase).toBe('reconnecting');
    m.rtcState(id, 'callee', 'connected');
    expect(m.get(id)!.phase).toBe('connected');
    m.rtcState(id, 'callee', 'failed');
    vi.advanceTimersByTime(21_000);
    expect(m.get(id)!.endReason).toBe('connection-lost');
  });

  it('a caller that vanishes while ringing gets a grace period, then the call is cancelled', () => {
    const { m } = setup();
    const id = started(m.start(iphone, home, 'video')).id;
    m.participantLeft(id, 'caller');
    vi.advanceTimersByTime(5_000);
    m.participantReturned(id, 'caller');
    vi.advanceTimersByTime(20_000);
    expect(m.get(id)!.phase).toBe('ringing');
    m.participantLeft(id, 'caller');
    vi.advanceTimersByTime(10_500);
    expect(m.get(id)!.endReason).toBe('cancelled');
  });

  it('forgets ended calls, allows a new call, ignores unknown ids', () => {
    const { m } = setup();
    const a = started(m.start(iphone, home, 'video'));
    expect(m.answer('nope')).toBe(false);
    expect(m.hangup('nope', 'caller')).toBe(false);
    m.hangup(a.id, 'caller');
    const b = started(m.start(iphone, home, 'video')); // ended calls don't block
    m.hangup(b.id, 'caller');
    vi.advanceTimersByTime(5_100);
    expect(m.calls.size).toBe(0);
  });
});

describe('CallManager — directed calls between devices', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('device → device: correct parties, callee-specific messages', () => {
    const { m, events } = setup();
    const c = started(m.start(macbook, iphone, 'video'));
    expect(c).toMatchObject({ callerId: 'dev-macbook', calleeId: 'dev-iphone', calleeName: 'iPhone' });
    expect(events).toEqual(['ring:dev-iphone:video']); // the app layer only rings natively when calleeId is home
    m.answer(c.id);
    m.hangup(c.id, 'callee');
    expect(m.get(c.id)).toMatchObject({ endReason: 'hangup-callee', endMessage: 'iPhone ended the call.' });
    const d = started(m.start(macbook, iphone, 'audio'));
    m.decline(d.id);
    expect(m.get(d.id)!.endMessage).toBe('iPhone declined the call.');
  });

  it('home can call a device', () => {
    const c = started(setup().m.start(home, iphone, 'audio'));
    expect([c.callerId, c.calleeId]).toEqual([HOME, 'dev-iphone']);
  });

  it('rejects self calls and unreachable (offline) devices', () => {
    expect(setup().m.start(iphone, iphone, 'audio')).toMatchObject({ ok: false, reason: 'forbidden' });
    const r = setup({ isReachable: (p) => p.key !== 'dev-iphone' }).m.start(macbook, iphone, 'audio');
    expect(r).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(!r.ok && r.message).toContain('iPhone isn’t available');
  });

  it('busy is per participant; disjoint pairs may talk concurrently', () => {
    const { m } = setup();
    started(m.start(macbook, iphone, 'video'));
    expect(m.start(home, iphone, 'audio')).toMatchObject({ ok: false, reason: 'busy', message: 'iPhone is already in a call.' });
    expect(m.start(macbook, home, 'audio')).toMatchObject({ ok: false, reason: 'busy', message: 'You’re already in a call.' });
    started(m.start(ipad, home, 'audio'));
    expect(m.start(iphone, home, 'audio')).toMatchObject({ ok: false, reason: 'busy' });
    expect(m.activeCalls()).toHaveLength(2);
    expect(m.activeFor('dev-iphone')!.callerId).toBe('dev-macbook');
  });

  it('a device that vanishes while being rung ends the call as unavailable after the grace period', () => {
    const { m } = setup();
    const id = started(m.start(macbook, iphone, 'audio')).id;
    m.participantLeft(id, 'callee');
    vi.advanceTimersByTime(5_000);
    m.participantReturned(id, 'callee'); // came back (e.g. Safari foregrounded again)
    vi.advanceTimersByTime(10_000);
    expect(m.get(id)!.phase).toBe('ringing');
    m.participantLeft(id, 'callee');
    vi.advanceTimersByTime(10_500);
    expect(m.get(id)).toMatchObject({ phase: 'failed', endReason: 'unavailable' });
  });

  it('per-call timers: ending one call does not cancel another call’s timeout', () => {
    const { m } = setup({ ringTimeoutSec: () => 20 });
    const a = started(m.start(macbook, iphone, 'audio'));
    const b = started(m.start(ipad, home, 'audio'));
    m.hangup(a.id, 'caller');
    vi.advanceTimersByTime(20_500);
    expect(m.get(b.id)!.endReason).toBe('no-answer');
  });

  it('latestFor/sideOf give each participant only its own call', () => {
    const { m } = setup();
    const c = started(m.start(macbook, iphone, 'audio'));
    expect(m.latestFor(HOME)).toBeNull();
    expect(m.sideOf(m.latestFor('dev-iphone')!, 'dev-iphone')).toBe('callee');
    expect(m.sideOf(m.latestFor('dev-macbook')!, 'dev-macbook')).toBe('caller');
    m.hangup(c.id, 'caller');
    vi.advanceTimersByTime(5_100);
    expect(m.latestFor('dev-iphone')).toBeNull();
  });
});
