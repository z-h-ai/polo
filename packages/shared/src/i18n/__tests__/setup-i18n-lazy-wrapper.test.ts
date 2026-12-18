import { describe, expect, it } from "bun:test";
import { createInstance, type i18n as I18nInstance } from "i18next";
import { initReactI18next } from "react-i18next";
import { LOCALE_REGISTRY } from "../registry";
import { loadLanguagePack, setupI18nLazyOn } from "../setupI18nLazy";

/**
 * POO-420 acceptance regression: on the integrated build, picking a UI
 * language whose locale chunk was not loaded yet (es while running en) raised
 * the switch-failure toast — `loadLanguagePack` missed the lazy backend.
 * Cause: react-i18next 17's `useTranslation()` does NOT hand components the
 * registered instance; it builds a PER-CALLER WRAPPER (the instance's own
 * property descriptors copied onto a same-prototype object, a NEW wrapper on
 * every language change) that shares `services` / `store` / `translator` with
 * the registered object. The lazy-backend registry is therefore keyed by
 * `instance.services` — public, present before init, and identical through
 * the wrapper — not by the instance object itself.
 *
 * This file builds the wrapper exactly the way react-i18next's
 * `createI18nWrapper` does and pins the lookup through it; the real
 * `useTranslation()` path is covered by the renderer hook test
 * (apps/electron/.../useUiLanguageSwitch.isolated.ts). Fresh
 * `createInstance()` per case, as in the sibling setup-i18n-lazy* files.
 */

const KEY = "cli.terminalFilesMissing";
const EN = "Polo terminal files are missing. Reinstall Polo.";
const ES = "Faltan los archivos de terminal de Polo. Reinstala Polo.";

describe("loadLanguagePack through a useTranslation()-style wrapper (POO-420)", () => {
  it("resolves the not-yet-loaded language through the wrapper and lands its bundle on the registered instance", async () => {
    // Boot on en, as in the defect scenario: es's chunk is not loaded yet.
    const instance = await setupI18nLazyOn(createInstance(), [initReactI18next], "en");
    expect(instance.t(KEY)).toBe(EN);
    expect(instance.hasResourceBundle("es", "translation")).toBe(false);

    // Count the es chunk reads: the pack load must be the ONLY one (the
    // subsequent language switch must not re-read the chunk).
    const originalEs = LOCALE_REGISTRY.es.load.bind(LOCALE_REGISTRY.es);
    let esLoads = 0;
    LOCALE_REGISTRY.es.load = () => {
      esLoads += 1;
      return originalEs();
    };

    // The per-caller wrapper react-i18next builds (createI18nWrapper): own
    // descriptors on a same-prototype object — never the registered instance.
    const wrapper = Object.create(
      Object.getPrototypeOf(instance),
      Object.getOwnPropertyDescriptors(instance),
    ) as I18nInstance;
    expect(wrapper).not.toBe(instance);
    // The shared `services` object is what the registry is keyed by.
    expect(wrapper.services).toBe(instance.services);

    try {
      const messages = await loadLanguagePack(wrapper, "es");
      expect(messages[KEY]).toBe(ES);

      // The bundle landed on the REGISTERED instance's store (shared through
      // the wrapper's bound methods), so the switch reads it without
      // another chunk request.
      expect(instance.hasResourceBundle("es", "translation")).toBe(true);
      expect(instance.getResourceBundle("es", "translation")[KEY]).toBe(ES);
      await instance.changeLanguage("es");
      expect(instance.resolvedLanguage).toBe("es");
      expect(instance.t(KEY)).toBe(ES);
      expect(esLoads).toBe(1);
    } finally {
      LOCALE_REGISTRY.es.load = originalEs;
    }
  });

  it("a different instance that was never set up lazily still rejects — the registry is per instance, not global", async () => {
    // A real instance with a synchronous full-bundle-style init (what every
    // non-lazy consumer uses): en in memory, es never loaded, no backend
    // registered for it. Inline `resources` make init synchronous on
    // i18next 26 (it loads immediately when resources are bundled).
    const other = createInstance();
    await other.init({
      lng: "en",
      fallbackLng: "en",
      resources: { en: { translation: { [KEY]: EN } } },
    });
    expect(other.hasResourceBundle("es", "translation")).toBe(false);

    await expect(loadLanguagePack(other as I18nInstance, "es")).rejects.toThrow(
      "no lazy backend",
    );
    expect(other.hasResourceBundle("es", "translation")).toBe(false);
  });

  it("an instance that was never set up lazily resolves a language its inline resources already hold", async () => {
    // The synchronous full-bundle setup's shape, with the requested language
    // IN memory: there is no lazy backend to read, and there is nothing to
    // load either — the bundle comes straight out of the store.
    const instance = createInstance();
    await instance.init({
      lng: "en",
      fallbackLng: "en",
      resources: { en: { translation: { [KEY]: EN } }, es: { translation: { [KEY]: ES } } },
    });
    expect(instance.hasResourceBundle("es", "translation")).toBe(true);

    const messages = await loadLanguagePack(instance as I18nInstance, "es");
    expect(messages[KEY]).toBe(ES);
    // The resolved table IS the stored bundle (nothing was re-read or rebuilt).
    expect(messages).toBe(instance.getResourceBundle("es", "translation"));
  });
});
