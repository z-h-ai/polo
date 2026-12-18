import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import type { AdminFinishAppRunResponse } from '@polo-ai/shared/admin'
import { join } from 'node:path'
import { CONFIG_DIR } from '@polo-ai/shared/config'
import { AdminError } from '@polo-ai/shared/admin'
import { BillingOutbox, type AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
import {
  BILLING_RECOVERY_BATCH,
  BillingChannelBackoff,
  BillingEntryBackoff,
  billingChannelKey,
  buildBillingQuarantineDiagEvent,
  classifyBillingRecoveryError,
  decideBillingNotFoundProbe,
  decideBillingRecoveryError,
  decideBillingRecoverySuccess,
  isPendingPollDue,
  selectBillingRecoveryOperation,
  type BillingNotFoundProbeDecision,
  type BillingNotFoundProbeVerdict,
} from '@polo-ai/shared/admin/billing-recovery'
import type { SessionBillingErrorClassification } from '@polo-ai/shared/protocol'
import { isInsufficientCreditCode } from '@polo-ai/shared/credentials/insufficient-credit-codes'
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'
import { billingRuntimeAdmissionResponseSchema, billingRuntimeFinishResponseSchema, billingUsageSchema, type BillingRuntimeAdmissionInput, type BillingRuntimeUsageInput } from '@polo-ai/shared/admin/billing-runtime-contract'
import type { AssistantSettlement } from '@polo-ai/shared/agent/assistant-host-tools'
import type { ManagedBillingContext, ManagedBillingFacts, ManagedBillingHooks, ManagedBillingLease, ManagedBillingResult } from '@polo-ai/shared/credentials/managed-billing-observation'

// AdminClient validates the HTTP envelope and returns this flat DTO. Derive
// its fields from the canonical wire schema; do not require wire idempotent
// or invent another status/settlement enum at the transport consumer.
const assistantFinishResponseSchema = billingRuntimeFinishResponseSchema.shape.run.extend({
  settlement: billingRuntimeFinishResponseSchema.shape.settlement,
}) satisfies z.ZodType<AdminFinishAppRunResponse>

// POO-424 BILL-STOP-04: bounds for the once-per-process startup sweep of runs
// a previous process left behind (finish 'unknown'). A staged leftover of the
// verified incident was 15–16 runs; the cap is generous headroom, the deadline
// keeps app start unaffected (each finish is bounded by the AdminClient
// deadline; the sweep abandons the rest to the next sweep).
const ASSISTANT_BILLING_SWEEP_MAX = 64
const ASSISTANT_BILLING_SWEEP_DEADLINE_MS = 10_000

/** POO-256: quarantines (rejected/conflict) were completely invisible — one
 * bounded diag line makes them observable. POO-247: the event shape is built
 * by the shared `buildBillingQuarantineDiagEvent` so both recovery paths write
 * identical fields. Counts and codes only: never a runId, requestId, receipt
 * or file path. */
function noteQuarantined(
  kind: 'rejected' | 'conflict',
  phase: 'receipt' | 'admission',
  reason: Parameters<typeof buildBillingQuarantineDiagEvent>[0]['reason'],
  attempts: number | undefined,
  entryKey: string,
  error: unknown,
): void {
  writeDiagEvent(buildBillingQuarantineDiagEvent({ source: 'assistant', kind, phase, reason, ...(attempts !== undefined ? { attempts } : {}), entryKey, error }))
}

/** POO-424: terminal finish statuses of a billing run. `cancelled` (user-initiated
 * stop) rides the same admin wire contract the server already accepts
 * (`billingRunFinishSchema`), it was only missing on this client-side type. */
export type AssistantBillingFinishStatus = 'completed' | 'failed' | 'cancelled' | 'unknown'

export interface AssistantBillingTransport {
  start(scope: AssistantBillingJournalScope, input: { subjectKind: 'polo_assistant'; productSpaceId: string; runId: string }, context?: ManagedBillingContext): Promise<unknown>
  admit(scope: AssistantBillingJournalScope, runId: string, input: BillingRuntimeAdmissionInput, context?: ManagedBillingContext): Promise<unknown>
  report(scope: AssistantBillingJournalScope, input: BillingRuntimeUsageInput): Promise<{ settlement?: 'pending' | 'confirmed' | 'no_charge'; resolution?: 'platform_absorbed' }>
  inspect(scope: AssistantBillingJournalScope, runId: string, requestId: string): Promise<{ settlement?: 'pending' | 'confirmed' | 'no_charge' }>
  finish(scope: AssistantBillingJournalScope, runId: string, input: { status: AssistantBillingFinishStatus }): Promise<unknown>
}

/** A run is finally closed when its terminal finish is acknowledged — a
 * `run_finalized` 409 counts as closed too (some other path won the race with
 * an equally terminal status; see finishAfterSettlement). */
function isTerminalFinishOutcome(error: unknown): boolean {
  return error instanceof AdminError && error.errorCode === 'run_finalized' && error.status === 409
}

/** POO-424: session-scoped registry of the billing runs a chat session started
 * and whose terminal finish has not been acknowledged yet. The chat (pi) path
 * opens one run per admitted model request inside `hooks().beforeSend`; when a
 * turn is stopped, the worker dies or the app quits, those runs previously
 * stayed `running` server-side (their interrupted usage only converges through
 * the pending-poll settlement) and kept occupying the per-user+space in-flight
 * admission limit. This mirrors the per-session `startRun`/`finishRun` pattern
 * of app-sdk-session.ts at the hooks layer: SessionManager owns one registry
 * per session and finishes its runs with 'cancelled' on user stop, 'unknown'
 * on worker exit / quit, and the startup sweep clears journal orphans.
 * Every finish is idempotent (a retired or already-finished run is a no-op)
 * and never throws: a failed attempt stays tracked so a later stop/quit/sweep
 * can retry, while the journal recovery keeps owning the receipt. */
export class AssistantBillingSessionRunRegistry {
  private readonly live = new Map<string, (status: AssistantBillingFinishStatus) => Promise<unknown>>()
  track(runId: string, finish: (status: AssistantBillingFinishStatus) => Promise<unknown>): void {
    if (!this.live.has(runId)) this.live.set(runId, finish)
  }
  /** The run reached a terminal finish through its own flow (settlement,
   * rejected admission) — drop it so stop/quit/sweep never re-finish it. */
  retire(runId: string): void { this.live.delete(runId) }
  activeRunIds(): string[] { return [...this.live.keys()] }
  /** Returns true when this call closed the run (or found it already closed
   * server-side); false when there was nothing to finish or the attempt
   * failed transiently. Never throws. */
  async finishRun(runId: string, status: AssistantBillingFinishStatus): Promise<boolean> {
    const finish = this.live.get(runId)
    if (!finish) return false
    try { await finish(status) } catch (error) {
      if (isTerminalFinishOutcome(error)) { this.live.delete(runId); return true }
      return false
    }
    this.live.delete(runId)
    return true
  }
  async finishAll(status: AssistantBillingFinishStatus): Promise<string[]> {
    const closed: string[] = []
    for (const runId of this.activeRunIds()) if (await this.finishRun(runId, status)) closed.push(runId)
    return closed
  }
}

/** POO-286 D6: settlement visibility for main-assistant host tools. The lease
 * starts `unknown`, flips to `pending` once its receipt is durably staged in
 * the outbox, and ends `confirmed`/`no_charge` when `settle` reaches one of its
 * two terminal exits. A disk failure or a never-admitted request stays
 * `unknown` — never pretend a receipt is safe when it is not. */
export type AssistantBillingLease = ManagedBillingLease & {
  readonly runId: string
  readonly requestId: string
  readonly settlement: () => AssistantSettlement
}
/** hooks() with the richer assistant lease. Structurally assignable to
 * `ManagedBillingHooks`, so every existing consumer is unaffected. */
export interface AssistantBillingHooks {
  beforeSend(facts: ManagedBillingFacts, context?: ManagedBillingContext): Promise<AssistantBillingLease>
}

/** One immutable run/request per actual HTTP attempt, including tools and
 * utility completions. Recovery only settles original work; it cannot send AI. */
export class AssistantBillingCoordinator {
  private live = new Set<string>()
  private recovering = false
  private offset = 0
  private pendingWrites = new Map<string, { scope: AssistantBillingJournalScope; receipt: BillingRuntimeUsageInput }>()
  /** POO-256: the recovery channel (account × origin) and each journal entry
   * fail on independent clocks — a dead channel stops the whole sweep, one
   * broken entry only slows itself so the ring slice cannot starve others.
   * POO-247: the per-entry backoff is jittered ±20%; `random` is injectable
   * for deterministic replay (`() => 0.5` = zero jitter). */
  private readonly channelBackoff = new BillingChannelBackoff()
  private readonly entryBackoff: BillingEntryBackoff
  constructor(
    private readonly outbox: BillingOutbox<AssistantBillingJournalScope>,
    private readonly transport: () => AssistantBillingTransport | null,
    private readonly now: () => number = Date.now,
    random: () => number = Math.random,
  ) {
    this.entryBackoff = new BillingEntryBackoff(random)
  }
  /** POO-256: a fresh transport/session binding describes a new channel; the
   * previous cooldown (e.g. for a now-replaced token) no longer applies. */
  resetChannel(): void {
    this.channelBackoff.clearAll()
  }
  hooks(originalScope: AssistantBillingJournalScope, isCurrent: () => boolean, runs?: AssistantBillingSessionRunRegistry): AssistantBillingHooks {
    const scope = { ...originalScope }
    const assertCurrent = () => { if (!isCurrent()) throw new Error('Original assistant billing scope changed') }
    return { beforeSend: async (facts, context) => {
      const assertActive = () => { assertCurrent(); context?.signal?.throwIfAborted() }
      assertActive()
      const transport = this.transport()
      if (!transport) throw new Error('Trusted assistant billing is unavailable')
      const runId = randomUUID(), requestId = randomUUID()
      const admission = { ...facts, productSpaceId: scope.productSpaceId, requestId }
      const key = this.outbox.stageAdmission(scope, runId, admission)
      this.live.add(key)
      let started = false
      // POO-286 D6: `unknown` until the receipt is durably staged; host tools
      // read this through lease.settlement() to report metering honestly.
      let settlement: AssistantSettlement = 'unknown'
      try {
        await transport.start(scope, { subjectKind: 'polo_assistant', productSpaceId: scope.productSpaceId, runId }, context)
        started = true
        // POO-424: the run now exists server-side — track it so the session
        // layer can finish it on stop / worker exit / quit. The finisher reads
        // the transport at call time and tolerates losing the race against the
        // run's own settlement (run_finalized 409 → closed, see the registry).
        runs?.track(runId, status => {
          const current = this.transport()
          if (!current) throw new Error('Trusted assistant billing is unavailable')
          return current.finish(scope, runId, { status })
        })
        assertActive()
        const admitted = billingRuntimeAdmissionResponseSchema.parse(await transport.admit(scope, runId, admission, context))
        if (admitted.request.requestId !== requestId) throw new Error('Assistant admission changed its original identity')
        assertActive()
        let completed = false
        return { providerCorrelation: admitted.request.providerCorrelation, assertCurrent: assertActive,
          runId, requestId, settlement: () => settlement,
          complete: async (result: ManagedBillingResult) => {
            if (completed) return
            // Disk failure must surface. Never pretend an unjournaled receipt
            // is safe to drop, even when provider output was already streamed.
            const receipt = billingUsageSchema.parse({ ...result, productSpaceId: scope.productSpaceId, runId, requestId })
            completed = true
            // Bounded by the existing admission journal capacity. A temporary
            // disk error retains these exact final facts in memory for retry;
            // recovery never replaces them with an unknown/zero observation.
            this.pendingWrites.set(key, { scope, receipt })
            try {
              this.outbox.stageReceipt(scope, receipt)
              settlement = 'pending'
              this.pendingWrites.delete(key)
              // POO-424: the run leaves the session registry only once a
              // terminal finish is acknowledged. A pending-poll (interrupted
              // request the server cannot settle yet) stays tracked, so the
              // stop/quit/sweep finish lands instead of waiting out the
              // admin timeout settlement.
              await this.settle(key, scope, receipt, terminal => { settlement = terminal }, () => runs?.retire(runId)).catch(() => {})
            } finally { this.live.delete(key) }
          } }
      } catch (error) {
        try {
          const definitivelyDenied = error instanceof AdminError && (
            // POO-239: in_flight_limit rides 409, which the status rule below
            // excludes, so it must be listed explicitly to stay definitive.
            ['insufficient_credit', 'quota_exhausted', 'budget_exhausted', 'in_flight_limit'].includes(error.errorCode)
            || error.status !== undefined && error.status >= 400 && error.status < 500 && ![408, 409, 429].includes(error.status))
          if (!started && definitivelyDenied) this.outbox.discardRejectedAdmission(key)
          else {
            // This catch precedes the return of the send ticket: no provider
            // request can have been sent. A transient admission failure can still
            // finish authoritatively with no charge. Retire only that exact run's
            // validated terminal acknowledgement, never a 404 or missing receipt.
            const finished = await transport.finish(scope, runId, { status: 'failed' })
              .then(value => assistantFinishResponseSchema.safeParse(value))
              .catch(() => null)
            if (started && finished?.success && finished.data.runId === runId
              && finished.data.settlement === 'no_charge') this.outbox.discardRejectedAdmission(key)
          }
        } finally {
          // Keep the original key live through its terminal HTTP acknowledgement:
          // recovery must not concurrently finish this same run.
          this.live.delete(key)
          // POO-424: a started run got its terminal 'failed' finish attempt
          // above (its journal entry keeps any retry under the existing
          // recovery semantics) — it must not stay tracked for stop/quit/sweep.
          if (started) runs?.retire(runId)
        }
        throw error
      }
    } }
  }
  private async finishAfterSettlement(transport: AssistantBillingTransport, scope: AssistantBillingJournalScope,
    runId: string, status: 'completed' | 'unknown', settlement: 'pending' | 'confirmed' | 'no_charge'): Promise<void> {
    try { await transport.finish(scope, runId, { status }) }
    catch (error) {
      // The settlement acknowledgement has already proved the run's financial
      // outcome. A concurrent terminal run (including the server timeout that
      // answers `run_finalized` while a receipt is still `pending`) must
      // retain its actual execution result; do not keep trying to overwrite
      // it as unknown. POO-247 BRC-01: this holds for a pending settlement
      // too — rejecting there would quarantine a perfectly healthy pending
      // receipt on its first recovery sweep.
      if (error instanceof AdminError && error.errorCode === 'run_finalized' && error.status === 409) return
      throw error
    }
  }
  private async settle(key: string, scope: AssistantBillingJournalScope, receipt: BillingRuntimeUsageInput,
    onSettled?: (settlement: 'confirmed' | 'no_charge') => void, onFinished?: () => void): Promise<void> {
    const transport = this.transport()
    if (!transport) return
    const ack = await transport.report(scope, receipt)
    const decision = decideBillingRecoverySuccess(ack, this.now())
    if (decision.action === 'keep_queued') return
    if (decision.action === 'pending_poll') {
      // POO-247 BRC-02: a `pending` 200 is one successful request (auth,
      // network, gateway all work) but not a settlement. Persist the durable
      // ≥60s GET poll so NO path — live retry, recovery sweep or a restart —
      // ever re-posts this receipt.
      this.outbox.markPendingPoll(key, decision.nextPollAt)
      this.recordRequestSuccess(key, scope)
      return
    }
    const settlement = decision.settlement
    if (ack?.resolution === 'platform_absorbed' && settlement === 'no_charge') {
      // The audited resolution already finalized the original execution.
      // A late usable observation must not turn unknown/cancelled into completed.
      this.outbox.applySettlement(key, 'no_charge')
      this.recordRequestSuccess(key, scope)
      onSettled?.('no_charge')
      return
    }
    // Finish before retirement, so a lost terminal acknowledgement is also
    // recoverable. Retries keep the exact original receipt and run status.
    await this.finishAfterSettlement(transport, scope, receipt.runId, receipt.outputDisposition === 'usable' ? 'completed' : 'unknown', settlement)
    // POO-424: the run's terminal finish is acknowledged — the session
    // registry can drop it (a run_finalized 409 was tolerated above too).
    onFinished?.()
    this.outbox.applySettlement(key, settlement)
    this.recordRequestSuccess(key, scope)
    onSettled?.(settlement)
  }
  /** POO-256: any HTTP 200 answer — a `pending` one included — is one
   * successful request (auth, network and gateway all work), so it clears the
   * channel cooldown and this entry's backoff. A `pending` answer is still not
   * a settlement: the entry only leaves the journal on a canonical one. */
  private recordRequestSuccess(key: string, scope: AssistantBillingJournalScope): void {
    this.entryBackoff.clear(key)
    this.channelBackoff.recordSuccess(billingChannelKey(scope.accountId, scope.adminOrigin))
  }
  async recover(accountId: string, adminOrigin: string): Promise<void> {
    if (this.recovering || !this.transport()) return
    this.recovering = true
    try {
      // Local disk durability first: flushing pending receipts sends nothing
      // over the channel, so it must not wait for a channel cooldown.
      for (const [key, pending] of this.pendingWrites) {
        if (pending.scope.accountId !== accountId || pending.scope.adminOrigin !== adminOrigin) continue
        try { this.outbox.stageReceipt(pending.scope, pending.receipt); this.pendingWrites.delete(key) } catch { /* Keep the original bounded in-memory receipt until storage recovers. */ }
      }
      // POO-256: a closed channel sends no requests at all — fail fast.
      const channelKey = billingChannelKey(accountId, adminOrigin)
      if (!this.channelBackoff.isChannelOpen(channelKey, this.now())) return
      // Due-filter precedes the ring slice, so cooling-down entries can never
      // occupy the whole batch and starve a fresh one (POO-256). POO-247
      // BRC-02: a durably pending entry additionally waits on its own ≥60s
      // GET clock while cooling down, so it never occupies a batch slot.
      const entries = this.outbox.entries(accountId, adminOrigin)
        .filter(entry => !this.live.has(entry.key) && !this.pendingWrites.has(entry.key)
          && this.entryBackoff.isDue(entry.key, this.now())
          && isPendingPollDue(entry.recovery, this.now()))
      const start = entries.length ? this.offset % entries.length : 0
      this.offset = start + BILLING_RECOVERY_BATCH
      let channelClosed = false
      for (let i = 0; i < Math.min(BILLING_RECOVERY_BATCH, entries.length); i++) {
        const entry = entries[(start + i) % entries.length]!
        const hasReceipt = entry.phase === 'receipt' && entry.receipt !== undefined
        const selection = selectBillingRecoveryOperation({ hasReceipt, recovery: entry.recovery }, this.now())
        if (selection.action !== 'run') continue
        try {
          if (selection.operation === 'report') await this.settle(entry.key, entry.scope, entry.receipt!)
          else {
            const ack = await this.transport()!.inspect(entry.scope, entry.runId, entry.admission.requestId)
            const decision = decideBillingRecoverySuccess(ack, this.now())
            if (decision.action === 'pending_poll') {
              // POO-247 BRC-02: a `pending` 200 is still one successful request
              // (auth, network, gateway all work) — clear the channel cooldown
              // and the entry's backoff, persist the ≥60s GET poll, and keep
              // the entry queued.
              this.outbox.markPendingPoll(entry.key, decision.nextPollAt)
              this.entryBackoff.clear(entry.key)
              this.channelBackoff.recordSuccess(channelKey)
            } else if (decision.action === 'settle') {
              // Aligned with settle(): a receipt whose outputDisposition is
              // `usable` finishes `completed`, not `unknown`.
              await this.finishAfterSettlement(this.transport()!, entry.scope, entry.runId, entry.receipt?.outputDisposition === 'usable' ? 'completed' : 'unknown', decision.settlement)
              this.outbox.applySettlement(entry.key, decision.settlement)
              this.entryBackoff.clear(entry.key)
              this.channelBackoff.recordSuccess(channelKey)
            }
            // keep_queued: the inspect answered without a settlement — the
            // entry stays queued with its existing clocks.
          }
        } catch (error) {
          // POO-247 BRC-01/03/06: ONE shared decision — no path-local status
          // switch. The assistant additionally probes `finish(failed)` for a
          // missing admission.
          const decision = decideBillingRecoveryError({
            errorClass: classifyBillingRecoveryError(error),
            hasReceipt,
            notFoundAttempts: entry.recovery?.notFoundAttempts ?? 0,
            probeAvailable: true,
          })
          switch (decision.action) {
            case 'quarantine_conflict':
              this.outbox.markConflict(entry.key)
              // Quarantined entries never replay; drop any stale backoff too.
              this.entryBackoff.clear(entry.key)
              noteQuarantined('conflict', hasReceipt ? 'receipt' : 'admission', 'conflict', undefined, entry.key, error)
              break
            case 'quarantine_rejected':
              this.outbox.markRejected(entry.key)
              this.entryBackoff.clear(entry.key)
              noteQuarantined('rejected', hasReceipt ? 'receipt' : 'admission', 'rejected', undefined, entry.key, error)
              break
            case 'quarantine_not_found':
              // Persist the final attempt count before quarantining, so the
              // audit file and the diag event tell the same story.
              this.outbox.recordNotFoundAttempt(entry.key)
              this.outbox.markRejected(entry.key)
              this.entryBackoff.clear(entry.key)
              noteQuarantined('rejected', hasReceipt ? 'receipt' : 'admission', decision.reason, decision.attempts, entry.key, error)
              break
            case 'not_found_probe': {
              // BRC-03: a missing admission is not a settlement. Ask the
              // original run to finish; only its validated no-charge
              // acknowledgement can release a journal left by a failed
              // admission and a lost finish response. A 404 from the finish
              // itself proves the run never existed (immediate quarantine);
              // anything else counts one persisted attempt towards the
              // bounded quarantine.
              const attempted = await this.transport()!.finish(entry.scope, entry.runId, { status: 'failed' })
                .then((value): { kind: 'parsed'; result: ReturnType<typeof assistantFinishResponseSchema.safeParse> } => ({ kind: 'parsed', result: assistantFinishResponseSchema.safeParse(value) }))
                .catch((finishError: unknown): { kind: 'error'; error: unknown } => ({ kind: 'error', error: finishError }))
              let verdict: BillingNotFoundProbeVerdict
              if (attempted.kind === 'parsed' && attempted.result.success
                && attempted.result.data.runId === entry.runId && attempted.result.data.settlement === 'no_charge') verdict = 'discarded_no_charge'
              else if (attempted.kind === 'error' && classifyBillingRecoveryError(attempted.error) === 'not_found') verdict = 'finish_not_found'
              else verdict = 'finish_transient'
              const probe = decideBillingNotFoundProbe(verdict, entry.recovery?.notFoundAttempts ?? 0)
              if (probe.action === 'discard') {
                this.outbox.discardRejectedAdmission(entry.key)
                // BRC-01 fix: the entry left the journal — handle nothing
                // further for it (the old code fell through into the original
                // error's classification and re-recorded a discarded key).
                this.entryBackoff.clear(entry.key)
                break
              }
              this.applyNotFoundOutcome(probe, hasReceipt, entry.key, error)
              break
            }
            case 'not_found_count':
              this.outbox.recordNotFoundAttempt(entry.key)
              this.entryBackoff.recordEntryFailure(entry.key, this.now())
              break
            case 'quarantine_not_found_exhausted':
              this.outbox.recordNotFoundAttempt(entry.key)
              this.outbox.markRejected(entry.key)
              this.entryBackoff.clear(entry.key)
              noteQuarantined('rejected', hasReceipt ? 'receipt' : 'admission', 'not_found_exhausted', decision.attempts, entry.key, error)
              break
            case 'channel_backoff':
              this.channelBackoff.recordChannelFailure(channelKey, this.now(), error)
              channelClosed = true
              break
            case 'entry_backoff': this.entryBackoff.recordEntryFailure(entry.key, this.now()); break
          }
          if (channelClosed) {
            // POO-256: resume the ring AFTER the entry that broke the channel —
            // a status-less error that only this entry provokes (e.g. a
            // contract-violating 200) must not pin the start and starve the rest.
            this.offset = start + i + 1
            break
          }
        }
      }
    } finally { this.recovering = false }
  }

  /** POO-424 BILL-STOP-04: runs a previous process started but never finished.
   * At app start (or session rebuild) every unresolved journal entry belongs
   * to a run that is not attached to a live runtime — finish it 'unknown' so
   * the admin settlement worker closes its pending provider requests promptly
   * (verified ~1 minute) instead of the run holding an in-flight admission
   * slot until the timeout settlement. Journal entries keep their own recovery
   * semantics untouched: after the sweep, the receipt path converges through
   * the existing report/recovery (a late report on the now-finalized run
   * retires the entry quarantined, which is the honest terminal outcome).
   * Bounded: at most ASSISTANT_BILLING_SWEEP_MAX finishes within the deadline;
   * a run_finalized 409 counts as already closed. Never throws. */
  async sweepOrphanedRuns(accountId: string, adminOrigin: string,
    deadlineMs = ASSISTANT_BILLING_SWEEP_DEADLINE_MS): Promise<{ swept: number; failed: number }> {
    const transport = this.transport()
    if (!transport) return { swept: 0, failed: 0 }
    const deadline = this.now() + deadlineMs
    const entries = this.outbox.entries(accountId, adminOrigin)
      .filter(entry => (entry.phase === 'admission' || entry.phase === 'receipt') && !this.live.has(entry.key))
    let swept = 0, failed = 0
    for (const entry of entries) {
      if (swept + failed >= ASSISTANT_BILLING_SWEEP_MAX || this.now() >= deadline) break
      try {
        await transport.finish(entry.scope, entry.runId, { status: 'unknown' })
        swept++
      } catch (error) {
        if (isTerminalFinishOutcome(error)) { swept++; continue }
        failed++
      }
    }
    return { swept, failed }
  }

  /** BRC-03: persists one bounded not-found probe outcome. `discard` never
   * reaches here (handled above); the shared decision either counts one more
   * attempt (entry backoff only — no quarantine diagnostics until it actually
   * quarantines) or quarantines as not_found / exhausted with the shared diag
   * event. */
  private applyNotFoundOutcome(
    outcome: BillingNotFoundProbeDecision,
    hasReceipt: boolean,
    key: string,
    error: unknown,
  ): void {
    const phase = hasReceipt ? 'receipt' as const : 'admission' as const
    if (outcome.action === 'discard') return
    if (outcome.action === 'not_found_count') {
      this.outbox.recordNotFoundAttempt(key)
      this.entryBackoff.recordEntryFailure(key, this.now())
      return
    }
    // Persist the final attempt count before quarantining, so the audit file
    // and the diag event tell the same story.
    this.outbox.recordNotFoundAttempt(key)
    this.outbox.markRejected(key)
    this.entryBackoff.clear(key)
    noteQuarantined('rejected', phase, outcome.action === 'quarantine_not_found' ? outcome.reason : 'not_found_exhausted', outcome.attempts, key, error)
  }
}

let transport: AssistantBillingTransport | null = null
let coordinator: AssistantBillingCoordinator | undefined
let retryTimer: ReturnType<typeof setInterval> | undefined
let billingSession: (() => Promise<{ accountId: string; adminOrigin: string } | null>) | undefined
function getCoordinator(): AssistantBillingCoordinator {
  return coordinator ??= new AssistantBillingCoordinator(new BillingOutbox<AssistantBillingJournalScope>(join(CONFIG_DIR, 'assistant-billing')), () => transport)
}
export function setAssistantBillingTransport(next: AssistantBillingTransport, session: () => Promise<{ accountId: string; adminOrigin: string } | null>): void {
  transport = next; billingSession = session
  // POO-256: this runs ONCE at process startup; a re-login clears the old
  // transport's cooldown via resetAssistantBillingChannel (below).
  getCoordinator().resetChannel()
  const recover = async (sweepOrphans = false) => {
    const original = await billingSession?.().catch(() => null)
    if (!original) return
    await getCoordinator().recover(original.accountId, original.adminOrigin)
    // POO-424 BILL-STOP-04: once per process start, after the receipt sweep,
    // finish 'unknown' whatever journaled runs remain unresolved — they are
    // not attached to a live runtime. The periodic sweeps above do not do
    // this: while the process lives, an unresolved entry may belong to a
    // session that is still mid-request.
    if (sweepOrphans) await getCoordinator().sweepOrphanedRuns(original.accountId, original.adminOrigin)
  }
  // Strictly once per process: a re-registered transport must never sweep runs
  // that belong to sessions live in THIS process.
  const firstRun = !retryTimer
  if (!retryTimer) { retryTimer = setInterval(() => { void recover().catch(() => {}) }, 30_000); retryTimer.unref?.() }
  void recover(firstRun).catch(() => {})
}
/** POO-256: a fresh admin session (re-login / deliberate account switch)
 * invalidates the previous transport's channel cooldown. It only clears
 * cooldown state, so it is safe to call before the new tokens are stored —
 * the next sweep reads the tokens on its own; if that write fails the next
 * 401 simply re-opens the cooldown at its first step. */
export function resetAssistantBillingChannel(): void {
  getCoordinator().resetChannel()
}
export function createAssistantBillingHooks(scope: AssistantBillingJournalScope, isCurrent: () => boolean, runs?: AssistantBillingSessionRunRegistry): ManagedBillingHooks {
  return getCoordinator().hooks(scope, isCurrent, runs)
}

/**
 * POO-177: the structured billing facts of a thrown send/turn failure, as
 * they may ride the session event stream to the renderer. An admission
 * rejection (AdminError) carries its runtime errorCode and HTTP status;
 * anything without those trusted structured fields classifies as `undefined`
 * — the event then stays a plain error and the renderer never guesses a
 * billing class from message text. Only the shared billing classes are
 * forwarded, so the field's presence itself means "candidate billing block".
 */
export function readBillingErrorClassification(error: unknown): SessionBillingErrorClassification | undefined {
  const source = error as { errorCode?: unknown; status?: unknown } | null
  const errorCode = typeof source?.errorCode === 'string' ? source.errorCode : undefined
  const status = typeof source?.status === 'number' ? source.status : undefined
  const isBillingClass = isInsufficientCreditCode(errorCode) || status === 402 || status === 429
  if (!isBillingClass) return undefined
  return {
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(status !== undefined ? { status } : {}),
  }
}
