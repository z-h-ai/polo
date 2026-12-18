/**
 * The seven UI languages' message bundles, STATICALLY imported.
 *
 * POO-420 A3 (rules 13/15): only consumers that must read ANY language
 * synchronously — the Electron main process, server-core, the CLI, apps/webui,
 * apps/viewer and the secondary renderer entry windows (browser toolbar /
 * empty state / area, canvas popout, playground) — may reach this module,
 * through the synchronous `setupI18n` or `translateRegistryMessage`.
 * The renderer MAIN window's dependency graph must NOT reach it: its entry
 * imports the registry's per-language `load()` thunks instead, so every
 * language stays out of the first-screen static closure (rule 16's gate —
 * the Vite MANIFEST assertion `assertLocaleLazyChunksOutsideFirstScreenClosure`
 * — fails when a locale pack's output ends up inside the closure. It is the
 * JS gate and not the sourcemap scan that catches this: over Vite's JSON
 * threshold a locale pack is in no chunk map's `sources` at all).
 */

import enMessagesRaw from "./locales/en.json";
import esMessagesRaw from "./locales/es.json";
import zhHansMessagesRaw from "./locales/zh-Hans.json";
import jaMessagesRaw from "./locales/ja.json";
import huMessagesRaw from "./locales/hu.json";
import deMessagesRaw from "./locales/de.json";
import plMessagesRaw from "./locales/pl.json";
import type { LanguageCode } from "./registry";

const enMessages: Record<string, string> = enMessagesRaw;
const esMessages: Record<string, string> = esMessagesRaw;
const zhHansMessages: Record<string, string> = zhHansMessagesRaw;
const jaMessages: Record<string, string> = jaMessagesRaw;
const huMessages: Record<string, string> = huMessagesRaw;
const deMessages: Record<string, string> = deMessagesRaw;
const plMessages: Record<string, string> = plMessagesRaw;

/** Every registered language's flat message table, keyed by language code. */
export const STATIC_LOCALE_MESSAGES: Record<LanguageCode, Record<string, string>> = {
  en: enMessages,
  es: esMessages,
  "zh-Hans": zhHansMessages,
  ja: jaMessages,
  hu: huMessages,
  de: deMessages,
  pl: plMessages,
};
