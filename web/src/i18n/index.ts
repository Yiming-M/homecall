/**
 * Tiny i18n layer (no dependencies). English (`en.ts`) is the source catalog; every other
 * catalog is typed as `Messages`, so a missing or extra key fails `tsc`.
 *
 * - Language = the user's choice (localStorage `homecall.lang`) or, on "auto", the best match
 *   for `navigator.languages`.
 * - `t(key, params)` interpolates `{name}` placeholders. `{home}` is always filled with the host
 *   Mac's display name (`homeName()`), unless `params` give it.
 * - Components call `useT()` so they re-render when the language or the host Mac's name changes.
 */
import { Fragment, createElement, type ReactNode, useSyncExternalStore } from 'react';
import { de } from './de.ts';
import { en, type MessageKey, type Messages } from './en.ts';
import { es } from './es.ts';
import { fr } from './fr.ts';
import { it } from './it.ts';
import { ja } from './ja.ts';
import { ko } from './ko.ts';
import { ptBR } from './pt-BR.ts';
import { ru } from './ru.ts';
import { zhCN } from './zh-CN.ts';
import { zhTW } from './zh-TW.ts';

export type { MessageKey } from './en.ts';

/** Order = order in the language menu. `name` is always shown in the language itself. */
export const LOCALES = [
  { code: 'en', name: 'English' },
  { code: 'zh-CN', name: '简体中文' },
  { code: 'zh-TW', name: '繁體中文' },
  { code: 'ja', name: '日本語' },
  { code: 'ko', name: '한국어' },
  { code: 'es', name: 'Español' },
  { code: 'fr', name: 'Français' },
  { code: 'de', name: 'Deutsch' },
  { code: 'pt-BR', name: 'Português (Brasil)' },
  { code: 'it', name: 'Italiano' },
  { code: 'ru', name: 'Русский' },
] as const;

export type Locale = (typeof LOCALES)[number]['code'];
export type LanguagePref = Locale | 'auto';

export const CATALOGS: Record<Locale, Messages> = { en, 'zh-CN': zhCN, 'zh-TW': zhTW, ja, ko, es, fr, de, 'pt-BR': ptBR, it, ru };

const STORAGE_KEY = 'homecall.lang';

/** Best supported locale for a list of BCP-47 tags (e.g. navigator.languages). */
export function matchLocale(tags: readonly string[]): Locale {
  for (const raw of tags) {
    const tag = raw.toLowerCase();
    const exact = LOCALES.find((l) => l.code.toLowerCase() === tag);
    if (exact) return exact.code;
    const [lang, ...rest] = tag.split('-');
    if (lang === 'zh') {
      // Traditional: zh-Hant, zh-TW, zh-HK, zh-MO. Everything else (zh, zh-Hans, zh-CN, zh-SG) → Simplified.
      return rest.some((p) => ['hant', 'tw', 'hk', 'mo'].includes(p)) ? 'zh-TW' : 'zh-CN';
    }
    if (lang === 'pt') return 'pt-BR';
    const base = LOCALES.find((l) => l.code === lang);
    if (base) return base.code;
  }
  return 'en';
}

const systemTags = (): readonly string[] =>
  typeof navigator === 'undefined' ? ['en'] : navigator.languages?.length ? navigator.languages : [navigator.language ?? 'en'];

function readPref(): LanguagePref {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v && (v === 'auto' || v in CATALOGS)) return v as LanguagePref;
  } catch {
    /* storage unavailable */
  }
  return 'auto';
}

let pref: LanguagePref = readPref();
let locale: Locale = pref === 'auto' ? matchLocale(systemTags()) : pref;
/** The host Mac's name as its owner set it (`home.settings.hostName`); '' = not set. */
let hostName = '';
const listeners = new Set<() => void>();

function apply() {
  locale = pref === 'auto' ? matchLocale(systemTags()) : pref;
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
  for (const f of listeners) f();
}
if (typeof document !== 'undefined') document.documentElement.lang = locale;
if (typeof window !== 'undefined') window.addEventListener('languagechange', () => pref === 'auto' && apply());

export const getLocale = (): Locale => locale;
const getTextKey = () => `${locale}\u0000${hostName}`;

/** Called with every server view (`home.settings.hostName`). */
export function setHostName(name: string): void {
  if (name === hostName) return;
  hostName = name;
  for (const f of listeners) f();
}

/** The host Mac's display name: the one its owner set, else this language's word for "host Mac". */
export function homeName(loc: Locale = locale): string {
  return hostName || CATALOGS[loc]['home.generic'];
}
export const getLanguagePref = (): LanguagePref => pref;
export const systemLocale = (): Locale => matchLocale(systemTags());

export function setLanguagePref(p: LanguagePref): void {
  pref = p;
  try {
    localStorage.setItem(STORAGE_KEY, p);
  } catch {
    /* ignore */
  }
  apply();
}

export function subscribeLocale(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export type Params = Record<string, string | number>;

// Chinese/Japanese catalogs put a space around {placeholders} so Latin names read well ("Alex's iPhone
// 拒绝了通话", "在 Mac mini 上"). A space goes when the filled-in value's end next to it and the character on
// its other side are both CJK ("家里拒绝了通话", "在主机 Mac 上"). Korean is left alone: it spaces words.
const CJK = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303F\\uFF00-\\uFFEF]';
const CJK_START = new RegExp(`^${CJK}`, 'u');
const CJK_END = new RegExp(`${CJK}$`, 'u');
const CJK_LOCALES: readonly Locale[] = ['zh-CN', 'zh-TW', 'ja'];

/**
 * Fills `s`'s placeholders from `value` (null: not text, e.g. a React node). Returns the texts around them and the
 * values, interleaved as in `s`; in Chinese and Japanese without the spaces described above.
 */
function fill<V>(loc: Locale, s: string, value: (name: string) => V, text: (v: V) => string | null): (string | V)[] {
  const parts = s.split(/\{(\w+)\}/g);
  const texts = parts.filter((_, i) => i % 2 === 0);
  const values = parts.filter((_, i) => i % 2 === 1).map(value);
  if (CJK_LOCALES.includes(loc)) {
    const strs = values.map(text);
    strs.forEach((v, i) => {
      if (v === null) return;
      const left = texts[i]!.replace(/[ \u00A0]+$/, '');
      if (left !== texts[i] && CJK_START.test(v) && CJK_END.test(left || (strs[i - 1] ?? ''))) texts[i] = left;
      const right = texts[i + 1]!.replace(/^[ \u00A0]+/, '');
      if (right !== texts[i + 1] && CJK_END.test(v) && CJK_START.test(right || (strs[i + 1] ?? ''))) texts[i + 1] = right;
    });
  }
  return texts.flatMap((t, i) => (i < values.length ? [t, values[i]!] : [t]));
}

/** Translate `key` in `loc` (default: current locale). Unknown placeholders are left visible. */
export function translate(loc: Locale, key: MessageKey, params?: Params): string {
  const s = CATALOGS[loc][key] ?? en[key] ?? key;
  const all = s.includes('{home}') ? { home: homeName(loc), ...params } : params;
  if (!all) return s;
  const str = (k: string) => (k in all ? String(all[k]) : `{${k}}`);
  return fill(loc, s, str, (v) => v).join('');
}

export function t(key: MessageKey, params?: Params): string {
  return translate(locale, key, params);
}

/** Like `t`, but placeholders may be React nodes (e.g. a <code> element inside a sentence). */
export function tNode(key: MessageKey, nodes: Record<string, ReactNode>): ReactNode {
  const s = CATALOGS[locale][key] ?? en[key];
  const all: Record<string, ReactNode> = { home: homeName(), ...nodes };
  const parts = fill(locale, s, (k) => (k in all ? all[k] : `{${k}}`), (v) => (typeof v === 'string' ? v : null));
  return createElement(Fragment, null, ...parts.map((p, i) => (i % 2 === 1 ? createElement(Fragment, { key: i }, p) : p)));
}

export function isMessageKey(k: unknown): k is MessageKey {
  return typeof k === 'string' && k in en;
}

/** Subscribes the calling component to changes of the language and the host Mac's name, and returns `t`. */
export function useT(): typeof t {
  useSyncExternalStore(subscribeLocale, getTextKey, getTextKey);
  return t;
}

export function useLanguage(): { locale: Locale; pref: LanguagePref; setPref: (p: LanguagePref) => void } {
  const loc = useSyncExternalStore(subscribeLocale, getLocale, getLocale);
  const p = useSyncExternalStore(subscribeLocale, getLanguagePref, getLanguagePref);
  return { locale: loc, pref: p, setPref: setLanguagePref };
}

// ---- formatting helpers that depend on the locale -------------------------------------

export function formatPercent(v: number): string {
  return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(v);
}
