// Live verification of system-level audio control through the RUNNING HomeCall service.
// It briefly changes real macOS audio settings and restores every one of them:
//   - switches the default output to another device and back
//   - changes volume / mute on a controllable output and restores them
//   - plays a 2-second ringtone at 5 % through the ring output and checks the
//     temporary unmute/volume override is undone afterwards
// Run on the Mac mini:  node test/live/verify-native.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const env = Object.fromEntries(
  readFileSync(join(ROOT, '.env'), 'utf8')
    .split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const BASE = `http://127.0.0.1:${env.HOMECALL_PORT || 47800}`;
const ADMIN = readFileSync(join(ROOT, 'data', 'admin.key'), 'utf8').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? ` — ${detail}` : ''}`);
};

async function call(path, { method, body, token, admin } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (admin) headers['x-homecall-admin'] = ADMIN;
  const r = await fetch(BASE + path, { method: method ?? (body ? 'POST' : 'GET'), headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
}

const { code } = (await call('/api/admin/pair', { body: { role: 'caller' }, admin: true })).body;
const paired = (await call('/api/pair', { body: { code, name: 'native-verification (temporary)' } })).body;
const T = paired.token;
const snap = async () => (await call('/api/session', { token: T })).body.home.native.audio;
const dev = (a, uid) => a.devices.find((d) => d.uid === uid);

try {
  const a0 = await snap();
  const origOut = a0.defaultOutput;
  const origDev = dev(a0, origOut);
  console.log(`Current macOS output: ${origDev.name} (vol ${origDev.outputVolume?.value}, muted ${origDev.outputMute?.value})`);
  check('real Core Audio devices listed', a0.devices.length > 0, a0.devices.map((d) => `${d.name}[${d.transport}]`).join(', '));

  // 1. switch default output and back
  const other = a0.devices.find((d) => d.uid !== origOut && d.canBeDefaultOutput && d.outputVolume?.settable);
  if (other) {
    const r = await call('/api/home/audio/default', { token: T, body: { scope: 'output', uid: other.uid } });
    const a1 = await snap();
    check(`switch macOS output → ${other.name} (verified)`, r.status === 200 && r.body.native.ok && a1.defaultOutput === other.uid);
    const back = await call('/api/home/audio/default', { token: T, body: { scope: 'output', uid: origOut } });
    check(`restore macOS output → ${origDev.name}`, back.body.native.ok && (await snap()).defaultOutput === origOut);

    // 2. volume + mute on that device, restored
    const v0 = other.outputVolume.value;
    const rv = await call('/api/home/audio/volume', { token: T, body: { uid: other.uid, value: 0.42 } });
    check(`set ${other.name} volume to 42% (read back ${rv.body.actual?.toFixed?.(3)})`, rv.status === 200 && rv.body.ok);
    await call('/api/home/audio/volume', { token: T, body: { uid: other.uid, value: v0 } });
    const m0 = other.outputMute?.value;
    if (other.outputMute?.settable) {
      const rm = await call('/api/home/audio/mute', { token: T, body: { uid: other.uid, muted: !m0 } });
      check(`toggle ${other.name} mute (read back ${rm.body.actual})`, rm.status === 200 && rm.body.ok);
      await call('/api/home/audio/mute', { token: T, body: { uid: other.uid, muted: m0 } });
    }
    const a2 = dev(await snap(), other.uid);
    check(`${other.name} volume/mute restored`, Math.abs(a2.outputVolume.value - v0) < 0.02 && a2.outputMute?.value === m0, `${a2.outputVolume.value} / muted ${a2.outputMute?.value}`);
  }

  // 3. devices without software volume are refused honestly
  const fixed = a0.devices.find((d) => d.outputChannels > 0 && d.outputVolume && !d.outputVolume.settable);
  if (fixed) {
    const r = await call('/api/home/audio/volume', { token: T, body: { uid: fixed.uid, value: 0.5 } });
    check(`volume on ${fixed.name} refused (no software control)`, r.status === 400 && r.body.error === 'unsupported', r.body.message);
  }

  // 4. quiet ring test with "make sure it's heard" override + restore
  const settings = (await call('/api/settings', { token: T })).body;
  await call('/api/settings', { token: T, method: 'PATCH', body: { ringVolume: 0.05, ensureAudible: true } });
  const ringUid = settings.ringDevice === 'system' ? origOut : settings.ringDevice;
  const before = dev(await snap(), ringUid);
  const ring = await call('/api/home/ring-test', { token: T, body: { seconds: 2 } });
  await sleep(700);
  const during = dev(await snap(), ringUid);
  check(`native ringtone playing on “${ring.body.device?.name}”`, ring.status === 200 && ring.body.state === 'ringing' && during.running, `Core Audio running=${during.running}`);
  if (before.outputMute?.settable) check('ring temporarily unmuted the output', during.outputMute.value === false, `was muted=${before.outputMute.value}`);
  if (before.outputVolume?.settable) check('ring used the ringtone volume', Math.abs(during.outputVolume.value - 0.05) < 0.02, `${during.outputVolume.value}`);
  await sleep(2600);
  const after = dev(await snap(), ringUid);
  check('volume & mute restored after ringing', Math.abs(after.outputVolume?.value - before.outputVolume?.value) < 0.02 && after.outputMute?.value === before.outputMute?.value, `vol ${after.outputVolume?.value}, muted ${after.outputMute?.value}`);
  check('ringtone stopped (device idle)', !after.running);
  await call('/api/settings', { token: T, method: 'PATCH', body: { ringVolume: settings.ringVolume, ensureAudible: settings.ensureAudible } });
} finally {
  await call(`/api/admin/devices/${paired.device.id}`, { method: 'DELETE', admin: true });
}
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} live checks passed`);
process.exit(failed ? 1 : 0);
