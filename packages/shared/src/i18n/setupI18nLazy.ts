import type { BackendModule, CallbackError, InitOptions, ReadCallback } from "i18next";
import { i18n, type I18nInstance } from "./instance";
import { LOCALE_REGISTRY, type LanguageCode } from "./registry";
import { SUPPORTED_LANGUAGE_CODES, resolveSupportedLanguage } from "./languages";

/** The flat message table one locale chunk resolves to. */
export type LocaleChunkLoad = () => Promise<Record<string, string>>;

/**
 * POO-420 review item 6 — wraps a registry language loader with the repo's
 * chunk-recovery loader. The renderer main window passes
 * `loadChunkWithFreshUrl` from here: Chromium caches a FAILED module fetch by
 * url for the document lifetime, so an explicit re-select of a previously
 * failed language can only really re-fetch under a fresh `?retry=` url.
 * `packages/shared` must not import `@polo-ai/ui`, hence the injection.
 */
export type LocaleChunkLoadWrapper = (load: LocaleChunkLoad) => LocaleChunkLoad;

export interface SetupI18nLazyOptions {
  /** See {@link LocaleChunkLoadWrapper}; production passes the fresh-url loader. */
  wrapLoad?: LocaleChunkLoadWrapper;
  /** Fires once when the INITIAL language's chunk failed and the session fell
   * back to English (the English fallback itself intact). `main.tsx` surfaces
   * the one-time bilingual notice from it. */
  onInitialLanguageFailed?: (error: unknown) => void;
  /** The bounded wait for one language chunk. Production default: 8 s (the
   * lazy backend used to wait forever, which could stall boot past the A1
   * splash on a wedged chunk). Test hook — keep production at the default. */
  loadTimeoutMs?: number;
}

/** Production bound for one language chunk's load (review item 6). */
export const LOCALE_CHUNK_LOAD_TIMEOUT_MS = 8_000;

/** The namespace every UI message lives in (no `ns` option anywhere). */
const DEFAULT_NAMESPACE = "translation";

/**
 * The i18next backend that reads a language through the registry's lazy
 * `load()` thunk (one dynamic-import chunk per language, POO-420 A3 rule 12).
 * Declared against i18next's `BackendModule` so the implicit contract is
 * explicit (POO-420 round 2 C3): the options come through the factory
 * closure, so `init` is an empty formality — and `read` is CALLBACK-style ON
 * PURPOSE: i18next picks the calling convention by the function's arity, so
 * the third (namespace) parameter is load-bearing. Two parameters would flip
 * i18next into promise mode and a `void` return would read as an empty,
 * instantly-successful bundle.
 *
 * A failing language chunk is NEVER fatal by itself (rule 14): the error goes
 * to i18next (which marks the language failed, keeps the fallback language's
 * strings and still resolves init / changeLanguage) and ONE diagnostic
 * console.warn is logged. i18next's own logging stays silent (`debug` off),
 * so this is the only warning a user ever sees. `t()` then falls back to the
 * English strings — never to raw keys while the English fallback itself is
 * intact, and never a thrown error or a blocked startup.
 *
 * Review item 6: each read is a BOUNDED wait — a hung chunk settles the read
 * as a failure after {@link SetupI18nLazyOptions.loadTimeoutMs} (8 s), and a
 * late result can never call `cb` twice.
 */
function createLocaleChunkBackend(options: SetupI18nLazyOptions, loadErrors: Map<string, unknown>): BackendModule {
  const timeoutMs = options.loadTimeoutMs ?? LOCALE_CHUNK_LOAD_TIMEOUT_MS;
  return {
    type: "backend",
    // Options ride the closure — nothing to store (round 2 C3).
    init(): void {},
    read(lng: string, _ns: string, cb: ReadCallback): void {
      // Unreachable through i18next today: `supportedLngs` names exactly the
      // registry's codes and the fallback is `en`, so i18next resolves every
      // read to a registered language (see the setupI18nLazyOn stored-value
      // test). Kept as a fail-safe — this read runs in CALLBACK mode, where
      // i18next does NOT catch a synchronous throw, so an unknown code must
      // degrade to the English fallback instead of escaping into
      // changeLanguage (round 2 C3).
      const entry = LOCALE_REGISTRY[lng as LanguageCode];
      if (!entry) {
        const error = new Error(`No locale registered for language "${lng}"`);
        console.warn(`[i18n] language "${lng}" is not in the locale registry; falling back to English`, error);
        cb(error, null);
        return;
      }
      // Read `entry.load` at call time (tests swap it to arm failures) and let
      // the injected wrapper add the fresh-url recovery on top.
      const load: LocaleChunkLoad = options.wrapLoad
        ? options.wrapLoad(() => entry.load())
        : () => entry.load();
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (err: CallbackError, data: Record<string, string> | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cb(err, data);
      };
      timer = setTimeout(() => {
        const error = new Error(`locale chunk for language "${lng}" did not settle within ${timeoutMs}ms`);
        loadErrors.set(lng, error);
        console.warn(`[i18n] locale chunk for language "${lng}" timed out; its strings fall back to English`, error);
        finish(error, null);
      }, timeoutMs);
      load().then(
        (messages) => finish(null, messages),
        (error: unknown) => {
          loadErrors.set(lng, error);
          const callbackError: CallbackError =
            error instanceof Error || typeof error === 'string' ? error : new Error(String(error));
          console.warn(
            `[i18n] locale chunk for language "${lng}" failed to load; its strings fall back to English`,
            error,
          );
          finish(callbackError, null);
        },
      );
    },
  };
}

/** The POO-41 frozen product default (main.tsx persists it as the stored language). */
export const DEFAULT_UI_LANGUAGE: LanguageCode = "zh-Hans";

/**
 * POO-420 review item 4 — explicit language switches load a language through
 * THIS module's own backend (the same bounded, fresh-url-recovering `read`
 * the boot uses), then put the bundle straight into the store. The previous
 * mechanism (`clearFailedLanguageLoad` + `reloadResources`) rewrote
 * i18next's internal `backendConnector.state` through an `any`-typed field
 * with no contract — a future i18next upgrade would have silently turned it
 * into a no-op and the language could never be re-selected again. This
 * function touches no i18next internals: a direct backend `read` cannot be
 * blocked by i18next's failed-load state, and once the bundle is in the
 * store i18next's own `queueLoad` marks the language loaded (state 2) — the
 * subsequent `changeLanguage` just succeeds.
 *
 * Rejects when the language's chunk fails (the bounded 8 s wait and the
 * injected fresh-url wrapper apply exactly as at boot) — the caller decides
 * what a failed switch means; the UI never lands on a half-loaded language.
 */
export async function loadLanguagePack(instance: I18nInstance, lng: string): Promise<Record<string, string>> {
  // Lookup by `services`, NOT by the instance object: react-i18next's
  // `useTranslation()` hands components a per-caller wrapper of the
  // registered instance (see {@link lazyBackends}), so the object a settings
  // page passes in never is the one {@link setupI18nLazyOn} registered — but
  // its `services` is the very same object.
  const backend = lazyBackends.get(instance.services);
  if (!backend) {
    // Not set up through this module (the synchronous full-bundle setup):
    // every language is already in memory there, so there is nothing to load.
    if (instance.hasResourceBundle(lng, DEFAULT_NAMESPACE)) {
      return instance.getResourceBundle(lng, DEFAULT_NAMESPACE) as Record<string, string>;
    }
    throw new Error(`[i18n] language "${lng}" is not loaded and this instance has no lazy backend`);
  }
  const messages = await new Promise<Record<string, string>>((resolve, reject) => {
    backend.read(lng, DEFAULT_NAMESPACE, (err, data) => {
      // This backend only ever delivers a flat message table (or an error) —
      // the cast narrows ReadCallback's wider `ResourceKey` shape.
      if (!err && data && typeof data !== "string") {
        resolve(data as Record<string, string>);
      } else {
        reject(err instanceof Error ? err : new Error(typeof err === "string" ? err : `locale chunk for language "${lng}" failed to load`));
      }
    });
  });
  instance.addResourceBundle(lng, DEFAULT_NAMESPACE, messages, true, true);
  return messages;
}

// POO-420 A3 (rule 13): the lazy setup must be idempotent — concurrent and
// repeated calls share ONE init. Memoized per instance so unit tests can run
// scenarios against fresh i18next instances.
const pendingInits = new WeakMap<I18nInstance, Promise<I18nInstance>>();
/**
 * The backend instance each lazily-set-up instance reads through (for
 * {@link loadLanguagePack}) — created once by {@link setupI18nLazyOn}.
 *
 * Keyed by the instance's `services` object, NOT by the instance itself.
 * react-i18next's `useTranslation()` does not hand components the registered
 * instance: it builds a PER-CALLER WRAPPER (the instance's own property
 * descriptors copied onto a same-prototype object, and a NEW wrapper on
 * every language change so consumers re-render). The wrapper shares
 * `services` / `store` / `translator` with the registered instance — every
 * method on it is a bound own property of the real object (i18next 26) —
 * so callers of {@link loadLanguagePack} (the settings page's
 * `useUiLanguageSwitch(i18n)`) never pass the registered object. `services`
 * is the identity those objects DO share: it is public, exists from
 * construction on (unlike `store`, which appears only at init), and the
 * wrapper copies it by reference. The private `__original` marker react-i18next
 * tucks onto the wrapper is deliberately NOT used: in react-i18next 17.0.2
 * (`src/useTranslation.js`, `createI18nWrapper`) it is deleted from the copied
 * descriptors and re-defined non-writable, non-enumerable and
 * non-configurable — a private implementation detail, not part of any
 * contract.
 */
const lazyBackends = new WeakMap<I18nInstance["services"], BackendModule>();

/**
 * Initialize the given i18next instance asynchronously through the lazy
 * locale-chunk backend: i18next loads ONLY `initialLanguage` plus the English
 * fallback (its `lng` option fixes the resolve hierarchy; `supportedLngs`
 * filters it), never all seven languages. Exported for unit tests; the app
 * goes through {@link setupI18nLazy}.
 *
 * Resolution contract (review item 6):
 * - initial language failed, English fallback intact → RESOLVES (English
 *   UI), `onInitialLanguageFailed` fires once, the stored preference is
 *   untouched;
 * - initial language intact, English fallback failed → RESOLVES (the seven
 *   languages' keys are parity-checked; no visible impact);
 * - BOTH failed → REJECTS: mounting would render a full screen of raw keys,
 *   which must never happen. `main.tsx` catches this and renders the fatal
 *   bilingual error page instead of the app.
 *
 * Review item 6: EVERY failed read already logs exactly ONE diagnostic
 * console.warn at the backend (see {@link createLocaleChunkBackend}) — this
 * setup adds no warnings of its own, so each failure path warns exactly once.
 */
export function setupI18nLazyOn(
  instance: I18nInstance,
  plugins: any[] = [],
  initialLanguage: string = DEFAULT_UI_LANGUAGE,
  options: SetupI18nLazyOptions = {},
): Promise<I18nInstance> {
  const pending = pendingInits.get(instance);
  if (pending) return pending;

  const loadErrors = new Map<string, unknown>();
  // Created ONCE per instance (review item 4): {@link loadLanguagePack} reads
  // explicit switches through this same backend, so they carry the bounded
  // wait and the injected fresh-url recovery exactly like the boot reads.
  // Registered under `instance.services` — see {@link lazyBackends} for why
  // the instance object itself cannot be the key.
  const backend = createLocaleChunkBackend(options, loadErrors);
  const init = (async () => {
    let withPlugins = instance;
    for (const plugin of plugins) {
      withPlugins = withPlugins.use(plugin);
    }
    withPlugins.use(backend);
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
    const initialKey = resolveSupportedLanguage(initialLanguage);
    const initialLoaded = instance.hasResourceBundle(initialKey, DEFAULT_NAMESPACE);
    const englishLoaded = instance.hasResourceBundle("en", DEFAULT_NAMESPACE);
    if (!englishLoaded && !initialLoaded) {
      // Nothing readable at all: a mounted app would be a wall of raw keys.
      // No console.warn here — each failed read already warned once at the
      // backend (review item 6), and main.tsx reports this rejection loudly.
      throw new Error(
        `[i18n] neither the initial language ("${initialKey}") nor the English fallback could be loaded; refusing to mount with raw keys`,
      );
    }
    if (!initialLoaded) {
      // The session continues on the English fallback; the failed read already
      // logged its one diagnostic (review item 6). Only the product-facing
      // surface (the boot notice) is driven from here.
      options.onInitialLanguageFailed?.(
        loadErrors.get(initialKey) ?? new Error(`locale chunk for language "${initialKey}" failed to load`),
      );
    }
    return instance;
  })();
  pendingInits.set(instance, init);
  lazyBackends.set(instance.services, backend);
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
  plugins: any[] = [],
  initialLanguage: string = DEFAULT_UI_LANGUAGE,
  options: SetupI18nLazyOptions = {},
): Promise<I18nInstance> {
  return setupI18nLazyOn(i18n, plugins, initialLanguage, options);
}
