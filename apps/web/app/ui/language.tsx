'use client';
import {useEffect, useId, useSyncExternalStore} from 'react';
import {getLanguage, setLanguage, subscribeLanguage, type Language} from '../lib/language';
import {activitySummary, displayBirthday, displayDate, localeFor, translate, type LocalizedMessage, type TranslationValues} from '../lib/i18n';

export function useI18n() {
  const language = useSyncExternalStore(subscribeLanguage, getLanguage, () => 'en' as const);
  return {
    language,
    t: (message: LocalizedMessage, values?: TranslationValues) => typeof message === 'string' ? translate(message, values, language) : translate(message.message, message.values, language),
    date: (value: string) => displayDate(value, language),
    dateTime: (value: string) => displayDate(value, language, true),
    number: (value: number) => new Intl.NumberFormat(localeFor(language)).format(value),
    money: (cents: number) => new Intl.NumberFormat(localeFor(language), {style:'currency', currency:'USD', maximumFractionDigits:0}).format(cents/100),
    decimal: (value: number) => new Intl.NumberFormat(localeFor(language), {minimumFractionDigits:2, maximumFractionDigits:2}).format(value),
    birthday: (month:number|null, day:number|null, year:number|null) => displayBirthday(month, day, year, language),
    activity: (summary:string) => activitySummary(summary, language),
  };
}

export function LanguageController() {
  const {language} = useI18n();
  useEffect(() => { document.documentElement.lang = getLanguage(); }, [language]);
  return null;
}

export function LanguageSelect() {
  const {language, t} = useI18n();
  const id = useId();
  return <div className="language-select">
    <label htmlFor={id}>{t('Language')}</label>
    <select id={id} value={language} onChange={event => setLanguage(event.target.value as Language)}>
      <option value="en" lang="en">English</option>
      <option value="es" lang="es">Español</option>
    </select>
  </div>;
}
