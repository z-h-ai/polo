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
    expect(Object.keys(STATIC_LOCALE_MESSAGES)).toEqual(Object.keys(LOCALE_REGISTRY));
  });

  it("translates any registered language synchronously right after setup", () => {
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

  it("falls back to English for unknown keys and unknown locales", () => {
    expect(translateRegistryMessage("de-DE", KEY)).toBe(STATIC_LOCALE_MESSAGES.de[KEY] as string);
    expect(translateRegistryMessage(null, KEY)).toBe(STATIC_LOCALE_MESSAGES.en[KEY] as string);
    expect(translateRegistryMessage("zh-Hans", "no.such.key")).toBe("no.such.key");
  });
});
