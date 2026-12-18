import type { InitOptions } from "i18next";
import { i18n, type I18nInstance } from "./instance";
import { LOCALE_REGISTRY, type LanguageCode } from "./registry";
import { SUPPORTED_LANGUAGE_CODES } from "./languages";

/**
 * The i18next backend that reads a language through the registry's lazy
 * `load()` thunk (one dynamic-import chunk per language, POO-420 A3 rule 12).
 * Callback-style (`read(lng, ns, cb)`), the shape i18next detects by arity.
 *
 * A failing language chunk is NEVER fatal (rule 14): the error goes to
 * i18next (which marks the language failed, keeps the fallback language's
 * strings and still resolves init / changeLanguage) and ONE diagnostic
 * console.warn is logged. i18next's own logging stays silent (`debug` off),
 * so this is the only warning a user ever sees. `t()` then falls back to the
 * English strings — never to raw keys while the English fallback itself is
 * intact, and never a thrown error or a blocked startup.
 */
const localeChunkBackend = {
  type: "backend" as const,
  read(
    lng: string,
    _ns: string,
    cb: (err: unknown | null, data: Record<string, string> | null) => void,
  ): void {
    const entry = LOCALE_REGISTRY[lng as LanguageCode];
    if (!entry) {
      const error = new Error(`No locale registered for language "${lng}"`);
      console.warn(`[i18n] language "${lng}" is not in the locale registry; falling back to English`, error);
      cb(error, null);
      return;
    }
    entry.load().then(
      (messages) => cb(null, messages),
      (error: unknown) => {
        console.warn(
          `[i18n] locale chunk for language "${lng}" failed to load; its strings fall back to English`,
          error,
        );
        cb(error, null);
      },
    );
  },
};

/** The POO-41 frozen product default (main.tsx persists it as the stored language). */
export const DEFAULT_UI_LANGUAGE: LanguageCode = "zh-Hans";

// POO-420 A3 (rule 13): the lazy setup must be idempotent — concurrent and
// repeated calls share ONE init. Memoized per instance so unit tests can run
// scenarios against fresh i18next instances.
const pendingInits = new WeakMap<I18nInstance, Promise<I18nInstance>>();

/**
 * Initialize the given i18next instance asynchronously through the lazy
 * locale-chunk backend: i18next loads ONLY `initialLanguage` plus the English
 * fallback (its `lng` option fixes the resolve hierarchy; `supportedLngs`
 * filters it), never all seven languages. Exported for unit tests; the app
 * goes through {@link setupI18nLazy}.
 */
export function setupI18nLazyOn(
  instance: I18nInstance,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  plugins: any[] = [],
  initialLanguage: string = DEFAULT_UI_LANGUAGE,
): Promise<I18nInstance> {
  const pending = pendingInits.get(instance);
  if (pending) return pending;

  const init = (async () => {
    let withPlugins = instance;
    for (const plugin of plugins) {
      withPlugins = withPlugins.use(plugin);
    }
    withPlugins.use(localeChunkBackend);
    try {
      // Same options as the static setupI18n, except: the resources come from
      // the backend instead of being bundled inline, init stays asynchronous
      // (no `initImmediate: false` — the mount waits on this promise instead),
      // and `lng` is explicit so no detection ever runs (the stored UI
      // language, or the POO-41 product default zh-Hans).
      await withPlugins.init({
        lng: initialLanguage,
        fallbackLng: "en",
        supportedLngs: [...SUPPORTED_LANGUAGE_CODES],
        interpolation: { escapeValue: false },
      } as InitOptions);
    } catch (error) {
      // i18next resolves init even when language chunks fail (the backend
      // reports per-language failures), so this only fires on a broken
      // i18next setup — still fail-open: the app mounts, strings fall back.
      console.warn("[i18n] lazy i18next init failed; falling back to English strings", error);
    }
    return instance;
  })();
  pendingInits.set(instance, init);
  return init;
}

/**
 * The renderer MAIN window's i18n setup (POO-420 A3 rule 13): asynchronous,
 * loading only the stored UI language plus the English fallback through the
 * per-language lazy chunks. Idempotent — concurrent/repeated calls share one
 * init. The React mount waits on the returned promise (the A1 static
 * placeholder is on screen meanwhile); every other window and the main
 * process keep the synchronous full-bundle `setupI18n`.
 */
export function setupI18nLazy(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  plugins: any[] = [],
  initialLanguage: string = DEFAULT_UI_LANGUAGE,
): Promise<I18nInstance> {
  return setupI18nLazyOn(i18n, plugins, initialLanguage);
}
