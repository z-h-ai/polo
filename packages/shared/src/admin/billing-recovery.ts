/** POO-256 — pure recovery state machines for the billing outbox loops.
 * POO-247 (BRC) — shared convergence decisions for both recovery paths.
 *
 * The recovery channel (one polo-admin API surface per account × origin) and
 * each journal entry fail independently: an expired token or a gateway 5xx
 * must stop the whole sweep immediately (channel cooldown), while one entry
 * whose server-side state is broken must only slow down that entry so the
 * ring buffer can never starve healthy entries. No I/O and no clocks live
 * here — callers inject `now` and interpret the returned classification.
 *
 * POO-247: the assistant (`AssistantBillingCoordinator`) and App
 * (`reconcileBillingOutbox`) sweeps MUST make identical decisions for the
 * identical server answer, so the operation selection, the success/error
 * handling and the quarantine diagnostics are decided by the four pure
 * functions below — neither path keeps its own status-code switch.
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

export type BillingRecoveryErrorClass = 'channel' | 'entry' | 'rejected' | 'conflict' | 'not_found'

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
 * - `rejected`: HTTP 400/422 and every non-conflict 409 — the server
 *   definitively refused the entry's facts; retrying it can never succeed,
 *   so it is quarantined too (POO-247 BRC-01: a 409 whose code is not
 *   `idempotency_conflict` used to retry forever on the entry clock).
 * - `not_found`: HTTP 404 — the server has no such run/request. Receipt-phase
 *   entries quarantine immediately; admission-phase entries converge through
 *   the bounded persisted not-found counter (POO-247 BRC-03).
 * - `channel`: auth failures, transport errors without an HTTP status
 *   (network/timeout/unknown exceptions), 429 and gateway 5xx — stop the
 *   whole sweep for this account × origin.
 * - `entry`: every other statusful failure (500, other 5xx, 403, 408) —
 *   back off only this entry.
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
  if (status === 404) return 'not_found'
  if (status === 400 || status === 422 || status === 409) return 'rejected'
  const authFailure = isAdminAuthError?.(error) === true
    || isAdminAuthErrorCode(errorCode, status)
  if (authFailure || status === undefined || status === 401
    || status === 429 || status === 502 || status === 503 || status === 504) return 'channel'
  return 'entry'
}

/** POO-247 BRC-02: the ≥60s GET poll interval for a receipt the server
 * already answered `pending`. */
export const BILLING_RECOVERY_PENDING_POLL_INTERVAL_MS = 60_000
/** POO-247 BRC-03: persisted not-found attempts before an admission-phase
 * entry quarantines as exhausted. */
export const BILLING_RECOVERY_MAX_NOT_FOUND_ATTEMPTS = 3
/** POO-247 BRC-01: per-entry backoff jitter ratio (±20%). */
export const BILLING_RECOVERY_ENTRY_JITTER_RATIO = 0.2
/** Jitter never shortens a step below this floor. */
const BILLING_RECOVERY_ENTRY_JITTER_FLOOR_MS = 1_000
/** Per-entry backoff cap stays 1h even with jitter. */
const BILLING_RECOVERY_ENTRY_MAX_BACKOFF_MS = 3_600_000

/** Persisted per-entry recovery facts (POO-247). Lives on the journal entry:
 * a `pending` receipt must never be re-posted — not after restart — and the
 * not-found counter must survive restarts so the bounded convergence of
 * BRC-03 cannot be reset by relaunching the app. 5xx/network backoff stays
 * in-memory by contract (POO-256 BREC-03). */
export type BillingEntryRecovery = {
  pendingPoll?: true
  nextPollAt?: number
  notFoundAttempts?: number
}

/** True when a pending-poll entry's ≥60s GET clock has elapsed. Entries
 * without the pending marker are always due — their entry backoff governs.
 * Clock-rollback defense: the poll interval never grows, so a persisted
 * `nextPollAt` more than one interval in the future can only be a wall-clock
 * jump backwards — the poll is due anyway and convergence never stalls. */
export function isPendingPollDue(recovery: BillingEntryRecovery | undefined, now: number): boolean {
  if (recovery?.pendingPoll !== true) return true
  return pendingPollDue(recovery.nextPollAt ?? 0, now)
}

/** Shared gate for `isPendingPollDue` and `selectBillingRecoveryOperation`:
 * due at/after `nextPollAt`, or immediately when `nextPollAt` lies further
 * than one poll interval ahead (clock rollback). */
function pendingPollDue(nextPollAt: number, now: number): boolean {
  return nextPollAt - now > BILLING_RECOVERY_PENDING_POLL_INTERVAL_MS || now >= nextPollAt
}

export type BillingRecoveryOperation = 'report' | 'inspect'
export type BillingRecoverySelection =
  | { action: 'run'; operation: BillingRecoveryOperation }
  | { action: 'wait'; retryAt: number }

/** POO-247 BRC-02/BRC-06: what one sweep may do with one entry. A receipt is
 * reported (POST usage) unless the entry is durably pending-poll — a `pending`
 * 200 must NEVER degrade back to a POST, including after a restart; pending
 * entries inspect (GET) on their own ≥60s clock. */
export function selectBillingRecoveryOperation(
  entry: { hasReceipt: boolean; recovery?: BillingEntryRecovery },
  now: number,
): BillingRecoverySelection {
  if (entry.recovery?.pendingPoll === true) {
    const nextPollAt = entry.recovery.nextPollAt ?? 0
    if (!pendingPollDue(nextPollAt, now)) return { action: 'wait', retryAt: nextPollAt }
    return { action: 'run', operation: 'inspect' }
  }
  return { action: 'run', operation: entry.hasReceipt ? 'report' : 'inspect' }
}

export type BillingRecoveryAck = { settlement?: 'pending' | 'confirmed' | 'no_charge' }
export type BillingRecoverySuccessDecision =
  | { action: 'settle'; settlement: 'confirmed' | 'no_charge' }
  | { action: 'pending_poll'; nextPollAt: number }
  | { action: 'keep_queued' }

/** POO-247 BRC-02/BRC-06: one HTTP 200 answer. The canonical settlement
 * retires the entry; `pending` switches the entry to the durable ≥60s GET
 * poll; a 200 without a settlement stays queued (legacy admit-less answers). */
export function decideBillingRecoverySuccess(
  ack: BillingRecoveryAck | undefined | null,
  now: number,
): BillingRecoverySuccessDecision {
  if (!ack?.settlement) return { action: 'keep_queued' }
  if (ack.settlement === 'pending') {
    return { action: 'pending_poll', nextPollAt: now + BILLING_RECOVERY_PENDING_POLL_INTERVAL_MS }
  }
  return { action: 'settle', settlement: ack.settlement }
}

export interface BillingRecoveryErrorDecisionInput {
  errorClass: BillingRecoveryErrorClass
  hasReceipt: boolean
  /** Persisted attempts recorded so far (`entry.recovery.notFoundAttempts`). */
  notFoundAttempts: number
  /** Only the assistant recovery can probe `finish(failed)` for a missing
   * admission; the App path counts its persisted attempts instead. */
  probeAvailable: boolean
}
export type BillingRecoveryErrorDecision =
  | { action: 'quarantine_conflict' }
  | { action: 'quarantine_rejected' }
  | { action: 'channel_backoff' }
  | { action: 'entry_backoff' }
  | { action: 'quarantine_not_found'; reason: 'not_found'; attempts: number }
  | { action: 'not_found_probe' }
  | { action: 'not_found_count'; attempts: number }
  | { action: 'quarantine_not_found_exhausted'; attempts: number }

/** The bounded not-found convergence of BRC-03: one attempt per sweep,
 * quarantine once BILLING_RECOVERY_MAX_NOT_FOUND_ATTEMPTS is reached. */
function nextNotFoundAttempt(priorAttempts: number):
  | { action: 'not_found_count'; attempts: number }
  | { action: 'quarantine_not_found_exhausted'; attempts: number } {
  const attempts = priorAttempts + 1
  return attempts >= BILLING_RECOVERY_MAX_NOT_FOUND_ATTEMPTS
    ? { action: 'quarantine_not_found_exhausted', attempts }
    : { action: 'not_found_count', attempts }
}

/** POO-247 BRC-01/03/06: the single error decision both recovery paths run.
 * `not_found` quarantines a receipt-phase entry immediately (the server has
 * no such metered request; retrying cannot create one) and routes an
 * admission-phase entry to the caller's bounded probe/counter. */
export function decideBillingRecoveryError(input: BillingRecoveryErrorDecisionInput): BillingRecoveryErrorDecision {
  switch (input.errorClass) {
    case 'conflict': return { action: 'quarantine_conflict' }
    case 'rejected': return { action: 'quarantine_rejected' }
    case 'channel': return { action: 'channel_backoff' }
    case 'entry': return { action: 'entry_backoff' }
    case 'not_found':
      if (input.hasReceipt) return { action: 'quarantine_not_found', reason: 'not_found', attempts: 1 }
      if (input.probeAvailable) return { action: 'not_found_probe' }
      return nextNotFoundAttempt(input.notFoundAttempts)
  }
}

/** What the assistant's `finish(failed)` probe observed for a missing
 * admission. */
export type BillingNotFoundProbeVerdict = 'discarded_no_charge' | 'finish_not_found' | 'finish_transient'
export type BillingNotFoundProbeDecision =
  | { action: 'discard' }
  | { action: 'quarantine_not_found'; reason: 'not_found'; attempts: number }
  | { action: 'not_found_count'; attempts: number }
  | { action: 'quarantine_not_found_exhausted'; attempts: number }

/** POO-247 BRC-03: the probe outcome decision. Only a validated no-charge
 * terminal retires the entry; a 404 from the finish itself proves the whole
 * run never existed and quarantines immediately; anything else counts one
 * persisted attempt towards the bounded quarantine. */
export function decideBillingNotFoundProbe(verdict: BillingNotFoundProbeVerdict, priorAttempts: number): BillingNotFoundProbeDecision {
  if (verdict === 'discarded_no_charge') return { action: 'discard' }
  if (verdict === 'finish_not_found') return { action: 'quarantine_not_found', reason: 'not_found', attempts: 1 }
  return nextNotFoundAttempt(priorAttempts)
}

export type BillingQuarantineReason = 'conflict' | 'rejected' | 'not_found' | 'not_found_exhausted'
export interface BillingQuarantineDiagEvent {
  event: 'billing_entry_quarantined'
  kind: 'rejected' | 'conflict'
  phase: 'admission' | 'receipt'
  source: 'app' | 'assistant'
  reason: BillingQuarantineReason
  attempts?: number
  /** First 12 hex of the journal key — traceable without any run identity. */
  entryRef: string
  errorCode?: string
  status?: number
}

/** POO-247 BRC-03/BRC-06: the one quarantine diagnostics shape both paths
 * write. Counts and codes only — never runId/requestId/path/receipt, so the
 * diag-tail privacy contract (POO-256 APP-BREC-11) holds. */
export function buildBillingQuarantineDiagEvent(input: {
  source: 'app' | 'assistant'
  kind: 'rejected' | 'conflict'
  phase: 'admission' | 'receipt'
  reason: BillingQuarantineReason
  attempts?: number
  entryKey: string
  error: unknown
}): BillingQuarantineDiagEvent {
  const source = input.error as { errorCode?: unknown; status?: unknown } | null
  const errorCode = typeof source?.errorCode === 'string' ? source.errorCode : undefined
  const status = typeof source?.status === 'number' ? source.status : undefined
  return {
    event: 'billing_entry_quarantined',
    kind: input.kind,
    phase: input.phase,
    source: input.source,
    reason: input.reason,
    ...(input.attempts !== undefined ? { attempts: input.attempts } : {}),
    entryRef: input.entryKey.slice(0, 12),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(status !== undefined ? { status } : {}),
  }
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
 * `settlement: 'pending'` is NOT a failure and must not reach this class.
 * POO-247 BRC-01: each step is jittered ±BILLING_RECOVERY_ENTRY_JITTER_RATIO
 * so a cohort of entries hit in one incident does not re-align on one clock;
 * `random` is injectable (`() => 0.5` = zero jitter, deterministic replay).
 * The jitter stays in-memory only — it never touches the persisted journal. */
export class BillingEntryBackoff {
  private readonly state = new Map<string, { nextAttemptAt: number; failures: number }>()

  constructor(private readonly random: () => number = Math.random) {}

  isDue(key: string, now: number): boolean {
    const record = this.state.get(key)
    return !record || now >= record.nextAttemptAt
  }

  recordEntryFailure(key: string, now: number): void {
    const record = this.state.get(key) ?? { nextAttemptAt: now, failures: 0 }
    record.failures += 1
    const factor = 1 + (this.random() * 2 - 1) * BILLING_RECOVERY_ENTRY_JITTER_RATIO
    const delay = Math.min(
      BILLING_RECOVERY_ENTRY_MAX_BACKOFF_MS,
      Math.max(BILLING_RECOVERY_ENTRY_JITTER_FLOOR_MS, Math.round(stepFor(BILLING_RECOVERY_ENTRY_STEPS_MS, record.failures) * factor)),
    )
    record.nextAttemptAt = now + delay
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
