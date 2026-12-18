/**
 * Translate an early-process message without calling the mutable i18next
 * singleton. This is safe before Electron app.whenReady()/locale setup.
 *
 * POO-420 A3 (rule 15): reads the STATIC message module, so only consumers
 * outside the renderer main window's graph (main process early messages,
 * server-core title language, CLI) may use it. It stays re-exported from the
 * i18n index so its callers' import paths are unchanged.
 */

import { STATIC_LOCALE_MESSAGES } from "./messages-static";
import { resolveSupportedLanguage, type LanguageCode } from "./languages";

export function translateRegistryMessage(
  locale: string | null | undefined,
  key: string,
): string {
  const language = resolveSupportedLanguage(locale);
  const messages: Record<string, string> = STATIC_LOCALE_MESSAGES[language as LanguageCode];
  const englishMessages: Record<string, string> = STATIC_LOCALE_MESSAGES.en;
  return messages[key]
    ?? englishMessages[key]
    ?? key;
}
