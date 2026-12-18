/**
 * Translate an early-process message without calling the mutable i18next
 * singleton. This is safe before Electron app.whenReady()/locale setup.
 *
 * POO-420 A3 (rule 15): reads the STATIC message module, so only consumers
 * outside the renderer main window's graph (main process early messages,
 * server-core title language, CLI) may use it. It stays re-exported from the
 * i18n index so its callers' import paths are unchanged. Adding a language
 * means adding its table to `./messages-static` too (see the registry's
 * checklist) — round 2 C2.
 */

import { STATIC_LOCALE_MESSAGES } from "./messages-static";
import { resolveSupportedLanguage, type LanguageCode } from "./languages";

export function translateRegistryMessage(
  locale: string | null | undefined,
  key: string,
): string {
  const language = resolveSupportedLanguage(locale);
  // Round 2 C2: a registry entry whose static table was not added to
  // messages-static yet (the add-a-language checklist missed) must degrade to
  // the English table — never a TypeError on the undefined record.
  const messages: Record<string, string> = STATIC_LOCALE_MESSAGES[language as LanguageCode]
    ?? STATIC_LOCALE_MESSAGES.en;
  const englishMessages: Record<string, string> = STATIC_LOCALE_MESSAGES.en;
  return messages[key]
    ?? englishMessages[key]
    ?? key;
}
