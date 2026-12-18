import { i18n, type I18nInstance } from "./instance";
import type { InitOptions } from "i18next";
import { STATIC_LOCALE_MESSAGES } from "./messages-static";
import { SUPPORTED_LANGUAGE_CODES } from "./languages";

// Safe as a boolean guard because init is synchronous (initImmediate: false).
// If async init is ever needed, replace with a promise-based singleton.
let initialized = false;

/**
 * Initialize i18next with ALL bundled translations, synchronously.
 * Call once at app startup. Pass `plugins` to add framework integrations
 * (e.g. initReactI18next for React apps, LanguageDetector for browser apps).
 *
 * POO-420 A3: the resources now come from the static message module
 * (`./messages-static`), not the registry — the registry carries per-language
 * lazy loaders so the renderer MAIN window can load only the current language
 * (see ./setupI18nLazy). The resources object is built INSIDE this function,
 * not at module scope: this module is re-exported from the i18n index, and
 * keeping its top level free of side effects lets the bundler drop the whole
 * static message graph from entries that never call `setupI18n` (the main
 * window) instead of dragging all seven languages back into their closure.
 */
export function setupI18n(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  plugins: any[] = [],
): I18nInstance {
  if (initialized) return i18n;

  let instance = i18n;
  for (const plugin of plugins) {
    instance = instance.use(plugin);
  }

  instance.init({
    resources: Object.fromEntries(
      Object.entries(STATIC_LOCALE_MESSAGES).map(([code, messages]) => [
        code,
        { translation: messages },
      ]),
    ),
    fallbackLng: "en",
    supportedLngs: [...SUPPORTED_LANGUAGE_CODES],
    interpolation: { escapeValue: false },
    initImmediate: false, // synchronous init — resources are bundled inline
    detection: {
      order: ["localStorage", "navigator"],
      caches: ["localStorage"],
      lookupLocalStorage: "i18nextLng",
    },
  } as InitOptions);

  initialized = true;
  return i18n;
}
