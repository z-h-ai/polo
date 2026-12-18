import { describe, expect, it } from "bun:test";
import { setupI18n } from "../setupI18n";
import { i18n } from "../instance";
import { translateRegistryMessage } from "../translate-static";
import { STATIC_LOCALE_MESSAGES } from "../messages-static";
import { LOCALE_REGISTRY, type LanguageCode } from "../registry";

/**
 * POO-420 A3 (rules 13/15): the consumers outside the renderer main window —
 * main process, server-core, CLI, apps/webui, apps/viewer and the secondary
 * renderer entry windows — keep the SYNCHRONOUS full-bundle setup. All seven
 * languages must be translatable immediately after `setupI18n()` returns,
 * and `translateRegistryMessage` must resolve any registered language from
 * the static module without the i18next singleton.
 *
 * Round 2 C6: the cases below the first each stand on their own — the i18next
 * case performs its own `setupI18n()`, and `translateRegistryMessage` reads
 * the static module directly, never the singleton's state.
 */

const KEY = "cli.terminalFilesMissing";

describe("setupI18n (static full-bundle path, behaviour unchanged)", () => {
  it("initializes synchronously with all seven languages' bundles", () => {
    const instance = setupI18n();
    expect(instance).toBe(i18n);
    expect(i18n.isInitialized).toBe(true);
    for (const code of Object.keys(LOCALE_REGISTRY) as LanguageCode[]) {
      expect(i18n.hasResourceBundle(code, "translation")).toBe(true);
    }
    // Order-insensitive: the delete-and-restore case below re-adds `de` at
    // the END of the key order, and `toEqual` on arrays compares in order.
    expect([...Object.keys(STATIC_LOCALE_MESSAGES)].sort()).toEqual([...Object.keys(LOCALE_REGISTRY)].sort());
  });

  it("translates any registered language synchronously right after its own setup", () => {
    setupI18n(); // this case's own setup, not a previous case's leftover
    expect(i18n.t(KEY, { lng: "zh-Hans" })).toBe("Polo 终端文件缺失，请重新安装 Polo。");
    expect(i18n.t(KEY, { lng: "de" })).toBe("Polo-Terminaldateien fehlen. Installiere Polo erneut.");
    expect(i18n.t(KEY, { lng: "ja" })).toBe("Polo のターミナルファイルがありません。Polo を再インストールしてください。");
    expect(i18n.t(KEY, { lng: "pl" })).toBe(STATIC_LOCALE_MESSAGES.pl[KEY] as string);
  });
});

describe("translateRegistryMessage (static, before i18next exists)", () => {
  it("resolves the requested language synchronously from the static module", () => {
    expect(translateRegistryMessage("zh-CN", KEY)).toBe("Polo 终端文件缺失，请重新安装 Polo。");
    expect(translateRegistryMessage("hu", KEY)).toBe(STATIC_LOCALE_MESSAGES.hu[KEY] as string);
  });

  it("falls back to English for regional variants and UNKNOWN locales", () => {
    // Regional variant of a registered language.
    expect(translateRegistryMessage("de-DE", KEY)).toBe(STATIC_LOCALE_MESSAGES.de[KEY] as string);
    // Falsy values.
    expect(translateRegistryMessage(null, KEY)).toBe(STATIC_LOCALE_MESSAGES.en[KEY] as string);
    expect(translateRegistryMessage(undefined, KEY)).toBe(STATIC_LOCALE_MESSAGES.en[KEY] as string);
    // Round 2 C6: genuinely UNKNOWN locales — unregistered codes, empty and
    // whitespace-only strings, garbage — must all land on English, not throw.
    expect(translateRegistryMessage("fr", KEY)).toBe(STATIC_LOCALE_MESSAGES.en[KEY] as string);
    expect(translateRegistryMessage("zz-ZZ", KEY)).toBe(STATIC_LOCALE_MESSAGES.en[KEY] as string);
    expect(translateRegistryMessage("", KEY)).toBe(STATIC_LOCALE_MESSAGES.en[KEY] as string);
    expect(translateRegistryMessage("   ", KEY)).toBe(STATIC_LOCALE_MESSAGES.en[KEY] as string);
    expect(translateRegistryMessage("zh-Hans", "no.such.key")).toBe("no.such.key");
  });

  it("degrades to the English table when a registry language lacks its static table (round 2 C2)", () => {
    // The defensive `?? STATIC_LOCALE_MESSAGES.en` in translateRegistryMessage:
    // a registry entry whose messages-static table was not added yet (the
    // add-a-language checklist missed) must fall back to English, never throw
    // a TypeError.
    const de = STATIC_LOCALE_MESSAGES.de;
    delete (STATIC_LOCALE_MESSAGES as Record<string, unknown>).de;
    try {
      expect(translateRegistryMessage("de", KEY)).toBe(STATIC_LOCALE_MESSAGES.en[KEY] as string);
      expect(translateRegistryMessage("de-DE", KEY)).toBe(STATIC_LOCALE_MESSAGES.en[KEY] as string);
    } finally {
      STATIC_LOCALE_MESSAGES.de = de;
    }
  });
});
