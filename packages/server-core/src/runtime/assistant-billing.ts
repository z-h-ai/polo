import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import type { AdminFinishAppRunResponse } from '@polo-ai/shared/admin'
import { join } from 'node:path'
import { CONFIG_DIR } from '@polo-ai/shared/config'
import { AdminError } from '@polo-ai/shared/admin'
import { BillingOutbox, type AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
import { BILLING_RECOVERY_BATCH, BillingChannelBackoff, BillingEntryBackoff, billingChannelKey, classifyBillingRecoveryError } from '@polo-ai/shared/admin/billing-recovery'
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

/** POO-256: quarantines (rejected/conflict) were completely invisible — one
 * bounded diag line makes them observable. Counts and codes only: never a
 * runId, requestId, receipt or file path. */
function noteQuarantined(kind: 'rejected' | 'conflict', phase: 'receipt' | 'admission', error: unknown): void {
  const source = error as { errorCode?: unknown; status?: unknown } | null
  const errorCode = typeof source?.errorCode === 'string' ? source.errorCode : undefined
  const status = typeof source?.status === 'number' ? source.status : undefined
  writeDiagEvent({
    event: 'billing_entry_quarantined',
    kind,
    phase,
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(status !== undefined ? { status } : {}),
  })
}

export interface AssistantBillingTransport {
  start(scope: AssistantBillingJournalScope, input: { subjectKind: 'polo_assistant'; productSpaceId: string; runId: string }, context?: ManagedBillingContext): Promise<unknown>
  admit(scope: AssistantBillingJournalScope, runId: string, input: BillingRuntimeAdmissionInput, context?: ManagedBillingContext): Promise<unknown>
  report(scope: AssistantBillingJournalScope, input: BillingRuntimeUsageInput): Promise<{ settlement?: 'pending' | 'confirmed' | 'no_charge'; resolution?: 'platform_absorbed' }>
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
  private pendingWrites = new Map<string, { scope: AssistantBillingJournalScope; receipt: BillingRuntimeUsageInput }>()
  /** POO-256: the recovery channel (account × origin) and each journal entry
   * fail on independent clocks — a dead channel stops the whole sweep, one
   * broken entry only slows itself so the ring slice cannot starve others. */
  private readonly channelBackoff = new BillingChannelBackoff()
  private readonly entryBackoff = new BillingEntryBackoff()
  constructor(
    private readonly outbox: BillingOutbox<AssistantBillingJournalScope>,
    private readonly transport: () => AssistantBillingTransport | null,
    private readonly now: () => number = Date.now,
  ) {}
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
              await this.settle(key, scope, receipt, terminal => { settlement = terminal }).catch(() => {})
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
        }
        throw error
      }
    } }
  }
  private async finishAfterSettlement(transport: AssistantBillingTransport, scope: AssistantBillingJournalScope,
    runId: string, status: 'completed' | 'unknown', settlement: 'pending' | 'confirmed' | 'no_charge'): Promise<void> {
    try { await transport.finish(scope, runId, { status }) }
    catch (error) {
      // The request acknowledgement has already proved canonical settlement.
      // A concurrent terminal run (including server timeout) must retain its
      // actual execution result; do not keep trying to overwrite it as unknown.
      if (settlement !== 'pending' && error instanceof AdminError
        && error.errorCode === 'run_finalized' && error.status === 409) return
      throw error
    }
  }
  private async settle(key: string, scope: AssistantBillingJournalScope, receipt: BillingRuntimeUsageInput,
    onSettled?: (settlement: 'confirmed' | 'no_charge') => void): Promise<void> {
    const transport = this.transport()
    if (!transport) return
    const ack = await transport.report(scope, receipt)
    if (!ack.settlement) return
    if (ack.resolution === 'platform_absorbed' && ack.settlement === 'no_charge') {
      // The audited resolution already finalized the original execution.
      // A late usable observation must not turn unknown/cancelled into completed.
      this.outbox.applySettlement(key, 'no_charge')
      this.recordRequestSuccess(key, scope)
      onSettled?.('no_charge')
      return
    }
    // Finish before retirement, so a lost terminal acknowledgement is also
    // recoverable. Retries keep the exact original receipt and run status.
    await this.finishAfterSettlement(transport, scope, receipt.runId, receipt.outputDisposition === 'usable' ? 'completed' : 'unknown', ack.settlement)
    this.outbox.applySettlement(key, ack.settlement)
    this.recordRequestSuccess(key, scope)
    // A `pending` acknowledgement is not terminal: the entry stays queued and
    // the lease keeps its staged `pending` settlement visibility.
    if (ack.settlement !== 'pending') onSettled?.(ack.settlement)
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
      // occupy the whole batch and starve a fresh one (POO-256).
      const entries = this.outbox.entries(accountId, adminOrigin)
        .filter(entry => !this.live.has(entry.key) && !this.pendingWrites.has(entry.key)
          && this.entryBackoff.isDue(entry.key, this.now()))
      const start = entries.length ? this.offset % entries.length : 0
      this.offset = start + BILLING_RECOVERY_BATCH
      let channelClosed = false
      for (let i = 0; i < Math.min(BILLING_RECOVERY_BATCH, entries.length); i++) {
        const entry = entries[(start + i) % entries.length]!
        try {
          if (entry.receipt) await this.settle(entry.key, entry.scope, entry.receipt)
          else {
            const ack = await this.transport()!.inspect(entry.scope, entry.runId, entry.admission.requestId)
            if (ack.settlement && ack.settlement !== 'pending') {
              await this.finishAfterSettlement(this.transport()!, entry.scope, entry.runId, 'unknown', ack.settlement)
              this.outbox.applySettlement(entry.key, ack.settlement)
              this.entryBackoff.clear(entry.key)
              this.channelBackoff.recordSuccess(channelKey)
            } else if (ack.settlement === 'pending') {
              // POO-256: a `pending` 200 is still one successful request (auth,
              // network, gateway all work) — clear the channel cooldown and the
              // entry's backoff, but it is not a settlement: no finish, no
              // applySettlement, the entry stays queued.
              this.entryBackoff.clear(entry.key)
              this.channelBackoff.recordSuccess(channelKey)
            }
          }
        } catch (error) {
          if (!entry.receipt && error instanceof AdminError && error.status === 404) {
            // A missing admission is not a settlement. Ask the original run to
            // finish; only its validated no-charge acknowledgement can release
            // a journal left by a failed admission and lost finish response.
            const finished = await this.transport()!.finish(entry.scope, entry.runId, { status: 'failed' })
              .then(value => assistantFinishResponseSchema.safeParse(value)).catch(() => null)
            if (finished?.success && finished.data.runId === entry.runId
              && finished.data.settlement === 'no_charge') {
              this.outbox.discardRejectedAdmission(entry.key)
              // The entry left the journal; drop any stale backoff too.
              this.entryBackoff.clear(entry.key)
            }
          }
          switch (classifyBillingRecoveryError(error)) {
            case 'conflict':
              this.outbox.markConflict(entry.key)
              // Quarantined entries never replay; drop any stale backoff too.
              this.entryBackoff.clear(entry.key)
              noteQuarantined('conflict', entry.receipt ? 'receipt' : 'admission', error)
              break
            case 'rejected':
              this.outbox.markRejected(entry.key)
              this.entryBackoff.clear(entry.key)
              noteQuarantined('rejected', entry.receipt ? 'receipt' : 'admission', error)
              break
            case 'channel':
              this.channelBackoff.recordChannelFailure(channelKey, this.now(), error)
              channelClosed = true
              break
            case 'entry': this.entryBackoff.recordEntryFailure(entry.key, this.now()); break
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
