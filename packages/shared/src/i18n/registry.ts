/**
 * Canonical locale registry — single source of truth for all supported locales.
 *
 * To add a new locale (POO-420 round 2 C2 — the message table needs an
 * EXPLICIT static entry too, nothing here is derived from the JSON files):
 * 1. Create the locale JSON file in ./locales/
 * 2. Add one entry to LOCALE_REGISTRY below, with a `load` dynamic import()
 *    for the messages and the static date-fns locale import
 * 3. Add the language's static message table to ./messages-static.ts
 *    (import the JSON, add the key) — the synchronous consumers (main
 *    process, server-core, CLI, secondary renderer entries) read THAT module,
 *    not this one
 *
 * Everything else (SUPPORTED_LANGUAGE_CODES, LANGUAGES, date locale lookup)
 * is derived automatically. The locale-parity and registry tests catch a
 * missing step.
 *
 * POO-420 A3 (rule 12): the registry no longer STATICALLY imports the locale
 * JSON files. Each language carries a `load()` thunk — a dynamic `import()` —
 * so the bundler emits one lazy chunk per language and the main window loads
 * only the current language plus the English fallback. The message data itself
 * lives outside this module: consumers that need ALL languages synchronously
 * (main process, server-core, CLI, the secondary renderer entries) use
 * `./messages-static`; the renderer main window uses `./setupI18nLazy`, which
 * reads the languages through the `load()` thunks. Only the small date-fns
 * locale objects stay static here — the metadata consumers
 * (preferences / SessionManager / LANGUAGES) never touch the messages.
 */

import type { Locale } from "date-fns";

// ─── date-fns locales ────────────────────────────────────────────────────────
import { enUS } from "date-fns/locale/en-US";
import { es as esDateLocale } from "date-fns/locale/es";
import { zhCN } from "date-fns/locale/zh-CN";
import { ja as jaDateLocale } from "date-fns/locale/ja";
import { hu as huDateLocale } from "date-fns/locale/hu";
import { de as deDateLocale } from "date-fns/locale/de";
import { pl as plDateLocale } from "date-fns/locale/pl";

// ─── Registry ────────────────────────────────────────────────────────────────

interface LocaleEntry {
  nativeName: string;
  dateLocale: Locale;
  /** Lazily load this language's flat message table (one chunk per language). */
  load(): Promise<Record<string, string>>;
}

export const LOCALE_REGISTRY = {
  en: {
    nativeName: "English",
    dateLocale: enUS,
    load: () => import("./locales/en.json").then((m) => m.default as Record<string, string>),
  },
  es: {
    nativeName: "Español",
    dateLocale: esDateLocale,
    load: () => import("./locales/es.json").then((m) => m.default as Record<string, string>),
  },
  "zh-Hans": {
    nativeName: "简体中文",
    dateLocale: zhCN,
    load: () => import("./locales/zh-Hans.json").then((m) => m.default as Record<string, string>),
  },
  ja: {
    nativeName: "日本語",
    dateLocale: jaDateLocale,
    load: () => import("./locales/ja.json").then((m) => m.default as Record<string, string>),
  },
  hu: {
    nativeName: "Magyar",
    dateLocale: huDateLocale,
    load: () => import("./locales/hu.json").then((m) => m.default as Record<string, string>),
  },
  de: {
    nativeName: "Deutsch",
    dateLocale: deDateLocale,
    load: () => import("./locales/de.json").then((m) => m.default as Record<string, string>),
  },
  pl: {
    nativeName: "Polski",
    dateLocale: plDateLocale,
    load: () => import("./locales/pl.json").then((m) => m.default as Record<string, string>),
  },
} satisfies Record<string, LocaleEntry>;

export type LanguageCode = keyof typeof LOCALE_REGISTRY;
