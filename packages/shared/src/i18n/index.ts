// The i18next singleton lives in its own module (POO-420 A3): both the
// synchronous full-bundle setup and the renderer main window's lazy setup
// initialize it, and renderer modules that only import `{ i18n }` must not
// pin the static message graph into the main window's first-screen closure.
export { setupI18n } from "./setupI18n";
export { i18n, type I18nInstance } from "./instance";
export { setupI18nLazy, clearFailedLanguageLoad, LOCALE_CHUNK_LOAD_TIMEOUT_MS, DEFAULT_UI_LANGUAGE } from "./setupI18nLazy";
export type { SetupI18nLazyOptions, LocaleChunkLoadWrapper } from "./setupI18nLazy";
export {
  SUPPORTED_LANGUAGE_CODES,
  LANGUAGES,
  resolveSupportedLanguage,
} from "./languages";
// POO-420 A3 (rule 15): reads the static message module — main process,
// server-core and CLI only; re-exported so caller import paths are unchanged.
export { translateRegistryMessage } from "./translate-static";
export { STATIC_LOCALE_MESSAGES } from "./messages-static";
export type { LanguageCode, LanguageConfig } from "./languages";
export { getDateLocale } from "./date-locale";
export { LOCALE_REGISTRY } from "./registry";
