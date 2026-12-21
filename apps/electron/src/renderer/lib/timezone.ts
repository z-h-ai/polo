/**
 * Timezone input helpers
 *
 * The Preferences page stores a free-text timezone (IANA "Area/City" style)
 * in ~/.polo-ai/preferences.json. These helpers validate that input so users
 * get an inline hint on typos instead of silently saving a broken value.
 *
 * Validation is deliberately forgiving: anything the platform's Intl layer
 * accepts as a timezone counts as valid (including canonical names, aliases
 * like "UTC"/"PRC" and offsets like "Etc/GMT+8"), while obvious typos
 * ("Asia/Shanghia") are rejected.
 */

/**
 * Loosely-shaped timezone candidates: letters/digits/_/-/+ and optional
 * "/segment" parts. This only filters obviously broken input (spaces, CJK,
 * punctuation) — the authoritative check is the Intl lookup below.
 */
const TIMEZONE_SHAPE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/

/**
 * Check whether a user-typed timezone value is usable.
 *
 * @param value raw input value (whitespace is trimmed first)
 * @returns true when empty (the field is optional) or when the platform
 *          recognizes the value as a timezone; false for typos/bad formats.
 */
export function isValidTimezoneInput(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return true
  if (!TIMEZONE_SHAPE_RE.test(trimmed)) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed })
    return true
  } catch {
    return false
  }
}

/**
 * Enumerate timezone options for the profile settings page (POO-391).
 *
 * `UTC` always comes first (V8's `supportedValuesOf('timeZone')` does not
 * include it), followed by every zone the platform's Intl layer enumerates,
 * deduplicated and alphabetical. A stored value the platform still resolves
 * but the enumeration misses (legacy aliases like "PRC", offsets like
 * "Etc/GMT+8" on engines that drop them) is appended so the saved choice
 * keeps a matching option.
 *
 * @param storedTimezone raw value previously saved in preferences.json
 * @returns timezone identifiers only; the "follow system" entry is a
 *          UI-level option (empty value) and is not part of this list
 */
export function getTimezoneOptions(storedTimezone?: string): string[] {
  const options: string[] = ['UTC']
  for (const zone of Intl.supportedValuesOf('timeZone')) {
    if (!options.includes(zone)) options.push(zone)
  }
  const stored = storedTimezone?.trim()
  if (stored && isValidTimezoneInput(stored) && !options.includes(stored)) {
    options.push(stored)
  }
  return options
}

/**
 * The computer's current IANA timezone, or null when the platform's Intl
 * layer cannot resolve one.
 */
export function getSystemTimezone(): string | null {
  return Intl.DateTimeFormat().resolvedOptions().timeZone ?? null
}
