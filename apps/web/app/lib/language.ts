export const languages = ['en', 'es'] as const;
export type Language = typeof languages[number];
export const languageStorageKey = 'touchlumo.language';
export const languageChangeEvent = 'touchlumo-language-change';
let temporaryLanguage: Language | undefined;

export function normalizeLanguage(value: string | null | undefined): Language {
  return value === 'es' ? 'es' : 'en';
}

export function getLanguage(): Language {
  if (typeof window === 'undefined') return 'en';
  if (temporaryLanguage) return temporaryLanguage;
  try { return normalizeLanguage(window.localStorage.getItem(languageStorageKey)); }
  catch { return normalizeLanguage(document.documentElement.lang); }
}

export function subscribeLanguage(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== languageStorageKey) return;
    temporaryLanguage = undefined;
    listener();
  };
  window.addEventListener(languageChangeEvent, listener);
  window.addEventListener('storage', storage);
  return () => {
    window.removeEventListener(languageChangeEvent, listener);
    window.removeEventListener('storage', storage);
  };
}

export function setLanguage(language: Language) {
  temporaryLanguage = language;
  try {
    window.localStorage.setItem(languageStorageKey, language);
    temporaryLanguage = undefined;
  } catch { /* Keep the selection for this visit if browser storage is blocked. */ }
  document.documentElement.lang = language;
  window.dispatchEvent(new Event(languageChangeEvent));
}

export const languageScript = `(()=>{try{document.documentElement.lang=localStorage.getItem('${languageStorageKey}')==='es'?'es':'en';}catch{}})();`;
