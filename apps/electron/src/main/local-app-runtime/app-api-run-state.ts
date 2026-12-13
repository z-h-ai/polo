import type { HostLlmPublicUsage } from '@polo-ai/shared/agent/host-llm-executor'
import type { ProviderObservationV1 } from '@polo-ai/shared/admin/provider-observation'
import type { AppApiStableErrorCode } from '@polo-ai/shared/product-spaces'

export type AppRunStatus =
  | 'starting_admin'
  | 'start_unconfirmed'
  | 'start_rejected'
  | 'running'
  | 'finishing'
  | 'finish_unconfirmed'
  | 'terminal'

export type QueryState = 'executing' | 'receipt_unconfirmed' | 'receipt_rejected' | 'receipt_pending' | 'settled'

export type QueryOutcome = (
  | {
      kind: 'success'
      status: 'completed' | 'partial'
      text: string
      usage: Pick<HostLlmPublicUsage, 'inputTokens' | 'outputTokens'> & Partial<HostLlmPublicUsage>
    }
  | {
      kind: 'image_success'
      images: Array<{ b64Json: string; mimeType?: 'image/png' | 'image/jpeg' | 'image/webp' }>
    }
  | { kind: 'no_output'; inputTokens?: number; usage?: Pick<HostLlmPublicUsage, 'inputTokens' | 'outputTokens'> & Partial<HostLlmPublicUsage> }
  | {
      kind: 'error'
      code: AppApiStableErrorCode
      /** Trusted provider-final usage attached to a terminal Host failure. */
      usage?: Pick<HostLlmPublicUsage, 'inputTokens' | 'outputTokens'> & Partial<HostLlmPublicUsage>
      /** POO-252: Bounded upstream error detail (image only); `code` stays the stable code. */
      upstreamMessage?: string
    }

) & {
  hostRequestId?: string
  actualModel?: string
  providerObservation?: ProviderObservationV1
  outputDisposition?: 'usable' | 'no_output' | 'unknown'
  requestKind?: 'text' | 'image'
}

export interface RunRecord {
  settlement?: 'pending' | 'confirmed' | 'no_charge'
  status: AppRunStatus
  startFingerprint: string
  requestedFinishStatus?: 'completed' | 'failed' | 'cancelled' | 'unknown'
  finishFingerprint?: string
  finalizedBy?: 'app' | 'server' | 'cleanup'
}

export interface QueryRecord {
  state: QueryState
  fingerprint: string
  outcome?: QueryOutcome
  reservedBytes: number
  requiredReceipt: boolean
  receiptConfirmed: boolean
  receiptAccepted?: boolean
  settlement?: 'pending' | 'confirmed' | 'no_charge'
  /** POO-247 BRC-02: `true` means the server answered 200 `pending` for this
   * receipt — the POST was DELIVERED and only the ≥60s GET poll may continue
   * (never another POST, including from performRunCleanup). Absent/false
   * keeps the pre-POO-247 meaning: a locally staged receipt whose POST never
   * completed is still replayable by one bounded POST. */
  receiptDelivered?: boolean
}

export const PER_CAPABILITY_QUERY_SLOTS = 16
export const GLOBAL_QUERY_SLOTS = 256
/**
 * Per-query admission reservation for retained result text. Sync obligation: this MUST stay
 * >= TEXT_LIMIT in packages/pi-agent-server/src/host-completion-protocol.ts (the worker wire
 * cap on a completed result's text) so admission always reserves at least the bytes the worker
 * may retain — the invariant "reservation >= final retained bytes". The two packages must not
 * depend on each other, so the contract is pinned by
 * __tests__/app-api-run-state.reservation.test.ts importing both constants.
 */
export const QUERY_TEXT_RESERVATION_BYTES = 2 * 1024 * 1024
/** Admission byte budgets stay exactly slots x reservation so the slot caps (16 / 256) — not
 *  the byte budgets — remain the binding concurrency limit, as designed. */
export const PER_CAPABILITY_TEXT_BUDGET_BYTES = PER_CAPABILITY_QUERY_SLOTS * QUERY_TEXT_RESERVATION_BYTES
export const GLOBAL_TEXT_BUDGET_BYTES = GLOBAL_QUERY_SLOTS * QUERY_TEXT_RESERVATION_BYTES

/**
 * Deterministic coordinator-wide cap on retained runId ownership
 * tombstones (analogous to the query cache limits). At the high water mark
 * NEW runIds fail closed BEFORE any Admin call; recorded tombstones are
 * NEVER evicted (a recorded runId can never be re-opened).
 */
export const RUN_ID_TOMBSTONE_HIGH_WATER = 50_000

export interface AppApiRunStateOptions {
  runIdTombstoneHighWater?: number
}

export type AdmitQueryResult =
  | { kind: 'admitted' }
  | { kind: 'replay'; record: QueryRecord }
  | { kind: 'request_in_progress' }
  | { kind: 'idempotency_conflict' }
  | { kind: 'response_cache_full' }
  | { kind: 'run_not_ready'; runStatus: AppRunStatus | 'absent' }

const queryKey = (
  capabilityGeneration: number,
  runId: string,
  requestId: string,
) => `${capabilityGeneration}:${runId}:${requestId}`

/**
 * Capability-local Run/request state machine with an atomic admission budget.
 * Run keys are `(capabilityGeneration, runId)` — never a bare runId. Every
 * admitted query atomically reserves one slot and the query text reservation;
 * slots stay reserved across replayable states so a provider can never be
 * re-run past a bounded cache. Only whole-run and whole-capability release
 * lanes exist: a terminal Run clears exactly its own slots/bytes.
 */
export type CreateRunResult =
  | { status: 'created'; record: RunRecord }
  | { status: 'cross_generation' }
  | { status: 'registry_full' }

export class AppApiRunState {
  private readonly runs = new Map<string, RunRecord>()
  private readonly queries = new Map<string, QueryRecord>()
  /** Global runId → owning capabilityGeneration: a runId can never be reused
   * by another generation — such requests fail closed as run_state_conflict. */
  private readonly runIdOwners = new Map<string, number>()
  private readonly runIdTombstoneHighWater: number

  constructor(options: AppApiRunStateOptions = {}) {
    this.runIdTombstoneHighWater = options.runIdTombstoneHighWater
      ?? RUN_ID_TOMBSTONE_HIGH_WATER
  }

  private runKey(capabilityGeneration: number, runId: string): string {
    return `${capabilityGeneration}:${runId}`
  }

  /**
   * Creates a run owned by this capability generation. `cross_generation`:
   * the runId tombstone belongs to ANOTHER generation (fail closed as
   * run_state_conflict). `registry_full`: the coordinator-wide tombstone
   * high water mark is reached — fail closed BEFORE any Admin call;
   * recorded tombstones are never evicted to re-open a runId.
   */
  createRun(
    capabilityGeneration: number,
    runId: string,
    startFingerprint: string,
  ): CreateRunResult {
    const owner = this.runIdOwners.get(runId)
    if (owner !== undefined && owner !== capabilityGeneration) {
      return { status: 'cross_generation' }
    }
    const key = this.runKey(capabilityGeneration, runId)
    const existing = this.runs.get(key)
    if (existing) return { status: 'created', record: existing }
    if (
      this.runIdOwners.size >= this.runIdTombstoneHighWater
      && owner === undefined
    ) {
      return { status: 'registry_full' }
    }
    this.runIdOwners.set(runId, capabilityGeneration)
    const record: RunRecord = { status: 'starting_admin', startFingerprint }
    this.runs.set(key, record)
    return { status: 'created', record }
  }

  /**
   * Discards an UNSTARTED run record (per-generation disposal) while keeping
   * the runId ownership tombstone: an exact same-generation retry may
   * re-enter Admin, another generation still fails as run_state_conflict.
   */
  discardRun(capabilityGeneration: number, runId: string): void {
    const key = this.runKey(capabilityGeneration, runId)
    this.runs.delete(key)
    const prefix = queryKey(capabilityGeneration, runId, '')
    for (const queryKeyToDelete of this.queries.keys()) {
      if (queryKeyToDelete.startsWith(prefix)) this.queries.delete(queryKeyToDelete)
    }
  }

  getRun(capabilityGeneration: number, runId: string): RunRecord | undefined {
    return this.runs.get(this.runKey(capabilityGeneration, runId))
  }

  setRunStatus(capabilityGeneration: number, runId: string, status: AppRunStatus): void {
    const record = this.runs.get(this.runKey(capabilityGeneration, runId))
    if (record) record.status = status
  }

  /** Admits or replays one query inside a single synchronous critical section. */
  admitQuery(
    capabilityGeneration: number,
    runId: string,
    requestId: string,
    fingerprint: string,
  ): AdmitQueryResult {
    const run = this.getRun(capabilityGeneration, runId)
    if (!run || run.status !== 'running') {
      return { kind: 'run_not_ready', runStatus: run?.status ?? 'absent' }
    }
    const key = queryKey(capabilityGeneration, runId, requestId)
    const existing = this.queries.get(key)
    if (existing) {
      if (existing.fingerprint !== fingerprint) return { kind: 'idempotency_conflict' }
      if (existing.state === 'executing') return { kind: 'request_in_progress' }
      return { kind: 'replay', record: existing }
    }
    const perCap = this.usageForCapability(capabilityGeneration)
    const global = this.usage()
    if (
      perCap.slots + 1 > PER_CAPABILITY_QUERY_SLOTS
      || perCap.bytes + QUERY_TEXT_RESERVATION_BYTES > PER_CAPABILITY_TEXT_BUDGET_BYTES
      || global.slots + 1 > GLOBAL_QUERY_SLOTS
      || global.bytes + QUERY_TEXT_RESERVATION_BYTES > GLOBAL_TEXT_BUDGET_BYTES
    ) {
      return { kind: 'response_cache_full' }
    }
    const record: QueryRecord = {
      state: 'executing',
      fingerprint,
      reservedBytes: QUERY_TEXT_RESERVATION_BYTES,
      requiredReceipt: false,
      receiptConfirmed: false,
    }
    this.queries.set(key, record)
    return { kind: 'admitted' }
  }

  /**
   * Stores the unique Host terminal outcome. Trusted provider-final usage
   * (on success, no_output, or a terminal failure), or the owner-accepted
   * no_output sentinel, requires a receipt. Canonical pending receipts preserve
   * output and financial responsibility; the query text reservation shrinks to the
   * retained bytes (0 for error/no_output).
   */
  noteHostTerminal(
    capabilityGeneration: number,
    runId: string,
    requestId: string,
    outcome: QueryOutcome,
  ): QueryRecord | undefined {
    const record = this.queries.get(queryKey(capabilityGeneration, runId, requestId))
    if (!record || record.state !== 'executing') return record
    const requiresReceipt = outcome.providerObservation !== undefined || outcome.hostRequestId !== undefined || outcome.kind === 'success'
      || outcome.kind === 'image_success'
      || outcome.kind === 'no_output'
      || (outcome.kind === 'error' && outcome.usage !== undefined)
    record.outcome = outcome
    record.requiredReceipt = requiresReceipt
    record.state = requiresReceipt ? 'receipt_unconfirmed' : 'settled'
    record.reservedBytes = outcome.kind === 'success'
      ? Buffer.byteLength(outcome.text, 'utf8')
      : outcome.kind === 'image_success'
        ? outcome.images.reduce((sum, img) => sum + Buffer.byteLength(img.b64Json, 'utf8'), 0)
        : 0
    return record
  }

  getQuery(capabilityGeneration: number, runId: string, requestId: string): QueryRecord | undefined {
    return this.queries.get(queryKey(capabilityGeneration, runId, requestId))
  }

  noteReceiptConfirmed(capabilityGeneration: number, runId: string, requestId: string, settlement: 'confirmed' | 'no_charge' = 'confirmed'): void {
    const record = this.getQuery(capabilityGeneration, runId, requestId)
    if (record?.state === 'receipt_unconfirmed' || record?.state === 'receipt_pending') {
      record.state = 'settled'
      record.receiptConfirmed = true
      record.settlement = settlement
    }
  }

  /** POO-247 BRC-02: `delivered` records whether the server answered 200
   * `pending` (`true`) or the receipt is only locally staged after a lost
   * POST (`false`, the default). Only a delivered answer bans the re-post. */
  noteReceiptPending(capabilityGeneration: number, runId: string, requestId: string, delivered = false): void {
    const record = this.getQuery(capabilityGeneration, runId, requestId)
    if (record?.state === 'receipt_unconfirmed' || record?.state === 'receipt_pending') {
      record.state = 'receipt_pending'
      record.receiptAccepted = true
      record.receiptConfirmed = false
      record.settlement = 'pending'
      record.receiptDelivered = delivered
    }
  }

  noteReceiptRejected(capabilityGeneration: number, runId: string, requestId: string): void {
    const record = this.getQuery(capabilityGeneration, runId, requestId)
    if (record?.state === 'receipt_unconfirmed' || record?.state === 'receipt_pending') record.state = 'receipt_rejected'
  }

  hasExecutingQueries(
    capabilityGeneration: number,
    runId: string,
    excludeRequestId?: string,
  ): boolean {
    const prefix = queryKey(capabilityGeneration, runId, '')
    const excluded = excludeRequestId !== undefined
      ? queryKey(capabilityGeneration, runId, excludeRequestId)
      : undefined
    for (const [key, query] of this.queries) {
      if (key === excluded || !key.startsWith(prefix)) continue
      if (query.state === 'executing') return true
    }
    return false
  }

  /**
   * Shared predicate for App finish and lifecycle cleanup: start confirmed,
   * no executing query, no unconfirmed-or-rejected receipt, and every
   * required receipt confirmed or durably pending. Execution finish does not
   * settle pending charges. Usage-less Host failures never block.
   */
  canFinishRun(capabilityGeneration: number, runId: string): boolean {
    const run = this.getRun(capabilityGeneration, runId)
    if (!run || run.status !== 'running') return false
    for (const [key, query] of this.queries) {
      if (!key.startsWith(queryKey(capabilityGeneration, runId, ''))) continue
      if (query.state === 'executing' || query.state === 'receipt_unconfirmed') return false
      if (query.state === 'receipt_rejected') return false
      if (query.requiredReceipt && !query.receiptConfirmed && !query.receiptAccepted) return false
    }
    return true
  }

  beginFinish(
    capabilityGeneration: number,
    runId: string,
    status: 'completed' | 'failed' | 'cancelled' | 'unknown',
    fingerprint: string,
  ): 'ok' | 'replay' | 'status_conflict' | 'not_running' {
    const run = this.getRun(capabilityGeneration, runId)
    if (!run) return 'not_running'
    if (run.status === 'finishing' || run.status === 'finish_unconfirmed') {
      return run.requestedFinishStatus === status ? 'replay' : 'status_conflict'
    }
    if (run.status === 'terminal') {
      return run.finalizedBy === 'app' && run.requestedFinishStatus === status ? 'replay' : 'status_conflict'
    }
    if (run.status !== 'running') return 'not_running'
    if (run.finishFingerprint && run.finishFingerprint !== fingerprint) return 'status_conflict'
    run.finishFingerprint = fingerprint
    run.requestedFinishStatus = status
    run.status = 'finishing'
    return 'ok'
  }

  noteFinishUnconfirmed(capabilityGeneration: number, runId: string): void {
    const run = this.getRun(capabilityGeneration, runId)
    if (run?.status === 'finishing') run.status = 'finish_unconfirmed'
  }

  markTerminal(
    capabilityGeneration: number,
    runId: string,
    finalizedBy: RunRecord['finalizedBy'],
  ): void {
    const run = this.getRun(capabilityGeneration, runId)
    if (run) {
      run.status = 'terminal'
      run.finalizedBy = finalizedBy
    }
  }

  /**
   * Terminal Run: clears exactly its own slots/bytes, never other runs'.
   * The runId ownership TOMBSTONE is deliberately retained for the
   * coordinator lifetime — another capability generation reusing the runId
   * must keep failing with run_state_conflict.
   */
  releaseRun(capabilityGeneration: number, runId: string): void {
    const prefix = queryKey(capabilityGeneration, runId, '')
    for (const key of this.queries.keys()) {
      if (key.startsWith(prefix)) this.queries.delete(key)
    }
  }

  /** Releases one executing reservation (e.g. pre-executor failure). */
  releaseQuery(capabilityGeneration: number, runId: string, requestId: string): void {
    this.queries.delete(queryKey(capabilityGeneration, runId, requestId))
  }

  runsForCapability(capabilityGeneration: number): Array<{ runId: string; record: RunRecord }> {
    const prefix = `${capabilityGeneration}:`
    return [...this.runs.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, record]) => ({ runId: key.slice(prefix.length), record }))
  }

  queriesForRun(capabilityGeneration: number, runId: string): Array<{
    requestId: string
    record: QueryRecord
  }> {
    const prefix = queryKey(capabilityGeneration, runId, '')
    return [...this.queries.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, record]) => ({ requestId: key.slice(prefix.length), record }))
  }

  /**
   * Capability revoke/expiry: clears the whole generation after cleanup.
   * runId ownership tombstones intentionally survive (coordinator lifetime).
   */
  releaseCapability(capabilityGeneration: number): void {
    const prefix = `${capabilityGeneration}:`
    for (const key of this.queries.keys()) {
      if (key.startsWith(prefix)) this.queries.delete(key)
    }
    for (const key of this.runs.keys()) {
      if (key.startsWith(prefix)) this.runs.delete(key)
    }
  }

  usageForCapability(capabilityGeneration: number): { slots: number; bytes: number } {
    let slots = 0
    let bytes = 0
    const prefix = `${capabilityGeneration}:`
    for (const [key, query] of this.queries) {
      if (!key.startsWith(prefix)) continue
      slots += 1
      bytes += query.reservedBytes
    }
    return { slots, bytes }
  }

  usage(): { slots: number; bytes: number } {
    let slots = 0
    let bytes = 0
    for (const query of this.queries.values()) {
      slots += 1
      bytes += query.reservedBytes
    }
    return { slots, bytes }
  }
}
