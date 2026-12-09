// Rate-limit counters and revocations. In the Worker each key is one Durable Object (strongly consistent, see
// worker.ts); tests and local runs use MemoryState. Both apply the same record logic (`applyHit`).

export interface Limit {
  windowSec: number;
  max: number;
}

/** One key's stored record: a fixed-window counter per limit, and when its handles were last revoked. */
export interface KeyRecord {
  windows: Record<string, { start: number; count: number }>;
  /** Handles of this token issued before this time (ms) are refused. 0: never revoked. */
  revokedBefore: number;
}

export interface HitResult {
  allowed: boolean;
  revokedBefore: number;
}

export interface RelayState {
  /** Counts one request for `key`. Not allowed (and not counted) when a limit is already reached. */
  hit(key: string, limits: readonly Limit[], now: number): Promise<HitResult>;
  /** Revokes the key's handles issued up to `at`. */
  revoke(key: string, at: number): Promise<void>;
}

export const emptyRecord = (): KeyRecord => ({ windows: {}, revokedBefore: 0 });

export function applyHit(r: KeyRecord, limits: readonly Limit[], now: number): HitResult {
  for (const l of limits) {
    const w = r.windows[l.windowSec];
    if (!w || now - w.start >= l.windowSec * 1000) r.windows[l.windowSec] = { start: now, count: 0 };
  }
  const allowed = limits.every((l) => r.windows[l.windowSec]!.count < l.max);
  if (allowed) for (const l of limits) r.windows[l.windowSec]!.count++;
  return { allowed, revokedBefore: r.revokedBefore };
}

export class MemoryState implements RelayState {
  readonly records = new Map<string, KeyRecord>();
  private rec(key: string): KeyRecord {
    let r = this.records.get(key);
    if (!r) this.records.set(key, (r = emptyRecord()));
    return r;
  }
  async hit(key: string, limits: readonly Limit[], now: number): Promise<HitResult> {
    return applyHit(this.rec(key), limits, now);
  }
  async revoke(key: string, at: number): Promise<void> {
    const r = this.rec(key);
    r.revokedBefore = Math.max(r.revokedBefore, at);
  }
}
