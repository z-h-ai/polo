// POO-424 — chat billing runs must reach a terminal finish when a turn is
// stopped ('cancelled'), the worker dies or the app quits ('unknown'), and at
// startup for journal runs a previous process left behind (BILL-STOP-04).
// Registry semantics: idempotent (a retired/finished run is a no-op), never
// throws, and normal completion keeps finishing exactly once as before.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AdminClient, AdminError } from '@polo-ai/shared/admin'
import { BillingOutbox, type AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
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

test('startup sweep (BILL-STOP-04): finishes unresolved journal runs unknown exactly once, skips quarantined entries and respects its deadline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-sweep-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const orphanAdmission = randomUUID(), orphanReceipt = randomUUID(), quarantined = randomUUID()
  outbox.stageAdmission(scope, orphanAdmission, admissionOf(randomUUID()))
  outbox.stageAdmission(scope, orphanReceipt, admissionOf(randomUUID()))
  outbox.stageReceipt(scope, { productSpaceId: scope.productSpaceId, runId: orphanReceipt, requestId: outbox.entries(scope.accountId, scope.adminOrigin).find(e => e.runId === orphanReceipt)!.admission.requestId, inputTokens: 1, outputTokens: 1, outputDisposition: 'unknown', terminalReason: 'transport_interrupted' })
  const rejectedKey = outbox.stageAdmission(scope, quarantined, admissionOf(randomUUID()))
  outbox.markRejected(rejectedKey)
  const finishes: FinishEvent[] = []
  const transport: AssistantBillingTransport = {
    start: async () => {}, admit: async () => { throw new Error('never') }, report: async () => ({ settlement: 'confirmed' }), inspect: async () => ({ settlement: 'confirmed' }),
    finish: async (s, runId, input) => { finishes.push([s, runId, input]) },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  const first = await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)
  expect(first).toEqual({ swept: 2, failed: 0 })
  expect(finishes.map(([, runId, input]) => [runId, input.status]).sort())
    .toEqual([[orphanAdmission, 'unknown'], [orphanReceipt, 'unknown']].sort())
  expect(finishes.map(([s]) => s)).toEqual([scope, scope])
  expect(finishes.some(([, runId]) => runId === quarantined)).toBe(false)
  // A zero deadline sweeps nothing (bounded app-start behaviour).
  expect(await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin, 0)).toEqual({ swept: 0, failed: 0 })
  expect(finishes).toHaveLength(2)
  // Without a transport (billing not wired) the sweep is a no-op.
  const bare = new AssistantBillingCoordinator(outbox, () => null)
  expect(await bare.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)).toEqual({ swept: 0, failed: 0 })
})

test('startup sweep counts transient finish failures without throwing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-assistant-sweep-fail-')); dirs.push(dir)
  const outbox = new BillingOutbox<AssistantBillingJournalScope>(dir)
  const orphan = randomUUID(), finalized = randomUUID()
  outbox.stageAdmission(scope, orphan, admissionOf(randomUUID()))
  outbox.stageAdmission(scope, finalized, admissionOf(randomUUID()))
  const finishes: string[] = []
  const transport: AssistantBillingTransport = {
    start: async () => {}, admit: async () => { throw new Error('never') }, report: async () => ({ settlement: 'confirmed' }), inspect: async () => ({ settlement: 'confirmed' }),
    finish: async (_s, runId) => {
      finishes.push(runId)
      if (runId === finalized) throw new AdminError('run already finalized', 'run_finalized', { status: 409 })
      throw new AdminError('channel offline', 'NETWORK_ERROR')
    },
  }
  const coordinator = new AssistantBillingCoordinator(outbox, () => transport)
  expect(await coordinator.sweepOrphanedRuns(scope.accountId, scope.adminOrigin)).toEqual({ swept: 1, failed: 1 })
  expect(finishes).toHaveLength(2)
})
