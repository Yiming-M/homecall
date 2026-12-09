import { type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { NativeAudioDevice, NativeSnapshot } from '../../shared/protocol.ts';

/**
 * Thin wrapper around the Swift helper (native/bin/homecall-audio).
 * Arguments are passed as an argv array (never through a shell), and every device UID is
 * checked against the latest Core Audio snapshot before it reaches the helper.
 */
export class NativeAudio extends EventEmitter {
  snapshot: NativeSnapshot | null = null;
  error: string | null = null;
  private watcher: ChildProcessWithoutNullStreams | null = null;
  private stopped = false;
  private restartDelay = 1000;

  readonly helper: string;
  constructor(helper: string) {
    super();
    this.helper = helper;
  }

  get available(): boolean {
    return existsSync(this.helper);
  }

  run(args: string[], timeoutMs = 6000): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (!this.available) return reject(new Error('Native helper not built (run npm run build:native)'));
      execFile(this.helper, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        const lines = stdout.trim().split('\n').filter(Boolean);
        const last = lines.at(-1);
        if (last) {
          try {
            return resolve(JSON.parse(last));
          } catch {
            /* fall through */
          }
        }
        reject(err ?? new Error('Native helper returned no output'));
      });
    });
  }

  async refresh(): Promise<NativeSnapshot> {
    const out = await this.run(['list']);
    const snap = { audio: out.audio, cameras: out.cameras, updatedAt: Date.now() } as NativeSnapshot;
    this.setSnapshot(snap);
    return snap;
  }

  /** Long-running Core Audio / AVFoundation watcher; emits 'snapshot' on any hardware change. */
  startWatching(): void {
    this.stopped = false;
    if (!this.available) {
      this.error = 'Native helper not built (run npm run build:native)';
      this.emit('change');
      return;
    }
    const child = spawn(this.helper, ['watch'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.watcher = child;
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'snapshot') {
          this.restartDelay = 1000;
          this.setSnapshot({ audio: msg.audio, cameras: msg.cameras, updatedAt: Date.now() });
        }
      } catch {
        /* ignore non-JSON noise */
      }
    });
    child.stderr.on('data', () => {}); // AVFoundation may log; keep pipe drained
    child.on('exit', (code) => {
      this.watcher = null;
      if (this.stopped) return;
      this.error = `Device watcher exited (code ${code}); restarting`;
      this.emit('change');
      setTimeout(() => this.startWatching(), this.restartDelay).unref();
      this.restartDelay = Math.min(this.restartDelay * 2, 30_000);
    });
  }

  stop(): void {
    this.stopped = true;
    this.watcher?.stdin.end();
    this.watcher?.kill('SIGTERM');
  }

  private setSnapshot(s: NativeSnapshot): void {
    this.snapshot = s;
    this.error = null;
    this.emit('snapshot', s);
    this.emit('change');
  }

  device(uid: string): NativeAudioDevice | undefined {
    return this.snapshot?.audio.devices.find((d) => d.uid === uid);
  }

  defaultOutput(): NativeAudioDevice | undefined {
    const uid = this.snapshot?.audio.defaultOutput;
    return uid ? this.device(uid) : undefined;
  }

  private requireDevice(uid: string): NativeAudioDevice {
    const d = this.device(uid);
    if (!d) throw new HttpError(404, 'not_found', 'That device is not currently connected to the host Mac.');
    return d;
  }

  async setDefault(scope: 'output' | 'input' | 'system', uid: string) {
    const d = this.requireDevice(uid);
    const eligible =
      scope === 'input' ? d.canBeDefaultInput : scope === 'output' ? d.canBeDefaultOutput : d.canBeDefaultSystemOutput;
    if (!eligible) throw new HttpError(400, 'not_eligible', `${d.name} cannot be used as the ${scope} device.`);
    const out = await this.run(['set-default', '--scope', scope, '--uid', uid]);
    await this.refresh().catch(() => {});
    return out;
  }

  async setVolume(uid: string, value: number) {
    const d = this.requireDevice(uid);
    if (!d.outputVolume?.settable) throw new HttpError(400, 'unsupported', `${d.name} has no software volume control.`);
    const out = await this.run(['set-volume', '--uid', uid, '--value', value.toFixed(3)]);
    await this.refresh().catch(() => {});
    return out;
  }

  async setMute(uid: string, muted: boolean) {
    const d = this.requireDevice(uid);
    if (!d.outputMute?.settable) throw new HttpError(400, 'unsupported', `${d.name} has no software mute control.`);
    const out = await this.run(['set-mute', '--uid', uid, '--muted', muted ? '1' : '0']);
    await this.refresh().catch(() => {});
    return out;
  }
}

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  /** Optional i18n key (web/src/i18n/en.ts) so clients can show `message` in their language. */
  readonly key?: string;
  constructor(status: number, code: string, message: string, key?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.key = key;
  }
}
