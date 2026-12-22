// POO-437 — the per-turn timing tracker: exactly one record per turn on every
// exit (complete / aborted / error), identity dedupe (robust to a same-id
// session rebuild), the switch gate, the reused-agent phase rules, the
// contract-bounded counts, the nullable not-reached phases and the
// numbers-and-enums-only wire shape. No SessionManager harness and no admin
// transport: the tracker feeds the REAL shared `recordTurnTiming` with
// injected sink ports. The billing protocol attribution is negotiated through
// a REAL AssistantBillingCoordinator with a fake transport (the same path
// production runs), so the tracker reads what the billing module actually
// recorded.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import {
  AdminError,
  getAdminClientIdentity,
  setAdminClientIdentity,
} from '@polo-ai/shared/admin'
import { BillingOutbox, type AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
import {
  disableDiagLog,
  enableDiagLog,
  onDiagEvent,
  type DiagLogRecord,
} from '@polo-ai/shared/diagnostics'
import { flushTimingQueue, initTimingSink, resetTimingSinkForTests } from '@polo-ai/shared/diagnostics/timing-sink'
import { AssistantBillingCoordinator, type AssistantBillingTransport } from '../../runtime/assistant-billing'
import { readAssistantBillingProtocol, resetAssistantBillingProtocolForTests } from '../../runtime/assistant-billing-protocol'
import { resetTurnTimingForTests, startSdkTurnTiming, startTurnTiming, TurnTimingTracker } from '../turn-timing'

let tempDir: string
const billingDirs: string[] = []
let unsubscribeDiag: (() => void) | undefined
let writtenDiagRecords: DiagLogRecord[]
let submitted: Array<Array<Record<string, unknown>>>
let isReportingEnabled = () => true
let nowMs: number

/** The journal scope the billing side negotiates for in these tests. */
const SCOPE: AssistantBillingJournalScope = {
  subjectKind: 'polo_assistant',
  accountId: randomUUID(),
  productSpaceId: randomUUID(),
  adminOrigin: 'https://admin.example.invalid',
}
const A_DIFFERENT_SCOPE: AssistantBillingJournalScope = { ...SCOPE, accountId: randomUUID() }
const BILLING_FACTS = { model: 'deepseek-chat', hostRequestId: `host-${randomUUID()}`, transportBaseUrl: 'https://provider.example/v1', credentialFingerprint: 'b'.repeat(64) }

/**
 * Run ONE real admission negotiation for SCOPE through the real coordinator
 * (fake transport, tmp journals) so the billing module records the protocol
 * the way production does. `routeGone` simulates the v2 prepare route
 * answering 404 — the attempt falls back to the legacy two-step.
 */
async function negotiateAdmission(preparation: boolean, routeGone = false): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'turn-timing-billing-'))
  billingDirs.push(dir)
  const correlation = { request: { requestId: '', state: 'admitted' as const, providerCorrelation: { header: 'X-Polo-Request-Id' as const, nonce: 'a'.repeat(32) } }, idempotent: false as const }
  const transport: AssistantBillingTransport = {
    async capabilities() { return { preparation, recovery: false, settlement: false } },
    async prepare(_s, runId, input) {
      if (routeGone) throw new AdminError('route does not exist', 'NOT_FOUND', { status: 404 })
      return { ...correlation, request: { ...correlation.request, requestId: input.requestId }, runId }
    },
    async start() {},
    async admit(_s, _runId, input) { return { ...correlation, request: { ...correlation.request, requestId: input.requestId } } },
    async report() { return { settlement: 'confirmed' as const } },
    async inspect() { return { settlement: 'pending' as const } },
    async finish() {},
  }
  const coordinator = new AssistantBillingCoordinator(
    new BillingOutbox<AssistantBillingJournalScope>(dir),
    () => transport,
    Date.now, Math.random,
    new BillingOutbox<AssistantBillingJournalScope>(join(dir, 'admitted')),
  )
  await coordinator.hooks(SCOPE, () => true).beforeSend(BILLING_FACTS)
}

/**
 * Run the body under a deterministic monotonic clock: each `performance.now()`
 * call advances 100 ms. The tick NEVER resets between windows (a rebuilt
 * session's later turn must get a LATER identity tick), and the real clock is
 * restored afterwards — only the tracker and the identity tick see the fake.
 */
let fakeClockTick = 1_000
function withFakeClock(run: () => void): void {
  const real = performance.now.bind(performance)
  ;(performance as unknown as { now: () => number }).now = () => (fakeClockTick += 100)
  try {
    run()
  } finally {
    ;(performance as unknown as { now: () => number }).now = real
  }
}

/** Flush the sink's queue, then return the ONE submitted record. */
async function validSubmitted(): Promise<Record<string, unknown>> {
  await flushTimingQueue()
  expect(submitted.length).toBe(1)
  expect(submitted[0]!.length).toBe(1)
  return submitted[0]![0]!
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'turn-timing-'))
  writtenDiagRecords = []
  submitted = []
  isReportingEnabled = () => true
  nowMs = 1_700_000_000_000
  setAdminClientIdentity({ version: '0.83.0', os: 'darwin', arch: 'arm64' })
  enableDiagLog({ filePath: join(tempDir, 'logs', 'diag.log') })
  unsubscribeDiag = onDiagEvent(record => writtenDiagRecords.push(record))
  initTimingSink({
    isReportingEnabled: () => isReportingEnabled(),
    resolveAdminUrl: () => 'https://admin.example.invalid',
    isPackagedBuild: () => true,
    now: () => nowMs,
    async submitClientTimings(_adminUrl, records) {
      submitted.push([...records] as unknown as Array<Record<string, unknown>>)
      return { accepted: records.length, rejected: 0 }
    },
  })
})

afterEach(() => {
  unsubscribeDiag?.()
  unsubscribeDiag = undefined
  setAdminClientIdentity(null)
  resetTurnTimingForTests()
  resetTimingSinkForTests()
  resetAssistantBillingProtocolForTests()
  disableDiagLog()
  rmSync(tempDir, { recursive: true, force: true })
  billingDirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }))
})

test('startTurnTiming returns no tracker without a declared client identity', async () => {
  setAdminClientIdentity(null)
  expect(startTurnTiming('s1', 1)).toBeUndefined()
  expect(getAdminClientIdentity()).toBeNull()
})

test('the complete exit emits exactly one record with the end_turn stop reason', async () => {
  // A plain turn (no admin-managed admission chain): billing reads `none`.
  const tracker = startTurnTiming('sess-complete', 7, { modelId: 'deepseek-chat' })!
  tracker.markAgentReady()
  tracker.markChatStarting()
  tracker.markFirstText()
  tracker.noteStep()
  tracker.recordExit('complete')

  const record = await validSubmitted()
  expect(record.sessionKind).toBe('desktop')
  expect(record.stopReason).toBe('end_turn')
  expect(record.billing).toBe('none')
  expect(record.modelFamily).toBe('deepseek')
  expect(record.v).toBe(1)
  expect(record.appVersion).toBe('0.83.0')
  expect(record.platform).toBe('darwin-arm64')
  // Durations are non-negative integers.
  for (const field of ['sendToAgentReadyMs', 'agentReadyToChatStartingMs', 'chatStartingToFirstActivityMs', 'chatStartingToFirstTextMs', 'totalMs']) {
    expect(Number.isInteger(record[field])).toBe(true)
    expect(record[field] as number).toBeGreaterThanOrEqual(0)
  }
  // One local diag record, same shape.
  expect(writtenDiagRecords).toHaveLength(1)
  expect(writtenDiagRecords[0]!.event).toBe('turn_timing')
})

test('recordExit honours a sealed exitAt: totalMs is measured to the classification stamp, not to the emission moment', async () => {
  const tracker = startTurnTiming('sess-sealed-exit', 3, { modelId: 'deepseek-chat' })!
  tracker.markAgentReady()
  tracker.markChatStarting()
  tracker.markFirstText()
  // Seal an exit one minute ahead of the emission moment: if the tracker
  // ignored `exitAt` (and stamped `performance.now()` at emission instead),
  // totalMs would be a few milliseconds, not ~60 seconds.
  tracker.recordExit('complete', { stopReason: 'end_turn', exitAt: performance.now() + 60_000 })
  const record = await validSubmitted()
  expect(record.totalMs as number).toBeGreaterThan(55_000)
})

test('the aborted and error exits map onto their stop reasons', async () => {
  const aborted = startTurnTiming('sess-abort', 1)!
  aborted.markChatStarting()
  aborted.recordExit('aborted')
  expect((await validSubmitted()).stopReason).toBe('aborted')

  submitted = []
  const errored = startTurnTiming('sess-error', 1)!
  errored.noteHttpError()
  errored.recordExit('error')
  const record = await validSubmitted()
  expect(record.stopReason).toBe('error')
  expect(record.httpErrors).toBe(1)
})

test('a turn that completes and then errors emits only ONE record (tracker flag + shared identity dedupe)', async () => {
  withFakeClock(() => {
    const tracker = startTurnTiming('sess-double', 3)!
    tracker.recordExit('complete')
    // The SAME tracker exiting again: nothing.
    tracker.recordExit('error')
  })
  await flushTimingQueue()
  expect(submitted).toHaveLength(1)
  expect(writtenDiagRecords).toHaveLength(1)
})

test('a session rebuilt under the same id (generation restarts at 0) still emits for its new turns', async () => {
  // Session instance A: generation 1 emits.
  withFakeClock(() => {
    startTurnTiming('sess-rebuilt', 1)!.recordExit('complete')
  })
  await flushTimingQueue()
  expect(submitted).toHaveLength(1)

  // Session instance B — SAME id, generation restarted at 0/1 (the old
  // identity `sessionId:generation` would be silently deduped away here).
  submitted = []
  writtenDiagRecords = []
  withFakeClock(() => {
    startTurnTiming('sess-rebuilt', 1)!.recordExit('complete')
  })
  await flushTimingQueue()
  expect(submitted).toHaveLength(1)
  expect(writtenDiagRecords).toHaveLength(1)
})

test('different turn identities of one session each emit their own record', async () => {
  startTurnTiming('sess-queue', 1)!.recordExit('complete')
  startTurnTiming('sess-queue', 2)!.recordExit('aborted')
  await flushTimingQueue()
  expect(submitted.flat()).toHaveLength(2)
})

test('with the switch off nothing is recorded and nothing is sent, and the turn still counts as emitted', async () => {
  isReportingEnabled = () => false
  const tracker = startTurnTiming('sess-off', 1)!
  tracker.recordExit('complete')
  tracker.recordExit('error')
  await flushTimingQueue()

  expect(writtenDiagRecords).toHaveLength(0)
  expect(submitted).toHaveLength(0)
})

test('a reused agent reports newSession=false with a definitionally-0 agent-ready phase, even when the mark fired', async () => {
  withFakeClock(() => {
    const reused = startTurnTiming('sess-reuse', 1)!
    // Even with the ready boundary marked (the send path marks it on every
    // turn), a REUSED agent's ready phase is 0 by the contract — not the
    // measured gap.
    reused.markAgentReady()
    reused.markChatStarting()
    reused.markFirstText()
    reused.recordExit('complete')
  })
  const reusedRecord = await validSubmitted()
  expect(reusedRecord.newSession).toBe(false)
  expect(reusedRecord.sendToAgentReadyMs).toBe(0)

  submitted = []
  writtenDiagRecords = []
  withFakeClock(() => {
    const fresh = startTurnTiming('sess-fresh', 1, { newSession: true })!
    fresh.markAgentReady()
    fresh.markChatStarting()
    fresh.markFirstText()
    fresh.recordExit('complete')
  })
  const freshRecord = await validSubmitted()
  expect(freshRecord.newSession).toBe(true)
  // Under the fake clock every boundary is exactly 100 ms apart.
  expect(freshRecord.sendToAgentReadyMs).toBe(100)
  expect(freshRecord.agentReadyToChatStartingMs).toBe(100)
})

test('un-reached phases are null, never the exit moment; totalMs is always a number', async () => {
  // A new-session turn that ended BEFORE the assistant was ready.
  withFakeClock(() => {
    const cold = startTurnTiming('sess-cold', 1, { newSession: true })!
    cold.recordExit('aborted')
  })
  const coldRecord = await validSubmitted()
  expect(coldRecord.sendToAgentReadyMs).toBeNull()
  expect(coldRecord.agentReadyToChatStartingMs).toBeNull()
  expect(coldRecord.chatStartingToFirstActivityMs).toBeNull()
  expect(coldRecord.chatStartingToFirstTextMs).toBeNull()
  expect(typeof coldRecord.totalMs).toBe('number')
  expect(coldRecord.totalMs as number).toBeGreaterThanOrEqual(100)

  // Chat started but no text/activity arrived before the error.
  submitted = []
  withFakeClock(() => {
    const noText = startTurnTiming('sess-notext', 1)!
    noText.markAgentReady()
    noText.markChatStarting()
    noText.recordExit('error')
  })
  const noTextRecord = await validSubmitted()
  expect(noTextRecord.sendToAgentReadyMs).not.toBeNull()
  expect(noTextRecord.agentReadyToChatStartingMs).not.toBeNull()
  expect(noTextRecord.chatStartingToFirstActivityMs).toBeNull()
  expect(noTextRecord.chatStartingToFirstTextMs).toBeNull()
  expect(typeof noTextRecord.totalMs).toBe('number')

  // A pre-agent failure (chat never started): the chat-start phases are null.
  submitted = []
  withFakeClock(() => {
    startTurnTiming('sess-nostart', 1)!.recordExit('error')
  })
  const noStartRecord = await validSubmitted()
  expect(noStartRecord.agentReadyToChatStartingMs).toBeNull()
  expect(noStartRecord.chatStartingToFirstActivityMs).toBeNull()
  expect(noStartRecord.chatStartingToFirstTextMs).toBeNull()
})

test('an earlier first activity keeps its own, earlier phase (first activity is not the first text)', async () => {
  withFakeClock(() => {
    const tracker = startTurnTiming('sess-activity', 1)!
    tracker.markChatStarting()
    tracker.markFirstActivity()
    tracker.markFirstText()
    tracker.recordExit('complete')
  })
  const record = await validSubmitted()
  // Every mark is a distinct fake-clock tick: the activity phase (one gap)
  // must be strictly shorter than the text phase (two gaps) — a tracker that
  // folded the first activity into the first text would report them equal.
  expect(record.chatStartingToFirstActivityMs).toBe(100)
  expect(record.chatStartingToFirstTextMs).toBe(200)
})

test('repeated activity marks keep the FIRST boundary (later thinking stretches cannot move it)', async () => {
  // The send path calls `markFirstActivity` on every `thinking_activity:start`
  // (multi-stretch thinking yields several); the `??=` must keep the first
  // stamp, and the first-text fold must not overwrite it either.
  withFakeClock(() => {
    const tracker = startTurnTiming('sess-activity-once', 1)!
    tracker.markChatStarting()
    tracker.markFirstActivity()
    tracker.markFirstActivity()
    tracker.markFirstText()
    tracker.markFirstActivity()
    tracker.recordExit('complete')
  })
  const record = await validSubmitted()
  expect(record.chatStartingToFirstActivityMs).toBe(100)
  expect(record.chatStartingToFirstTextMs).toBe(200)
})

test('steps and httpErrors count from the events and clamp at the contract maxima', async () => {
  const tracker = startTurnTiming('sess-counts', 1)!
  tracker.noteStep()
  tracker.noteStep()
  tracker.recordExit('complete')
  let record = await validSubmitted()
  expect(record.steps).toBe(2)

  submitted = []
  const flood = startTurnTiming('sess-flood', 1)!
  for (let index = 0; index < 2_000; index += 1) flood.noteStep()
  for (let index = 0; index < 60; index += 1) flood.noteHttpError()
  flood.recordExit('error')
  record = await validSubmitted()
  expect(record.steps).toBe(1_000)
  expect(record.httpErrors).toBe(50)
})

test('billing: no admin-managed connection reads `none`, even with a negotiated scope around', async () => {
  await negotiateAdmission(true)
  expect(readAssistantBillingProtocol(SCOPE)).toBe('v2')
  const none = startTurnTiming('sess-none', 1, { billingScope: SCOPE })!
  none.recordExit('complete')
  expect((await validSubmitted()).billing).toBe('none')
})

test('billing: the scope the billing module negotiated v2 reads `v2`', async () => {
  await negotiateAdmission(true)
  expect(readAssistantBillingProtocol(SCOPE)).toBe('v2')
  const tracker = startTurnTiming('sess-v2', 1, { adminManagedConnection: true, billingScope: SCOPE })!
  tracker.recordExit('complete')
  expect((await validSubmitted()).billing).toBe('v2')
})

test('billing: the scope the billing module negotiated legacy reads `legacy`', async () => {
  await negotiateAdmission(false)
  expect(readAssistantBillingProtocol(SCOPE)).toBe('legacy')
  const tracker = startTurnTiming('sess-legacy', 1, { adminManagedConnection: true, billingScope: SCOPE })!
  tracker.recordExit('complete')
  expect((await validSubmitted()).billing).toBe('legacy')
})

test('billing: a v2 prepare route answering 404 records the legacy protocol the attempt really used', async () => {
  // The capability probe advertised v2, but the prepare route was gone: the
  // SAME attempt ran the legacy two-step, and that is what gets recorded —
  // the tracker must never label the turn `v2`.
  await negotiateAdmission(true, true)
  expect(readAssistantBillingProtocol(SCOPE)).toBe('legacy')
  const tracker = startTurnTiming('sess-fallback', 1, { adminManagedConnection: true, billingScope: SCOPE })!
  tracker.recordExit('complete')
  expect((await validSubmitted()).billing).toBe('legacy')
})

test('billing: an admin-managed turn whose scope never negotiated produces NO record (never a guessed v2)', async () => {
  expect(readAssistantBillingProtocol(SCOPE)).toBeNull()
  const tracker = startTurnTiming('sess-unobserved', 1, { adminManagedConnection: true, billingScope: SCOPE })!
  tracker.recordExit('complete')
  await flushTimingQueue()
  expect(submitted).toHaveLength(0)
  expect(writtenDiagRecords).toHaveLength(0)
})

test('billing: an admin-managed turn without a scope produces NO record', async () => {
  await negotiateAdmission(true)
  const tracker = startTurnTiming('sess-noscope', 1, { adminManagedConnection: true })!
  tracker.recordExit('complete')
  await flushTimingQueue()
  expect(submitted).toHaveLength(0)
  expect(writtenDiagRecords).toHaveLength(0)
})

test('billing: a negotiation for a DIFFERENT scope does not leak into this turn', async () => {
  await negotiateAdmission(true)
  expect(readAssistantBillingProtocol(A_DIFFERENT_SCOPE)).toBeNull()
  const tracker = startTurnTiming('sess-otherscope', 1, { adminManagedConnection: true, billingScope: A_DIFFERENT_SCOPE })!
  tracker.recordExit('complete')
  await flushTimingQueue()
  expect(submitted).toHaveLength(0)
})

test('modelFamily is the coarse enum only: deepseek, glm, unknown', async () => {
  const deepseek = startTurnTiming('sess-m1', 1, { modelId: 'deepseek-chat' })!
  deepseek.recordExit('complete')
  expect((await validSubmitted()).modelFamily).toBe('deepseek')

  submitted = []
  const glm = startTurnTiming('sess-m2', 1, { modelId: 'glm-4.7-air' })!
  glm.recordExit('complete')
  expect((await validSubmitted()).modelFamily).toBe('glm')

  submitted = []
  const unknown = startTurnTiming('sess-m3', 1, { modelId: 'claude-sonnet-4' })!
  unknown.recordExit('complete')
  expect((await validSubmitted()).modelFamily).toBe('unknown')

  submitted = []
  const absent = startTurnTiming('sess-m4', 1)!
  absent.recordExit('complete')
  expect((await validSubmitted()).modelFamily).toBe('unknown')
})

test('the wire record carries numbers, nulls and enums only — no field can smuggle content', async () => {
  const tracker = new TurnTimingTracker('sess-shape:1', { sessionKind: 'sdk', modelId: 'GLM-4.7' })
  tracker.markChatStarting()
  tracker.markFirstText()
  tracker.noteStep()
  tracker.recordExit('complete', { steps: 2 })

  const record = await validSubmitted()
  expect(Object.keys(record).sort()).toEqual([
    'agentReadyToChatStartingMs', 'appVersion', 'billing', 'chatStartingToFirstActivityMs',
    'chatStartingToFirstTextMs', 'httpErrors', 'modelFamily', 'newSession', 'platform',
    'retries', 'sendToAgentReadyMs', 'sessionKind', 'steps', 'stopReason', 'totalMs', 'v',
  ].sort())
  for (const [key, value] of Object.entries(record)) {
    if (key === 'newSession') {
      expect(typeof value).toBe('boolean')
    } else if (['appVersion', 'platform', 'sessionKind', 'billing', 'modelFamily', 'stopReason'].includes(key)) {
      expect(typeof value).toBe('string')
      expect((value as string).length).toBeLessThanOrEqual(64)
    } else {
      expect(['number', 'object']).toContain(typeof value)
      if (typeof value === 'number') expect(Number.isInteger(value)).toBe(true)
    }
  }
  expect(record.sessionKind).toBe('sdk')
  expect(record.steps).toBe(2)
  expect(record.retries).toBe(0)
})

test('an SDK turn records sessionKind sdk, billing none, newSession false with a 0 agent-ready phase', async () => {
  withFakeClock(() => {
    const tracker = startSdkTurnTiming('sess-sdk', 'turn-1', { modelId: 'deepseek-chat' })!
    tracker.markAgentReady()
    tracker.markChatStarting()
    tracker.markFirstText()
    tracker.recordExit('complete')
  })
  const record = await validSubmitted()
  expect(record.sessionKind).toBe('sdk')
  expect(record.billing).toBe('none')
  expect(record.newSession).toBe(false)
  expect(record.sendToAgentReadyMs).toBe(0)
  expect(record.modelFamily).toBe('deepseek')
})

test('POO-479 unit 4: recordExit carries the REAL retry count summed from turn_outcome.auto', async () => {
  // continuations(2) + thinkingRetries(1) + emptyRetries(1) + limitDowngrades(2)
  // + overflowResends(1) = 7 — the SessionManager sums the auto counters and
  // passes them through; compactions are NOT model retries of the reply.
  const tracker = startTurnTiming('sess-retries-real', 1, { modelId: 'deepseek-chat' })!
  tracker.markAgentReady()
  tracker.markChatStarting()
  tracker.recordExit('complete', { stopReason: 'output_limit', retries: 7 })
  const record = await validSubmitted()
  expect(record.retries).toBe(7)
  expect(record.stopReason).toBe('output_limit')
})

test('POO-480 unit 8: retries aggregates on the NEW limitDowngrades definition — a rejected raise fallback is never counted', async () => {
  // The W21 shape: two thinking-only retries, the raised cap rejected once and
  // falling back ('raise_fallback' — the raised value never took effect). The
  // worker reports limitDowngrades = 0 (TRUE downgrades only, review P3-1), so
  // the SessionManager's sum is thinkingRetries(2) + limitDowngrades(0) = 2 —
  // NOT 3. The aggregate adds the reported counters verbatim; no re-exclusion
  // happens at the aggregation site.
  const tracker = startTurnTiming('sess-retries-raise-fallback', 1, { modelId: 'deepseek-chat' })!
  tracker.markAgentReady()
  tracker.markChatStarting()
  const auto = { continuations: 0, thinkingRetries: 2, emptyRetries: 0, toolBlocks: 0, limitDowngrades: 0, overflowResends: 0, compactions: 0, segments: 0 }
  const retries = auto.continuations + auto.thinkingRetries + auto.emptyRetries + auto.limitDowngrades + auto.overflowResends
  tracker.recordExit('complete', { stopReason: 'thinking_only', retries })
  const record = await validSubmitted()
  expect(retries).toBe(2)
  expect(record.retries).toBe(2)
  expect(record.stopReason).toBe('thinking_only')
})

test('POO-479 unit 4: retries stays 0 when no turn_outcome reported (wire default)', async () => {
  const tracker = startTurnTiming('sess-retries-zero', 1, { modelId: 'deepseek-chat' })!
  tracker.recordExit('aborted')
  const record = await validSubmitted()
  expect(record.retries).toBe(0)
})

test('POO-479 unit 4: retries beyond the contract bound clamps to 50 instead of dropping the record', async () => {
  const tracker = startTurnTiming('sess-retries-clamp', 1, { modelId: 'deepseek-chat' })!
  tracker.recordExit('complete', { retries: 99_999 })
  const record = await validSubmitted()
  expect(record.retries).toBe(50)
})
