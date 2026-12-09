// scripts/homecall must not act on the live service from a development worktree.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'homecall');

/**
 * A copy of the script in a fake checkout: `.git` is a file in a linked worktree and a directory in
 * the main checkout. Stubs come first on PATH and HOME is the temp dir, so whatever the script
 * reaches (launchctl, curl, open, sudo, the LaunchAgent plist) only writes to a log there.
 */
function checkout(kind: 'worktree' | 'main') {
  const root = mkdtempSync(join(tmpdir(), 'homecall-script-'));
  mkdirSync(join(root, 'scripts'));
  copyFileSync(SCRIPT, join(root, 'scripts', 'homecall'));
  if (kind === 'worktree') writeFileSync(join(root, '.git'), 'gitdir: /Users/x/Projects/homecall/.git/worktrees/feature\n');
  else mkdirSync(join(root, '.git'));
  mkdirSync(join(root, 'data'));
  writeFileSync(join(root, 'data', 'admin.key'), 'test-key');
  const bin = join(root, 'stub-bin');
  const log = join(root, 'calls.log');
  mkdirSync(bin);
  for (const cmd of ['launchctl', 'curl', 'open', 'sudo']) {
    writeFileSync(join(bin, cmd), `#!/bin/sh\necho "${cmd} $*" >> "${log}"\n`);
    chmodSync(join(bin, cmd), 0o755);
  }
  const run = (...args: string[]) =>
    spawnSync('/bin/bash', [join(root, 'scripts', 'homecall'), ...args], { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, HOME: root } });
  return { run, calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') };
}

describe('scripts/homecall', () => {
  // serve-on / serve-off pass the same guard, but are left out: if it ever broke, they would call the
  // real Tailscale.app binary (absolute path, not stubbable) and change the live Serve config.
  const guarded = ['', 'start', 'stop', 'restart', 'status', 'pair', 'devices', 'revoke abc', 'open-receiver', 'url', 'allow-turn', 'autostart-on', 'autostart-off'];

  it.each(guarded)('refuses "%s" in a development worktree without touching anything', (cmd) => {
    const c = checkout('worktree');
    const r = c.run(...cmd.split(' ').filter(Boolean));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is a development worktree');
    expect(r.stderr).toContain('/Users/x/Projects/homecall/scripts/homecall');
    expect(c.calls()).toBe('');
  });

  it('acts on the live service (port 47800) unchanged in the main checkout', () => {
    const c = checkout('main');
    const r = c.run('revoke', 'abc');
    expect(r.status, r.stderr).toBe(0);
    expect(c.calls()).toContain('-X DELETE http://127.0.0.1:47800/api/admin/devices/abc');
  });
});
