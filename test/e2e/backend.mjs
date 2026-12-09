// Shared by the E2E runners: a free port for the test backend, and proof that the backend answering
// on it is the one this run started (not the live service or another test run).
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

/** A TCP port that is free on 127.0.0.1 right now (picked by the OS). */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/**
 * Waits for `base` to answer, then checks it is `child`: the admin key lives in this run's fresh
 * data dir, so any other backend on that port rejects it.
 */
export async function waitForOwnBackend(base, dataDir, child) {
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`test backend exited (${child.exitCode ?? child.signalCode}) before answering on ${base}`);
    const up = await fetch(`${base}/api/health`).then((r) => r.ok, () => false);
    if (up) {
      const key = readFileSync(join(dataDir, 'admin.key'), 'utf8').trim();
      const r = await fetch(`${base}/api/admin/status`, { headers: { 'x-homecall-admin': key } });
      if (!r.ok) throw new Error(`${base} answers, but it is not the backend this test started (admin key rejected: ${r.status})`);
      return;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`test backend did not start on ${base}`);
}
