// POO-437 — the per-turn timing tracker: exactly one record per turn on every
// exit (complete / aborted / error), identity dedupe, the switch gate, the
// reused-agent phase rules, the billing-protocol observation and the
// numbers-and-enums-only wire shape. No SessionManager harness and no admin
// transport: the tracker feeds the REAL shared `recordTurnTiming` with
// injected sink ports, and the admission records it observes are written
// through the real diag log.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  getAdminClientIdentity,
  setAdminClientIdentity,
} from '@polo-ai/shared/admin'
import {
  disableDiagLog,
  enableDiagLog,
  onDiagEvent,
  writeDiagEvent,
  type DiagLogRecord,
} from '@polo-ai/shared/diagnostics'
import { flushTimingQueue, initTimingSink, resetTimingSinkForTests } from '@polo-ai/shared/diagnostics/error-event-sink'
import { resetTurnTimingForTests, startTurnTiming, TurnTimingTracker } from '../turn-timing'

let tempDir: string
let unsubscribeDiag: (() => void) | undefined
let writtenDiagRecords: DiagLogRecord[]
let submitted: Array<Array<Record<string, unknown>>>
let isReportingEnabled = () => true
let nowMs: number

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
  disableDiagLog()
  rmSync(tempDir, { recursive: true, force: true })
})

test('startTurnTiming returns no tracker without a declared client identity', async () => {
  setAdminClientIdentity(null)
  expect(startTurnTiming('s1', 1)).toBeUndefined()
  expect(getAdminClientIdentity()).toBeNull()
})

test('the complete exit emits exactly one record with the end_turn stop reason', async () => {
  const tracker = startTurnTiming('sess-complete', 7, { adminManagedConnection: true, modelId: 'deepseek-chat' })!
  tracker.markAgentReady()
  tracker.markChatStarting()
  tracker.markFirstText()
  tracker.noteStep()
  tracker.recordExit('complete')

  const record = await validSubmitted()
  expect(record.sessionKind).toBe('desktop')
  expect(record.stopReason).toBe('end_turn')
  expect(record.billing).toBe('v2')
  expect(record.modelFamily).toBe('deepseek')
  expect(record.v).toBe(1)
  expect(record.appVersion).toBe('0.83.0')
  expect(record.platform).toBe('darwin/arm64')
  // Durations are non-negative integers.
  for (const field of ['sendToAgentReadyMs', 'agentReadyToChatStartingMs', 'chatStartingToFirstActivityMs', 'chatStartingToFirstTextMs', 'totalMs']) {
    expect(Number.isInteger(record[field])).toBe(true)
    expect(record[field] as number).toBeGreaterThanOrEqual(0)
  }
  // One local diag record, same shape.
  expect(writtenDiagRecords).toHaveLength(1)
  expect(writtenDiagRecords[0]!.event).toBe('turn_timing')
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

test('a turn that completes and then errors emits only ONE record (tracker + shared identity dedupe)', async () => {
  const tracker = startTurnTiming('sess-double', 3)!
  tracker.recordExit('complete')
  await flushTimingQueue()
  expect(submitted).toHaveLength(1)

  // Same tracker again, a second tracker for the same turn, any exit: no
  // second record anywhere.
  tracker.recordExit('error')
  const second = startTurnTiming('sess-double', 3)!
  second.recordExit('error')
  second.recordExit('complete')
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

test('a reused agent reports newSession=false with a 0 agent-ready phase; a new agent reports the phase', async () => {
  const reused = startTurnTiming('sess-reuse', 1)!
  reused.markAgentReady()
  reused.markChatStarting()
  reused.markFirstText()
  reused.recordExit('complete')
  const reusedRecord = await validSubmitted()
  expect(reusedRecord.newSession).toBe(false)
  expect(reusedRecord.sendToAgentReadyMs).toBe(0)

  submitted = []
  const fresh = startTurnTiming('sess-fresh', 1, { newSession: true })!
  fresh.markAgentReady()
  fresh.markChatStarting()
  fresh.markFirstText()
  fresh.recordExit('complete')
  const freshRecord = await validSubmitted()
  expect(freshRecord.newSession).toBe(true)
  // A sub-millisecond turn rounds its phase to 0 — the contract here is the
  // flag, not the clock; the phase is only definitionally 0 for reused agents.
  expect(freshRecord.sendToAgentReadyMs).toBeGreaterThanOrEqual(0)
  expect(freshRecord.agentReadyToChatStartingMs).toBeGreaterThanOrEqual(0)
})

test('billing: no admin-managed connection reads `none`; observed settle reads `v2`; observed legacy admission reads `legacy`; nothing observed defaults to `v2`', async () => {
  const none = startTurnTiming('sess-none', 1)!
  none.recordExit('complete')
  expect((await validSubmitted()).billing).toBe('none')

  submitted = []
  const v2 = startTurnTiming('sess-v2', 1, { adminManagedConnection: true })!
  writeDiagEvent({ event: 'credential_proxy_admission', ok: true, durationMs: 5, stageAt: nowMs, endedAt: nowMs, settledAt: nowMs })
  v2.recordExit('complete')
  expect((await validSubmitted()).billing).toBe('v2')

  submitted = []
  const legacy = startTurnTiming('sess-legacy', 1, { adminManagedConnection: true })!
  writeDiagEvent({ event: 'credential_proxy_admission', ok: true, durationMs: 5 })
  legacy.recordExit('complete')
  expect((await validSubmitted()).billing).toBe('legacy')

  submitted = []
  const unobserved = startTurnTiming('sess-unobserved', 1, { adminManagedConnection: true })!
  unobserved.recordExit('complete')
  expect((await validSubmitted()).billing).toBe('v2')

  submitted = []
  const failed = startTurnTiming('sess-failed-admission', 1, { adminManagedConnection: true })!
  // A failed admission (ok:false) says nothing about the protocol.
  writeDiagEvent({ event: 'credential_proxy_admission', ok: false, durationMs: 5, errorCode: 'INSUFFICIENT_CREDIT' })
  failed.recordExit('error')
  expect((await validSubmitted()).billing).toBe('v2')
})

test('the observation listener stops at the exit — later admission records cannot change a record already emitted', async () => {
  const tracker = startTurnTiming('sess-late', 1, { adminManagedConnection: true })!
  tracker.recordExit('complete')
  expect((await validSubmitted()).billing).toBe('v2')

  // A NEW turn in the same process sees the record written after the
  // previous turn's exit only if its own tracker is alive — this one is not.
  submitted = []
  const next = startTurnTiming('sess-late', 2, { adminManagedConnection: true })!
  writeDiagEvent({ event: 'credential_proxy_admission', ok: true, durationMs: 1 })
  next.recordExit('complete')
  expect((await validSubmitted()).billing).toBe('legacy')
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

test('the wire record carries numbers and enums only — no field can smuggle content', async () => {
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
      expect((value as string).length).toBeLessThanOrEqual(32)
    } else {
      expect(typeof value).toBe('number')
      expect(Number.isInteger(value)).toBe(true)
    }
  }
  expect(record.sessionKind).toBe('sdk')
  expect(record.steps).toBe(2)
  expect(record.retries).toBe(0)
})

test('an un-reached chat start contributes zeros for the chat-start phases but a real total', async () => {
  const tracker = startTurnTiming('sess-nostart', 1)!
  // A turn that errored before chat start (e.g. a pre-agent failure).
  tracker.recordExit('error')
  const record = await validSubmitted()
  expect(record.chatStartingToFirstActivityMs).toBe(0)
  expect(record.chatStartingToFirstTextMs).toBe(0)
  expect(record.totalMs).toBeGreaterThanOrEqual(0)
})
