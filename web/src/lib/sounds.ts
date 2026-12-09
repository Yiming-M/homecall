/**
 * One shared AudioContext per page. It must be created/resumed inside a user gesture once;
 * after that the page can play tones on its own (ringback, and the in-page incoming ringtone
 * for MacBook/iPhone) — as long as the page stays alive and, on iOS, in the foreground.
 */
type Ctor = typeof AudioContext;
const AudioCtor = (): Ctor | undefined =>
  typeof window === 'undefined' ? undefined : (window.AudioContext ?? (window as unknown as { webkitAudioContext?: Ctor }).webkitAudioContext);

let ctx: AudioContext | null = null;
const listeners = new Set<() => void>();

function ensureContext(): AudioContext | null {
  if (ctx) return ctx;
  const C = AudioCtor();
  if (!C) return null;
  ctx = new C();
  ctx.onstatechange = () => listeners.forEach((f) => f());
  return ctx;
}

/** True when this page can currently make sound without a new gesture. */
export function audioReady(): boolean {
  return ctx?.state === 'running';
}

export function onAudioStateChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Try to resume without a gesture (works after an iOS interruption, or with Chrome engagement). */
export function tryResumeAudio(): void {
  if (ctx && ctx.state !== 'running') void ctx.resume().catch(() => {});
}

/**
 * Unlocks audio playback for this page: must run inside a user gesture. Everything that needs
 * the gesture happens synchronously before the first await (Safari is strict about that).
 */
export async function unlockAudio(el: HTMLMediaElement | null): Promise<boolean> {
  const c = ensureContext();
  let resumed: Promise<unknown> = Promise.resolve();
  try {
    if (c) {
      resumed = c.resume();
      const src = c.createBufferSource();
      src.buffer = c.createBuffer(1, 1, 22050);
      src.connect(c.destination);
      src.start();
    }
  } catch {
    /* ignore */
  }
  let played: Promise<boolean | null> = Promise.resolve(null);
  if (el) {
    el.muted = false;
    if (!el.srcObject) el.srcObject = new MediaStream();
    // play() inside the gesture is what unlocks the element. With an empty stream the promise
    // may stay pending until media arrives, so never block on it — only on a rejection.
    played = el.play().then(
      () => true,
      (e: DOMException) => (e?.name === 'NotAllowedError' ? false : null),
    );
  }
  const timeout = <T,>(p: Promise<T>) => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), 300))]);
  await timeout(resumed.catch(() => {}));
  const r = await timeout(played);
  listeners.forEach((f) => f());
  if (r === false) return false;
  return r === true || audioReady();
}

/** Without a gesture: can this page already play audio? (Chrome remembers engagement.) */
export async function probeAutoplay(): Promise<boolean> {
  const c = ensureContext();
  if (!c) return false;
  if (c.state !== 'running') await Promise.race([c.resume().catch(() => {}), new Promise((r) => setTimeout(r, 200))]);
  return c.state === 'running';
}

interface Note {
  f: number;
  at: number;
  len: number;
  gain: number;
}

/**
 * A repeating tone pattern on the shared context; silently does nothing if audio is locked.
 * All repetitions are scheduled up-front on the audio clock (not with timers), so the ring keeps
 * going in a background tab where browsers throttle setInterval. stop() cuts the master gain.
 */
class Tone {
  private master: GainNode | null = null;
  private retry: ReturnType<typeof setInterval> | null = null;
  private active = false;
  private readonly notes: Note[];
  private readonly period: number;
  private static readonly SPAN_SEC = 90; // longer than any ring timeout
  constructor(notes: Note[], periodMs: number) {
    this.notes = notes;
    this.period = periodMs;
  }

  get playing(): boolean {
    return this.active;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    tryResumeAudio();
    if (!this.schedule()) {
      // Audio not running yet (e.g. resuming after an iOS interruption): try again shortly.
      this.retry = setInterval(() => {
        tryResumeAudio();
        if (this.schedule() && this.retry) {
          clearInterval(this.retry);
          this.retry = null;
        }
      }, 500);
    }
  }

  private schedule(): boolean {
    if (!this.active || !ctx || ctx.state !== 'running') return false;
    const master = ctx.createGain();
    master.connect(ctx.destination);
    this.master = master;
    const t0 = ctx.currentTime + 0.02;
    const periodSec = this.period / 1000;
    for (let start = 0; start < Tone.SPAN_SEC; start += periodSec) {
      for (const n of this.notes) {
        const at = t0 + start + n.at;
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = n.f;
        g.gain.setValueAtTime(0, at);
        g.gain.linearRampToValueAtTime(n.gain, at + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, at + n.len);
        osc.connect(g).connect(master);
        osc.start(at);
        osc.stop(at + n.len + 0.05);
      }
    }
    return true;
  }

  stop(): void {
    this.active = false;
    if (this.retry) clearInterval(this.retry);
    this.retry = null;
    if (this.master && ctx) {
      const m = this.master;
      try {
        m.gain.cancelScheduledValues(ctx.currentTime);
        m.gain.setValueAtTime(0, ctx.currentTime);
      } catch {
        /* ignore */
      }
      setTimeout(() => m.disconnect(), 50); // disconnecting releases every scheduled oscillator
    }
    this.master = null;
  }
}

/** Gentle ringback for the caller while the other side rings. */
export class Ringback extends Tone {
  constructor() {
    super(
      [
        { f: 523.25, at: 0, len: 0.9, gain: 0.08 },
        { f: 659.25, at: 0.18, len: 0.9, gain: 0.08 },
      ],
      3000,
    );
  }
}

/** In-page incoming-call ringtone (MacBook / iPhone). The Mac mini keeps its native ringtone. */
export class Ringtone extends Tone {
  constructor() {
    const phrase = [659.25, 830.61, 987.77, 1318.51];
    super(
      [0, 1].flatMap((rep) => phrase.map((f, i) => ({ f, at: rep * 0.9 + i * 0.11, len: 0.6, gain: 0.22 }))),
      3200,
    );
  }
}
