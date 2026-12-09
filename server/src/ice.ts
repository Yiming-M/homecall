import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { networkInterfaces } from 'node:os';

/** coturn "use-auth-secret" (TURN REST API) time-limited credentials. */
export function turnCredentials(secret: string, deviceId: string, ttlSec: number, now = Date.now()) {
  const username = `${Math.floor(now / 1000) + ttlSec}:${deviceId}`;
  const credential = createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential };
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!/^\d{1,3}$/.test(p) || v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

export function cidrContains(cidr: string, ip: string): boolean {
  const [base, bitsRaw] = cidr.split('/');
  const bits = Number(bitsRaw ?? 32);
  const a = ipv4ToInt(base ?? '');
  const b = ipv4ToInt(ip);
  if (a === null || b === null || !(bits >= 0 && bits <= 32)) return false;
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

/** "candidate:842163049 1 udp 1677729535 100.64.0.40 52311 typ srflx ..." -> "100.64.0.40" */
export function candidateAddress(candidate: string): string | null {
  const parts = candidate.replace(/^a=/, '').trim().split(/\s+/);
  return parts.length >= 8 && parts[0]?.startsWith('candidate:') ? (parts[4] ?? null) : null;
}

export function isBlockedCandidate(candidate: string, blocked: string[]): boolean {
  if (!blocked.length) return false;
  const addr = candidateAddress(candidate);
  return addr !== null && blocked.some((c) => cidrContains(c, addr));
}

export function filterSdpCandidates(sdp: string, blocked: string[]): string {
  if (!blocked.length) return sdp;
  return sdp
    .split('\r\n')
    .filter((line) => !(line.startsWith('a=candidate:') && isBlockedCandidate(line, blocked)))
    .join('\r\n');
}

/** ZeroTier interfaces on macOS are "feth*"; block their subnets so ICE does not mix networks. */
export function detectZeroTierCidrs(): string[] {
  const out: string[] = [];
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    if (!name.startsWith('feth') && !name.startsWith('zt')) continue;
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || !a.cidr) continue;
      const [ip, bits] = a.cidr.split('/');
      const n = ipv4ToInt(ip ?? '');
      const b = Number(bits);
      if (n === null) continue;
      const mask = b === 0 ? 0 : (0xffffffff << (32 - b)) >>> 0;
      const net = (n & mask) >>> 0;
      out.push(`${[24, 16, 8, 0].map((s) => (net >>> s) & 255).join('.')}/${b}`);
    }
  }
  return out;
}

/**
 * The Mac App Store/standalone Tailscale.app binary only acts as a CLI when it sees TERM or
 * TAILSCALE_BE_CLI; under launchd neither is set and it tries to start the GUI instead.
 */
const tailscaleEnv = () => ({ ...process.env, TAILSCALE_BE_CLI: '1' });

export function detectTailscaleIPv4(bin: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, ['ip', '-4'], { timeout: 4000, env: tailscaleEnv() }, (err, stdout) => {
      const ip = stdout?.trim().split('\n')[0]?.trim();
      resolve(!err && ip && cidrContains('100.64.0.0/10', ip) ? ip : null);
    });
  });
}

export function detectTailscaleDnsName(bin: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, ['status', '--json'], { timeout: 4000, maxBuffer: 8 * 1024 * 1024, env: tailscaleEnv() }, (err, stdout) => {
      try {
        const name = JSON.parse(stdout).Self?.DNSName as string | undefined;
        resolve(!err && name ? name.replace(/\.$/, '') : null);
      } catch {
        resolve(null);
      }
    });
  });
}
