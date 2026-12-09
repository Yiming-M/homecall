// Synthesises HomeCall's ringtone + intercom chime as 16-bit mono WAV files.
// Original sounds (no copyrighted ringtones). Run: node scripts/gen-sounds.mjs
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RATE = 44100;
const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'sounds');

/** Soft marimba-like strike: fundamental + 4x and 10x partials with fast decay. */
function strike(buf, start, freq, amp = 0.5, decay = 3.2) {
  const s0 = Math.floor(start * RATE);
  const len = Math.floor(1.4 * RATE);
  for (let i = 0; i < len && s0 + i < buf.length; i++) {
    const t = i / RATE;
    const attack = Math.min(1, t / 0.004);
    const env = attack * Math.exp(-decay * t);
    const v =
      Math.sin(2 * Math.PI * freq * t) +
      0.25 * Math.exp(-9 * t) * Math.sin(2 * Math.PI * freq * 3.99 * t) +
      0.08 * Math.exp(-20 * t) * Math.sin(2 * Math.PI * freq * 9.9 * t);
    buf[s0 + i] += amp * env * v;
  }
}

function toWav(samples) {
  let peak = 0;
  for (const s of samples) peak = Math.max(peak, Math.abs(s));
  const norm = peak > 0 ? 0.85 / peak : 1;
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s * norm)) * 32767), i * 2));
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

// Ringtone: two bright arpeggio phrases, then a pause. 4 s loop.
const ring = new Float32Array(RATE * 4);
const phrase = [659.25, 830.61, 987.77, 1318.51, 987.77, 1318.51];
for (const offset of [0, 1.0]) {
  phrase.forEach((f, i) => strike(ring, offset + i * 0.11, f, i === 3 || i === 5 ? 0.55 : 0.45));
}

// Intercom chime: gentle two-note "ding-dong" announcing a live voice.
const chime = new Float32Array(Math.floor(RATE * 1.6));
strike(chime, 0, 1046.5, 0.5, 2.6);
strike(chime, 0.32, 783.99, 0.5, 2.2);

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'ringtone.wav'), toWav(ring));
writeFileSync(join(outDir, 'chime.wav'), toWav(chime));
console.log('wrote sounds/ringtone.wav and sounds/chime.wav');
