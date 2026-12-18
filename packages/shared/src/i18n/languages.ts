import { LOCALE_REGISTRY, type LanguageCode } from "./registry";

export type { LanguageCode } from "./registry";

export interface LanguageConfig {
  nativeName: string;
}

/** All supported language codes, derived from the locale registry. */
export const SUPPORTED_LANGUAGE_CODES: readonly LanguageCode[] = Object.keys(
  LOCALE_REGISTRY,
) as LanguageCode[];

/** Language display metadata, derived from the locale registry. */
export const LANGUAGES: Record<LanguageCode, LanguageConfig> =
  Object.fromEntries(
    Object.entries(LOCALE_REGISTRY).map(([code, entry]) => [
      code,
      { nativeName: entry.nativeName },
    ]),
  ) as Record<LanguageCode, LanguageConfig>;

/**
 * Resolve an OS/BCP-47 locale through the canonical registry. Regional
 * variants fall back to the only registered language sharing their base.
 */
export function resolveSupportedLanguage(locale: string | null | undefined): LanguageCode {
  if (!locale) return "en";
  const normalized = locale.trim().replaceAll("_", "-").toLowerCase();
  const exact = SUPPORTED_LANGUAGE_CODES.find(
    (code) => code.toLowerCase() === normalized,
  );
  if (exact) return exact;

  const base = normalized.split("-")[0];
  return SUPPORTED_LANGUAGE_CODES.find(
    (code) => code.toLowerCase().split("-")[0] === base,
  ) ?? "en";
}

// POO-420 A3: `translateRegistryMessage` moved to ./translate-static (it reads
// the static message module, which the renderer main window's graph must not
// reach). It is still re-exported from ./index, so caller import paths did
// not change.
