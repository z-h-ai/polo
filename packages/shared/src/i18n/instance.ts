import i18n, { type i18n as I18nInstance } from "i18next";

/**
 * The shared i18next singleton every part of the app imports.
 *
 * Deliberately its own module (POO-420 A3): the renderer's lazy setup
 * (setupI18nLazy) and the static full-bundle setup (setupI18n) both initialize
 * THIS instance. If the singleton lived beside the static `setupI18n`, every
 * renderer module importing `{ i18n }` would keep the static locale-message
 * module in the main window's first-screen static closure — the locale packs
 * would be right back in the startup path.
 */
export { i18n };
export type { I18nInstance };
