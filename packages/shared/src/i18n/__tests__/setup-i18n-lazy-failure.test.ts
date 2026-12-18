import { describe, expect, it, mock } from "bun:test";
import i18next, { type i18n as I18nInstance } from "i18next";
import { initReactI18next } from "react-i18next";
import { LOCALE_REGISTRY } from "../registry";
import { clearFailedLanguageLoad, setupI18nLazyOn } from "../setupI18nLazy";

/**
 * POO-420 review item 6 — the lazy i18n setup's failure paths, on FRESH
 * i18next instances (`i18next.createInstance()`) so every scenario starts
 * uninitialized regardless of test order:
 * - a failed INITIAL language chunk still resolves (English session),
 * - a failed English fallback under an intact initial language still resolves,
 * - a failed initial language AND English fallback REJECTS (no raw-key mount),
 * - re-selecting a failed language reports failure until its file recovers,
 *   then succeeds through the injected fresh-url loader,
 * - a hung chunk settles as a failure after the bounded wait.
 *
 * Its own file so bun's per-file module isolation is untouched; the
 * singleton-lifecycle scenarios live in setup-i18n-lazy.test.ts.
 */

const KEY = "cli.terminalFilesMissing";
const EN = "Polo terminal files are missing. Reinstall Polo.";
const HU = "A Polo terminálfájljai hiányoznak. Telepítsd újra a Polót.";

/** Arm one language's registry loader to fail (or hang) until restored. */
function armFailure(code: keyof typeof LOCALE_REGISTRY, mode: "reject" | "hang" = "reject"): () => void {
  const original = LOCALE_REGISTRY[code].load.bind(LOCALE_REGISTRY[code]);
  LOCALE_REGISTRY[code].load = mode === "reject"
    ? () => Promise.reject(new Error(`locale chunk gone (${code})`))
    : () => new Promise<Record<string, string>>(() => {});
  return () => {
    LOCALE_REGISTRY[code].load = original;
  };
}

/** Silences the backend's expected diagnostics for the case under test. */
function silenceWarnings(): () => void {
  const originalWarn = console.warn;
  console.warn = mock(() => {}) as typeof console.warn;
  return () => {
    console.warn = originalWarn;
  };
}

/** A fresh, uninitialized i18next instance with the lazy backend's options. */
async function setupFresh(initialLanguage: string, options: Parameters<typeof setupI18nLazyOn>[3] = {}): Promise<I18nInstance> {
  return setupI18nLazyOn(i18next.createInstance(), [initReactI18next], initialLanguage, options);
}

describe("setupI18nLazy failure paths (POO-420 review item 6)", () => {
  it("resolves when the INITIAL language's chunk fails — the session falls back to English", async () => {
    const restore = armFailure("de");
    const failedInitial: unknown[] = [];
    const restoreWarn = silenceWarnings();
    try {
      const instance = await setupFresh("de", { onInitialLanguageFailed: (error) => failedInitial.push(error) });

      expect(instance.isInitialized).toBe(true);
      // English UI: the fallback's strings resolve, the failed language's do not.
      expect(instance.resolvedLanguage).toBe("en");
      expect(instance.t(KEY)).toBe(EN);
      expect(failedInitial).toHaveLength(1);
    } finally {
      restoreWarn();
      restore();
    }
  });

  it("resolves when only the ENGLISH fallback fails under an intact initial language", async () => {
    const restore = armFailure("en");
    const failedInitial: unknown[] = [];
    const restoreWarn = silenceWarnings();
    try {
      const instance = await setupFresh("hu", { onInitialLanguageFailed: (error) => failedInitial.push(error) });

      // The initial language is intact and parity keeps every key present —
      // no visible impact, no initial-failure callback.
      expect(instance.resolvedLanguage).toBe("hu");
      expect(instance.t(KEY)).toBe(HU);
      expect(failedInitial).toHaveLength(0);
    } finally {
      restoreWarn();
      restore();
    }
  });

  it("REJECTS when neither the initial language nor the English fallback loads", async () => {
    const restoreDe = armFailure("de");
    const restoreEn = armFailure("en");
    const restoreWarn = silenceWarnings();
    try {
      await expect(setupFresh("de")).rejects.toThrow(/raw keys/);
    } finally {
      restoreWarn();
      restoreDe();
      restoreEn();
    }
  });

  it("reports a failed RE-SELECT until the file recovers, then succeeds through the injected loader", async () => {
    const restore = armFailure("hu");
    const restoreWarn = silenceWarnings();
    try {
      const loadedThroughInjectedLoader: string[] = [];
      const instance = await setupFresh("zh-Hans", {
        // The wrapper main.tsx passes (a loadChunkWithFreshUrl stand-in): every
        // registry read goes through it.
        wrapLoad: (load) => () => {
          loadedThroughInjectedLoader.push("read");
          return load();
        },
      });
      expect(instance.t(KEY, { lng: "zh-Hans" })).toBe("Polo 终端文件缺失，请重新安装 Polo。");

      // First re-select while the chunk is broken: the changeLanguage callback
      // must NOT report success (no bundle loaded, callback error present) —
      // the settings page keys its preference write off exactly this.
      let firstCallbackError: unknown = "unset";
      await new Promise<void>((resolve) => {
        clearFailedLanguageLoad(instance, "hu");
        void instance.reloadResources(["hu"]).catch(() => {});
        instance.changeLanguage("hu", (err) => {
          firstCallbackError = err;
          resolve();
        });
      });
      expect(Boolean(firstCallbackError) || !instance.hasResourceBundle("hu", "translation")).toBe(true);
      expect(instance.hasResourceBundle("hu", "translation")).toBe(false);

      // The file recovers: the same explicit re-select succeeds, its strings
      // resolve, and every read went through the injected loader.
      restore();
      loadedThroughInjectedLoader.length = 0;
      let secondCallbackError: unknown = "unset";
      await new Promise<void>((resolve) => {
        clearFailedLanguageLoad(instance, "hu");
        void instance.reloadResources(["hu"]).catch(() => {});
        instance.changeLanguage("hu", (err) => {
          secondCallbackError = err;
          resolve();
        });
      });
      expect(secondCallbackError == null).toBe(true);
      expect(instance.hasResourceBundle("hu", "translation")).toBe(true);
      expect(instance.resolvedLanguage).toBe("hu");
      expect(instance.t(KEY)).toBe(HU);
      expect(loadedThroughInjectedLoader.length).toBeGreaterThan(0);
    } finally {
      restoreWarn();
      restore();
    }
  });

  it("settles a hung chunk as a failure after the bounded wait", async () => {
    const restore = armFailure("ja", "hang");
    const failedInitial: unknown[] = [];
    const restoreWarn = silenceWarnings();
    try {
      const startedAt = Date.now();
      const instance = await setupFresh("ja", {
        loadTimeoutMs: 60,
        onInitialLanguageFailed: (error) => failedInitial.push(error),
      });

      // Resolved (English session) in bounded time — not stuck forever.
      expect(instance.resolvedLanguage).toBe("en");
      expect(instance.t(KEY)).toBe(EN);
      expect(failedInitial).toHaveLength(1);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    } finally {
      restoreWarn();
      restore();
    }
  });

  // The backend read's `settled` guard: once the bounded timeout settled the
  // read as a failure, a chunk result arriving later must be ignored — no
  // second callback, no bundle, no language change (a second cb call would
  // make i18next re-enter `loaded` and inject the late bundle into the store).
  it("ignores a chunk result that arrives after the timeout already settled the read", async () => {
    const failedInitial: unknown[] = [];
    const restoreWarn = silenceWarnings();
    let releaseHang: ((messages: Record<string, string>) => void) | null = null;
    const originalJa = LOCALE_REGISTRY.ja.load.bind(LOCALE_REGISTRY.ja);
    LOCALE_REGISTRY.ja.load = () =>
      new Promise<Record<string, string>>((resolve) => {
        releaseHang = resolve;
      });
    try {
      const instance = await setupFresh("ja", {
        loadTimeoutMs: 60,
        onInitialLanguageFailed: (error) => failedInitial.push(error),
      });
      expect(instance.resolvedLanguage).toBe("en");
      expect(instance.hasResourceBundle("ja", "translation")).toBe(false);

      // The hung chunk finally resolves — AFTER the read already settled as
      // the timeout failure.
      releaseHang!({ [KEY]: " ja-late " });
      await new Promise((resolve) => setTimeout(resolve, 20));

      // The late result was dropped entirely.
      expect(instance.hasResourceBundle("ja", "translation")).toBe(false);
      expect(instance.t(KEY)).toBe(EN);
      expect(instance.resolvedLanguage).toBe("en");
      expect(failedInitial).toHaveLength(1); // one failure, one callback
    } finally {
      restoreWarn();
      LOCALE_REGISTRY.ja.load = originalJa;
    }
  });
});
