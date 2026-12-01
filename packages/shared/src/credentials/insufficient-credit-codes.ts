/** One classification list for "payer lacks allowance" across every billing
 * backend: the admin runtime (insufficient_credit/quota_exhausted/
 * budget_exhausted), the legacy gateway spellings (insufficient_quota/
 * budget_exceeded/INSUFFICIENT_BALANCE). Every surface must classify through
 * this list so the local proxy and the CLI broker cannot drift apart again. */
export const INSUFFICIENT_CREDIT_ERROR_CODES: readonly string[] = [
  'insufficient_credit',
  'insufficient_quota',
  'quota_exhausted',
  'budget_exceeded',
  'budget_exhausted',
  'INSUFFICIENT_BALANCE',
]

export function isInsufficientCreditCode(code: string | undefined | null): boolean {
  return code !== undefined && code !== null && INSUFFICIENT_CREDIT_ERROR_CODES.includes(code)
}

/** POO-239: the post-paid in-flight ceiling is a DIFFERENT definitive class —
 * deliberately NOT folded into the insufficient list, because its copy, its
 * HTTP answer (409, never 402) and its sentinel (POLO_IN_FLIGHT_LIMIT) are all
 * distinct. Deliberately NOT a 429 either: the period-quota lane is reserved
 * for the server's explicit HTTP 429 contract. */
export const IN_FLIGHT_LIMIT_ERROR_CODES: readonly string[] = [
  'in_flight_limit',
]

export function isInFlightLimitCode(code: string | undefined | null): boolean {
  return code !== undefined && code !== null && IN_FLIGHT_LIMIT_ERROR_CODES.includes(code)
}
