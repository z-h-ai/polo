import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import type { AdminFinishAppRunResponse, AssistantBillingCapabilities } from '@polo-ai/shared/admin'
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
import { billingAssistantPreparationResponseSchema, billingRuntimeAdmissionResponseSchema, billingRuntimeFinishResponseSchema, billingUsageSchema, type BillingAssistantSettlementInput, type BillingRuntimeAdmissionInput, type BillingRuntimeUsageInput } from '@polo-ai/shared/admin/billing-runtime-contract'
import type { AssistantSettlement } from '@polo-ai/shared/agent/assistant-host-tools'
import type { ManagedBillingContext, ManagedBillingFacts, ManagedBillingHooks, ManagedBillingLease, ManagedBillingResult } from '@polo-ai/shared/credentials/managed-billing-observation'

// AdminClient validates the HTTP envelope and returns this flat DTO. Derive
// its fields from the canonical wire schema; do not require wire idempotent
// or invent another status/settlement enum at the transport consumer.
const assistantFinishResponseSchema = billingRuntimeFinishResponseSchema.shape.run.extend({
  settlement: billingRuntimeFinishResponseSchema.shape.settlement,
}) satisfies z.ZodType<AdminFinishAppRunResponse>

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

/** POO-409 W7: the trusted settlement acknowledgement one report or one
 * combined settle answers with. `pending` is a successful request that is
 * still not a settlement; `platform_absorbed` rides a `no_charge` only. */
export type AssistantBillingSettlementAck = { settlement?: 'pending' | 'confirmed' | 'no_charge'; resolution?: 'platform_absorbed' }

export interface AssistantBillingTransport {
  /** POO-409 W1: interface discovery for the assistant admission protocol.
   * Optional — a transport without it negotiates the legacy two-step. */
  capabilities?(scope: AssistantBillingJournalScope, context?: ManagedBillingContext): Promise<AssistantBillingCapabilities>
  /** POO-409 W1: one combined preparation (start + admission in one
   * idempotent round trip). Optional — only consulted when the discovered
   * preparation contract is advertised. */
  prepare?(scope: AssistantBillingJournalScope, runId: string, input: BillingRuntimeAdmissionInput, context?: ManagedBillingContext): Promise<unknown>
  start(scope: AssistantBillingJournalScope, input: { subjectKind: 'polo_assistant'; productSpaceId: string; runId: string }, context?: ManagedBillingContext): Promise<unknown>
  admit(scope: AssistantBillingJournalScope, runId: string, input: BillingRuntimeAdmissionInput, context?: ManagedBillingContext): Promise<unknown>
  report(scope: AssistantBillingJournalScope, input: BillingRuntimeUsageInput): Promise<AssistantBillingSettlementAck>
  /** POO-409 W7: one settlement round trip — the idempotent usage report plus
   * the caller's terminal decision, so no separate finish is paid. Optional —
   * only consulted when the discovered settlement contract is advertised. A
   * refused closure answers with the settled acknowledgement itself (the
   * client banks a validated annex), never a re-send. */
  settle?(scope: AssistantBillingJournalScope, runId: string, input: BillingAssistantSettlementInput): Promise<AssistantBillingSettlementAck>
  inspect(scope: AssistantBillingJournalScope, runId: string, requestId: string): Promise<{ settlement?: 'pending' | 'confirmed' | 'no_charge' }>
  finish(scope: AssistantBillingJournalScope, runId: string, input: { status: 'completed' | 'unknown' | 'failed' }): Promise<unknown>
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
  private pendingWrites = new Map<string, { journal: BillingOutbox<AssistantBillingJournalScope>; scope: AssistantBillingJournalScope; receipt: BillingRuntimeUsageInput }>()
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
    /** POO-409 W8: the `admitted/` journal of the deferred protocol. Absent
     * means every attempt keeps the legacy timing and directory. */
    private readonly admitted?: BillingOutbox<AssistantBillingJournalScope>,
  ) {
    this.entryBackoff = new BillingEntryBackoff(random)
  }
  /** POO-256: a fresh transport/session binding describes a new channel; the
   * previous cooldown (e.g. for a now-replaced token) no longer applies. */
  resetChannel(): void {
    this.channelBackoff.clearAll()
  }
  hooks(originalScope: AssistantBillingJournalScope, isCurrent: () => boolean): AssistantBillingHooks {
    const scope = { ...originalScope }
    const assertCurrent = () => { if (!isCurrent()) throw new Error('Original assistant billing scope changed') }
    return { beforeSend: async (facts, context) => {
      const assertActive = () => { assertCurrent(); context?.signal?.throwIfAborted() }
      assertActive()
      const transport = this.transport()
      if (!transport) throw new Error('Trusted assistant billing is unavailable')
      // POO-409 W1: discovery cannot create billable work, so it runs before an
      // admission intent is staged. A transport without the discovery hook
      // negotiates the legacy two-step.
      const capabilities: AssistantBillingCapabilities = transport.capabilities
        ? await transport.capabilities(scope, context)
        : { preparation: false, recovery: false, settlement: false }
      const combined = Boolean(transport.prepare) && capabilities.preparation
      // POO-409 W7: negotiated once per attempt while the capability cache is
      // warm, so the post-end settle never pays an extra discovery round trip.
      const oneSettle = Boolean(transport.settle) && capabilities.settlement
      // POO-409 W8: only a deployment that also owns the offline recovery of an
      // unknown prepare outcome may defer the journal — until then the intent
      // is already on disk when the network goes out, which is what makes the
      // legacy timing safe. The deferred protocol journals its own `admitted/`
      // directory; every other shape keeps the legacy timing and root directory
      // untouched (old entries are never migrated or guessed at).
      const deferred = combined && capabilities.recovery && this.admitted !== undefined
      const journal = deferred ? this.admitted! : this.outbox
      assertActive()
      const runId = randomUUID(), requestId = randomUUID()
      const admission = { ...facts, productSpaceId: scope.productSpaceId, requestId }
      let key: string | undefined
      // One admission intent, journaled exactly once. The legacy timing stages
      // it before the network goes out; the deferred timing stages it once the
      // admission is confirmed, still before any send ticket may leave.
      const stageIntent = () => {
        if (key !== undefined) return key
        key = journal.stageAdmission(scope, runId, admission)
        this.live.add(key)
        return key
      }
      if (!deferred) stageIntent()
      let started = false
      // POO-286 D6: `unknown` until the receipt is durably staged; host tools
      // read this through lease.settlement() to report metering honestly.
      let settlement: AssistantSettlement = 'unknown'
      try {
        let admitted: { request: { requestId: string; providerCorrelation: { nonce: string; header: 'X-Polo-Request-Id' } } }
        if (combined) {
          // The server may commit the start before returning any response, so
          // a failure from here on is never treated as "nothing happened".
          started = true
          const prepared = billingAssistantPreparationResponseSchema.parse(await transport.prepare!(scope, runId, admission, context))
          if (prepared.runId !== runId) throw new Error('Assistant preparation changed its original run')
          admitted = prepared
        } else {
          await transport.start(scope, { subjectKind: 'polo_assistant', productSpaceId: scope.productSpaceId, runId }, context)
          started = true
          assertActive()
          admitted = billingRuntimeAdmissionResponseSchema.parse(await transport.admit(scope, runId, admission, context))
        }
        if (admitted.request.requestId !== requestId) throw new Error('Assistant admission changed its original identity')
        assertActive()
        if (deferred) {
          // POO-409 W8: the admission is now confirmed server-side, so journal
          // it before the send ticket may leave. A disk failure here returns no
          // ticket at all — a provider request is never sent against an
          // admission this process could not durably record.
          stageIntent()
        }
        // POO-409 W6: the durable stage and the network settle are separate
        // steps. `stagedReceipt` is set only once the fsync succeeded, so a
        // settle after a failed stage can never report an unjournaled receipt.
        let stagedReceipt: BillingRuntimeUsageInput | undefined
        return { providerCorrelation: admitted.request.providerCorrelation, assertCurrent: assertActive,
          runId, requestId, settlement: () => settlement,
          stage: async (result: ManagedBillingResult) => {
            if (stagedReceipt) return
            // Disk failure must surface. Never pretend an unjournaled receipt
            // is safe to drop, even when provider output was already streamed.
            const receipt = billingUsageSchema.parse({ ...result, productSpaceId: scope.productSpaceId, runId, requestId })
            // Bounded by the existing admission journal capacity. A temporary
            // disk error retains these exact final facts in memory for retry;
            // recovery never replaces them with an unknown/zero observation.
            const entryKey = key!
            this.pendingWrites.set(entryKey, { journal, scope, receipt })
            try {
              journal.stageReceipt(scope, receipt)
            } catch (error) {
              this.live.delete(entryKey)
              throw error
            }
            settlement = 'pending'
            this.pendingWrites.delete(entryKey)
            stagedReceipt = receipt
          },
          settle: async () => {
            if (!stagedReceipt) return
            try { await this.settle(key!, scope, stagedReceipt, journal, terminal => { settlement = terminal }, oneSettle).catch(() => {}) }
            finally { this.live.delete(key!) }
          } }
      } catch (error) {
        try {
          const definitivelyDenied = error instanceof AdminError && (
            // POO-239: in_flight_limit rides 409, which the status rule below
            // excludes, so it must be listed explicitly to stay definitive.
            ['insufficient_credit', 'quota_exhausted', 'budget_exhausted', 'in_flight_limit'].includes(error.errorCode)
            || error.status !== undefined && error.status >= 400 && error.status < 500 && ![408, 409, 429].includes(error.status))
          // POO-409 W1: a combined prepare answers a deterministic start refusal
          // with a validated receipt of THIS attempt. Only that exact identity
          // may retire the unsent intent; any other refusal may have committed
          // the start and must go through the finish probe below.
          const rejection = error instanceof AdminError ? error.details?.assistantPreparation : undefined
          const freshStartRejected = combined && definitivelyDenied
            && rejection?.phase === 'start_rejected'
            && rejection.runId === runId && rejection.requestId === requestId
          if ((freshStartRejected || !started && definitivelyDenied) && key !== undefined) journal.discardRejectedAdmission(key)
          else {
            // This catch precedes the return of the send ticket: no provider
            // request can have been sent. A transient admission failure can still
            // finish authoritatively with no charge. Retire only that exact run's
            // validated terminal acknowledgement, never a 404 or missing receipt.
            const finished = await transport.finish(scope, runId, { status: 'failed' })
              .then(value => assistantFinishResponseSchema.safeParse(value))
              .catch(() => null)
            if (started && finished?.success && finished.data.runId === runId
              && finished.data.settlement === 'no_charge' && key !== undefined) journal.discardRejectedAdmission(key)
          }
        } finally {
          // Keep the original key live through its terminal HTTP acknowledgement:
          // recovery must not concurrently finish this same run.
          if (key !== undefined) this.live.delete(key)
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
  /** POO-409 W7: whether THIS identity may settle in one round trip. The live
   * lease negotiates once at admission time (the capability cache is warm
   * there); the recovery sweep re-reads the bounded cache instead of trusting
   * a restart-lost decision, and any probe failure keeps the legacy two-step —
   * never a blind POST to a contract the deployment never advertised. */
  private async negotiateSettlement(scope: AssistantBillingJournalScope, negotiated?: boolean): Promise<boolean> {
    if (negotiated !== undefined) return negotiated
    const transport = this.transport()
    if (!transport?.settle || !transport.capabilities) return false
    try { return Boolean((await transport.capabilities(scope)).settlement) } catch { return false }
  }
  private async settle(key: string, scope: AssistantBillingJournalScope, receipt: BillingRuntimeUsageInput,
    journal: BillingOutbox<AssistantBillingJournalScope>, onSettled?: (settlement: 'confirmed' | 'no_charge') => void,
    negotiated?: boolean): Promise<void> {
    const transport = this.transport()
    if (!transport) return
    // POO-409 W7: when the deployment advertises the settlement contract, one
    // round trip reports the usage AND carries the terminal decision, so the
    // separate finish is no longer paid. The client banks a validated settled
    // acknowledgement when the run's closure was refused after the fact.
    const combinedSettle = negotiated === true ? transport.settle : undefined
    const ack = combinedSettle
      ? await combinedSettle(scope, receipt.runId, { usage: receipt, status: receipt.outputDisposition === 'usable' ? 'completed' : 'unknown' })
      : await transport.report(scope, receipt)
    const decision = decideBillingRecoverySuccess(ack, this.now())
    if (decision.action === 'keep_queued') return
    if (decision.action === 'pending_poll') {
      // POO-247 BRC-02: a `pending` 200 is one successful request (auth,
      // network, gateway all work) but not a settlement. Persist the durable
      // ≥60s GET poll so NO path — live retry, recovery sweep or a restart —
      // ever re-posts this receipt.
      journal.markPendingPoll(key, decision.nextPollAt)
      this.recordRequestSuccess(key, scope)
      return
    }
    const settlement = decision.settlement
    if (ack?.resolution === 'platform_absorbed' && settlement === 'no_charge') {
      // The audited resolution already finalized the original execution.
      // A late usable observation must not turn unknown/cancelled into completed.
      journal.applySettlement(key, 'no_charge')
      this.recordRequestSuccess(key, scope)
      onSettled?.('no_charge')
      return
    }
    // Finish before retirement, so a lost terminal acknowledgement is also
    // recoverable. Retries keep the exact original receipt and run status. The
    // combined settle already attempted the closure inside its own round trip:
    // re-finishing here would only overwrite a run another fact finalized.
    if (!combinedSettle) await this.finishAfterSettlement(transport, scope, receipt.runId, receipt.outputDisposition === 'usable' ? 'completed' : 'unknown', settlement)
    journal.applySettlement(key, settlement)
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
        try { pending.journal.stageReceipt(pending.scope, pending.receipt); this.pendingWrites.delete(key) } catch { /* Keep the original bounded in-memory receipt until storage recovers. */ }
      }
      // POO-256: a closed channel sends no requests at all — fail fast.
      const channelKey = billingChannelKey(accountId, adminOrigin)
      if (!this.channelBackoff.isChannelOpen(channelKey, this.now())) return
      // Due-filter precedes the ring slice, so cooling-down entries can never
      // occupy the whole batch and starve a fresh one (POO-256). POO-247
      // BRC-02: a durably pending entry additionally waits on its own ≥60s
      // GET clock while cooling down, so it never occupies a batch slot.
      // POO-409 W8: both journals sweep under one ring, so a deferred-protocol
      // entry survives a restart exactly like a legacy one and neither
      // directory can starve the other.
      const sweep = [
        ...this.outbox.entries(accountId, adminOrigin).map(entry => ({ entry, journal: this.outbox })),
        ...(this.admitted ? this.admitted.entries(accountId, adminOrigin).map(entry => ({ entry, journal: this.admitted! })) : []),
      ]
      const entries = sweep
        .filter(({ entry }) => !this.live.has(entry.key) && !this.pendingWrites.has(entry.key)
          && this.entryBackoff.isDue(entry.key, this.now())
          && isPendingPollDue(entry.recovery, this.now()))
      const start = entries.length ? this.offset % entries.length : 0
      this.offset = start + BILLING_RECOVERY_BATCH
      let channelClosed = false
      for (let i = 0; i < Math.min(BILLING_RECOVERY_BATCH, entries.length); i++) {
        const { entry, journal } = entries[(start + i) % entries.length]!
        const hasReceipt = entry.phase === 'receipt' && entry.receipt !== undefined
        const selection = selectBillingRecoveryOperation({ hasReceipt, recovery: entry.recovery }, this.now())
        if (selection.action !== 'run') continue
        try {
          if (selection.operation === 'report') await this.settle(entry.key, entry.scope, entry.receipt!, journal, undefined, await this.negotiateSettlement(entry.scope))
          else {
            const ack = await this.transport()!.inspect(entry.scope, entry.runId, entry.admission.requestId)
            const decision = decideBillingRecoverySuccess(ack, this.now())
            if (decision.action === 'pending_poll') {
              // POO-247 BRC-02: a `pending` 200 is still one successful request
              // (auth, network, gateway all work) — clear the channel cooldown
              // and the entry's backoff, persist the ≥60s GET poll, and keep
              // the entry queued.
              journal.markPendingPoll(entry.key, decision.nextPollAt)
              this.entryBackoff.clear(entry.key)
              this.channelBackoff.recordSuccess(channelKey)
            } else if (decision.action === 'settle') {
              // Aligned with settle(): a receipt whose outputDisposition is
              // `usable` finishes `completed`, not `unknown`.
              await this.finishAfterSettlement(this.transport()!, entry.scope, entry.runId, entry.receipt?.outputDisposition === 'usable' ? 'completed' : 'unknown', decision.settlement)
              journal.applySettlement(entry.key, decision.settlement)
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
              journal.markConflict(entry.key)
              // Quarantined entries never replay; drop any stale backoff too.
              this.entryBackoff.clear(entry.key)
              noteQuarantined('conflict', hasReceipt ? 'receipt' : 'admission', 'conflict', undefined, entry.key, error)
              break
            case 'quarantine_rejected':
              journal.markRejected(entry.key)
              this.entryBackoff.clear(entry.key)
              noteQuarantined('rejected', hasReceipt ? 'receipt' : 'admission', 'rejected', undefined, entry.key, error)
              break
            case 'quarantine_not_found':
              // Persist the final attempt count before quarantining, so the
              // audit file and the diag event tell the same story.
              journal.recordNotFoundAttempt(entry.key)
              journal.markRejected(entry.key)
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
                journal.discardRejectedAdmission(entry.key)
                // BRC-01 fix: the entry left the journal — handle nothing
                // further for it (the old code fell through into the original
                // error's classification and re-recorded a discarded key).
                this.entryBackoff.clear(entry.key)
                break
              }
              this.applyNotFoundOutcome(probe, hasReceipt, entry.key, error, journal)
              break
            }
            case 'not_found_count':
              journal.recordNotFoundAttempt(entry.key)
              this.entryBackoff.recordEntryFailure(entry.key, this.now())
              break
            case 'quarantine_not_found_exhausted':
              journal.recordNotFoundAttempt(entry.key)
              journal.markRejected(entry.key)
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
    journal: BillingOutbox<AssistantBillingJournalScope>,
  ): void {
    const phase = hasReceipt ? 'receipt' as const : 'admission' as const
    if (outcome.action === 'discard') return
    if (outcome.action === 'not_found_count') {
      journal.recordNotFoundAttempt(key)
      this.entryBackoff.recordEntryFailure(key, this.now())
      return
    }
    // Persist the final attempt count before quarantining, so the audit file
    // and the diag event tell the same story.
    journal.recordNotFoundAttempt(key)
    journal.markRejected(key)
    this.entryBackoff.clear(key)
    noteQuarantined('rejected', phase, outcome.action === 'quarantine_not_found' ? outcome.reason : 'not_found_exhausted', outcome.attempts, key, error)
  }
}

let transport: AssistantBillingTransport | null = null
let coordinator: AssistantBillingCoordinator | undefined
let retryTimer: ReturnType<typeof setInterval> | undefined
let billingSession: (() => Promise<{ accountId: string; adminOrigin: string } | null>) | undefined
function getCoordinator(): AssistantBillingCoordinator {
  // POO-409 W8: the deferred protocol journals into the `admitted/` subdirectory
  // of the same root — one class, one capacity and one cursor per directory, so
  // the two protocols never share a file and legacy entries are never migrated
  // or guessed at.
  return coordinator ??= new AssistantBillingCoordinator(
    new BillingOutbox<AssistantBillingJournalScope>(join(CONFIG_DIR, 'assistant-billing')),
    () => transport,
    Date.now, Math.random,
    new BillingOutbox<AssistantBillingJournalScope>(join(CONFIG_DIR, 'assistant-billing', 'admitted')),
  )
}
export function setAssistantBillingTransport(next: AssistantBillingTransport, session: () => Promise<{ accountId: string; adminOrigin: string } | null>): void {
  transport = next; billingSession = session
  // POO-256: this runs ONCE at process startup; a re-login clears the old
  // transport's cooldown via resetAssistantBillingChannel (below).
  getCoordinator().resetChannel()
  const recover = async () => {
    const original = await billingSession?.().catch(() => null)
    if (original) await getCoordinator().recover(original.accountId, original.adminOrigin)
  }
  if (!retryTimer) { retryTimer = setInterval(() => { void recover().catch(() => {}) }, 30_000); retryTimer.unref?.() }
  void recover().catch(() => {})
}
/** POO-256: a fresh admin session (re-login / deliberate account switch)
 * invalidates the previous transport's channel cooldown. It only clears
 * cooldown state, so it is safe to call before the new tokens are stored —
 * the next sweep reads the tokens on its own; if that write fails the next
 * 401 simply re-opens the cooldown at its first step. */
export function resetAssistantBillingChannel(): void {
  getCoordinator().resetChannel()
}
export function createAssistantBillingHooks(scope: AssistantBillingJournalScope, isCurrent: () => boolean): ManagedBillingHooks {
  return getCoordinator().hooks(scope, isCurrent)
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
