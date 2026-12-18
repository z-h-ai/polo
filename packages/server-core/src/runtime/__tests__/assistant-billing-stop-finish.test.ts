// POO-424 — chat billing runs must reach a terminal finish when a turn is
// stopped ('cancelled'), the worker dies or the app quits ('unknown'), and at
// startup for journal runs a previous process left behind (BILL-STOP-04).
// Registry semantics: idempotent (a retired/finished run is a no-op), never
// throws, and normal completion keeps finishing exactly once as before.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AdminClient, AdminError } from '@polo-ai/shared/admin'
import { BillingOutbox, type AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
import { disableDiagLog, enableDiagLog, readDiagTail } from '@polo-ai/shared/diagnostics'
import { AssistantBillingCoordinator, AssistantBillingSessionRunRegistry, type AssistantBillingFinishStatus, type AssistantBillingTransport } from '../assistant-billing'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))
const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: randomUUID(), productSpaceId: randomUUID(), adminOrigin: 'https://admin.example' }
const facts = { model: 'deepseek-chat', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1', credentialFingerprint: 'b'.repeat(64) }
const admissionOf = (requestId: string) => ({ productSpaceId: scope.productSpaceId, requestId, model: 'deepseek-chat', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1', credentialFingerprint: 'b'.repeat(64) })
const interruptedResult = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputDisposition: 'unknown' as const, terminalReason: 'transport_interrupted' as const, providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: 'provider-request', responseStatus: 200 } }
const usableResult = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, provenance: 'provider_final' as const, outputDisposition: 'usable' as const, actualModel: 'deepseek-chat', providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: 'provider-request', responseStatus: 200 } }

type FinishEvent = [scope: AssistantBillingJournalScope, runId: string, input: { status: AssistantBillingFinishStatus }]
function setup(reportAnswer: 'confirmed' | 'pending' = 'confirmed', finishError?: () => unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-stop-finish-')); dirs.push(dir)
  const events: any[] = []
  const finishes: FinishEvent[] = []
  const transport: AssistantBillingTransport = {
    async start(s, input) { expect(s).toEqual(scope); events.push(['start', input]) },
    async admit(s, runId, input) { events.push(['admit', runId, input]); return { request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false } },
    async report(s, input) { events.push(['report', s, input]); return reportAnswer === 'pending' ? { settlement: 'pending' } : { settlement: 'confirmed' } },
    async inspect() { return { settlement: 'pending' } },
    async finish(s, runId, input) {
      if (finishError) { const error = finishError(); if (error) throw error }
      finishes.push([s, runId, input]); events.push(['finish', s, runId, input])
    },
  }
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  return { dir, events, finishes, transport, outbox, coordinator: new AssistantBillingCoordinator(outbox, () => transport) }
}
const startRunId = (events: any[]) => events.find(e => e[0] === 'start')![1].runId as string

test('user stop: interrupted run stays tracked through its pending settlement, then finishes cancelled on the wire', async () => {
  const f = setup('pending')
  const runs = new AssistantBillingSessionRunRegistry()
  const lease = await f.coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  const runId = startRunId(f.events)
  // The credential proxy completes the aborted request honestly; the report
  // settles 'pending' (server cannot finalize the interrupted provider request
  // yet) → pending poll, NO finish, and the run keeps occupying the in-flight
  // admission limit until someone finishes it.
  await lease.complete(interruptedResult)
  expect(f.finishes).toHaveLength(0)
  expect(runs.activeRunIds()).toEqual([runId])
  // USER STOP (SessionManager.cancelProcessing → finishSessionBillingRuns):
  const closed = await runs.finishRun(runId, 'cancelled')
  expect(closed).toBe(true)
  expect(f.finishes).toEqual([[scope, runId, { status: 'cancelled' }]])
  expect(runs.activeRunIds()).toHaveLength(0)
})

test('double finish is a single no-op (stop then quit)', async () => {
  const f = setup('pending')
  const runs = new AssistantBillingSessionRunRegistry()
  const lease = await f.coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  const runId = startRunId(f.events)
  await lease.complete(interruptedResult)
  expect(await runs.finishRun(runId, 'cancelled')).toBe(true)
  // Second call (e.g. quit after stop): no-op — no second HTTP finish.
  expect(await runs.finishRun(runId, 'cancelled')).toBe(false)
  expect(await runs.finishAll('unknown')).toEqual([])
  expect(f.finishes).toEqual([[scope, runId, { status: 'cancelled' }]])
})

test('worker exit / graceful quit finish live runs unknown', async () => {
  const f = setup('pending')
  const runs = new AssistantBillingSessionRunRegistry()
  const first = await f.coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  const second = await f.coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  await first.complete(interruptedResult)
  await second.complete(interruptedResult)
  expect(runs.activeRunIds()).toHaveLength(2)
  expect(await runs.finishAll('unknown')).toHaveLength(2)
  expect(f.finishes.map(([, runId, input]) => input.status)).toEqual(['unknown', 'unknown'])
  expect(runs.activeRunIds()).toHaveLength(0)
})

test('normal completion is unchanged: exactly one completed finish, and the registry never re-finishes it', async () => {
  const f = setup('confirmed')
  const runs = new AssistantBillingSessionRunRegistry()
  const lease = await f.coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  const runId = startRunId(f.events)
  await lease.complete(usableResult)
  // The settlement path finishes 'completed' exactly as before POO-424…
  expect(f.finishes).toEqual([[scope, runId, { status: 'completed' }]])
  // …and retires the run, so stop/quit/sweep cannot double-finish it.
  expect(runs.activeRunIds()).toHaveLength(0)
  expect(await runs.finishAll('cancelled')).toEqual([])
  expect(f.finishes).toHaveLength(1)
})

test('a run_finalized 409 counts as closed (the run\'s own settlement won the race)', async () => {
  const f = setup('confirmed', () => new AdminError('run already finalized', 'run_finalized', { status: 409 }))
  const runs = new AssistantBillingSessionRunRegistry()
  const lease = await f.coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  const runId = startRunId(f.events)
  expect(await runs.finishRun(runId, 'cancelled')).toBe(true)
  expect(runs.activeRunIds()).toHaveLength(0)
})

test('a transient finish failure never breaks the caller and stays retryable', async () => {
  let failing = true
  const f = setup('pending', () => failing ? new AdminError('channel offline', 'NETWORK_ERROR') : undefined)
  const runs = new AssistantBillingSessionRunRegistry()
  const lease = await f.coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  const runId = startRunId(f.events)
  await lease.complete(interruptedResult)
  expect(await runs.finishRun(runId, 'cancelled')).toBe(false)
  expect(f.finishes).toHaveLength(0)
  expect(runs.activeRunIds()).toEqual([runId]) // kept for the quit/sweep retry
  failing = false
  expect(await runs.finishAll('cancelled')).toEqual([runId])
  expect(f.finishes).toEqual([[scope, runId, { status: 'cancelled' }]])
})

test('AdminClient wire contract accepts cancelled (PATCH body pinned)', async () => {
  const originalFetch = globalThis.fetch
  try {
    const runId = randomUUID()
    let patchPath = '', patchBody: unknown, patchMethod = ''
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      patchPath = new URL(String(url)).pathname
      patchMethod = String(init?.method)
      patchBody = JSON.parse(String(init?.body ?? '{}'))
      return new Response(JSON.stringify({ run: { runId, status: 'cancelled' }, idempotent: false }), { headers: { 'Content-Type': 'application/json' } })
    }) as unknown as typeof fetch
    const result = await new AdminClient(scope.adminOrigin).finishAppRun('controlled-token', runId, { status: 'cancelled' })
    expect(patchMethod).toBe('PATCH')
    expect(patchPath).toBe(`/api/billing/runs/${runId}`)
    expect(patchBody).toEqual({ status: 'cancelled' })
    expect(result).toEqual({ runId, status: 'cancelled' })
  } finally { globalThis.fetch = originalFetch }
})

test('startup sweep (BILL-STOP-04): finishes unresolved journal runs unknown exactly once, skips quarantined and unacknowledged-receipt entries and respects its deadline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-sweep-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const orphanAdmission = randomUUID(), orphanReceipt = randomUUID(), unackedReceipt = randomUUID(), quarantined = randomUUID()
  outbox.stageAdmission(scope, orphanAdmission, admissionOf(randomUUID()))
  outbox.stageAdmission(scope, orphanReceipt, admissionOf(randomUUID()))
  // Review F5: a receipt the server already answered `pending` IS a sweep
  // candidate (acknowledged; only its settlement is outstanding)…
  const orphanReceiptKey = outbox.stageReceipt(scope, { productSpaceId: scope.productSpaceId, runId: orphanReceipt, requestId: outbox.entries(scope.accountId, scope.adminOrigin).find(e => e.runId === orphanReceipt)!.admission.requestId, inputTokens: 1, outputTokens: 1, outputDisposition: 'unknown', terminalReason: 'transport_interrupted' })
  outbox.markPendingPoll(orphanReceiptKey, Date.now() + 60_000)
  // …while a receipt whose report never landed is NOT: finishing first would
  // make the server refuse the later report (run_finalized) and quarantine
  // healthy usage.
  outbox.stageAdmission(scope, unackedReceipt, admissionOf(randomUUID()))
  outbox.stageReceipt(scope, { productSpaceId: scope.productSpaceId, runId: unackedReceipt, requestId: outbox.entries(scope.accountId, scope.adminOrigin).find(e => e.runId === unackedReceipt)!.admission.requestId, inputTokens: 1, outputTokens: 1, outputDisposition: 'unknown', terminalReason: 'transport_interrupted' })
  const rejectedKey = outbox.stageAdmission(scope, quarantined, admissionOf(randomUUID()))
  outbox.markRejected(rejectedKey)
  const finishes: FinishEvent[] = []
  const transport: AssistantBillingTransport = {
    start: async () => {}, admit: async () => { throw new Error('never') }, report: async () => ({ settlement: 'confirmed' }), inspect: async () => ({ settlement: 'confirmed' }),
    finish: async (s, runId, input) => { finishes.push([s, runId, input]) },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  const first = await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)
  expect(first).toEqual({ swept: 2, failed: 0, remaining: 0 })
  expect(finishes.map(([, runId, input]) => [runId, input.status]).sort())
    .toEqual([[orphanAdmission, 'unknown'], [orphanReceipt, 'unknown']].sort())
  expect(finishes.map(([s]) => s)).toEqual([scope, scope])
  expect(finishes.some(([, runId]) => runId === quarantined)).toBe(false)
  // Review F5 boundary: the never-acknowledged receipt is never finished.
  expect(finishes.some(([, runId]) => runId === unackedReceipt)).toBe(false)
  // A zero deadline sweeps nothing (bounded app-start behaviour), and a
  // follow-up sweep never re-finishes an already-swept run (review F3).
  expect(await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin, 0)).toEqual({ swept: 0, failed: 0, remaining: 0 })
  expect(finishes).toHaveLength(2)
  await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)
  expect(finishes).toHaveLength(2)
  // Without a transport (billing not wired) the sweep is a no-op.
  const bare = new AssistantBillingCoordinator(outbox, () => null)
  expect(await bare.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)).toEqual({ swept: 0, failed: 0, remaining: 0 })
})

test('startup sweep (review F5 boundary): >32 unacknowledged receipts are all left for their own report; only admission and pending-poll entries are swept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-sweep-f5-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  // 33 receipts whose report never landed: finishing any of them 'unknown'
  // before its first report is what produced the T3 false quarantines.
  for (let i = 0; i < 33; i++) {
    const runId = randomUUID()
    outbox.stageAdmission(scope, runId, admissionOf(randomUUID()))
    outbox.stageReceipt(scope, { productSpaceId: scope.productSpaceId, runId, requestId: outbox.entries(scope.accountId, scope.adminOrigin).find(e => e.runId === runId)!.admission.requestId, inputTokens: 1, outputTokens: 1, outputDisposition: 'unknown', terminalReason: 'transport_interrupted' })
  }
  // The only legitimate candidates: one admission-phase orphan and one
  // receipt already acknowledged as `pending`.
  const admission = randomUUID()
  outbox.stageAdmission(scope, admission, admissionOf(randomUUID()))
  const pendingRun = randomUUID()
  outbox.stageAdmission(scope, pendingRun, admissionOf(randomUUID()))
  const pendingKey = outbox.stageReceipt(scope, { productSpaceId: scope.productSpaceId, runId: pendingRun, requestId: outbox.entries(scope.accountId, scope.adminOrigin).find(e => e.runId === pendingRun)!.admission.requestId, inputTokens: 1, outputTokens: 1, outputDisposition: 'unknown', terminalReason: 'transport_interrupted' })
  outbox.markPendingPoll(pendingKey, Date.now() + 60_000)
  const finishes: FinishEvent[] = []
  const transport: AssistantBillingTransport = {
    start: async () => {}, admit: async () => { throw new Error('never') }, report: async () => ({ settlement: 'confirmed' }), inspect: async () => ({ settlement: 'confirmed' }),
    finish: async (s, runId, input) => { finishes.push([s, runId, input]) },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  expect(await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)).toEqual({ swept: 2, failed: 0, remaining: 0 })
  expect(finishes.map(([, runId]) => runId).sort()).toEqual([admission, pendingRun].sort())
})

test('startup sweep counts transient finish failures without throwing and reports what remains (review F3)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-sweep-fail-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const orphan = randomUUID(), finalized = randomUUID()
  outbox.stageAdmission(scope, orphan, admissionOf(randomUUID()))
  outbox.stageAdmission(scope, finalized, admissionOf(randomUUID()))
  const finishes: string[] = []
  let orphanFailuresLeft = 1
  const transport: AssistantBillingTransport = {
    start: async () => {}, admit: async () => { throw new Error('never') }, report: async () => ({ settlement: 'confirmed' }), inspect: async () => ({ settlement: 'confirmed' }),
    finish: async (_s, runId) => {
      finishes.push(runId)
      if (runId === finalized) throw new AdminError('run already finalized', 'run_finalized', { status: 409 })
      if (orphanFailuresLeft-- > 0) throw new AdminError('channel offline', 'NETWORK_ERROR')
    },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  expect(await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)).toEqual({ swept: 1, failed: 1, remaining: 1 })
  expect(finishes).toHaveLength(2)
  // The retry re-attempts only what stayed unswept: the 409-finalized run is
  // already closed (and skipped via the sweep ledger), the transient failure
  // lands on the second attempt (review F3).
  expect(await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)).toEqual({ swept: 1, failed: 0, remaining: 0 })
  expect(finishes).toHaveLength(3)
})

// ---------------------------------------------------------------------------
// Review F1: the stop-finish-before-report ordering. A user stop finalizes the
// run; the interrupted request's own report/inspect then lands on an already
// finalized run and the server answers run_finalized 409. For a run THIS
// client finished, that 409 is the honest terminal: retire silently.
// ---------------------------------------------------------------------------

const finalized409 = () => new AdminError('run already finalized', 'run_finalized', { status: 409 })
function setupFinalizedRun(runs?: AssistantBillingSessionRunRegistry) {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-f1-')); dirs.push(dir)
  const finishes: FinishEvent[] = []
  const transport: AssistantBillingTransport = {
    start: async () => {},
    admit: async (_s, _runId, input) => ({ request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false }),
    report: async () => { throw finalized409() },
    inspect: async () => { throw finalized409() },
    finish: async (s, runId, input) => { finishes.push([s, runId, input]) },
  }
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  return { dir, finishes, transport, outbox, coordinator: new AssistantBillingCoordinator(outbox, () => transport) }
}
const readQuarantineEvents = () => readDiagTail()
  .map(line => JSON.parse(line) as Record<string, unknown>)
  .filter(record => record.event === 'billing_entry_quarantined')

test('review F1: finish-before-report ordering ends with NO journal residue and NO quarantine event', async () => {
  const f = setupFinalizedRun()
  const diagDir = mkdtempSync(join(tmpdir(), 'polo-assistant-f1-diag-')); dirs.push(diagDir)
  const runs = new AssistantBillingSessionRunRegistry()
  const lease = await f.coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  const runId = lease.runId
  // USER STOP lands BEFORE the interrupted request's own report: the stop
  // finish finalizes the run server-side.
  expect(await runs.finishRun(runId, 'cancelled')).toBe(true)
  // The credential proxy then completes the aborted request honestly; the
  // server refuses the report (the run our stop already finalized).
  await lease.complete(interruptedResult)
  expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(1) // staged, awaiting recovery
  enableDiagLog({ filePath: join(diagDir, 'diag.log') })
  try {
    await f.coordinator.recover(scope.accountId, scope.adminOrigin)
    // TERMINAL: the entry is unlinked — no residue in either direction, so the
    // shared 4096-entry journal capacity is never consumed by these outcomes.
    expect(f.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    expect(f.outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    expect(readdirSync(f.dir)).toHaveLength(0)
    expect(readQuarantineEvents()).toHaveLength(0)
  } finally { disableDiagLog() }
})

test('review F1: the pending-poll inspect of a self-finished run retires silently too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-f1-poll-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const finishes: FinishEvent[] = []
  // The interrupted request's own report is answered `pending` (the durable
  // poll parks the entry); once the stop finish has finalized the run, the
  // later GET poll is answered run_finalized 409.
  const transport: AssistantBillingTransport = {
    start: async () => {},
    admit: async (_s, _runId, input) => ({ request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false }),
    report: async () => ({ settlement: 'pending' }),
    inspect: async () => { throw finalized409() },
    finish: async (s, runId, input) => { finishes.push([s, runId, input]) },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  const runs = new AssistantBillingSessionRunRegistry()
  const lease = await coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  await lease.complete(interruptedResult) // report answered pending → durable poll, run stays tracked
  // USER STOP finalizes the run; the poll clock elapses afterwards.
  expect(await runs.finishRun(lease.runId, 'cancelled')).toBe(true)
  const entry = outbox.entries(scope.accountId, scope.adminOrigin)[0]!
  expect(entry.recovery?.pendingPoll).toBe(true)
  outbox.markPendingPoll(entry.key, Date.now() - 61_000)
  await coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  expect(outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  expect(readdirSync(dir)).toHaveLength(0)
})

test('review F1: a run_finalized 409 on a run this client did NOT finish still quarantines (shared semantics unchanged)', async () => {
  const f = setupFinalizedRun()
  const diagDir = mkdtempSync(join(tmpdir(), 'polo-assistant-f1-foreign-diag-')); dirs.push(diagDir)
  // No registry: nobody in this process terminal-finished the run (another
  // process or the server timeout finalized it).
  const lease = await f.coordinator.hooks(scope, () => true).beforeSend(facts)
  await lease.complete(interruptedResult)
  enableDiagLog({ filePath: join(diagDir, 'diag.log') })
  try {
    await f.coordinator.recover(scope.accountId, scope.adminOrigin)
    expect(f.outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
    const events = readQuarantineEvents()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'rejected', phase: 'receipt', source: 'assistant', errorCode: 'run_finalized', status: 409 })
  } finally { disableDiagLog() }
})

// ---------------------------------------------------------------------------
// Review F5 boundary (33 unacknowledged receipts) lives above with the sweep.
// Review F6: registry coalescing/precedence and the retire holes.
// ---------------------------------------------------------------------------

test('review F6a: concurrent stop+quit coalesce onto ONE PATCH — no second PATCH while one is on the wire', async () => {
  const f = setup('pending')
  const runs = new AssistantBillingSessionRunRegistry()
  const lease = await f.coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  await lease.complete(interruptedResult)
  const runId = startRunId(f.events)
  // Quit's unknown goes on the wire; the user's stop arrives while it is in
  // flight — it coalesces instead of firing a second PATCH (the run is closed
  // by the acknowledged terminal; there is nothing left to re-target).
  const quit = runs.finishRun(runId, 'unknown')
  const stop = runs.finishRun(runId, 'cancelled')
  expect(await quit).toBe(true)
  expect(await stop).toBe(true) // closed by the shared, acknowledged attempt
  expect(f.finishes).toEqual([[scope, runId, { status: 'unknown' }]])
  expect(runs.activeRunIds()).toHaveLength(0)
})

test('review F6a: a cancelled arriving while an unknown PATCH is un-acked upgrades the retry (precedence cancelled > unknown)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-f6a-upgrade-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const finishes: FinishEvent[] = []
  let unknownFailuresLeft = 1
  const transport: AssistantBillingTransport = {
    start: async () => {},
    admit: async (_s, _runId, input) => ({ request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false }),
    report: async () => ({ settlement: 'pending' }),
    inspect: async () => ({ settlement: 'pending' }),
    finish: async (s, runId, input) => {
      if (input.status === 'unknown' && unknownFailuresLeft-- > 0) throw new AdminError('channel offline', 'NETWORK_ERROR')
      finishes.push([s, runId, input])
    },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  const runs = new AssistantBillingSessionRunRegistry()
  const lease = await coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  const runId = lease.runId
  await lease.complete(interruptedResult)
  // Quit's unknown PATCH fails transiently while the user's stop lands — the
  // never-acknowledged unknown is upgraded: the follow-up PATCH carries
  // cancelled, the user's explicit decision.
  const quit = runs.finishRun(runId, 'unknown')
  const stop = runs.finishRun(runId, 'cancelled')
  expect(await quit).toBe(true) // closed by the upgraded retry
  expect(await stop).toBe(true)
  expect(finishes).toEqual([[scope, runId, { status: 'cancelled' }]])
  expect(runs.activeRunIds()).toHaveLength(0)
})

test('review F6a precedence: a stop cancelled survives a later quit unknown and retries as cancelled', async () => {
  let failing = true
  const f = setup('pending', () => failing ? new AdminError('channel offline', 'NETWORK_ERROR') : undefined)
  const runs = new AssistantBillingSessionRunRegistry()
  const lease = await f.coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  const runId = startRunId(f.events)
  await lease.complete(interruptedResult)
  failing = true
  expect(await runs.finishRun(runId, 'cancelled')).toBe(false) // stop fails transiently
  failing = true
  expect(await runs.finishAll('unknown')).toEqual([]) // quit fails too — must NOT downgrade the request to unknown
  failing = false
  expect(await runs.retryPendingFinishes()).toEqual([runId])
  expect(f.finishes).toEqual([[scope, runId, { status: 'cancelled' }]]) // wire carried cancelled, not unknown
  expect(runs.activeRunIds()).toHaveLength(0)
})

test('review F6b: a platform_absorbed settlement retires the registry entry (no stop/quit re-PATCH)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-f6b-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const finishes: FinishEvent[] = []
  const transport: AssistantBillingTransport = {
    start: async () => {},
    admit: async (_s, _runId, input) => ({ request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false }),
    report: async () => ({ settlement: 'no_charge', resolution: 'platform_absorbed' }),
    inspect: async () => ({ settlement: 'pending' }),
    finish: async (s, runId, input) => { finishes.push([s, runId, input]) },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  const runs = new AssistantBillingSessionRunRegistry()
  const lease = await coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  await lease.complete(usableResult)
  // platform_absorbed IS the terminal: no finish PATCH at all, and the run
  // must leave the registry so stop/quit never PATCH it afterwards.
  expect(finishes).toHaveLength(0)
  expect(runs.activeRunIds()).toHaveLength(0)
  expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  expect(await runs.finishAll('cancelled')).toEqual([])
})

test('review F6b: a recovery-settled run retires from the session registry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-f6b-recovery-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const finishes: FinishEvent[] = []
  let inspectAnswer: 'pending' | 'confirmed' = 'pending'
  const transport: AssistantBillingTransport = {
    start: async () => {},
    admit: async (_s, _runId, input) => ({ request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false }),
    report: async () => ({ settlement: 'pending' }),
    inspect: async () => ({ settlement: inspectAnswer }),
    finish: async (s, runId, input) => { finishes.push([s, runId, input]) },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  const runs = new AssistantBillingSessionRunRegistry()
  const lease = await coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  const runId = lease.runId
  await lease.complete(interruptedResult) // pending → durable poll, run stays tracked
  expect(runs.activeRunIds()).toEqual([runId])
  // Pull the poll clock into the past so the next recover tick inspects, and
  // answer the poll with the canonical settlement.
  const entry = outbox.entries(scope.accountId, scope.adminOrigin)[0]!
  outbox.markPendingPoll(entry.key, Date.now() - 61_000)
  inspectAnswer = 'confirmed'
  await coordinator.recover(scope.accountId, scope.adminOrigin)
  expect(finishes.map(([, , input]) => input.status)).toEqual(['unknown']) // finishAfterSettlement
  expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  // The run recovery just finalized is gone from the registry (F6b hole).
  expect(runs.activeRunIds()).toHaveLength(0)
})

test('review F4: retryPendingFinishes re-attempts only requested-but-unacked runs, with the remembered status', async () => {
  let failing = true
  const f = setup('pending', () => failing ? new AdminError('channel offline', 'NETWORK_ERROR') : undefined)
  const runs = new AssistantBillingSessionRunRegistry()
  const lease = await f.coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  const runId = startRunId(f.events)
  await lease.complete(interruptedResult)
  expect(await runs.finishRun(runId, 'cancelled')).toBe(false)
  expect(runs.pendingFinishEntries()).toEqual([[runId, 'cancelled']])
  // A second live run whose finish nobody requested (mid-turn) must stay
  // untouched by the tick retry.
  let secondClosed = false
  runs.track('run-mid-turn', async () => { secondClosed = true })
  failing = false
  expect(await runs.retryPendingFinishes()).toEqual([runId])
  expect(secondClosed).toBe(false)
  expect(f.finishes).toEqual([[scope, runId, { status: 'cancelled' }]])
  expect(runs.pendingFinishEntries()).toEqual([])
  // Only the requested run closed; the never-requested mid-turn run stays live.
  expect(runs.activeRunIds()).toEqual(['run-mid-turn'])
})
