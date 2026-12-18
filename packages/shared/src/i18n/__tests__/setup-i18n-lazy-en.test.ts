import { describe, expect, it } from "bun:test";
import { initReactI18next } from "react-i18next";
import { i18n } from "../instance";
import { LOCALE_REGISTRY } from "../registry";
import { setupI18nLazy } from "../setupI18nLazy";

/**
 * PERF2A-07: an English initial language must load exactly ONE language
 * chunk — the fallback IS the initial language, so no second chunk is read.
 * Its own file so bun's per-file module isolation gives a fresh singleton.
 */

const KEY = "cli.terminalFilesMissing";
const EN = "Polo terminal files are missing. Reinstall Polo.";

describe("setupI18nLazy with an English initial language", () => {
  it("loads only en (the fallback needs no extra chunk)", async () => {
    const loaded: string[] = [];
    for (const [code, entry] of Object.entries(LOCALE_REGISTRY)) {
      const original = entry.load.bind(entry);
      entry.load = () => {
        loaded.push(code);
        return original();
      };
    }

    await setupI18nLazy([initReactI18next], "en");

    expect([...new Set(loaded)]).toEqual(["en"]);
    expect(i18n.resolvedLanguage).toBe("en");
    expect(i18n.t(KEY)).toBe(EN);
  });
});
