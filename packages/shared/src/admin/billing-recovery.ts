/** POO-256 — pure recovery state machines for the billing outbox loops.
 *
 * The recovery channel (one polo-admin API surface per account × origin) and
 * each journal entry fail independently: an expired token or a gateway 5xx
 * must stop the whole sweep immediately (channel cooldown), while one entry
 * whose server-side state is broken must only slow down that entry so the
 * ring buffer can never starve healthy entries. No I/O and no clocks live
 * here — callers inject `now` and interpret the returned classification.
 */

/** HTTP 401-class codes that indicate the stored access token is expired,
 * revoked, or otherwise rejected by polo-admin. Canonical set; the electron
 * session-refresh guard re-exports it. */
export const ADMIN_AUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  'TOKEN_REVOKED',
  'TOKEN_EXPIRED',
  'UNAUTHORIZED',
  'INVALID_TOKEN',
])

/** Pure duck-typed predicate so any package can share the exact auth-failure
 * rule without importing the electron `AdminError` instanceof wrapper. */
export function isAdminAuthErrorCode(errorCode: string | undefined, status: number | undefined): boolean {
  return (status === undefined || status === 401)
    && errorCode !== undefined
    && ADMIN_AUTH_ERROR_CODES.has(errorCode)
}

export type BillingRecoveryErrorClass = 'channel' | 'entry' | 'rejected' | 'conflict'

interface RecoveryErrorShape {
  errorCode?: string
  status?: number
  details?: { retryAfter?: unknown }
}

function readRecoveryErrorShape(error: unknown): RecoveryErrorShape {
  const source = error as RecoveryErrorShape | null | undefined
  return {
    errorCode: typeof source?.errorCode === 'string' ? source.errorCode : undefined,
    status: typeof source?.status === 'number' ? source.status : undefined,
    details: source?.details,
  }
}

/**
 * Classify one recovery failure. Reads `errorCode` / `status` by duck typing
 * (never `instanceof AdminError`, which cannot cross package boundaries).
 *
 * - `conflict`: the server answered idempotency_conflict — the entry is
 *   quarantined, never replayed.
 * - `rejected`: HTTP 400/422 — the server definitively refused the entry's
 *   facts; retrying it can never succeed, so it is quarantined too.
 * - `channel`: auth failures, transport errors without an HTTP status
 *   (network/timeout/unknown exceptions), 429 and gateway 5xx — stop the
 *   whole sweep for this account × origin.
 * - `entry`: every other statusful failure (500, other 5xx, 403, 404, 408,
 *   non-conflict 409) — back off only this entry.
 *
 * Status-less errors are `channel` BY DESIGN: the server-core
 * `installationSession` guard (packages/server-core/src/handlers/rpc/admin.ts,
 * the `installationSession` helper) throws plain `Error`s carrying neither
 * `status` nor `errorCode` whenever the billing transport's identity is gone —
 * 'Original billing origin changed', 'Original installation account is not
 * the current trusted session', 'Original installation session changed during
 * token recovery' (logout / account switch / origin change). Retrying any
 * single entry can never fix them and the whole account × origin transport is
 * invalid, so they must fail the channel fast instead of backing off entries.
 */
export function classifyBillingRecoveryError(
  error: unknown,
  isAdminAuthError?: (candidate: unknown) => boolean,
): BillingRecoveryErrorClass {
  const { errorCode, status } = readRecoveryErrorShape(error)
  if (errorCode === 'idempotency_conflict') return 'conflict'
  if (status === 400 || status === 422) return 'rejected'
  const authFailure = isAdminAuthError?.(error) === true
    || isAdminAuthErrorCode(errorCode, status)
  if (authFailure || status === undefined || status === 401
    || status === 429 || status === 502 || status === 503 || status === 504) return 'channel'
  return 'entry'
}

/** Cooldown steps for the account × origin channel: 30s → 60s → 2m → 5m → 15m. */
export const BILLING_RECOVERY_CHANNEL_STEPS_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000, 900_000]
/** Per-entry retry steps: 30s → 1m → 2m → 5m → 15m → 30m → 1h. */
export const BILLING_RECOVERY_ENTRY_STEPS_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000, 3_600_000]
/** Ring-buffer slice size each recovery sweep may attempt. */
export const BILLING_RECOVERY_BATCH = 32

/** Mirrors the AdminClient producer contract: `details.retryAfter` is in
 * seconds, clamped to 24h (client.ts MAX_RETRY_AFTER_SECONDS). */
const MAX_RETRY_AFTER_MS = 86_400_000

function readRetryAfterMs(error: unknown): number {
  const retryAfter = readRecoveryErrorShape(error).details?.retryAfter
  if (typeof retryAfter !== 'number' || !Number.isFinite(retryAfter) || retryAfter <= 0) return 0
  return Math.min(Math.ceil(retryAfter) * 1000, MAX_RETRY_AFTER_MS)
}

function stepFor(steps: readonly number[], consecutiveFailures: number): number {
  return steps[Math.min(consecutiveFailures - 1, steps.length - 1)]!
}

/** Channel cooldown keyed by `billingChannelKey(accountId, adminOrigin)`.
 * While closed, recovery must not send a single request over this channel. */
export class BillingChannelBackoff {
  private readonly state = new Map<string, { cooldownUntil: number; failures: number }>()

  isChannelOpen(channelKey: string, now: number): boolean {
    const record = this.state.get(channelKey)
    return !record || now >= record.cooldownUntil
  }

  /** `error` may carry `details.retryAfter` in SECONDS (AdminErrorDetails); a
   * server hint never shortens the escalation step, only lengthens it. */
  recordChannelFailure(channelKey: string, now: number, error?: unknown): void {
    const record = this.state.get(channelKey) ?? { cooldownUntil: now, failures: 0 }
    record.failures += 1
    const step = stepFor(BILLING_RECOVERY_CHANNEL_STEPS_MS, record.failures)
    record.cooldownUntil = now + Math.max(step, readRetryAfterMs(error))
    this.state.set(channelKey, record)
  }

  recordSuccess(channelKey: string): void {
    this.state.delete(channelKey)
  }

  /** Called when a fresh transport/session is bound (e.g. re-login): the old
   * cooldown described the previous transport, not this one. */
  clearAll(): void {
    this.state.clear()
  }
}

/** Per-entry backoff keyed by the journal entry key. HTTP 200 with
 * `settlement: 'pending'` is NOT a failure and must not reach this class. */
export class BillingEntryBackoff {
  private readonly state = new Map<string, { nextAttemptAt: number; failures: number }>()

  isDue(key: string, now: number): boolean {
    const record = this.state.get(key)
    return !record || now >= record.nextAttemptAt
  }

  recordEntryFailure(key: string, now: number): void {
    const record = this.state.get(key) ?? { nextAttemptAt: now, failures: 0 }
    record.failures += 1
    record.nextAttemptAt = now + stepFor(BILLING_RECOVERY_ENTRY_STEPS_MS, record.failures)
    this.state.set(key, record)
  }

  clear(key: string): void {
    this.state.delete(key)
  }

  clearAll(): void {
    this.state.clear()
  }
}

/** Stable composite key for one account × adminOrigin recovery channel. */
export function billingChannelKey(accountId: string, adminOrigin: string): string {
  return JSON.stringify([accountId, adminOrigin])
}
