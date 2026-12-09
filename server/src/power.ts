import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { PowerState } from '../../shared/protocol.ts';

/**
 * Keep-awake (settings.keepAwake). The native helper's `power` command reports the power source and the
 * lid, and on request holds power assertions that prevent idle system sleep (and system sleep on AC
 * power) while letting the display sleep. The assertions belong to the helper process, so macOS drops
 * them when it ends: on stop(), when this process dies (the helper sees its stdin close), or on a crash.
 */
export class Power extends EventEmitter {
  state: PowerState = { laptop: null, source: null, batteryPercent: null, lidClosed: null, lidSleeps: null, assertion: 'released', error: null };
  private child: ChildProcessWithoutNullStreams | null = null;
  private wanted = false;
  private stopped = false;
  private restartDelay = 1000;

  readonly helper: string;
  /** Shown by `pmset -g assertions`; says which HomeCall instance holds the assertion. */
  readonly name: string;
  constructor(helper: string, name: string) {
    super();
    this.helper = helper;
    this.name = name;
  }

  start(): void {
    this.stopped = false;
    if (!existsSync(this.helper)) return this.apply();
    const child = spawn(this.helper, ['power', '--name', this.name], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    createInterface({ input: child.stdout }).on('line', (line) => {
      let msg: Record<string, any>;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.type === 'power') {
        this.restartDelay = 1000;
        const { laptop, source, batteryPercent, lidClosed, lidSleeps } = msg;
        this.set({ laptop, source, batteryPercent, lidClosed, lidSleeps });
      } else if (msg.type === 'assertion') {
        this.set({ assertion: msg.held ? 'held' : msg.error ? 'failed' : 'released', error: msg.error ?? null });
      }
    });
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => {});
    child.on('exit', (code) => {
      this.child = null;
      if (this.stopped) return;
      // The process is gone, and with it any assertion it held.
      this.set({ assertion: this.wanted ? 'failed' : 'released', error: this.wanted ? `Power helper exited (code ${code}); restarting` : null });
      setTimeout(() => this.start(), this.restartDelay).unref();
      this.restartDelay = Math.min(this.restartDelay * 2, 30_000);
    });
    this.apply();
  }

  /** Hold (true) or release (false) the assertions. */
  keepAwake(on: boolean): void {
    this.wanted = on;
    this.apply();
  }

  private apply(): void {
    if (this.child) this.child.stdin.write(this.wanted ? 'hold\n' : 'release\n');
    else if (!existsSync(this.helper)) {
      this.set({ assertion: this.wanted ? 'failed' : 'released', error: this.wanted ? 'Native helper not built (run npm run build:native)' : null });
    }
  }

  /** Releases the assertions and ends the helper. */
  stop(): Promise<void> {
    this.stopped = true;
    const child = this.child;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(() => child.kill('SIGTERM'), 2000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      child.stdin.end();
    });
  }

  private set(p: Partial<PowerState>): void {
    const next = { ...this.state, ...p };
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    const before = this.state;
    this.state = next;
    if (next.assertion !== before.assertion || next.error !== before.error) {
      console.log(`[power] keep-awake ${next.assertion}${next.error ? `: ${next.error}` : ''}`);
    }
    if (next.source !== before.source || next.lidClosed !== before.lidClosed) {
      console.log(`[power] ${next.source ?? 'unknown source'}${next.batteryPercent !== null ? ` ${next.batteryPercent}%` : ''}${next.lidClosed !== null ? `, lid ${next.lidClosed ? 'closed' : 'open'}` : ''}`);
    }
    this.emit('change');
  }
}
