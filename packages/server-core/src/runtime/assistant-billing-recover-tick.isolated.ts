// POO-424 review F3/F4 — the module-level 30 s recover tick: the startup
// orphan sweep must latch ONLY on a reachable outcome (session available,
// transport wired, no unswept orphans left) and retry while orphans remain,
// and an un-acked stop finish must be re-attempted by the tick without any
// new stop. Runs against the real module singleton and the real journal
// directory, so it lives in its own file and imports everything DYNAMICALLY
// after POLO_AI_CONFIG_DIR is set (the singleton's CONFIG_DIR resolves at
// first import; a static import would freeze it to the home directory).
import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
// Type-only imports are erased at runtime; every value import stays dynamic.
import type { AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
import type { AssistantBillingFinishStatus, AssistantBillingTransport } from './assistant-billing'

const root = mkdtempSync(join(tmpdir(), 'polo-assistant-recover-tick-'))
const diagDir = mkdtempSync(join(tmpdir(), 'polo-assistant-recover-tick-diag-'))
const originalConfig = process.env.POLO_AI_CONFIG_DIR
process.env.POLO_AI_CONFIG_DIR = root

const { CONFIG_DIR } = await import('@polo-ai/shared/config')
const { AdminError } = await import('@polo-ai/shared/admin')
const { disableDiagLog, enableDiagLog, readDiagTail } = await import('@polo-ai/shared/diagnostics')
const { BillingOutbox } = await import('@polo-ai/shared/admin/billing-outbox')
const { AssistantBillingSessionRunRegistry, assistantBillingRecoverTick, createAssistantBillingHooks, setAssistantBillingRecoverTickSubscriber, setAssistantBillingTransport } = await import('./assistant-billing')

disableDiagLog()
// Fail fast instead of pointing the singleton at the developer's real journal.
expect(CONFIG_DIR).toBe(root)

const scope: AssistantBillingJournalScope = { subjectKind: 'polo_assistant', accountId: 'account-owned', productSpaceId: randomUUID(), adminOrigin: 'https://admin.owned.invalid' }
const facts = { model: 'owned-model', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.owned.invalid/v1', credentialFingerprint: 'c'.repeat(64) }
const admissionOf = (requestId: string) => ({ productSpaceId: scope.productSpaceId, requestId, model: 'owned-model', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.owned.invalid/v1', credentialFingerprint: 'c'.repeat(64) })
const interruptedResult = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputDisposition: 'unknown' as const, terminalReason: 'transport_interrupted' as const, providerObservation: { version: 1 as const, state: 'observed' as const, providerRequestId: 'provider-request', responseStatus: 200 } }
const outbox = new BillingOutbox<AssistantBillingJournalScope>(join(CONFIG_DIR, 'assistant-billing'))
const stageOrphan = (runId: string) => outbox.stageAdmission(scope, runId, admissionOf(randomUUID()))

const finishCalls: Array<{ runId: string; status: AssistantBillingFinishStatus }> = []
/** Working transport: finishes are recorded; reports answer pending so a
 * completed lease parks on the durable poll (run stays tracked). */
const makeTransport = (): AssistantBillingTransport => ({
  start: async () => {},
  admit: async (_s, _runId, input) => ({ request: { requestId: input.requestId, state: 'admitted', providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) } }, idempotent: false }),
  report: async () => ({ settlement: 'pending' as const }),
  inspect: async () => ({ settlement: 'pending' as const }),
  finish: async (_scope, runId, input) => { finishCalls.push({ runId, status: input.status }) },
})
const makeFailingTransport = (): AssistantBillingTransport => ({
  ...makeTransport(),
  finish: async () => { throw new AdminError('channel offline', 'NETWORK_ERROR') },
})
let sessionAvailable = false
let sessionCalls = 0
const sessionProvider = async () => { sessionCalls++; return sessionAvailable ? { accountId: scope.accountId, adminOrigin: scope.adminOrigin } : null }
/** Bounded wait for the fire-and-forget startup flow. */
const waitFor = async (condition: () => boolean, timeoutMs = 2_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  expect(condition()).toBe(true)
}
const sweepOutcomeEvents = () => readDiagTail()
  .map(line => JSON.parse(line) as Record<string, unknown>)
  .filter(record => record.event === 'billing_sweep_outcome')

test('review F3: a sweep with no session is NOT latched — it retries on a later tick and sweeps', async () => {
  const orphanOne = randomUUID(), orphanTwo = randomUUID()
  stageOrphan(orphanOne); stageOrphan(orphanTwo)
  enableDiagLog({ filePath: join(diagDir, 'diag.log') })
  try {
    // First wiring while signed out: the fire-and-forget startup tick observes
    // NO session and must leave the sweep pending.
    setAssistantBillingTransport(makeTransport(), sessionProvider)
    await waitFor(() => sessionCalls >= 1)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(finishCalls).toHaveLength(0)
    // Sign-in happens; the NEXT tick (the 30 s interval, run here directly)
    // reaches the sweep and clears the orphans.
    sessionAvailable = true
    await assistantBillingRecoverTick()
    expect(finishCalls.map(call => call.runId).sort()).toEqual([orphanOne, orphanTwo].sort())
    expect(finishCalls.map(call => call.status)).toEqual(['unknown', 'unknown'])
    // ONE counts-only line per sweep attempt outcome…
    const events = sweepOutcomeEvents()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ swept: 2, failed: 0, remaining: 0 })
    // …and a clean sweep latches: the next tick sweeps nothing again.
    await assistantBillingRecoverTick()
    expect(finishCalls).toHaveLength(2)
    expect(sweepOutcomeEvents()).toHaveLength(1)
  } finally { disableDiagLog() }
})

test('review F3: a sweep that loses every finish to a dead transport stays pending and is retried', async () => {
  finishCalls.length = 0
  const orphanThree = randomUUID(), orphanFour = randomUUID()
  stageOrphan(orphanThree); stageOrphan(orphanFour)
  // Re-wire with an offline transport and explicitly re-request the sweep:
  // every finish fails, so the outcome must NOT latch.
  enableDiagLog({ filePath: join(diagDir, 'diag-f3-retry.log') })
  try {
    setAssistantBillingTransport(makeFailingTransport(), sessionProvider)
    await assistantBillingRecoverTick(true)
    expect(finishCalls).toHaveLength(0)
    await assistantBillingRecoverTick(true)
    expect(finishCalls).toHaveLength(0)
    expect(sweepOutcomeEvents().slice(-2)).toEqual([
      expect.objectContaining({ swept: 0, failed: 2, remaining: 2 }),
      expect.objectContaining({ swept: 0, failed: 2, remaining: 2 }),
    ])
    // Transport recovers: the very next tick retries the sweep and latches.
    setAssistantBillingTransport(makeTransport(), sessionProvider)
    await assistantBillingRecoverTick()
    expect(finishCalls.map(call => call.runId).sort()).toEqual([orphanThree, orphanFour].sort())
    expect(sweepOutcomeEvents().slice(-1)[0]).toMatchObject({ swept: 2, failed: 0, remaining: 0 })
    await assistantBillingRecoverTick()
    expect(finishCalls).toHaveLength(2) // latched once more
  } finally { disableDiagLog() }
})

test('review F4: the tick re-attempts an un-acked stop finish once the transport recovers — no new stop', async () => {
  finishCalls.length = 0
  // The sweep latched cleanly above, so nothing here can close the run via the
  // sweep; the subscriber below (what SessionManager registers) is the only actor.
  const runs = new AssistantBillingSessionRunRegistry()
  setAssistantBillingRecoverTickSubscriber(() => runs.retryPendingFinishes())
  // Offline transport at stop time: the turn completes with a pending
  // settlement, the user stop's finish PATCH fails transiently.
  setAssistantBillingTransport(makeFailingTransport(), sessionProvider)
  const lease = await createAssistantBillingHooks(scope, () => true, runs).beforeSend(facts)
  // The module factory returns the structurally-wider ManagedBillingLease; the
  // runtime object is the assistant lease and carries the runId.
  const runId = (lease as unknown as { runId: string }).runId
  await lease.complete(interruptedResult)
  expect(await runs.finishRun(runId, 'cancelled')).toBe(false)
  expect(runs.activeRunIds()).toEqual([runId])
  // Transport recovers; the recover tick re-attempts the remembered finish.
  setAssistantBillingTransport(makeTransport(), sessionProvider)
  await assistantBillingRecoverTick()
  expect(finishCalls).toEqual([{ runId, status: 'cancelled' }])
  expect(runs.activeRunIds()).toHaveLength(0)
})

test('round-2 M2: an unacknowledged receipt is swept by the latch round itself — settling to pendingPoll later cannot strand it', async () => {
  finishCalls.length = 0
  const orphanRun = randomUUID()
  stageOrphan(orphanRun)
  const orphanKey = outbox.stageReceipt(scope, { productSpaceId: scope.productSpaceId, runId: orphanRun, requestId: outbox.entries(scope.accountId, scope.adminOrigin).find(e => e.runId === orphanRun)!.admission.requestId, inputTokens: 1, outputTokens: 1, outputDisposition: 'unknown', terminalReason: 'transport_interrupted' })
  // The report answers a settlement-less 200 while the sweep latch is on
  // (keep_queued — no pendingPoll yet), so the receipt is UNACKNOWLEDGED at
  // sweep time. Under F5's exclusion the latch round skipped it and latched
  // off; once it settled to pendingPoll nothing ever swept the run again and
  // it held its in-flight admission slot for the server's whole 12–24 h
  // timeout (the review's stranding scenario).
  let reportAnswer: 'queued' | 'pending' = 'queued'
  let inspectAnswer: 'pending' | 'confirmed' = 'pending'
  const m2Transport: AssistantBillingTransport = {
    start: async () => {},
    admit: async () => { throw new Error('never') },
    report: async () => (reportAnswer === 'pending' ? { settlement: 'pending' as const } : {}),
    inspect: async () => ({ settlement: inspectAnswer }),
    finish: async (_s, runId, input) => { finishCalls.push({ runId, status: input.status }) },
  }
  enableDiagLog({ filePath: join(diagDir, 'diag-m2.log') })
  try {
    setAssistantBillingTransport(m2Transport, sessionProvider)
    // Explicit sweep request (what the first wiring does): the latch round
    // runs while the receipt is still unacknowledged… (the file's journal
    // also carries the F4 test's pendingPoll leftover — scope to this run).
    await assistantBillingRecoverTick(true)
    expect(finishCalls.filter(call => call.runId === orphanRun)).toEqual([{ runId: orphanRun, status: 'unknown' }])
    // …and latches off; only NOW does the receipt settle to pendingPoll.
    reportAnswer = 'pending'
    await assistantBillingRecoverTick()
    expect(outbox.entries(scope.accountId, scope.adminOrigin).find(e => e.key === orphanKey)!.recovery?.pendingPoll).toBe(true)
    // The pending-poll then retires the entry cleanly — no stranding, no
    // quarantine, and the run's slot was released by the sweep finish above.
    outbox.markPendingPoll(orphanKey, Date.now() - 61_000)
    inspectAnswer = 'confirmed'
    await assistantBillingRecoverTick()
    expect(outbox.entries(scope.accountId, scope.adminOrigin).some(e => e.key === orphanKey)).toBe(false)
    expect(outbox.rejectedEntries(scope.accountId, scope.adminOrigin)).toHaveLength(0)
    expect(readDiagTail().map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(record => record.event === 'billing_entry_quarantined')).toHaveLength(0)
    // Exactly ONE finish: the sweep's acknowledged finish closed the run and
    // recorded self-finalization, so the pending-poll's settle path skips its
    // finishAfterSettlement (POO-409 re-review R1 — the total stays one PATCH
    // per run); the entry still retires through the poll.
    expect(finishCalls.filter(call => call.runId === orphanRun)).toEqual([
      { runId: orphanRun, status: 'unknown' },
    ])
  } finally { disableDiagLog() }
})

test('tick wiring: an idle tick probes the session in the same turn; only in-flight ticks serialize', async () => {
  // Regression pin (POO-424): the wiring tick's session probe is two exclusive
  // AdminSessionCoordinator ops. Chaining an idle tick unconditionally put
  // microtask hops ahead of that probe, landing it inside a concurrent
  // logout/login transition and flipping the account token CAS the admin
  // suite pins ("keeps account B intact when common logout for A finishes
  // cleanup late"): the replacement login then saw no previous tokens and
  // skipped its total-cleanup step. Serialization must therefore cost its
  // hops only while a cycle is actually in flight.
  finishCalls.length = 0
  sessionAvailable = true
  const probedAtSubscriber: number[] = []
  setAssistantBillingRecoverTickSubscriber(() => { probedAtSubscriber.push(sessionCalls) })
  try {
    const beforeWiring = sessionCalls
    setAssistantBillingTransport(makeTransport(), sessionProvider)
    // Idle start: the probe runs synchronously inside the wiring call…
    expect(sessionCalls).toBe(beforeWiring + 1)
    // …so a tick requested now chains behind the in-flight wiring tick: its
    // probe must wait until the first cycle fully completed (its subscriber
    // step — the cycle's last step — observed the still-pre-probe count).
    const second = assistantBillingRecoverTick()
    await second
    expect(probedAtSubscriber[0]).toBe(beforeWiring + 1)
    expect(sessionCalls).toBe(beforeWiring + 2)
  } finally { setAssistantBillingRecoverTickSubscriber(undefined) }
})

afterAll(() => {
  setAssistantBillingRecoverTickSubscriber(undefined)
  rmSync(root, { recursive: true, force: true })
  rmSync(diagDir, { recursive: true, force: true })
  if (originalConfig === undefined) delete process.env.POLO_AI_CONFIG_DIR
  else process.env.POLO_AI_CONFIG_DIR = originalConfig
})
