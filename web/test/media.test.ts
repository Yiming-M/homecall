import { afterEach, describe, expect, it } from 'vitest';
import { permissionState } from '../src/lib/media.ts';

const g = globalThis as { homecallHost?: unknown };

describe('permissionState', () => {
  afterEach(() => {
    delete g.homecallHost;
  });

  it("uses HomeCall Host's macOS permission inside its receiver window", async () => {
    g.homecallHost = { permissions: { microphone: 'granted', camera: 'prompt' } };
    expect(await permissionState('microphone')).toBe('granted');
    expect(await permissionState('camera')).toBe('prompt');
  });

  it("falls back to the browser's own permission query elsewhere", async () => {
    // Node has no navigator.permissions, so the browser path ends in "unknown" here.
    expect(await permissionState('microphone')).toBe('unknown');
  });
});
