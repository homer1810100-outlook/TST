/*
 * Standalone locale preference adapter.
 * Replace this isolated localStorage mock with the host/database adapter later;
 * UI code depends only on getLocale/setLocale.
 */
import { DEFAULT_LOCALE, normalizeLocale } from './catalog.js?v=vf20261226f';

const STORAGE_KEY = 'vf-locale-preference';

export function createLocaleMock(storage) {
  function getStorage() {
    if (storage !== undefined) return storage;
    try { return globalThis.localStorage; } catch { return null; }
  }

  return {
    getLocale() {
      try {
        return normalizeLocale(getStorage()?.getItem(STORAGE_KEY) || DEFAULT_LOCALE);
      } catch {
        return DEFAULT_LOCALE;
      }
    },
    setLocale(locale) {
      const normalized = normalizeLocale(locale);
      try { getStorage()?.setItem(STORAGE_KEY, normalized); } catch { /* optional persistence */ }
      return normalized;
    },
  };
}
