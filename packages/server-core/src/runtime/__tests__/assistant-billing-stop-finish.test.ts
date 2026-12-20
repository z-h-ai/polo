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

test('startup sweep (BILL-STOP-04): finishes unresolved journal runs unknown exactly once — admission-phase entries and receipts alike (round-2 M2) — skipping quarantined entries and respecting its deadline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-sweep-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const orphanAdmission = randomUUID(), orphanReceipt = randomUUID(), unackedReceipt = randomUUID(), quarantined = randomUUID()
  outbox.stageAdmission(scope, orphanAdmission, admissionOf(randomUUID()))
  outbox.stageAdmission(scope, orphanReceipt, admissionOf(randomUUID()))
  // Round-2 review M2: a receipt the server already answered `pending` IS a
  // sweep candidate (acknowledged; only its settlement is outstanding)…
  const orphanReceiptKey = outbox.stageReceipt(scope, { productSpaceId: scope.productSpaceId, runId: orphanReceipt, requestId: outbox.entries(scope.accountId, scope.adminOrigin).find(e => e.runId === orphanReceipt)!.admission.requestId, inputTokens: 1, outputTokens: 1, outputDisposition: 'unknown', terminalReason: 'transport_interrupted' })
  outbox.markPendingPoll(orphanReceiptKey, Date.now() + 60_000)
  // …and so is a receipt whose report never landed (round-2 M2 reverts F5's
  // exclusion): polo-admin accepts a late report on the now-finalized run as
  // pending (probe R1) and the existing pending-poll retires it, so the sweep
  // must not strand the run behind the F3 latch.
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
  expect(first).toEqual({ swept: 3, failed: 0, remaining: 0 })
  expect(finishes.map(([, runId, input]) => [runId, input.status]).sort())
    .toEqual([[orphanAdmission, 'unknown'], [orphanReceipt, 'unknown'], [unackedReceipt, 'unknown']].sort())
  expect(finishes.map(([s]) => s)).toEqual([scope, scope, scope])
  expect(finishes.some(([, runId]) => runId === quarantined)).toBe(false)
  // Round-2 M2: the never-acknowledged receipt IS finished; the still-protected
  // case is an entry whose report is in flight right now (the coordinator's
  // live set) — pinned by the dedicated boundary test below.
  // A zero deadline sweeps nothing (bounded app-start behaviour), and a
  // follow-up sweep never re-finishes an already-swept run (review F3).
  expect(await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin, 0)).toEqual({ swept: 0, failed: 0, remaining: 0 })
  expect(finishes).toHaveLength(3)
  await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)
  expect(finishes).toHaveLength(3)
  // Without a transport (billing not wired) the sweep is a no-op.
  const bare = new AssistantBillingCoordinator(outbox, () => null)
  expect(await bare.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)).toEqual({ swept: 0, failed: 0, remaining: 0 })
})

test('startup sweep boundary (round-2 M2): >32 unacknowledged receipts ARE swept; a run whose report is in flight right now is not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-sweep-f5-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  // 33 receipts whose report never landed are swept like any other orphan
  // (round-2 M2 reverts F5's exclusion): polo-admin accepts their late reports
  // as pending (probe R1) and the pending-poll retires them.
  const receiptRuns: string[] = []
  for (let i = 0; i < 33; i++) {
    const runId = randomUUID()
    receiptRuns.push(runId)
    outbox.stageAdmission(scope, runId, admissionOf(randomUUID()))
    outbox.stageReceipt(scope, { productSpaceId: scope.productSpaceId, runId, requestId: outbox.entries(scope.accountId, scope.adminOrigin).find(e => e.runId === runId)!.admission.requestId, inputTokens: 1, outputTokens: 1, outputDisposition: 'unknown', terminalReason: 'transport_interrupted' })
  }
  const admission = randomUUID()
  outbox.stageAdmission(scope, admission, admissionOf(randomUUID()))
  const finishes: FinishEvent[] = []
  const transport: AssistantBillingTransport = {
    start: async () => {},
    admit: async (_s, _runId, input) => ({ request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false }),
    report: async () => ({ settlement: 'confirmed' }), inspect: async () => ({ settlement: 'confirmed' }),
    finish: async (s, runId, input) => { finishes.push([s, runId, input]) },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  // One live in-flight run: beforeSend staged its admission and holds the key
  // in the coordinator's live set — its report is in flight right now, which
  // is exactly what the sweep must keep protecting.
  const lease = await coordinator.hooks(scope, () => true).beforeSend(facts)
  expect(await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)).toEqual({ swept: 34, failed: 0, remaining: 0 })
  expect(finishes.map(([, runId]) => runId).sort()).toEqual([admission, ...receiptRuns].sort())
  expect(finishes.some(([, runId]) => runId === lease.runId)).toBe(false)
  // The in-flight run's own settlement closes it 'completed', as always.
  await lease.complete(usableResult)
  expect(finishes.filter(([, runId]) => runId === lease.runId)).toEqual([[scope, lease.runId, { status: 'completed' }]])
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
// Round-2 M2 sweep boundary (33 unacknowledged receipts / in-flight reports)
// lives above with the sweep. Review F6: registry coalescing/precedence and
// the retire holes.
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

// ---------------------------------------------------------------------------
// Round-2 review M1: stop/delete/quit landing INSIDE the start→admit window.
// The session registry's finish finalizes the run while beforeSend is still
// between start and admit, so the catch's compensation finish('failed') gets
// run_finalized 409. When OUR OWN finish caused that 409 (the tracked finisher
// recorded self-finalized), the admission entry is discarded immediately — the
// client never received an admission, so no usage can exist, and leaving the
// entry made every recover round probe the dead run (inspect 404 → probe 409 →
// finish_transient ×3) until not_found_exhausted quarantined a healthy entry.
// ---------------------------------------------------------------------------

/** Admit never lands (window open); inspect 404s and the probe finish 409s —
 * exactly the dead-run probe loop the reviewer reproduced on polo-admin. */
function setupWindowTransport(finishes: FinishEvent[]) {
  let releaseAdmit: () => void = () => {}
  const admitGate = new Promise<void>(resolve => { releaseAdmit = resolve })
  let startedRunId = ''
  const transport: AssistantBillingTransport = {
    start: async (_s, input) => { startedRunId = input.runId },
    admit: async () => { await admitGate; throw new Error('admit interrupted inside the start→admit window') },
    report: async () => { throw new Error('never') },
    inspect: async () => { throw new AdminError('no such admission', 'NOT_FOUND', { status: 404 }) },
    finish: async (s, runId, input) => {
      finishes.push([s, runId, input])
      // The run was already terminal (finished by the stop, or by another
      // instance / the server timeout in the foreign case) → 409.
      if (input.status === 'failed') throw finalized409()
    },
  }
  return { transport, releaseAdmit, startedRunId: () => startedRunId }
}

test('round-2 M1: a stop inside the start→admit window discards the admission entry cleanly (no rejected, no quarantine event, capacity freed)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-m1-window-')); dirs.push(dir)
  const diagDir = mkdtempSync(join(tmpdir(), 'polo-assistant-m1-window-diag-')); dirs.push(diagDir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const finishes: FinishEvent[] = []
  const window = setupWindowTransport(finishes)
  const coordinator = new AssistantBillingCoordinator(outbox, () => window.transport)
  const runs = new AssistantBillingSessionRunRegistry()
  const sending = coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  // The run is tracked right after start; the admit is still parked on the
  // gate — the USER STOP lands inside the window.
  while (runs.activeRunIds().length === 0) await new Promise(resolve => setTimeout(resolve, 1))
  const runId = window.startedRunId()
  expect(await runs.finishRun(runId, 'cancelled')).toBe(true)
  expect(finishes.map(([, , input]) => input.status)).toEqual(['cancelled'])
  window.releaseAdmit()
  await expect(sending).rejects.toThrow('admit interrupted')
  // The compensation 'failed' hit the run our own stop already finalized
  // (409) — recorded self-finalized at track time — so the entry was
  // discarded at the source, before any recover round could probe it.
  expect(finishes.map(([, , input]) => input.status)).toEqual(['cancelled', 'failed'])
  expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  expect(outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
  enableDiagLog({ filePath: join(diagDir, 'diag.log') })
  try {
    await coordinator.recover(scope.accountId, scope.adminOrigin)
    expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    expect(readdirSync(dir)).toHaveLength(0)
    expect(readQuarantineEvents()).toHaveLength(0)
  } finally { disableDiagLog() }
})

test('round-2 M1: the same window WITHOUT self-finalization (another instance finalized) keeps the quarantine semantics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-m1-foreign-')); dirs.push(dir)
  const diagDir = mkdtempSync(join(tmpdir(), 'polo-assistant-m1-foreign-diag-')); dirs.push(diagDir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const finishes: FinishEvent[] = []
  const window = setupWindowTransport(finishes)
  // No registry: nobody in THIS process terminal-finished the run (another
  // instance / the server timeout finalized it). The compensation finish's
  // 409 must NOT discard the entry (review M3: that finalizer is outside the
  // self-finalized audit scope).
  const coordinator = new AssistantBillingCoordinator(outbox, () => window.transport)
  const sending = coordinator.hooks(scope, () => true).beforeSend(facts)
  window.releaseAdmit()
  await expect(sending).rejects.toThrow('admit interrupted')
  expect(finishes.map(([, , input]) => input.status)).toEqual(['failed'])
  // The entry SURVIVES the compensation finish's 409 — it keeps the shared
  // quarantine semantics, exactly the M1 test's counterfactual.
  expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
  enableDiagLog({ filePath: join(diagDir, 'diag.log') })
  try {
    // The reviewer's mechanism, driven deterministically with an injected
    // clock (probe rounds are backoff-separated in production): inspect 404 →
    // probe finish 409 → finish_transient ×3 → not_found_exhausted.
    let clock = 1_000_000
    const timed = new AssistantBillingCoordinator(outbox, () => window.transport, () => clock, () => 0.5)
    for (let round = 0; round < 2; round++) {
      await timed.recover(scope.accountId, scope.adminOrigin)
      clock += 3 * 60 * 60 * 1000
      expect(outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    }
    await timed.recover(scope.accountId, scope.adminOrigin)
    expect(outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
    const events = readQuarantineEvents()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'rejected', phase: 'admission', reason: 'not_found_exhausted', attempts: 3, errorCode: 'NOT_FOUND', status: 404 })
  } finally { disableDiagLog() }
})

test('round-3 M1 residue: a stop response processed AFTER the compensation 409 is closed by the not-found probe (no rejected, no quarantine event)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-m1-reorder-')); dirs.push(dir)
  const diagDir = mkdtempSync(join(tmpdir(), 'polo-assistant-m1-reorder-diag-')); dirs.push(diagDir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const finishes: FinishEvent[] = []
  // The same start→admit window as the M1 test above, but the stop's
  // 'cancelled' PATCH response is parked on a gate: it is processed only
  // AFTER the compensation finish has already been answered run_finalized
  // 409 — two concurrent in-flight PATCHes can take different connections
  // and their responses can arrive reordered.
  let startedRunId = ''
  let releaseAdmit: () => void = () => {}
  const admitGate = new Promise<void>(resolve => { releaseAdmit = resolve })
  let releaseStop: () => void = () => {}
  const stopResponse = new Promise<void>(resolve => { releaseStop = resolve })
  const transport: AssistantBillingTransport = {
    start: async (_s, input) => { startedRunId = input.runId },
    admit: async () => { await admitGate; throw new Error('admit interrupted inside the start→admit window') },
    report: async () => { throw new Error('never') },
    inspect: async () => { throw new AdminError('no such admission', 'NOT_FOUND', { status: 404 }) },
    finish: async (s, runId, input) => {
      finishes.push([s, runId, input])
      if (input.status === 'cancelled') await stopResponse // deliberately deferred response
      else throw finalized409() // the run is already terminal server-side
    },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  const runs = new AssistantBillingSessionRunRegistry()
  const sending = coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  while (runs.activeRunIds().length === 0) await new Promise(resolve => setTimeout(resolve, 1))
  const runId = startedRunId
  // The stop PATCH goes on the wire, but while its response is still in
  // flight the admit fails and the compensation 'failed' finish is answered
  // 409 FIRST: the admit catch's hasSelfFinalized test is point-in-time,
  // finds no marker yet, and the entry survives — the reviewer's residue.
  const stop = runs.finishRun(runId, 'cancelled')
  releaseAdmit()
  await expect(sending).rejects.toThrow('admit interrupted')
  expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
  // Only now is the stop response processed and the marker recorded — after
  // the compensation check already ran.
  releaseStop()
  expect(await stop).toBe(true)
  // Recovery's not-found probe (inspect 404 → probe finish 409) now sees this
  // process's own recorded stop finish: the entry is released terminal on the
  // FIRST probe round instead of counting to not_found_exhausted.
  enableDiagLog({ filePath: join(diagDir, 'diag.log') })
  try {
    await coordinator.recover(scope.accountId, scope.adminOrigin)
    expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    expect(outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    expect(readdirSync(dir)).toHaveLength(0)
    expect(readQuarantineEvents()).toHaveLength(0)
    // Wire sequence: the stop, the compensation 409, ONE probe 409 — no
    // probe-retry loop, no false rejected quarantine.
    expect(finishes.map(([, , input]) => input.status)).toEqual(['cancelled', 'failed', 'failed'])
  } finally { disableDiagLog() }
})

test('round-2 M3: a sweep whose finish attempt is answered 409 (another instance finalized) does not claim self-finalization — the entry still quarantines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-m3-sweep409-')); dirs.push(dir)
  const diagDir = mkdtempSync(join(tmpdir(), 'polo-assistant-m3-sweep409-diag-')); dirs.push(diagDir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const finishes: FinishEvent[] = []
  const runId = randomUUID()
  outbox.stageAdmission(scope, runId, admissionOf(randomUUID()))
  outbox.stageReceipt(scope, { productSpaceId: scope.productSpaceId, runId, requestId: outbox.entries(scope.accountId, scope.adminOrigin).find(e => e.runId === runId)!.admission.requestId, inputTokens: 1, outputTokens: 1, outputDisposition: 'unknown', terminalReason: 'transport_interrupted' })
  const transport: AssistantBillingTransport = {
    start: async () => {}, admit: async () => { throw new Error('never') },
    report: async () => { throw finalized409() }, inspect: async () => ({ settlement: 'pending' }),
    finish: async (s, r, input) => {
      finishes.push([s, r, input])
      // Another process / the server timeout finalized the run before our
      // sweep attempt → the sweep's finish is refused.
      if (input.status === 'unknown') throw finalized409()
    },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  expect(await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)).toEqual({ swept: 1, failed: 0, remaining: 0 })
  expect(finishes).toEqual([[scope, runId, { status: 'unknown' }]])
  enableDiagLog({ filePath: join(diagDir, 'diag.log') })
  try {
    // The entry's later report lands on the foreign-finalized run → 409. Under
    // the pre-M3 behaviour the sweep's 409 branch claimed self-finalization and
    // this retired SILENTLY; the shared quarantine semantics must hold instead.
    await coordinator.recover(scope.accountId, scope.adminOrigin)
    expect(outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(1)
    const events = readQuarantineEvents()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'rejected', phase: 'receipt', source: 'assistant', errorCode: 'run_finalized', status: 409 })
  } finally { disableDiagLog() }
})

test('merge re-check: a stop landing while the combined prepare is in flight still finalises the run (no orphan)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-recheck-prepare-window-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const finishes: FinishEvent[] = []
  let releasePrepare: () => void = () => {}
  const prepareGate = new Promise<void>(resolve => { releasePrepare = resolve })
  const correlation = { request: { requestId: '', state: 'admitted' as const, providerCorrelation: { header: 'X-Polo-Request-Id' as const, nonce: 'a'.repeat(32) } }, idempotent: false }
  const transport: AssistantBillingTransport = {
    capabilities: async () => ({ preparation: true, recovery: false, settlement: false }),
    prepare: async (_s, runId, input) => {
      await prepareGate
      return { ...correlation, request: { ...correlation.request, requestId: input.requestId }, runId }
    },
    start: async () => {},
    admit: async (_s, _runId, input) => ({ ...correlation, request: { ...correlation.request, requestId: input.requestId } }),
    report: async () => ({ settlement: 'confirmed' }),
    inspect: async () => ({ settlement: 'pending' }),
    finish: async (s, runId, input) => {
      // A real Admin refuses a second terminal PATCH on the run our stop
      // already closed with run_finalized 409.
      if (finishes.length > 0) throw finalized409()
      finishes.push([s, runId, input])
    },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  const runs = new AssistantBillingSessionRunRegistry()
  const sending = coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  // The run is tracked BEFORE the prepare round trip goes out (the merged
  // ordering): wait for it, then land the user's stop inside the window.
  while (runs.activeRunIds().length === 0) await new Promise(resolve => setTimeout(resolve, 1))
  const runId = runs.activeRunIds()[0]!
  expect(await runs.finishRun(runId, 'cancelled')).toBe(true)
  expect(finishes).toEqual([[scope, runId, { status: 'cancelled' }]])
  // The prepare then answers; the admitted request's own completion must not
  // orphan the run or re-finish it. The stub answers the settlement path's
  // finish with run_finalized 409 — the run our stop already closed — which
  // the finishAfterSettlement tolerance absorbs silently, so exactly ONE
  // terminal PATCH carries 'cancelled' and nothing stays tracked.
  releasePrepare()
  const lease = await sending
  await lease.complete(interruptedResult)
  expect(finishes).toEqual([[scope, runId, { status: 'cancelled' }]])
  expect(runs.activeRunIds()).toHaveLength(0)
  expect(outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
})

test('merge re-check: the startup sweep also scans the deferred admitted/ journal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-recheck-sweep-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const admitted = new BillingOutbox<AssistantBillingJournalScope>(join(dir, 'admitted'))
  const legacyOrphan = randomUUID(), deferredOrphan = randomUUID()
  outbox.stageAdmission(scope, legacyOrphan, admissionOf(randomUUID()))
  // A deferred-protocol entry a crashed process left behind (the prepare had
  // answered, so the intent was staged into admitted/ after confirmation).
  admitted.stageAdmission(scope, deferredOrphan, admissionOf(randomUUID()))
  const finishes: FinishEvent[] = []
  const transport: AssistantBillingTransport = {
    start: async () => {}, admit: async () => { throw new Error('never') }, report: async () => ({ settlement: 'confirmed' }), inspect: async () => ({ settlement: 'confirmed' }),
    finish: async (s, runId, input) => { finishes.push([s, runId, input]) },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport, Date.now, Math.random, admitted)
  expect(await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)).toEqual({ swept: 2, failed: 0, remaining: 0 })
  expect(finishes.map(([, runId]) => runId).sort()).toEqual([legacyOrphan, deferredOrphan].sort())
  // The sweep ledger covers both journals: no entry is re-PATCHed.
  expect(await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)).toEqual({ swept: 0, failed: 0, remaining: 0 })
  expect(finishes).toHaveLength(2)
})

test('round-2 M4: a synchronously-throwing finisher clears the attempt — the second finish retries on the wire', async () => {
  const f = setup('pending')
  const runs = new AssistantBillingSessionRunRegistry()
  let syncThrows = true
  runs.track('run-sync-throw', status => {
    if (syncThrows) throw new Error('sync transport failure')
    return f.transport.finish(scope, 'run-sync-throw', { status })
  })
  expect(await runs.finishRun('run-sync-throw', 'cancelled')).toBe(false)
  syncThrows = false
  // Without the attempt deferral (review M4) the second call coalesced onto
  // the stranded settled attempt and never reached the wire.
  expect(await runs.finishRun('run-sync-throw', 'cancelled')).toBe(true)
  expect(f.finishes).toEqual([[scope, 'run-sync-throw', { status: 'cancelled' }]])
  expect(runs.activeRunIds()).toHaveLength(0)
})

test('round-2 M5: consecutive failed finish attempts are capped at 10 — the registry stops retrying with one counts-only diag line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-m5-cap-')); dirs.push(dir)
  const diagDir = mkdtempSync(join(tmpdir(), 'polo-assistant-m5-cap-diag-')); dirs.push(diagDir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  let attempts = 0
  const transport: AssistantBillingTransport = {
    start: async () => {},
    admit: async (_s, _runId, input) => ({ request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false }),
    report: async () => ({ settlement: 'pending' }), inspect: async () => ({ settlement: 'pending' }),
    finish: async () => { attempts++; throw new AdminError('channel offline', 'NETWORK_ERROR') },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  const runs = new AssistantBillingSessionRunRegistry()
  const lease = await coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  await lease.complete(interruptedResult)
  enableDiagLog({ filePath: join(diagDir, 'diag.log') })
  try {
    // Stop / quit / recover-tick retries share one counter (ASSISTANT_BILLING_FINISH_RETRY_CAP = 10).
    for (let i = 0; i < 10; i++) expect(await runs.finishRun(lease.runId, 'cancelled')).toBe(false)
    expect(attempts).toBe(10)
    // Capped: the run left the registry — no further retries from stop/quit/tick.
    expect(runs.activeRunIds()).toHaveLength(0)
    expect(runs.pendingFinishEntries()).toHaveLength(0)
    expect(await runs.retryPendingFinishes()).toEqual([])
    expect(await runs.finishAll('cancelled')).toEqual([])
    expect(attempts).toBe(10)
    const events = readDiagTail().map(line => JSON.parse(line) as Record<string, unknown>).filter(record => record.event === 'billing_finish_retry_capped')
    expect(events).toEqual([expect.objectContaining({ attempts: 10 })])
  } finally { disableDiagLog() }
})

test('round-2 M5 dual-run independence: run A exhausts the cap (one diag event) while run B closes on its own attempt count', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-m5-cap-pair-')); dirs.push(dir)
  const diagDir = mkdtempSync(join(tmpdir(), 'polo-assistant-m5-cap-pair-diag-')); dirs.push(diagDir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const finishes: Array<[runId: string, status: AssistantBillingFinishStatus]> = []
  const capRuns = new Set<string>()
  let bFailuresLeft = 2
  const transport: AssistantBillingTransport = {
    start: async () => {},
    admit: async (_s, _runId, input) => ({ request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false }),
    report: async () => ({ settlement: 'pending' }), inspect: async () => ({ settlement: 'pending' }),
    finish: async (_s, runId, input) => {
      finishes.push([runId, input.status])
      // Run A (capped below) fails every attempt; run B fails twice, then its
      // third attempt is acknowledged.
      if (capRuns.has(runId)) throw new AdminError('channel offline', 'NETWORK_ERROR')
      if (bFailuresLeft-- > 0) throw new AdminError('channel offline', 'NETWORK_ERROR')
    },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  const runs = new AssistantBillingSessionRunRegistry()
  const leaseA = await coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  const leaseB = await coordinator.hooks(scope, () => true, runs).beforeSend(facts)
  await leaseA.complete(interruptedResult)
  await leaseB.complete(interruptedResult)
  capRuns.add(leaseA.runId)
  enableDiagLog({ filePath: join(diagDir, 'diag.log') })
  try {
    const cappedEvents = () => readDiagTail().map(line => JSON.parse(line) as Record<string, unknown>).filter(record => record.event === 'billing_finish_retry_capped')
    // Run A exhausts its cap (ASSISTANT_BILLING_FINISH_RETRY_CAP = 10)…
    for (let i = 0; i < 10; i++) expect(await runs.finishRun(leaseA.runId, 'cancelled')).toBe(false)
    expect(runs.activeRunIds()).toEqual([leaseB.runId]) // A dropped, B untouched
    // …with exactly one counts-only diag event (B has not attempted yet).
    expect(cappedEvents()).toEqual([expect.objectContaining({ attempts: 10 })])
    // Run B's wire calls are independent of A's cap: it fails twice, then the
    // third attempt closes it — not A's 10 attempts, not A's cap shape.
    expect(await runs.finishRun(leaseB.runId, 'cancelled')).toBe(false)
    expect(await runs.finishRun(leaseB.runId, 'cancelled')).toBe(false)
    expect(await runs.finishRun(leaseB.runId, 'cancelled')).toBe(true)
    expect(runs.activeRunIds()).toHaveLength(0)
    expect(finishes.filter(([runId]) => runId === leaseA.runId)).toHaveLength(10) // A: exactly its cap, never retried past it
    expect(finishes.filter(([runId]) => runId === leaseB.runId))
      .toEqual(Array.from({ length: 3 }, () => [leaseB.runId, 'cancelled'])) // B: its OWN attempt count, all cancelled
    expect(finishes).toHaveLength(13)
    // B's success added no second capped event — the diag line stays A's.
    expect(cappedEvents()).toEqual([expect.objectContaining({ attempts: 10 })])
  } finally { disableDiagLog() }
})
