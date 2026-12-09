import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Tiny JSON file store with atomic writes and owner-only permissions. */
export class JsonFile<T> {
  readonly path: string;
  private readonly fallback: () => T;

  constructor(dir: string, name: string, fallback: () => T) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.path = join(dir, name);
    this.fallback = fallback;
  }

  read(): T {
    if (!existsSync(this.path)) return this.fallback();
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as T;
    } catch (err) {
      console.error(`[store] ${this.path} unreadable, using defaults:`, (err as Error).message);
      return this.fallback();
    }
  }

  write(value: T): void {
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
    chmodSync(this.path, 0o600);
  }
}
