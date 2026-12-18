import { describe, expect, it } from "bun:test";
import i18next, { type i18n as I18nInstance } from "i18next";
import { initReactI18next } from "react-i18next";
import { LOCALE_REGISTRY } from "../registry";
import { setupI18nLazyOn } from "../setupI18nLazy";

/**
 * POO-420 round 2 C6 — raw STORED-language values (`i18nextLng` in
 * localStorage is user-visible storage; main.tsx passes it to the lazy setup
 * verbatim). Whatever `setupI18nLazyOn` does with an unusual value must stay
 * what it did before the round-2 review changes, pinned here on FRESH i18next
 * instances so the cases cannot poison each other or the singleton tests:
 * - `zh_CN` (underscore form) still resolves to the zh-Hans pack,
 * - `en-US`, `''` and an unregistered `fr` all land on the English fallback,
 * - two rapid switches resolve last-call-wins (the slower earlier language
 *   must not overwrite the later one's state).
 */

const KEY = "cli.terminalFilesMissing";
const EN = "Polo terminal files are missing. Reinstall Polo.";
const ZH = "Polo 终端文件缺失，请重新安装 Polo。";
const JA = "Polo のターミナルファイルがありません。Polo を再インストールしてください。";

/** A fresh, uninitialized i18next instance through the lazy setup. */
async function setupFresh(initialLanguage: string): Promise<I18nInstance> {
  return setupI18nLazyOn(i18next.createInstance(), [initReactI18next], initialLanguage);
}

/** Record every language whose chunk loader the backend requested. */
function spyLoaders(): string[] {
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

describe("setupI18nLazyOn with raw stored-language values (round 2 C6)", () => {
  it("resolves a zh_CN stored value to the zh-Hans pack", async () => {
    const loaded = spyLoaders();
    const instance = await setupFresh("zh_CN");

    expect(instance.language).toBe("zh-Hans");
    expect(instance.resolvedLanguage).toBe("zh-Hans");
    expect(instance.t(KEY)).toBe(ZH);
    expect([...new Set(loaded)].sort()).toEqual(["en", "zh-Hans"]);
  });

  it("lands en-US, the empty string and an unregistered value on the English fallback", async () => {
    for (const value of ["en-US", "", "fr"]) {
      const loaded = spyLoaders();
      const instance = await setupFresh(value);

      expect(instance.language, `stored value ${JSON.stringify(value)}`).toBe("en");
      expect(instance.resolvedLanguage).toBe("en");
      expect(instance.t(KEY)).toBe(EN);
      // Only the fallback chunk was ever requested.
      expect([...new Set(loaded)]).toEqual(["en"]);
    }
  });

  it("two rapid switches resolve last-call-wins (slow de, fast ja)", async () => {
    const instance = await setupFresh("zh-Hans");

    // Arm the German loader to be SLOWER than the Japanese one that is
    // requested right after — the earlier switch resolves last.
    const originalDe = LOCALE_REGISTRY.de.load.bind(LOCALE_REGISTRY.de);
    LOCALE_REGISTRY.de.load = () =>
      new Promise<Record<string, string>>((resolve) => setTimeout(() => resolve(originalDe()), 80));
    try {
      const first = instance.changeLanguage("de");
      const second = instance.changeLanguage("ja");
      await Promise.allSettled([first, second]);

      expect(instance.language).toBe("ja");
      expect(instance.resolvedLanguage).toBe("ja");
      expect(instance.t(KEY)).toBe(JA);
    } finally {
      LOCALE_REGISTRY.de.load = originalDe;
    }
  });
});
