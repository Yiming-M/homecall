import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import type { RingStatus } from '../../shared/protocol.ts';
import type { NativeAudio } from './native.ts';

type Json = Record<string, any>;

/** Spawns a helper subcommand that reports JSON events on stdout and stops when stdin closes. */
class HelperProcess extends EventEmitter {
  readonly child: ChildProcessWithoutNullStreams;
  exited = false;
  constructor(helper: string, args: string[]) {
    super();
    this.child = spawn(helper, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      try {
        this.emit('event', JSON.parse(line));
      } catch {
        /* ignore */
      }
    });
    this.child.stderr.on('data', () => {});
    this.child.on('exit', (code) => {
      this.exited = true;
      this.emit('exit', code);
    });
    this.child.stdin.on('error', () => {});
  }

  /** Resolves with the first event (or rejects if the process dies / times out first). */
  first(timeoutMs = 4000): Promise<Json> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Native helper did not respond')), timeoutMs);
      this.once('event', (e) => {
        clearTimeout(t);
        resolve(e);
      });
      this.once('exit', () => {
        clearTimeout(t);
        reject(new Error('Native helper exited unexpectedly'));
      });
    });
  }

  send(line: string): void {
    if (!this.exited) this.child.stdin.write(`${line}\n`);
  }

  close(): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.child.kill('SIGTERM');
        resolve();
      }, 2000);
      this.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      this.child.stdin.end();
    });
  }
}

export interface RingRequest {
  sound: 'ring' | 'chime';
  deviceUid: string | null; // null = current macOS default output
  volume: number; // 0..1
  ensureAudible: boolean;
  timeoutSec: number;
}

/**
 * Native ringing + "keep it audible" overrides. Only one ringtone can play at a time,
 * and any temporary volume/mute change is undone by the helper itself when its stdin
 * closes, so a crashed backend cannot leave the host Mac at ringing volume.
 */
export class Ringer extends EventEmitter {
  status: RingStatus = { state: 'idle' };
  private ring: HelperProcess | null = null;
  private override: HelperProcess | null = null;
  private overrideUid: string | null = null;
  private overrideOriginal: { volume: number | null; muted: boolean | null } | null = null;
  private generation = 0;
  private chain: Promise<unknown> = Promise.resolve();

  /** Serialises all ring/override operations so overlapping requests can never interleave. */
  private queue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private readonly native: NativeAudio;
  private readonly sounds: { ring: string; chime: string };
  constructor(native: NativeAudio, sounds: { ring: string; chime: string }) {
    super();
    this.native = native;
    this.sounds = sounds;
  }

  get available(): boolean {
    return this.native.available;
  }

  private set(status: RingStatus): void {
    this.status = status;
    this.emit('change', status);
  }

  start(req: RingRequest): Promise<RingStatus> {
    this.generation++; // invalidate an in-flight start immediately
    return this.queue(() => this._start(req));
  }

  stopRing(): Promise<void> {
    this.generation++;
    return this.queue(() => this._stopRing());
  }

  holdForCall(uid: string | null): Promise<void> {
    return this.queue(() => this._holdForCall(uid));
  }

  releaseAudible(): Promise<void> {
    return this.queue(() => this._releaseAudible());
  }

  shutdown(): Promise<void> {
    this.generation++;
    return this.queue(async () => {
      await this._stopRing();
      await this._releaseAudible();
    });
  }

  private async _start(req: RingRequest): Promise<RingStatus> {
    await this._stopRing();
    const gen = ++this.generation;
    if (!this.available) {
      this.set({ state: 'failed', sound: req.sound, error: 'Native helper missing — cannot ring natively.' });
      return this.status;
    }
    const uid = req.deviceUid ?? this.native.snapshot?.audio.defaultOutput ?? null;
    const dev = uid ? this.native.device(uid) : undefined;
    let gain = req.volume;
    let override: RingStatus['override'] = null;
    if (req.ensureAudible && uid) {
      const canSetVolume = Boolean(dev?.outputVolume?.settable);
      const applied = await this.applyOverride(uid, { volume: canSetVolume ? req.volume : null });
      if (applied) {
        override = applied;
        // The device itself is now at the ringing level, so play the file at full scale.
        if (canSetVolume && applied.current.volume !== null) gain = 1;
      }
    }
    const args = ['ring', '--file', req.sound === 'chime' ? this.sounds.chime : this.sounds.ring, '--uid', uid ?? 'default', '--gain', gain.toFixed(3), '--timeout', String(req.timeoutSec + 5)];
    if (req.sound === 'chime') args.push('--once');
    const proc = new HelperProcess(this.native.helper, args);
    this.ring = proc;
    try {
      const ev = await proc.first();
      if (gen !== this.generation) return this.status;
      if (ev.event !== 'playing') throw new Error(ev.error?.message ?? 'Ringtone failed to start');
      this.set({ state: 'ringing', sound: req.sound, device: ev.device, startedAt: Date.now(), error: null, override });
    } catch (err) {
      this.ring = null;
      if (req.sound === 'ring') await this._releaseAudible();
      this.set({ state: 'failed', sound: req.sound, error: (err as Error).message, override: null });
      return this.status;
    }
    proc.on('event', (e: Json) => {
      if (e.event === 'stopped' && gen === this.generation) {
        this.ring = null;
        this.set({ state: 'idle' });
        this.emit('stopped', e.reason);
      }
    });
    proc.on('exit', () => {
      if (this.ring === proc) this.ring = null;
      if (gen === this.generation && this.status.state === 'ringing') this.set({ state: 'idle' });
    });
    return this.status;
  }

  private async _stopRing(): Promise<void> {
    const r = this.ring;
    this.ring = null;
    if (r) await r.close();
    if (this.status.state !== 'idle') this.set({ state: 'idle' });
  }

  /**
   * During an active call keep the call's output device audible: unmuted and at the user's
   * normal level (or 50 % if it was nearly silent). Restored when the call ends.
   */
  private async _holdForCall(uid: string | null): Promise<void> {
    if (!uid) return;
    const dev = this.native.device(uid);
    if (!dev) return;
    if (this.override && this.overrideUid === uid && this.overrideOriginal) {
      const orig = this.overrideOriginal.volume;
      if (dev.outputVolume?.settable) this.override.send(`volume ${orig !== null && orig >= 0.2 ? orig : 0.5}`);
      return;
    }
    await this._releaseAudible();
    const vol = dev.outputVolume?.value ?? null;
    const muted = dev.outputMute?.value === true;
    const tooQuiet = dev.outputVolume?.settable && vol !== null && vol < 0.2;
    if (muted || tooQuiet) await this.applyOverride(uid, { volume: tooQuiet ? 0.5 : null });
  }

  /** Remember that the user deliberately changed the level, so we don't undo it later. */
  userChanged(uid: string, what: 'volume' | 'mute'): void {
    if (this.override && this.overrideUid === uid) this.override.send(what === 'volume' ? 'keep-volume' : 'keep-mute');
  }

  private async _releaseAudible(): Promise<void> {
    const o = this.override;
    this.override = null;
    this.overrideUid = null;
    this.overrideOriginal = null;
    if (o) await o.close();
  }

  private async applyOverride(uid: string, opts: { volume: number | null }): Promise<RingStatus['override']> {
    if (this.override && this.overrideUid === uid) {
      if (opts.volume !== null) this.override.send(`volume ${opts.volume.toFixed(3)}`);
      const dev = this.native.device(uid);
      return {
        deviceName: dev?.name ?? null,
        original: this.overrideOriginal ?? { volume: null, muted: null },
        current: { volume: opts.volume, muted: false },
        notes: [],
      };
    }
    await this._releaseAudible();
    const args = ['override', '--uid', uid, '--unmute'];
    if (opts.volume !== null) args.push('--volume', opts.volume.toFixed(3));
    const proc = new HelperProcess(this.native.helper, args);
    try {
      const ev = await proc.first();
      if (ev.event !== 'applied') throw new Error(ev.error?.message ?? 'override failed');
      this.override = proc;
      this.overrideUid = uid;
      this.overrideOriginal = ev.original;
      proc.on('exit', () => {
        if (this.override === proc) {
          this.override = null;
          this.overrideUid = null;
          this.overrideOriginal = null;
        }
      });
      return { deviceName: ev.device?.name ?? null, original: ev.original, current: ev.current, notes: ev.notes ?? [] };
    } catch (err) {
      console.error('[ringer] override failed:', (err as Error).message);
      await proc.close();
      return null;
    }
  }
}
