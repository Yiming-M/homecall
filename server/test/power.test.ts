// Keep-awake against the real native helper (native/bin/homecall-audio, built by `npm run build:native`),
// checked with macOS's own list of power assertions (`pmset -g assertions`). Each test uses its own
// assertion name, so the live service and other test runs on this Mac do not interfere.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Power } from '../src/power.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const HELPER = join(ROOT, 'native', 'bin', 'homecall-audio');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Assertion types macOS lists under `name`, e.g. ['PreventSystemSleep', 'PreventUserIdleSystemSleep']. */
function assertions(name: string): string[] {
  const out = execFileSync('/usr/bin/pmset', ['-g', 'assertions'], { encoding: 'utf8' });
  return out
    .split('\n')
    .flatMap((l) => {
      const m = l.match(/\]\s+\S+\s+(\w+) named: "(.*)"/);
      return m && m[2] === name ? [m[1]!] : [];
    })
    .sort();
}

async function until(check: () => boolean, what: string, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (check()) return;
  throw new Error(`timed out: ${what}`);
}

const BOTH = ['PreventSystemSleep', 'PreventUserIdleSystemSleep'];

describe.skipIf(process.platform !== 'darwin' || !existsSync(HELPER))('keep-awake with the native helper (pmset -g assertions)', () => {
  it('the switch holds and releases both assertions; stop() releases them; the power source is reported', async () => {
    const name = `HomeCall test ${process.pid} switch`;
    const power = new Power(HELPER, name);
    power.keepAwake(true);
    power.start();
    await until(() => power.state.assertion === 'held', 'held');
    expect(assertions(name)).toEqual(BOTH);
    expect(power.state.source).not.toBeNull();
    expect(power.state.laptop).not.toBeNull();

    power.keepAwake(false);
    await until(() => power.state.assertion === 'released', 'released');
    expect(assertions(name)).toEqual([]);

    power.keepAwake(true);
    await until(() => power.state.assertion === 'held', 'held again');
    expect(assertions(name)).toEqual(BOTH);
    await power.stop();
    expect(assertions(name)).toEqual([]);
  });

  it('a server killed without cleaning up (SIGKILL) leaves no assertion behind', async () => {
    const name = `HomeCall test ${process.pid} kill`;
    const script = `import { Power } from ${JSON.stringify(join(ROOT, 'server/src/power.ts'))};
      const p = new Power(${JSON.stringify(HELPER)}, ${JSON.stringify(name)});
      p.on('change', () => p.state.assertion === 'held' && console.log('held'));
      p.keepAwake(true);
      p.start();`;
    const server = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    server.stdout.on('data', (d) => (out += d));
    await until(() => out.includes('held'), 'child holds the assertion');
    expect(assertions(name)).toEqual(BOTH);
    server.kill('SIGKILL');
    // The helper sees its stdin close and exits; macOS drops the assertions of an ended process.
    await until(() => assertions(name).length === 0, 'assertions gone after SIGKILL');
  });
});
