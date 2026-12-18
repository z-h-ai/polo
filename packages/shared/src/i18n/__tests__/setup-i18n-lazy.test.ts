import { describe, expect, it, mock } from "bun:test";
import { initReactI18next } from "react-i18next";
import { i18n } from "../instance";
import { LOCALE_REGISTRY } from "../registry";
import { setupI18nLazy } from "../setupI18nLazy";

/**
 * PERF2A-07 (POO-420 A3 rules 13/14): the renderer main window's lazy i18n
 * setup loads ONLY the initial language plus the English fallback, switches
 * load only the switched-to language's chunk, init is idempotent under
 * concurrent callers, and a failing language chunk degrades to English
 * strings with exactly one diagnostic warning.
 *
 * Each bun test file gets a fresh module registry, so `i18n` here is an
 * uninitialized singleton — this file drives the zh-Hans (product default)
 * lifecycle end to end. The en-initial case lives in its own file.
 */

const KEY = "cli.terminalFilesMissing";
const ZH = "Polo 终端文件缺失，请重新安装 Polo。";
const EN = "Polo terminal files are missing. Reinstall Polo.";
const DE = "Polo-Terminaldateien fehlen. Installiere Polo erneut.";

/** Record every language whose chunk loader the backend requested. */
function recordLoaderCalls(): string[] {
  const loaded: string[] = [];
  for (const [code, entry] of Object.entries(LOCALE_REGISTRY)) {
    const original = entry.load.bind(entry);
    entry.load = () => {
      loaded.push(code);
      return original();
    };
  }
  return loaded;
}

describe("setupI18nLazy (PERF2A-07)", () => {
  it("concurrent callers share one init, and it loads exactly the initial language + the en fallback", async () => {
    const loaded = recordLoaderCalls();

    // Two concurrent calls — the second even names a DIFFERENT language to
    // prove the first init wins instead of re-running with new options.
    const first = setupI18nLazy([initReactI18next], "zh-Hans");
    const second = setupI18nLazy([initReactI18next], "de");
    expect(second).toBe(first);
    const instance = await first;

    expect(instance).toBe(i18n);
    expect(i18n.isInitialized).toBe(true);
    expect([...new Set(loaded)].sort()).toEqual(["en", "zh-Hans"]);

    // The product default's strings are live right after the promise.
    expect(i18n.language).toBe("zh-Hans");
    expect(i18n.t(KEY)).toBe(ZH);
    // English fallback loaded too, but no other language touched.
    expect(i18n.t(KEY, { lng: "en" })).toBe(EN);
    expect(loaded.filter((code) => !["en", "zh-Hans"].includes(code))).toEqual([]);
  });

  it("a repeated call after init returns the settled singleton without re-initializing", async () => {
    const pending = setupI18nLazy([initReactI18next], "ja");
    await expect(pending).resolves.toBe(i18n);
    expect(i18n.language).toBe("zh-Hans"); // first init's language is kept
  });

  it("switching to an unloaded language triggers only its loader and then translates", async () => {
    const loaded: string[] = [];
    const originalDe = LOCALE_REGISTRY.de.load.bind(LOCALE_REGISTRY.de);
    LOCALE_REGISTRY.de.load = () => {
      loaded.push("de");
      return originalDe();
    };

    await i18n.changeLanguage("de");

    expect(loaded).toEqual(["de"]); // no en re-load, no other language
    expect(i18n.resolvedLanguage).toBe("de");
    expect(i18n.t(KEY)).toBe(DE);
  });

  it("a rejecting loader falls back to the English strings with exactly one console.warn", async () => {
    const warns: unknown[][] = [];
    const warnSpy = mock((...args: unknown[]) => {
      warns.push(args);
    });
    const originalWarn = console.warn;
    console.warn = warnSpy as typeof console.warn;
    try {
      LOCALE_REGISTRY.hu.load = () => Promise.reject(new Error("locale chunk gone"));
      await i18n.changeLanguage("hu"); // resolves — never throws or blocks
    } finally {
      console.warn = originalWarn;
    }

    expect(warns.length).toBe(1); // i18next's own logger stays quiet (debug off)
    expect(String(warns[0]![0])).toContain('"hu"');
    expect(String(warns[0]![0])).toContain("fall");

    // The UI keeps working: Hungarian failed, so its strings read as English.
    expect(i18n.t(KEY)).toBe(EN);
    expect(i18n.resolvedLanguage).toBe("en");
    // The failed language stays failed (no infinite retry loop): switching to
    // the healthy German still works afterwards.
    expect(i18n.t(KEY, { lng: "de" })).toBe(DE);
  });
});
