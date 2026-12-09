import { Languages } from 'lucide-react';
import { type LanguagePref, LOCALES, systemLocale, useLanguage, useT } from './i18n/index.ts';

/** Language menu: "Automatic (…)" follows the browser/OS language; any other choice is remembered on this device. */
export function LanguageSelect({ className }: { className?: string }) {
  const t = useT();
  const { pref, setPref } = useLanguage();
  const auto = LOCALES.find((l) => l.code === systemLocale())?.name ?? 'English';
  return (
    <select className={className} aria-label={t('lang.label')} value={pref} onChange={(e) => setPref(e.target.value as LanguagePref)}>
      <option value="auto">{t('lang.auto', { language: auto })}</option>
      {LOCALES.map((l) => (
        <option key={l.code} value={l.code} lang={l.code}>
          {l.name}
        </option>
      ))}
    </select>
  );
}

/** Compact inline variant (globe icon + menu) for the pairing screen. */
export function LanguageInline() {
  return (
    <label className="lang-inline">
      <Languages size={15} aria-hidden="true" />
      <LanguageSelect />
    </label>
  );
}
