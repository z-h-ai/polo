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

// POO-424 BILL-STOP-04: bounds for one startup-sweep attempt of runs a
// previous process left behind (finish 'unknown'). A staged leftover of the
// verified incident was 15–16 runs; the cap is generous headroom, the deadline
// keeps app start unaffected (each finish is bounded by the AdminClient
// deadline). Review F3: whatever one attempt could not finish (cap, deadline,
// offline transport) stays pending and is re-attempted on the 30 s recover
// tick until no unswept orphans remain.
const ASSISTANT_BILLING_SWEEP_MAX = 64
const ASSISTANT_BILLING_SWEEP_DEADLINE_MS = 10_000

/** POO-424 (round-2 review M5): bound on CONSECUTIVE unacknowledged finish
 * attempts per run (stop / quit / sweep / recover-tick retries share one
 * counter). Past the cap the registry stops retrying and writes one counts-only
 * diag line; the server's 12–24 h timeout settlement remains the documented
 * backstop that finally releases the run's in-flight admission slot. */
const ASSISTANT_BILLING_FINISH_RETRY_CAP = 10

/** POO-409 re-review N2: how long one admission may wait on the interface-
 * discovery probe before treating it as failed. A hung `/api/auth/config` must
 * not hold every admission on the full request deadline — a lost race rides
 * the all-false capability set (the legacy two-step), exactly like a failed
 * probe. */
const ASSISTANT_BILLING_PROBE_TIMEOUT_MS = 3_000
/** POO-409 re-review N2: how long one billing identity remembers a failed or
 * timed-out probe, so a hung endpoint does not re-charge every admission the
 * same wait. Short by design: after the window the next attempt probes again. */
const ASSISTANT_BILLING_PROBE_FAILURE_TTL_MS = 10_000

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
 * still not a settlement; `platform_absorbed` rides a `no_charge` only.
 * POO-409 re-review R1: `run` is the server-side run projection the combined
 * settle carries when THIS round trip attempted the run's closure — a
 * `pending` answer WITHOUT it means the server did not finish the run and the
 * client still owns the finish. The legacy report never carries one. */
export type AssistantBillingSettlementAck = {
  settlement?: 'pending' | 'confirmed' | 'no_charge'
  resolution?: 'platform_absorbed'
  run?: { runId: string; status: 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown' | 'timed_out' }
}
/** POO-424: terminal finish statuses of a billing run. `cancelled` (user-initiated
 * stop) rides the same admin wire contract the server already accepts
 * (`billingRunFinishSchema`), it was only missing on this client-side type. */
export type AssistantBillingFinishStatus = 'completed' | 'failed' | 'cancelled' | 'unknown'

export interface AssistantBillingTransport {
  /** POO-409 W1: interface discovery for the assistant admission protocol.
   * Optional — a transport without it negotiates the legacy two-step. */
  capabilities?(scope: AssistantBillingJournalScope, context?: ManagedBillingContext): Promise<AssistantBillingCapabilities>
  /** POO-409 review H1: drop the cached capability answer for this scope. A
   * negotiated v2 route answering 404/405 means Admin no longer serves that
   * contract, so the transport must forget its bounded answer immediately
   * instead of serving it for the rest of the 60s TTL. Optional — an
   * in-memory transport without a cache simply omits it. */
  invalidateCapabilities?(scope: AssistantBillingJournalScope): void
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
  finish(scope: AssistantBillingJournalScope, runId: string, input: { status: AssistantBillingFinishStatus }): Promise<unknown>
}

/** A run is finally closed when its terminal finish is acknowledged — a
 * `run_finalized` 409 counts as closed too (some other path won the race with
 * an equally terminal status; see finishAfterSettlement). */
function isTerminalFinishOutcome(error: unknown): boolean {
  return error instanceof AdminError && error.errorCode === 'run_finalized' && error.status === 409
}

/** POO-409 review H1: an HTTP 404/405 from a NEGOTIATED v2 route (combined
 * prepare, combined settle) means the deployment no longer serves that route
 * — Admin was rolled back below the v2 contract while this client's capability
 * cache still claimed it. It is never a statement about the run or the receipt:
 * for a fresh prepare of a brand-new run, and for the run-scoped settlement
 * route, "route missing" is the only honest reading, so the caller may retry
 * the same attempt over the legacy path. A legacy `report`'s 404 ("no such
 * request") keeps its existing, stricter semantics.
 * POO-409 re-review R2: a 404/405 that carries a VALIDATED contract annex is
 * an application refusal, not a missing route — the route answered (the Admin
 * prepare route refuses a fresh start with 404 `not_found` plus
 * `details.assistantPreparation { runId, requestId, phase: "start_rejected" }`,
 * and a settle's refusal rides `details.assistantSettlement`). AdminClient
 * validated the shape before it ever landed in `details`, so its presence
 * proves the v2 contract is alive: no cache invalidation, no legacy fallback —
 * the existing definitive-refusal handling owns the answer. */
function isV2RouteGone(error: unknown): boolean {
  if (!(error instanceof AdminError) || (error.status !== 404 && error.status !== 405)) return false
  const details = error.details as { assistantPreparation?: unknown; assistantSettlement?: unknown } | undefined
  return details?.assistantPreparation === undefined && details?.assistantSettlement === undefined
}

/** POO-424 (review F6a): coalescing precedence when several terminal statuses
 * race for one run (user stop vs worker exit vs quit). `cancelled` is the
 * user's explicit decision and must never degrade to failed/unknown; `failed`
 * is the typed abnormal end; `unknown` is the least-informative fallback.
 * `completed` never enters this race (the settlement path retires the run
 * directly, never through the registry), so it only fills an empty slot. */
const FINISH_STATUS_PRECEDENCE: Record<AssistantBillingFinishStatus, number> = { cancelled: 3, failed: 2, unknown: 1, completed: 0 }
function precedenceUpgrade(prior: AssistantBillingFinishStatus | undefined, next: AssistantBillingFinishStatus): AssistantBillingFinishStatus {
  return prior !== undefined && FINISH_STATUS_PRECEDENCE[prior] >= FINISH_STATUS_PRECEDENCE[next] ? prior : next
}
/** One tracked run: its finisher plus the bookkeeping that coalesces concurrent
 * finish requests onto ONE wire attempt per run. */
interface TrackedAssistantBillingRun {
  finish: (status: AssistantBillingFinishStatus) => Promise<unknown>
  /** Highest-precedence status requested but not yet acknowledged. Drives the
   * wire status of the current/next attempt and the recover-tick retry (F4). */
  requested?: AssistantBillingFinishStatus
  /** The attempt currently on the wire, if any: concurrent requests coalesce
   * onto it instead of firing a second PATCH (review F6a). */
  attempt?: Promise<boolean>
  /** Round-2 review M5: consecutive unacknowledged finish attempts (any
   * status). Reaching ASSISTANT_BILLING_FINISH_RETRY_CAP drops the run from
   * the registry — no further stop/quit/sweep/tick retries. */
  failedFinishAttempts?: number
  /** POO-409 re-review R1: true while `requested` is a finish the pending
   * settle owed (not an explicit stop/quit request). The next `track()` of the
   * same run — a multi-request run admitting its next request — revokes it:
   * the run was not over after all. Survives a failed dispatch attempt (the
   * server did not close the run, so a later admission is still possible). */
  owedByPendingSettle?: boolean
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
  private readonly live = new Map<string, TrackedAssistantBillingRun>()
  track(runId: string, finish: (status: AssistantBillingFinishStatus) => Promise<unknown>): void {
    const entry = this.live.get(runId)
    if (!entry) { this.live.set(runId, { finish }); return }
    // POO-409 re-review R1: the same run admits again (a multi-request run in
    // the middle of a tool loop — request N settled `pending`, request N+1 is
    // about to be admitted on this run). The run is NOT over: revoke the
    // finish the pending settle owed and that has not gone out yet. An
    // explicit stop/quit request, or a dispatch already on the wire, stays.
    if (entry.owedByPendingSettle === true && entry.attempt === undefined) {
      entry.requested = undefined
      entry.owedByPendingSettle = false
    }
  }
  /** The run reached a terminal finish through its own flow (settlement,
   * rejected admission, recovery settle) — drop it so stop/quit/sweep never
   * re-finish it. */
  retire(runId: string): void { this.live.delete(runId) }
  activeRunIds(): string[] { return [...this.live.keys()] }
  /** Runs whose finish was requested but never acknowledged, with the
   * remembered highest-precedence status to re-attempt (review F4). */
  pendingFinishEntries(): Array<[runId: string, status: AssistantBillingFinishStatus]> {
    return [...this.live.entries()].filter(([, entry]) => entry.requested !== undefined)
      .map(([runId, entry]) => [runId, entry.requested!])
  }
  /** POO-409 re-review R1: the live settle answered `pending` and the
   * acknowledgement carried no server-side `run` closure — the client still
   * owns the finish and exactly ONE is owed for this run once the run is
   * over. The finish is NOT dispatched here: a multi-request run in the middle
   * of a tool loop admits its NEXT request only after this settle, and that
   * admission re-enters through `track()`, which revokes an owed-but-not-yet-
   * sent finish. The 30 s recover tick dispatches whatever stays requested
   * (`retryPendingFinishes`, already wired via the recover-tick subscriber),
   * and an explicit stop/quit still dispatches immediately through `finishRun`
   * and wins the precedence. A run already retired by an acknowledged stop is
   * skipped. Never throws. */
  requestFinishWhenOver(runId: string, status: AssistantBillingFinishStatus): void {
    const entry = this.live.get(runId)
    if (!entry) return
    const prior = entry.requested
    entry.requested = precedenceUpgrade(prior, status)
    if (entry.requested === status && (prior === undefined || entry.owedByPendingSettle === true)) entry.owedByPendingSettle = true
    else if (entry.requested !== 'completed') entry.owedByPendingSettle = false
  }
  /** POO-424 (review F4): re-attempt every requested-but-unacknowledged finish
   * with its remembered status, so a transient failure at stop time still
   * reaches a terminal finish via the 30 s recover tick (BILL-STOP-01 ≤60 s).
   * Returns the closed runIds. Never throws. */
  async retryPendingFinishes(): Promise<string[]> {
    const closed: string[] = []
    for (const [runId, status] of this.pendingFinishEntries()) if (await this.finishRun(runId, status)) closed.push(runId)
    return closed
  }
  /** Returns true when this call closed the run (or found it already closed
   * server-side); false when there was nothing to finish or the attempt
   * failed transiently. Never throws. */
  async finishRun(runId: string, status: AssistantBillingFinishStatus): Promise<boolean> {
    const entry = this.live.get(runId)
    if (!entry) return false
    entry.requested = precedenceUpgrade(entry.requested, status)
    // POO-409 re-review R1: an explicit request (stop/quit/sweep) that wins
    // the precedence now owns the dispatch — the pending-settle provenance no
    // longer applies, so a later re-admission must never revoke it. The
    // recover tick re-dispatching an owed `completed` keeps the provenance: a
    // failed attempt leaves the run open and revocable.
    if (entry.requested !== 'completed') entry.owedByPendingSettle = false
    // Review F6a: one wire attempt at a time. A dispatch already on the wire
    // absorbs this request — the attempt re-reads `requested` when it settles,
    // so a higher-precedence status that arrived meanwhile goes out on the
    // follow-up PATCH (only ever after a FAILED attempt; an acknowledged
    // terminal needs no second PATCH). Precedence: cancelled > failed >
    // unknown — the user's explicit stop must never degrade to a quit's
    // unknown; `completed` never enters this race (the settlement path retires
    // the run directly, never through the registry).
    // Round-2 review M4: clear the attempt through a `.finally` REACTION, not
    // a `finally` block inside the attempt body. A synchronously-throwing
    // finisher settles the attempt body BEFORE the `??=` below stores the
    // promise; a reaction always runs AFTER that assignment, so the stranded
    // settled promise is still cleared and the next finish retries. The
    // attempt body itself still starts synchronously, preserving the F6a
    // coalescing/precedence ordering for statuses that arrive while a dispatch
    // is pending.
    entry.attempt ??= this.runFinishAttempt(runId, entry).finally(() => { entry.attempt = undefined })
    return entry.attempt
  }
  private async runFinishAttempt(runId: string, entry: TrackedAssistantBillingRun): Promise<boolean> {
    for (;;) {
      const requested = entry.requested
      // Retired meanwhile (its own settlement/recovery path) or nothing left.
      if (requested === undefined || !this.live.has(runId)) return false
      const sent = requested
      try {
        await entry.finish(requested)
        this.settleTracked(runId, entry)
        return true
      } catch (error) {
        // A run_finalized 409 means the run is terminal server-side — closed.
        if (isTerminalFinishOutcome(error)) { this.settleTracked(runId, entry); return true }
        // Round-2 review M5: count consecutive unacknowledged attempts; at
        // the cap drop the run from the registry (no further stop/quit/sweep/
        // tick retries) with one counts-only diag line — the server's
        // 12–24 h timeout settlement remains the backstop.
        const failures = (entry.failedFinishAttempts ?? 0) + 1
        entry.failedFinishAttempts = failures
        if (failures >= ASSISTANT_BILLING_FINISH_RETRY_CAP) {
          writeDiagEvent({ event: 'billing_finish_retry_capped', attempts: failures })
          this.live.delete(runId)
          return false
        }
        // Transient: `requested` stays remembered for the recover tick
        // (review F4) and a later stop/quit/sweep. Loop ONLY for a
        // higher-precedence status that arrived while this attempt was on
        // the wire; otherwise stop here.
        const pending = entry.requested
        if (pending === undefined || FINISH_STATUS_PRECEDENCE[pending] <= FINISH_STATUS_PRECEDENCE[sent]) return false
      }
    }
  }
  private settleTracked(runId: string, entry: TrackedAssistantBillingRun): void {
    entry.requested = undefined
    if (this.live.get(runId) === entry) this.live.delete(runId)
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
  /** POO-424 consumers of the pre-W6 single-shot completion: the durable
   * stage (journal receipt, before any response byte) followed by the
   * post-response network settle, in one call. */
  complete(result: ManagedBillingResult): Promise<void>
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
  /** POO-424 (review F1): runIds THIS process itself terminal-finished — the
   * finish attempt was acknowledged, or the server answered the finish with
   * `run_finalized` (equally terminal). The stop-before-report ordering makes
   * the interrupted request's own report/inspect land on an already-finalized
   * run: that 409 is the expected honest terminal outcome of our own finish,
   * not a refusal of the entry's facts, so recovery retires the entry silently
   * instead of quarantining it (the quarantine ring would otherwise fill the
   * shared journal to capacity and brick admission). */
  private readonly selfFinalizedRuns = new Set<string>()
  /** POO-424 (review F6b): the session registries known to this coordinator.
   * Recovery settles/finalizes runs behind these backbones too — without the
   * link a recovery-settled run would stay tracked and stop/quit would re-PATCH
   * a closed run. Bounded by the (small) number of sessions per process. */
  private readonly sessionRegistries = new Set<AssistantBillingSessionRunRegistry>()
  /** POO-424 (review F3): journal keys whose run this process already
   * terminal-finished through a sweep attempt. Later sweep attempts skip them,
   * so a retry round never re-PATCHes an already-closed run. */
  private readonly sweepFinishedKeys = new Set<string>()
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
  private static selfFinalizedKey(scope: AssistantBillingJournalScope, runId: string): string {
    return `${scope.accountId}\n${scope.adminOrigin}\n${runId}`
  }
  /** Record that THIS process terminal-finished a run: its finish was
   * acknowledged, or the finish itself was answered `run_finalized` 409
   * (equally terminal). */
  private noteSelfFinalized(scope: AssistantBillingJournalScope, runId: string): void {
    this.selfFinalizedRuns.add(AssistantBillingCoordinator.selfFinalizedKey(scope, runId))
  }
  private hasSelfFinalized(scope: AssistantBillingJournalScope, runId: string): boolean {
    return this.selfFinalizedRuns.has(AssistantBillingCoordinator.selfFinalizedKey(scope, runId))
  }
  /** POO-424 (round-2 review M7): the journal entry that carried this run left
   * the outbox (discarded or settled) — no recovery operation can ever touch
   * the run again, so drop its self-finalized marker (and any sweep-ledger
   * key) instead of holding it for the rest of the process lifetime. */
  private forgetFinishedRun(scope: AssistantBillingJournalScope, runId: string, key?: string): void {
    this.selfFinalizedRuns.delete(AssistantBillingCoordinator.selfFinalizedKey(scope, runId))
    if (key !== undefined) this.sweepFinishedKeys.delete(key)
  }
  /** POO-424 (review F6b): a run was just finalized outside the session
   * lifecycle (recovery settle, sweep finish) — drop it from every known
   * session registry so stop/quit never re-PATCH a closed run. */
  private retireTrackedRun(runId: string): void {
    for (const runs of this.sessionRegistries) runs.retire(runId)
  }
  /** POO-409 re-review N2: identities whose last probe failed or timed out,
   * with the earliest retry instant. In-memory per coordinator (a fresh
   * transport binding is a new channel anyway). */
  private readonly probeFailures = new Map<string, number>()
  /** POO-409 re-review N2: race the interface-discovery probe against a short
   * deadline. A lost race (a hung `/api/auth/config`) is treated exactly like
   * a failed probe — the all-false capability set sends the attempt down the
   * legacy two-step — instead of holding every admission on the full request
   * deadline. The failure is negatively cached per billing identity for a
   * short window; a success (or an expired window) clears it. The losing probe
   * is left running: its answer still populates the transport's own bounded
   * cache for whoever waits on it. Never throws. */
  private async probeCapabilities(transport: AssistantBillingTransport, scope: AssistantBillingJournalScope, context?: ManagedBillingContext): Promise<AssistantBillingCapabilities> {
    const allFalse: AssistantBillingCapabilities = { preparation: false, recovery: false, settlement: false }
    if (!transport.capabilities) return allFalse
    const key = `${scope.adminOrigin}\n${scope.accountId}`
    const failedUntil = this.probeFailures.get(key)
    if (failedUntil !== undefined && this.now() < failedUntil) return allFalse
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const capabilities = await Promise.race([
        transport.capabilities(scope, context),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Assistant capability probe timed out')), ASSISTANT_BILLING_PROBE_TIMEOUT_MS)
          timer.unref?.()
        }),
      ])
      this.probeFailures.delete(key)
      return capabilities
    } catch {
      this.probeFailures.set(key, this.now() + ASSISTANT_BILLING_PROBE_FAILURE_TTL_MS)
      return allFalse
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  hooks(originalScope: AssistantBillingJournalScope, isCurrent: () => boolean, runs?: AssistantBillingSessionRunRegistry): AssistantBillingHooks {
    const scope = { ...originalScope }
    const assertCurrent = () => { if (!isCurrent()) throw new Error('Original assistant billing scope changed') }
    // POO-424 (review F6b): recovery needs to retire runs this session still
    // tracks when it settles them behind the session's back.
    if (runs) this.sessionRegistries.add(runs)
    return { beforeSend: async (facts, context) => {
      const assertActive = () => { assertCurrent(); context?.signal?.throwIfAborted() }
      assertActive()
      const transport = this.transport()
      if (!transport) throw new Error('Trusted assistant billing is unavailable')
      // POO-409 W1: discovery cannot create billable work, so it runs before an
      // admission intent is staged. A transport without the discovery hook
      // negotiates the legacy two-step.
      // POO-409 review M3: a FAILED probe (network error, non-2xx such as a
      // 429, timeout, unparsable payload) is not an answer about the
      // deployment's contract — it must not fail the admission. It rides the
      // all-false capability set and the legacy two-step. POO-409 re-review
      // N2: the probe is additionally raced against a short deadline (a hung
      // config endpoint loses the race and is treated exactly like a failed
      // probe) and a failure is negatively cached for a short window, so a
      // hung endpoint does not re-charge every admission the same wait. A
      // client abort still surfaces: the assertActive below re-checks the
      // signal right after.
      let capabilities: AssistantBillingCapabilities = { preparation: false, recovery: false, settlement: false }
      if (transport.capabilities) {
        capabilities = await this.probeCapabilities(transport, scope, context)
      }
      const combined = Boolean(transport.prepare) && capabilities.preparation
      // POO-437 review (high): THIS attempt's admission protocol, recorded
      // where it is actually decided (read by the turn tracker via
      // `readAssistantBillingProtocol`). A later 404/405 fallback below
      // overwrites it with the protocol the attempt really used.
      noteAssistantBillingProtocol(scope, combined ? 'v2' : 'legacy')
      // POO-409 W7: negotiated once per attempt while the capability cache is
      // warm, so the post-end settle never pays an extra discovery round trip.
      const oneSettle = Boolean(transport.settle) && capabilities.settlement
      // POO-409 W8: only a deployment that also owns the offline recovery of an
      // unknown prepare outcome may defer the journal — until then the intent
      // is already on disk when the network goes out, which is what makes the
      // legacy timing safe. The deferred protocol journals its own `admitted/`
      // directory; every other shape keeps the legacy timing and root directory
      // untouched (old entries are never migrated or guessed at).
      // POO-409 review H1: mutable — a v2 prepare answered 404/405 voids the
      // deferred protocol's precondition (the prepare route no longer exists)
      // and forces the legacy root journal for the fallback admission.
      let deferred = combined && capabilities.recovery && this.admitted !== undefined
      let journal = deferred ? this.admitted! : this.outbox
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
        // POO-424: track the run so the session layer can finish it on stop /
        // worker exit / quit. The finisher reads the transport at call time and
        // tolerates losing the race against the run's own settlement
        // (run_finalized 409 → closed, see the registry). Review F1: a terminal
        // outcome of THIS finish (acknowledged, or the run_finalized 409) is
        // recorded, so recovery treats a follow-up 409 on this entry's
        // report/inspect as the expected terminal of our own finish instead of
        // quarantining the entry.
        const trackRun = () => runs?.track(runId, status => {
          const current = this.transport()
          if (!current) throw new Error('Trusted assistant billing is unavailable')
          return current.finish(scope, runId, { status }).then(
            value => { this.noteSelfFinalized(scope, runId); return value },
            error => {
              if (isTerminalFinishOutcome(error)) this.noteSelfFinalized(scope, runId)
              throw error
            },
          )
        })
        if (combined) {
          // The server may commit the start before returning any response, so
          // a failure from here on is never treated as "nothing happened".
          started = true
          // POO-424: track before the round trip — by the time prepare answers,
          // the start may already be committed server-side, so a stop landing
          // inside the prepare window must be able to finish the run (a finish
          // for a run the server has not committed yet fails transiently and
          // stays tracked for a later retry).
          trackRun()
          try {
            const prepared = billingAssistantPreparationResponseSchema.parse(await transport.prepare!(scope, runId, admission, context))
            if (prepared.runId !== runId) throw new Error('Assistant preparation changed its original run')
            admitted = prepared
          } catch (error) {
            // POO-409 review H1: a 404/405 from the negotiated prepare route
            // means Admin was rolled back below the v2 contract — the route
            // does not exist, so nothing was committed and the legacy two-step
            // runs within this same attempt. The stale capability answer is
            // invalidated so the next attempt negotiates freshly instead of
            // riding the remaining TTL.
            if (!isV2RouteGone(error)) throw error
            // POO-437 review (high): the negotiated v2 route is gone — this
            // attempt's admission really ran over the legacy two-step, so the
            // recorded protocol moves with it.
            noteAssistantBillingProtocol(scope, 'legacy')
            transport.invalidateCapabilities?.(scope)
            deferred = false
            journal = this.outbox
            // POO-409 re-review N1: the intent is staged BEFORE any network
            // call of the fallback. The deferred timing was already violated
            // the moment the fallback's own network calls go out, so the
            // earliest durable moment is here: a legacy start whose result is
            // unknown and whose compensation finish is offline still leaves a
            // TRACKED journal entry for recovery instead of an untracked
            // orphan run. Idempotent — the non-deferred timing staged it
            // before the prepare already.
            stageIntent()
            await transport.start(scope, { subjectKind: 'polo_assistant', productSpaceId: scope.productSpaceId, runId }, context)
            trackRun()
            assertActive()
            admitted = billingRuntimeAdmissionResponseSchema.parse(await transport.admit(scope, runId, admission, context))
          }
        } else {
          await transport.start(scope, { subjectKind: 'polo_assistant', productSpaceId: scope.productSpaceId, runId }, context)
          started = true
          // POO-424: the run now exists server-side — track it before the admit.
          trackRun()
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
        const stage = async (result: ManagedBillingResult) => {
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
        }
        const settle = async () => {
          if (!stagedReceipt) return
          // POO-424: the run leaves the session registry only once a terminal
          // finish is acknowledged. A pending-poll (interrupted request the
          // server cannot settle yet) stays tracked, so the stop/quit/sweep
          // finish lands instead of waiting out the admin timeout settlement.
          // POO-409 re-review R1: a `pending` answer WITHOUT a server-side
          // `run` closure leaves the run open — the client still owns the
          // finish. A session registry takes the owed finish (dispatched by
          // the recover tick unless the run admits again); the registry-less
          // managed CLI lease has a single-request run by construction, so its
          // finish is over and goes out directly.
          try { await this.settle(key!, scope, stagedReceipt, journal, terminal => { settlement = terminal }, () => runs?.retire(runId), oneSettle, pendingStatus => runs
            ? runs.requestFinishWhenOver(runId, pendingStatus)
            : this.finishUnregisteredRun(scope, runId, pendingStatus)).catch(() => {}) }
          finally { this.live.delete(key!) }
        }
        return { providerCorrelation: admitted.request.providerCorrelation, assertCurrent: assertActive,
          runId, requestId, settlement: () => settlement, stage, settle,
          // POO-424 consumers of the pre-W6 single-shot completion: the durable
          // stage followed by the post-response network settle, in one call.
          complete: async (result: ManagedBillingResult) => { await stage(result); await settle() } }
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
            // Round-2 review M1: stop/delete/quit can land INSIDE this
            // start→admit window — the session registry's finish (recorded
            // self-finalized at track time above) finalizes the run while the
            // admit is still in flight, so THIS compensation finish answers
            // run_finalized 409. The client never received an admission, so no
            // usage can exist for the run: discard the admission entry
            // immediately instead of leaving it to recover, where every round
            // would probe the dead run (inspect 404 → probe 409 → recorded
            // finish_transient) until not_found_exhausted marks it rejected
            // with a false quarantine event. A 409 from a finalizer this
            // process did not issue (another instance, server timeout) is not
            // recorded as self-finalized (round-2 review M3) and keeps the
            // shared quarantine semantics below.
            let compensation: 'no_charge' | 'self_finalized' | null = null
            try {
              const value = await transport.finish(scope, runId, { status: 'failed' })
              const parsed = assistantFinishResponseSchema.safeParse(value)
              if (parsed.success && parsed.data.runId === runId && parsed.data.settlement === 'no_charge') compensation = 'no_charge'
            } catch (error) {
              if (isTerminalFinishOutcome(error) && this.hasSelfFinalized(scope, runId)) compensation = 'self_finalized'
            }
            if (started && compensation !== null && key !== undefined) {
              journal.discardRejectedAdmission(key)
              // Round-2 review M7: the entry is gone — drop the run's markers.
              this.forgetFinishedRun(scope, runId)
            }
          }
        } finally {
          // Keep the original key live through its terminal HTTP acknowledgement:
          // recovery must not concurrently finish this same run.
          if (key !== undefined) this.live.delete(key)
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
  /** POO-409 re-review R1: one legacy finish for a run the client knows is
   * over but no session registry tracks — the managed CLI lease path, where a
   * lease's run is single-request by construction, so the run is over the
   * moment its own settle answers. One best-effort attempt: the transport's
   * own observability records the outcome, and the startup sweep / the
   * server's timeout settlement remain the documented backstops for a
   * transiently failed attempt. The marker is recorded on an acknowledged
   * outcome (or run_finalized 409) so the receipt's later poll retires
   * silently instead of re-finishing. Never throws. */
  private async finishUnregisteredRun(scope: AssistantBillingJournalScope, runId: string, status: AssistantBillingFinishStatus): Promise<void> {
    const current = this.transport()
    if (!current) return
    try { await current.finish(scope, runId, { status }); this.noteSelfFinalized(scope, runId) }
    catch (error) { if (isTerminalFinishOutcome(error)) this.noteSelfFinalized(scope, runId) }
  }
  private async settle(key: string, scope: AssistantBillingJournalScope, receipt: BillingRuntimeUsageInput,
    journal: BillingOutbox<AssistantBillingJournalScope>, onSettled?: (settlement: 'confirmed' | 'no_charge') => void,
    onFinished?: () => void, negotiated?: boolean,
    /** POO-409 re-review R1: called when a `pending` answer carries no
     * server-side `run` closure — exactly one legacy finish is owed for the
     * run, which the receiver dispatches through the session registry (or, for
     * a registry-less lease, directly; a returned promise is awaited so the
     * caller's settle never races the PATCH it just triggered). */
    onPendingWithoutRun?: (status: AssistantBillingFinishStatus) => void | Promise<void>): Promise<void> {
    const transport = this.transport()
    if (!transport) return
    // POO-409 W7: when the deployment advertises the settlement contract, one
    // round trip reports the usage AND carries the terminal decision, so the
    // separate finish is no longer paid. The client banks a validated settled
    // acknowledgement when the run's closure was refused after the fact.
    // POO-409 review H1: a 404/405 from the negotiated settle route (Admin
    // rolled back) invalidates the stale capability answer and falls back to
    // the legacy report within the same attempt; clearing the flag also
    // re-enables the legacy finish below, which the legacy flow needs.
    let combinedSettle = negotiated === true ? transport.settle : undefined
    let ack: AssistantBillingSettlementAck
    if (combinedSettle) {
      try {
        ack = await combinedSettle(scope, receipt.runId, { usage: receipt, status: receipt.outputDisposition === 'usable' ? 'completed' : 'unknown' })
      } catch (error) {
        if (!isV2RouteGone(error)) throw error
        transport.invalidateCapabilities?.(scope)
        combinedSettle = undefined
        ack = await transport.report(scope, receipt)
      }
    } else {
      ack = await transport.report(scope, receipt)
    }
    const decision = decideBillingRecoverySuccess(ack, this.now())
    if (decision.action === 'keep_queued') return
    if (decision.action === 'pending_poll') {
      // POO-247 BRC-02: a `pending` 200 is one successful request (auth,
      // network, gateway all work) but not a settlement. Persist the durable
      // ≥60s GET poll so NO path — live retry, recovery sweep or a restart —
      // ever re-posts this receipt.
      journal.markPendingPoll(key, decision.nextPollAt)
      this.recordRequestSuccess(key, scope)
      // POO-409 re-review R1: the server finishes the run in this round trip
      // ONLY when the `run` projection rides the answer. A `pending` without
      // it leaves the execution open ("the client still owns the finish") —
      // exactly ONE legacy finish is owed once the run is over. This is an
      // independent PATCH: no `applySettlement`, no `onFinished` — the
      // durably-pending receipt keeps its own ≥60s poll discipline untouched,
      // a retired (stop-acknowledged) run is skipped by the receiver, and a
      // transient PATCH failure is retried by the 30 s recover tick without
      // ever re-posting the receipt.
      if (ack?.run === undefined && onPendingWithoutRun) {
        await onPendingWithoutRun(receipt.outputDisposition === 'usable' ? 'completed' : 'unknown')
      }
      return
    }
    const settlement = decision.settlement
    if (ack?.resolution === 'platform_absorbed' && settlement === 'no_charge') {
      // The audited resolution already finalized the original execution.
      // A late usable observation must not turn unknown/cancelled into completed.
      journal.applySettlement(key, 'no_charge')
      this.recordRequestSuccess(key, scope)
      // Round-2 review M7: the entry left the journal — drop the run's markers.
      this.forgetFinishedRun(scope, receipt.runId, key)
      // POO-424 (review F6b): platform_absorbed IS the terminal — the session
      // registry must drop the run or stop/quit would re-PATCH a closed run.
      onFinished?.()
      onSettled?.('no_charge')
      return
    }
    // Finish before retirement, so a lost terminal acknowledgement is also
    // recoverable. Retries keep the exact original receipt and run status. The
    // combined settle already attempted the closure inside its own round trip:
    // re-finishing here would only overwrite a run another fact finalized.
    if (!combinedSettle) await this.finishAfterSettlement(transport, scope, receipt.runId, receipt.outputDisposition === 'usable' ? 'completed' : 'unknown', settlement)
    // POO-424: the run's terminal finish is acknowledged — the session
    // registry can drop it (a run_finalized 409 was tolerated above too).
    onFinished?.()
    journal.applySettlement(key, settlement)
    this.recordRequestSuccess(key, scope)
    // Round-2 review M7: the entry left the journal — drop the run's markers.
    this.forgetFinishedRun(scope, receipt.runId, key)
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
          // POO-424 (review F6b): when recovery settles the entry's run, the
          // session registry must drop it — stop/quit would otherwise re-PATCH
          // a run recovery just finalized.
          // POO-409 re-review R1: a recovery report answered `pending` without
          // a `run` closure owes the run's finish too — routed through every
          // known session registry (a run no registry tracks keeps the sweep /
          // server-timeout backstops instead of a blind PATCH).
          if (selection.operation === 'report') await this.settle(entry.key, entry.scope, entry.receipt!, journal, undefined, () => this.retireTrackedRun(entry.runId), await this.negotiateSettlement(entry.scope), status => {
            for (const runs of this.sessionRegistries) runs.requestFinishWhenOver(entry.runId, status)
          })
          else {
            const ack = await this.transport()!.inspect(entry.scope, entry.runId, entry.admission.requestId)
            const decision = decideBillingRecoverySuccess(ack, this.now())
            if (decision.action === 'pending_poll') {
              // POO-247 BRC-02: a `pending` 200 is still one successful request
              // (auth, network and gateway all work) — clear the channel cooldown
              // and the entry's backoff, persist the ≥60s GET poll, and keep
              // the entry queued.
              journal.markPendingPoll(entry.key, decision.nextPollAt)
              this.entryBackoff.clear(entry.key)
              this.channelBackoff.recordSuccess(channelKey)
            } else if (decision.action === 'settle') {
              // Aligned with settle(): a receipt whose outputDisposition is
              // `usable` finishes `completed`, not `unknown`.
              // POO-409 re-review R1: skip the finish when this process
              // already issued one for the run (the pending answer's owed
              // finish, an acknowledged stop, the sweep) — the self-finalized
              // marker proves the run is closed, and the total stays exactly
              // one PATCH. Any other finalizer keeps the finish below; its
              // run_finalized 409 is tolerated inside finishAfterSettlement.
              if (!this.hasSelfFinalized(entry.scope, entry.runId)) {
                await this.finishAfterSettlement(this.transport()!, entry.scope, entry.runId, entry.receipt?.outputDisposition === 'usable' ? 'completed' : 'unknown', decision.settlement)
              }
              journal.applySettlement(entry.key, decision.settlement)
              this.entryBackoff.clear(entry.key)
              this.channelBackoff.recordSuccess(channelKey)
              // POO-424 (review F6b): recovery-settled → retire from registries.
              this.retireTrackedRun(entry.runId)
              // Round-2 review M7: the entry left the journal — drop the run's markers.
              this.forgetFinishedRun(entry.scope, entry.runId, entry.key)
            }
            // keep_queued: the inspect answered without a settlement — the
            // entry stays queued with its existing clocks.
          }
        } catch (error) {
          // POO-424 (review F1): a run_finalized 409 on the entry's report or
          // inspect is TERMINAL when this process terminal-finished the run
          // itself (stop/quit finish or the startup sweep) — the server is
          // refusing usage for a run our own finish already closed, the
          // expected outcome of the stop-finish ordering. Retire the entry
          // silently: no quarantine event, no journal residue (the rejected
          // ring must never fill the shared journal to capacity). Any other
          // finalization of the run (another process, the server timeout)
          // keeps the shared quarantine semantics below.
          if (isTerminalFinishOutcome(error) && this.hasSelfFinalized(entry.scope, entry.runId)) {
            this.outbox.discardFinalizedEntry(entry.key)
            // The server answered over a working channel — reset the entry's clocks.
            this.recordRequestSuccess(entry.key, entry.scope)
            // Round-2 review M7: the entry is gone — drop the run's markers.
            this.forgetFinishedRun(entry.scope, entry.runId, entry.key)
            continue
          }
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
              // bounded quarantine. This probe never RECORDS self-finalization
              // (round-2 review M3): absent this process's own recorded
              // terminal finish, a run_finalized 409 here is another
              // finalizer's — the run was merely probed, not finished by this
              // process — so the entry keeps the quarantine semantics.
              const attempted = await this.transport()!.finish(entry.scope, entry.runId, { status: 'failed' })
                .then((value): { kind: 'parsed'; result: ReturnType<typeof assistantFinishResponseSchema.safeParse> } => ({ kind: 'parsed', result: assistantFinishResponseSchema.safeParse(value) }))
                .catch((finishError: unknown): { kind: 'error'; error: unknown } => ({ kind: 'error', error: finishError }))
              // Round-3 review (response-reordering residue of M1): the admit
              // catch's discard check is a point-in-time test — the window
              // stop and the compensation finish are two concurrent in-flight
              // PATCHes that can take different connections, and if the
              // compensation 409 was processed before the stop's own response,
              // hasSelfFinalized found no marker yet and the entry survived
              // into recovery. A 409 HERE while the marker IS queryable is
              // that recorded stop finish closing the run — the same QUERY of
              // the marker as in the recover catch above (never recording, so
              // round-2 M3 and the sweep's non-recording 409 branch stay
              // intact): treat it as terminal and release the dead entry.
              if (attempted.kind === 'error' && isTerminalFinishOutcome(attempted.error) && this.hasSelfFinalized(entry.scope, entry.runId)) {
                this.outbox.discardRejectedAdmission(entry.key)
                this.entryBackoff.clear(entry.key)
                this.forgetFinishedRun(entry.scope, entry.runId, entry.key)
                break
              }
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
                // Round-2 review M7: the entry is gone — drop the run's markers.
                this.forgetFinishedRun(entry.scope, entry.runId, entry.key)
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

  /** POO-424 BILL-STOP-04: runs a previous process started but never finished.
   * At app start (or session rebuild) unresolved journal entries belong to runs
   * that are not attached to a live runtime — finish them 'unknown' so the
   * admin settlement worker closes the pending provider requests promptly
   * (verified ~1 minute) instead of the run holding an in-flight admission
   * slot until the timeout settlement. Journal entries keep their own recovery
   * semantics untouched: after the sweep, the receipt path converges through
   * the existing report/recovery — and since an acknowledged sweep finish is
   * recorded as self-finalized (review F1), a follow-up 409 on such an entry
   * retires it silently instead of quarantining it (a 409 ON the sweep attempt
   * is another finalizer's — round-2 review M3 — and is not recorded).
   * Receipts are swept regardless of acknowledgement (round-2 review M2,
   * reverting F5's exclusion): polo-admin probes (review R1) showed a late
   * report on a terminal run is ACCEPTED as pending and the existing
   * pending-poll retires it cleanly, so an unacknowledged receipt needs no
   * protection from the sweep — excluding it could strand the run for the
   * server's whole 12–24 h timeout behind the F3 latch (the sweep latches off
   * before the receipt ever becomes a poll candidate). The in-flight boundary
   * is the coordinator's live set: a run whose report is in flight right now
   * is never swept.
   * Bounded: at most ASSISTANT_BILLING_SWEEP_MAX finishes within the deadline;
   * a run_finalized 409 counts as already closed. `remaining` reports the
   * candidates left unswept (review F3: the module tick retries while > 0).
   * Single-process assumption (follow-up, not fixed here): the desktop app
   * holds a single-instance lock, so exactly one process sweeps this
   * CONFIG_DIR journal; a two-process CONFIG_DIR would need a shared sweep
   * guard (tracked as a follow-up card). Never throws. */
  async sweepOrphanedRuns(accountId: string, adminOrigin: string,
    deadlineMs = ASSISTANT_BILLING_SWEEP_DEADLINE_MS): Promise<{ swept: number; failed: number; remaining: number }> {
    const transport = this.transport()
    if (!transport) return { swept: 0, failed: 0, remaining: 0 }
    const deadline = this.now() + deadlineMs
    // POO-409 merge re-check: the sweep reads BOTH journals — the deferred
    // protocol's `admitted/` entries belong to runs a previous process left
    // behind exactly like legacy ones (recover() sweeps both under one ring
    // already); scanning only the root journal would strand a crashed
    // deferred admission behind the server's 12–24 h timeout settlement.
    const entries = [
      ...this.outbox.entries(accountId, adminOrigin),
      ...(this.admitted ? this.admitted.entries(accountId, adminOrigin) : []),
    ].filter(entry => (entry.phase === 'admission' || entry.phase === 'receipt')
      && !this.live.has(entry.key) && !this.sweepFinishedKeys.has(entry.key))
    let swept = 0, failed = 0
    for (const entry of entries) {
      if (swept + failed >= ASSISTANT_BILLING_SWEEP_MAX || this.now() >= deadline) break
      try {
        await transport.finish(entry.scope, entry.runId, { status: 'unknown' })
        swept++
        this.noteSelfFinalized(entry.scope, entry.runId)
        this.retireTrackedRun(entry.runId)
        this.sweepFinishedKeys.add(entry.key)
      } catch (error) {
        if (isTerminalFinishOutcome(error)) {
          // Round-2 review M3: the 409 says someone ELSE finalized the run
          // (another process, the server timeout) — this process's sweep did
          // NOT finish it, so it must NOT be recorded as self-finalized; a
          // later 409 on this entry keeps the shared quarantine semantics.
          // The run IS closed, so it counts as swept, leaves the registries
          // and enters the sweep ledger (never re-PATCHed).
          swept++
          this.retireTrackedRun(entry.runId)
          this.sweepFinishedKeys.add(entry.key)
          continue
        }
        failed++
      }
    }
    return { swept, failed, remaining: entries.length - swept }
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
/** POO-424 (review F3): the startup orphan sweep stays pending until one tick
 * observes a reachable outcome — session available, transport wired, no
 * unswept orphans left. A tick that runs before sign-in, against an unreadable
 * credential store or an offline transport must not consume the latch. */
let startupSweepPending = true
/** POO-424 (review F4): the session layer (SessionManager) subscribes here so
 * the recover tick re-attempts stop finishes whose PATCH went un-acked. */
let recoverTickSubscriber: (() => unknown | Promise<unknown>) | undefined
export function setAssistantBillingRecoverTickSubscriber(subscriber: (() => unknown | Promise<unknown>) | undefined): void {
  recoverTickSubscriber = subscriber
}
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
/** POO-424: one recover cycle — receipt recovery, the startup orphan sweep
 * (retriable, BILL-STOP-04 + review F3) and the un-acked stop-finish retry
 * (review F4). The module interval runs it every 30 s; exported so tests and
 * integrators can run one cycle deterministically. Ticks are serialized: a
 * wiring tick overlapping the interval tick waits its turn instead of double-
 * sweeping the same orphans.
 * Serialization only costs its chain hops while a cycle is actually in
 * flight. Chaining an idle call unconditionally put two microtask hops ahead
 * of the wiring tick's session probe (`billingSession()` → two exclusive
 * AdminSessionCoordinator ops), which is enough to land that probe inside a
 * concurrent common-logout/login-replace transition and flip which flow wins
 * the account token CAS — the stale logout's `finishEndingIfCurrent` then
 * committed the deletion before the replacement's exclusive op ran, so the
 * replacement observed no previous tokens and skipped its own total-cleanup
 * step (the account-transition drain + fence revoke that
 * `completeAdminLogin` must run before account B's tokens land). That broke
 * the ordering the admin suite pins with "keeps account B intact when common
 * logout for A finishes cleanup late" (POO-415/R38: replacement must be
 * total BEFORE B lands — it may never depend on a billing-tick race). An
 * idle call therefore starts its cycle immediately, exactly like the
 * pre-POO-424 wiring recover did. */
let tickChain: Promise<void> = Promise.resolve()
/** True from the moment a cycle is queued until it has fully settled. Only an
 * in-flight cycle forces the next one onto the chain; an idle call starts its
 * body immediately. */
let tickInFlight = false
export function assistantBillingRecoverTick(sweepRequested = false): Promise<void> {
  const start = (): Promise<void> => {
    tickInFlight = true
    return recoverTickBody(sweepRequested)
  }
  // `.then(start)`: the chain never rejects (it is always a `.catch(() => {})`
  // derivative), so a chained body must be the FULFILLMENT reaction.
  const run = tickInFlight ? tickChain.then(start) : start()
  const settled = run.catch(() => {})
  tickChain = settled
  void settled.finally(() => { tickInFlight = false })
  return run
}
async function recoverTickBody(sweepRequested: boolean): Promise<void> {
  const original = await billingSession?.().catch(() => null)
  // Review F3: signed out / credential store unreadable — no reachable
  // outcome; the startup sweep stays pending for a later tick.
  if (!original) return
  await getCoordinator().recover(original.accountId, original.adminOrigin)
  if (sweepRequested) startupSweepPending = true
  if (startupSweepPending) {
    // POO-424 BILL-STOP-04: after the receipt sweep, finish 'unknown' whatever
    // journaled runs remain unresolved — they are not attached to a live
    // runtime. The periodic ticks only sweep while orphans remain: once the
    // process lives, an unresolved entry may belong to a session that is still
    // mid-request (the coordinator's live set keeps those out regardless).
    const outcome = await getCoordinator().sweepOrphanedRuns(original.accountId, original.adminOrigin)
    // Review F3: latch only after a reachable outcome. A sweep that hit its
    // cap/deadline or lost every finish to an offline transport retries on the
    // next tick. ONE counts-only line per attempt — no entry contents.
    startupSweepPending = outcome.remaining > 0
    writeDiagEvent({ event: 'billing_sweep_outcome', swept: outcome.swept, failed: outcome.failed, remaining: outcome.remaining })
  }
  // Review F4: let the session layer retry finishes that were requested but
  // never acknowledged (BILL-STOP-01 terminal within 60 s). Best-effort.
  try { await recoverTickSubscriber?.() } catch {}
}
export function setAssistantBillingTransport(next: AssistantBillingTransport, session: () => Promise<{ accountId: string; adminOrigin: string } | null>): void {
  transport = next; billingSession = session
  // POO-256: this runs ONCE at process startup; a re-login clears the old
  // transport's cooldown via resetAssistantBillingChannel (below).
  getCoordinator().resetChannel()
  // Strictly once per process: the FIRST wiring requests the startup sweep; a
  // re-registered transport (re-login / handler re-init) must never re-request
  // it — runs that belong to sessions live in THIS process are protected by
  // the coordinator's live set anyway.
  const firstRun = !retryTimer
  if (!retryTimer) { retryTimer = setInterval(() => { void assistantBillingRecoverTick().catch(() => {}) }, 30_000); retryTimer.unref?.() }
  void assistantBillingRecoverTick(firstRun).catch(() => {})
}
/** POO-256: a fresh admin session (re-login / deliberate account switch)
 * invalidates the previous transport's channel cooldown. It only clears
 * cooldown state, so it is safe to call before the new tokens are stored —
 * the next sweep reads the tokens on its own; if that write fails the next
 * 401 simply re-opens the cooldown at its first step. */
export function resetAssistantBillingChannel(): void {
  getCoordinator().resetChannel()
}
export function createAssistantBillingHooks(scope: AssistantBillingJournalScope, isCurrent: () => boolean, runs?: AssistantBillingSessionRunRegistry): AssistantBillingHooks {
  return getCoordinator().hooks(scope, isCurrent, runs)
}

/**
 * POO-437 review (high): the admission protocol each journal scope last
 * NEGOTIATED, recorded at the exact decision points inside `beforeSend` (the
 * `combined` capability negotiation and the "v2 route answered 404/405 → run
 * this attempt's admission over the legacy two-step" fallback). Purely
 * additive and behavior-neutral: two synchronous in-memory writes per
 * admission attempt, no new network calls, no change to the negotiation or
 * the capability cache.
 *
 * Why this exists: the per-turn timing record carries the `billing` protocol
 * dimension, and nothing outside this module can observe which protocol an
 * attempt actually used — the admission diagnostic record's `settledAt`
 * stamp rides the same lease under BOTH protocols, so the old "saw
 * settledAt ⇒ v2" inference reported every legacy turn as `v2`. The turn
 * tracker reads this map read-only at the turn's exit; an un-negotiated
 * scope answers `null` and the turn produces no record rather than a guessed
 * one.
 */
type AssistantBillingProtocol = 'v2' | 'legacy'
const negotiatedAssistantBillingProtocols = new Map<string, AssistantBillingProtocol>()
/** A process holds one scope per (admin, account, space) it bills under. */
const MAX_NEGOTIATED_ASSISTANT_BILLING_PROTOCOLS = 128

function assistantBillingProtocolKeyOf(scope: AssistantBillingJournalScope): string {
  return `${scope.subjectKind}|${scope.adminOrigin}|${scope.accountId}|${scope.productSpaceId}`
}

function noteAssistantBillingProtocol(scope: AssistantBillingJournalScope, protocol: AssistantBillingProtocol): void {
  const key = assistantBillingProtocolKeyOf(scope)
  if (!negotiatedAssistantBillingProtocols.has(key) && negotiatedAssistantBillingProtocols.size >= MAX_NEGOTIATED_ASSISTANT_BILLING_PROTOCOLS) {
    const oldest = negotiatedAssistantBillingProtocols.keys().next().value
    if (oldest !== undefined) negotiatedAssistantBillingProtocols.delete(oldest)
  }
  negotiatedAssistantBillingProtocols.set(key, protocol)
}

/**
 * The admission protocol this process last negotiated for `scope`, or `null`
 * when THIS process has never negotiated one (no admission ran yet). The
 * caller decides what a null means — for the POO-437 turn timing it means
 * the turn produces no `billing` attribution and therefore no record.
 */
export function readAssistantBillingProtocol(scope: AssistantBillingJournalScope): AssistantBillingProtocol | null {
  return negotiatedAssistantBillingProtocols.get(assistantBillingProtocolKeyOf(scope)) ?? null
}

/** Test seam: forget every negotiated protocol. */
export function resetAssistantBillingProtocolForTests(): void {
  negotiatedAssistantBillingProtocols.clear()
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
