// Fails when a build artifact contains a private value of the machine that built it: a value from the
// local deny-list, or a generic pattern (a tailnet name other than an example, a home folder path).
// host-app/scripts/release.sh runs it on the staged server bundle, which includes the built web app;
// the private repository's exporter runs it on the exported tree.
//
// Usage: node scripts/leak-guard.mjs <file or folder>...       exit 0 = clean, 1 = findings
//
// The deny-list lives outside every repository and is never committed: $HOMECALL_DENYLIST, by default
// ~/.homecall-secrets/public-denylist.txt. One value per line (key IDs, tailnet and machine names, the
// user name, addresses), matched case-insensitively in every file's bytes and relative path wherever it
// is not part of a longer word or number. Blank lines and lines starting with # are ignored. A line
// "!<value>" names a public value that contains a denied one, such as a public account name; its
// occurrences are not reported. Hits name the deny-list line, so the values themselves are not printed.
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative } from 'node:path';

const roots = process.argv.slice(2);
if (!roots.length) throw new Error('usage: leak-guard.mjs <file or folder>...');
const listPath = process.env.HOMECALL_DENYLIST || join(homedir(), '.homecall-secrets', 'public-denylist.txt');

// Everything is compared as lower-case latin1, so UTF-8 text and strings inside binaries match alike.
const latin1 = (s) => Buffer.from(s, 'utf8').toString('latin1');
const fold = (s) => latin1(s).toLowerCase();
const deny = [];
const allow = [];
if (existsSync(listPath)) {
  readFileSync(listPath, 'utf8').split('\n').forEach((raw, i) => {
    const v = raw.trim();
    if (!v || v.startsWith('#')) return;
    if (v.startsWith('!')) allow.push(fold(v.slice(1)));
    else deny.push({ line: i + 1, value: fold(v) });
  });
} else {
  console.warn(`WARNING: no deny-list at ${listPath}: this Mac's private values were NOT checked, only the generic patterns.`);
}

const PATTERNS = [
  ['tailnet name', /[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net\b/g, (m) => !/(?:^|\.)(?:example|your-tailnet|tailnet-name)\.ts\.net$/.test(m)],
  ['home folder', /\/users\/([^/\s"'`<>$*{}()[\]\\]+)\//g, (m, name) => !['x', 'you', 'shared'].includes(name)],
];
const isWordChar = (c) => c !== undefined && /[a-z0-9]/.test(c);

function* files(p) {
  const st = lstatSync(p);
  if (st.isSymbolicLink()) return;
  if (!st.isDirectory()) { yield p; return; }
  for (const name of readdirSync(p)) if (name !== '.git') yield* files(join(p, name));
}

// `raw` is latin1 text; generic pattern hits are shown as written there.
function scan(raw, where) {
  const hits = [];
  let text = raw.toLowerCase();
  for (const a of allow) text = text.split(a).join('\0'.repeat(a.length));
  const lineAt = (i) => text.slice(0, i).split('\n').length;
  for (const { line, value } of deny) {
    for (let i = text.indexOf(value); i >= 0; i = text.indexOf(value, i + 1)) {
      const before = isWordChar(value[0]) && isWordChar(text[i - 1]);
      const after = isWordChar(value.at(-1)) && isWordChar(text[i + value.length]);
      if (!before && !after) hits.push(`${where(lineAt(i))}: deny-list line ${line}`);
    }
  }
  for (const [label, re, keep] of PATTERNS) {
    for (const m of text.matchAll(re)) if (keep(...m)) hits.push(`${where(lineAt(m.index))}: ${label}: ${raw.slice(m.index, m.index + m[0].length)}`);
  }
  return hits;
}

const found = [];
let scanned = 0;
for (const root of roots) {
  for (const p of files(root)) {
    scanned++;
    const rel = relative(root, p) || basename(p);
    const shown = p === root ? p : join(root, rel);
    found.push(...scan(latin1(rel), () => `${shown} (path)`));
    found.push(...scan(readFileSync(p).toString('latin1'), (line) => `${shown}:${line}`));
  }
}

console.log(`leak guard: ${scanned} files scanned; deny-list: ${deny.length ? `${deny.length} values from ${listPath}` : 'none'}`);
const findings = [...new Set(found)];
if (findings.length) {
  console.log(`FAIL: ${findings.length} private values found:`);
  for (const f of findings) console.log(`  ${f}`);
  process.exit(1);
}
console.log('OK: no private values found');
