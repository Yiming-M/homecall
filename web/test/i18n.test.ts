import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CATALOGS, homeName, LOCALES, type Locale, matchLocale, setHostName, setLanguagePref, tNode, translate } from '../src/i18n/index.ts';
import { en, type MessageKey } from '../src/i18n/en.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
const keys = Object.keys(en) as MessageKey[];

describe('catalogs', () => {
  it('every language has exactly the English keys, same placeholders, no empty strings', () => {
    for (const { code } of LOCALES) {
      const cat = CATALOGS[code];
      expect(Object.keys(cat).sort(), code).toEqual([...keys].sort());
      for (const k of keys) {
        expect(cat[k].trim().length, `${code} ${k} empty`).toBeGreaterThan(0);
        expect(placeholders(cat[k]), `${code} ${k} placeholders`).toEqual(placeholders(en[k]));
      }
    }
  });

  it('non-English catalogs are actually translated (few strings identical to English)', () => {
    // Brand-only strings (e.g. "TURN ready ({host})" can legitimately stay close to English); everything
    // else should differ. Allow a small budget per language.
    for (const { code } of LOCALES) {
      if (code === 'en') continue;
      const same = keys.filter((k) => CATALOGS[code][k] === en[k] && /[a-z]{4,}\s[a-z]{3,}/i.test(en[k]));
      expect(same.length, `${code} untranslated: ${same.join(', ')}`).toBeLessThanOrEqual(3);
    }
  });

  it('brand names stay untranslated wherever English uses them', () => {
    const brands = ['HomeCall', 'MacBook', 'Tailscale', 'TURN', 'iPhone', 'Safari'];
    for (const { code } of LOCALES) {
      for (const k of keys) {
        if (k === 'native.plist.displayName') continue; // the app's name: 家音 in Chinese
        for (const b of brands) {
          if (en[k].includes(b)) expect(CATALOGS[code][k], `${code} ${k} lost "${b}"`).toContain(b);
        }
      }
    }
  });
});

describe('the host Mac: {home}, and its generic term in one place per language', () => {
  const hostKeys = keys.filter((k) => en[k].includes('{home}'));

  it('every language has its own generic term (home.generic), used nowhere else; no text names a Mac model', () => {
    expect(hostKeys.length).toBeGreaterThan(50);
    for (const { code } of LOCALES) {
      const term = CATALOGS[code]['home.generic'];
      expect(term, code).toMatch(/Mac/);
      if (code !== 'en') expect(term, code).not.toBe(en['home.generic']);
      for (const k of keys) {
        expect(CATALOGS[code][k], `${code} ${k}`).not.toContain('Mac mini');
        if (k !== 'home.generic') expect(CATALOGS[code][k], `${code} ${k} writes the term instead of {home}`).not.toContain(term);
      }
    }
    expect(CATALOGS['en']['home.generic']).toBe('Host Mac');
    expect(CATALOGS['zh-CN']['home.generic']).toBe('主机 Mac');
    expect(CATALOGS['zh-TW']['home.generic']).toBe('主機 Mac');
  });

  it('every text that names the host Mac uses {home} in every language', () => {
    for (const { code } of LOCALES) for (const k of hostKeys) expect(CATALOGS[code][k], `${code} ${k}`).toContain('{home}');
  });

  it('{home} is the name the owner set, else each language’s own term; explicit params win', () => {
    try {
      setHostName('');
      expect(homeName('de')).toBe('Host-Mac');
      expect(translate('en', 'hm.offline')).toBe('Host Mac is offline.');
      // CJK: the catalogs' space around a placeholder goes when the name is CJK too.
      expect(translate('zh-CN', 'err.network')).toBe('无法连接主机 Mac。请检查 Tailscale 是否已连接。');
      expect(translate('zh-TW', 'hm.offline')).toBe('主機 Mac 已離線。');
      expect(translate('ja', 'err.homeBusy')).toBe('ホスト Mac は通話中です。');
      setHostName("Grandma's MacBook");
      expect(translate('en', 'hm.offline')).toBe("Grandma's MacBook is offline.");
      expect(translate('zh-CN', 'err.network')).toBe("无法连接 Grandma's MacBook。请检查 Tailscale 是否已连接。");
      expect(translate('fr', 'hm.keepAwake')).toBe("Empêcher Grandma's MacBook de se mettre en veille");
      expect(translate('ru', 'hm.offline')).toBe("Grandma's MacBook: не в сети.");
      setHostName('奶奶家的 Mac');
      expect(translate('zh-CN', 'err.homeBusy')).toBe('奶奶家的 Mac 正在通话中。');
      expect(translate('zh-CN', 'call.banner.receiverWillOpen')).toBe('家里正在响铃，奶奶家的 Mac 上会打开接收端页面，方便有人接听。');
      expect(translate('en', 'hm.offline', { home: 'X' })).toBe('X is offline.');
      // Placeholders other than {home} are untouched.
      expect(translate('en', 'hm.nameHint', { default: 'Host Mac' })).toBe('Shown on every paired device. Leave it empty to use “Host Mac”.');
    } finally {
      setHostName('');
    }
  });
});

describe('language matching', () => {
  const cases: [string[], Locale][] = [
    [['en-GB'], 'en'],
    [['zh-CN'], 'zh-CN'],
    [['zh-Hans-CN'], 'zh-CN'],
    [['zh'], 'zh-CN'],
    [['zh-Hant-TW'], 'zh-TW'],
    [['zh-HK'], 'zh-TW'],
    [['ja-JP'], 'ja'],
    [['ko-KR'], 'ko'],
    [['es-419'], 'es'],
    [['fr-CA'], 'fr'],
    [['de-AT'], 'de'],
    [['pt-PT'], 'pt-BR'],
    [['it-IT'], 'it'],
    [['ru-RU'], 'ru'],
    [['nl-NL', 'de-DE'], 'de'],
    [['nl-NL'], 'en'],
    [[], 'en'],
  ];
  it.each(cases)('%j → %s', (tags, want) => expect(matchLocale(tags)).toBe(want));
});

describe('translate', () => {
  it('interpolates placeholders and keeps unknown ones visible', () => {
    expect(translate('en', 'end.declined', { name: 'iPhone' })).toBe('iPhone declined the call.');
    expect(translate('en', 'end.declined')).toBe('{name} declined the call.');
    expect(translate('zh-CN', 'end.declined', { name: 'iPhone' })).toContain('iPhone');
  });

  it('CJK: keeps the space next to Latin names, drops it between CJK characters', () => {
    expect(translate('zh-CN', 'end.declined', { name: "Alex's iPhone" })).toBe("Alex's iPhone 拒绝了通话。");
    expect(translate('zh-CN', 'end.declined', { name: '家里' })).toBe('家里拒绝了通话。');
    expect(translate('ja', 'end.busy', { name: '自宅' })).toMatch(/^自宅は/);
    expect(translate('ja', 'end.busy', { name: 'MacBook' })).toMatch(/^MacBook は/);
    expect(translate('zh-TW', 'devices.audioCall', { name: '小明的 iPad' })).toBe('與小明的 iPad 語音通話');
    // other languages untouched
    expect(translate('ko', 'end.declined', { name: '집' })).toContain('집');
  });

  it('CJK: only the spaces next to a placeholder go, also around React nodes (the pairing hint)', () => {
    const hint = () => renderToStaticMarkup(createElement(Fragment, null, tNode('pair.hint', { command: createElement('code', null, 'homecall pair') })));
    try {
      setLanguagePref('zh-CN');
      setHostName('');
      expect(hint()).toMatch(/^在主机 Mac 上运行 <code>homecall pair<\/code> 获取配对码。/);
      setHostName('客厅');
      expect(hint()).toMatch(/^在客厅上运行 <code>/);
      setHostName('Mac mini');
      expect(hint()).toMatch(/^在 Mac mini 上运行 <code>/);
      setHostName('爷爷 奶奶'); // a space inside the name stays
      expect(translate('zh-CN', 'err.homeBusy')).toBe('爷爷 奶奶正在通话中。');
    } finally {
      setHostName('');
      setLanguagePref('auto');
    }
  });
});

describe('keys referenced dynamically or sent by the server exist', () => {
  it('state/path/conn/incoming/media/turn keys', () => {
    const dynamic = [
      ...['Offline', 'Available', 'Calling', 'Ringing', 'Connecting', 'Connected', 'Reconnecting', 'Ended', 'Failed'].map((s) => `state.${s}`),
      ...['tailscale', 'lan', 'zerotier', 'relay', 'other'].map((n) => `path.${n}`),
      ...['online', 'connecting', 'offline', 'unauthorized'].map((c) => `conn.${c}`),
      ...['video', 'audio', 'intercom'].map((m) => `incoming.${m}`),
      ...['mic', 'camera'].flatMap((d) => ['blockedIos', 'blocked', 'notFound', 'busy', 'insecure', 'failed'].map((e) => `media.${d}.${e}`)),
    ];
    for (const k of dynamic) expect(k in en, k).toBe(true);
  });

  it('every i18n key literal in the server and receiver sources is in the catalog', () => {
    const files = ['server/src/app.ts', 'server/src/calls.ts', 'server/src/auth.ts', 'web/src/receiver/ReceiverApp.tsx'];
    const found = new Set<string>();
    for (const f of files) {
      const src = readFileSync(join(ROOT, f), 'utf8');
      for (const m of src.matchAll(/key: (?:[^'\n]*\? )?'((?:err|end|dir|rx)\.[\w.]+)'/g)) found.add(m[1]!);
      for (const m of src.matchAll(/'((?:dir|end)\.[a-zA-Z]+)'/g)) found.add(m[1]!);
    }
    expect(found.size).toBeGreaterThan(20);
    for (const k of found) expect(k in en, `${k} missing from en.ts`).toBe(true);
  });
});

// The public export can leave the client app out (scripts/export-public.sh without --with-client).
describe.skipIf(!existsSync(join(ROOT, 'apple', 'HomeCall')))('native app strings (apple/HomeCall, apple/HomeCallMac)', () => {
  it('the generated Localizable.strings and InfoPlist.strings are up to date (node scripts/gen-apple-strings.mjs)', () => {
    const r = spawnSync(process.execPath, ['scripts/gen-apple-strings.mjs', '--check'], { cwd: ROOT, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    for (const { code } of LOCALES) expect(existsSync(join(ROOT, 'apple/HomeCall/Resources', `${code === 'zh-CN' ? 'zh-Hans' : code === 'zh-TW' ? 'zh-Hant' : code}.lproj/Localizable.strings`)), code).toBe(true);
  });

  it('every key the Swift sources look up is in the catalog', () => {
    const found = new Set<string>();
    for (const dir of [join(ROOT, 'apple', 'HomeCall'), join(ROOT, 'apple', 'HomeCallMac')]) {
      for (const f of readdirSync(dir).filter((n) => n.endsWith('.swift'))) {
        const src = readFileSync(join(dir, f), 'utf8');
        for (const m of src.matchAll(/L10n\.t\((?:[^"()]*\? )?"([\w.]+)"(?: : "([\w.]+)")?/g)) for (const k of [m[1], m[2]]) if (k) found.add(k);
      }
    }
    expect(found.size).toBeGreaterThan(40);
    for (const k of found) if (!k.endsWith('.')) expect(k in en, `${k} missing from en.ts`).toBe(true);
  });
});
