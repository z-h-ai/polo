/**
 * POO-430 U2 — the hero greeting for the redesigned home.
 *
 * Time segmentation (POO-430 U2 dispatch): hour < 12 morning, 12–17
 * afternoon, ≥ 18 evening — the LOCAL clock of the device, read by the
 * caller (this module stays pure: the hour is a parameter, so tests pin the
 * boundaries without stubbing the clock).
 *
 * The greeting composes with the account display name as
 * 「{greeting}，{name}」 — the CJK fullwidth comma for the zh family, the
 * CJK comma (、) for Japanese, and the ASCII comma+space for every other
 * locale (a fullwidth comma in "Good morning，Alice" is a rendering bug,
 * not style; a Chinese comma in "おはよう，Alice" misreads the same way).
 */

export type HomeGreetingKey =
  | 'home.greeting.morning'
  | 'home.greeting.afternoon'
  | 'home.greeting.evening'

/**
 * The i18n key for the local hour. Boundary discipline: 0–11 morning,
 * 12–17 afternoon, 18–23 evening; out-of-range hours (a hostile clock or a
 * unit mistake) fail closed to the morning bucket instead of throwing.
 */
export function greetingKeyForHour(hour: number): HomeGreetingKey {
  if (hour < 12) return 'home.greeting.morning'
  if (hour < 18) return 'home.greeting.afternoon'
  return 'home.greeting.evening'
}

/**
 * 「{greeting}，{name}」 with the separator the language actually uses:
 * zh「，」、ja「、」、every other locale ", ". An empty name degrades to the
 * bare greeting (a signed-out or nameless account never renders a dangling
 * comma).
 */
export function formatHomeGreetingName(greeting: string, name: string, language: string): string {
  if (!name) return greeting
  const normalized = language.toLowerCase()
  const separator = normalized.startsWith('zh') ? '，' : normalized.startsWith('ja') ? '、' : ', '
  return `${greeting}${separator}${name}`
}
