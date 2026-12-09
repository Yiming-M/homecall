import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Auth, normaliseCode } from '../src/auth.ts';
import { candidateAddress, cidrContains, filterSdpCandidates, isBlockedCandidate, turnCredentials } from '../src/ice.ts';

const tmp = () => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'homecall-test-'));

describe('Auth', () => {
  it('pairs with a one-time code and verifies the token', () => {
    const dir = tmp();
    const a = new Auth(dir);
    const { code } = a.createPairingCode('caller');
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    const r = a.pair(code.toLowerCase().replace(/(.{4})/, '$1-'), "Alex's iPhone", 'UA');
    if ('error' in r) throw new Error(r.error);
    expect(r.device.role).toBe('caller');
    expect(a.verify(r.token)?.id).toBe(r.device.id);
    expect(a.verify('x'.repeat(43))).toBeNull();
    // single use
    expect(a.pair(code, 'again', null)).toHaveProperty('error');
    // token persisted only as a hash, file owner-only
    const file = readFileSync(join(dir, 'devices.json'), 'utf8');
    expect(file).not.toContain(r.token);
    expect(statSync(join(dir, 'devices.json')).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'admin.key')).mode & 0o777).toBe(0o600);
    // survives restart
    expect(new Auth(dir).verify(r.token)?.name).toBe("Alex's iPhone");
  });

  it('stores the platform sent at pairing; a devices.json from before protocol 1 loads as is', () => {
    const dir = tmp();
    // A 0.6.1 record: no platform field.
    const legacy = { id: '0a1b2c3d4e5f6071', name: 'Old iPhone', role: 'caller', tokenHash: createHash('sha256').update('legacy-token-0123456789').digest('hex'), createdAt: 1, lastSeenAt: 2, userAgent: 'Mozilla/5.0 (iPhone)' };
    writeFileSync(join(dir, 'devices.json'), JSON.stringify({ devices: [legacy] }), { mode: 0o600 });
    const a = new Auth(dir);
    expect(a.verify('legacy-token-0123456789')?.id).toBe(legacy.id);
    const r = a.pair(a.createPairingCode('caller').code, 'Kitchen iPad', 'HomeCall/1.0', 'ipados');
    if ('error' in r) throw new Error(r.error);
    const saved = JSON.parse(readFileSync(join(dir, 'devices.json'), 'utf8')).devices;
    expect(saved[0]).not.toHaveProperty('platform');
    expect(saved[1]).toMatchObject({ name: 'Kitchen iPad', platform: 'ipados' });
    expect(new Auth(dir).list().map((d) => d.platform)).toEqual([undefined, 'ipados']);
  });

  it('revokes devices and rate-limits failed attempts', () => {
    const a = new Auth(tmp());
    const { code } = a.createPairingCode('home');
    const r = a.pair(code, 'Mac mini', null);
    if ('error' in r) throw new Error(r.error);
    expect(r.device.role).toBe('home');
    expect(a.revoke(r.device.id)).toBe(true);
    expect(a.verify(r.token)).toBeNull();
    for (let i = 0; i < 20; i++) a.pair('WRONGCODE', 'x', null);
    const good = a.createPairingCode('caller').code;
    expect(a.pair(good, 'x', null)).toMatchObject({ error: expect.stringContaining('Too many') });
  });

  it('admin key check is exact', () => {
    const a = new Auth(tmp());
    expect(a.verifyAdmin(a.adminKey)).toBe(true);
    expect(a.verifyAdmin(`${a.adminKey}x`)).toBe(false);
    expect(a.verifyAdmin('')).toBe(false);
  });

  it('normalises codes', () => {
    expect(normaliseCode(' ab-cd ef12 ')).toBe('ABCDEF12');
  });
});

describe('ICE helpers', () => {
  it('CIDR matching', () => {
    expect(cidrContains('100.64.0.0/10', '100.64.0.10')).toBe(true);
    expect(cidrContains('100.64.0.0/10', '100.128.0.1')).toBe(false);
    expect(cidrContains('10.147.17.0/24', '10.147.17.202')).toBe(true);
    expect(cidrContains('10.147.17.0/24', '10.147.18.1')).toBe(false);
    expect(cidrContains('10.147.17.0/24', 'fd7a::1')).toBe(false);
  });

  it('parses and filters candidates (ZeroTier dropped, Tailscale kept)', () => {
    const zt = 'candidate:1 1 udp 2122260223 10.147.17.202 55555 typ host generation 0';
    const ts = 'candidate:2 1 udp 2122194687 100.64.0.10 55556 typ host generation 0';
    expect(candidateAddress(zt)).toBe('10.147.17.202');
    expect(isBlockedCandidate(zt, ['10.147.17.0/24'])).toBe(true);
    expect(isBlockedCandidate(ts, ['10.147.17.0/24'])).toBe(false);
    const sdp = ['v=0', `a=${zt}`, `a=${ts}`, 'a=end-of-candidates', ''].join('\r\n');
    const out = filterSdpCandidates(sdp, ['10.147.17.0/24']);
    expect(out).not.toContain('10.147.17.202');
    expect(out).toContain('100.64.0.10');
    expect(filterSdpCandidates(sdp, [])).toBe(sdp);
  });

  it('creates coturn REST-API credentials', () => {
    const now = Date.UTC(2026, 10, 23);
    const { username, credential } = turnCredentials('s3cret', 'dev1', 3600, now);
    expect(username).toBe(`${now / 1000 + 3600}:dev1`);
    expect(credential).toBe(createHmac('sha1', 's3cret').update(username).digest('base64'));
  });
});
