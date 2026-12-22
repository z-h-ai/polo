import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setAdminClientIdentity } from '@polo-ai/shared/admin'
import { disableDiagLog, enableDiagLog, onDiagEvent, type DiagLogRecord } from '@polo-ai/shared/diagnostics'
import { flushTimingQueue, initTimingSink, resetTimingSinkForTests } from '@polo-ai/shared/diagnostics/timing-sink'
import { resetTurnTimingForTests } from '@polo-ai/server-core/sessions/turn-timing'
import { AppSdkSessionManager, type SessionRuntimeBackend } from '../app-sdk-session'
import { AppSdkStorage } from '../app-sdk-storage'

// POO-437 review (medium-测试): the app-SDK session's timing wiring had no
// test. Every `prompt` emits exactly ONE `sessionKind: 'sdk'` record at its
// single `finally` exit; an SDK turn rides no assistant admission chain, so
// `billing` is `none` and `newSession` is false with a definitionally-0
// agent-ready phase (the worker spawns at session create, not per turn).

const tempDirs: string[] = []

let submitted: Array<Array<Record<string, unknown>>>
let writtenDiagRecords: DiagLogRecord[]
let unsubscribeDiag: (() => void) | undefined

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-sdk-timing-'))
  tempDirs.push(dir)
  submitted = []
  writtenDiagRecords = []
  setAdminClientIdentity({ version: '0.83.0', os: 'darwin', arch: 'arm64' })
  enableDiagLog({ filePath: join(dir, 'logs', 'diag.log') })
  unsubscribeDiag = onDiagEvent(record => writtenDiagRecords.push(record))
  initTimingSink({
    isReportingEnabled: () => true,
    resolveAdminUrl: () => 'https://admin.example.invalid',
    isPackagedBuild: () => true,
    now: () => Date.now(),
    async submitClientTimings(_adminUrl, records) {
      submitted.push([...records] as unknown as Array<Record<string, unknown>>)
      return { accepted: records.length, rejected: 0 }
    },
  })
})

afterEach(async () => {
  unsubscribeDiag?.()
  unsubscribeDiag = undefined
  setAdminClientIdentity(null)
  resetTurnTimingForTests()
  resetTimingSinkForTests()
  disableDiagLog()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeManager(runTurn: SessionRuntimeBackend['runTurn']) {
  const manager = new AppSdkSessionManager({
    backendFactory: async () => ({
      runTurn: (input, callbacks) => runTurn(input, callbacks),
      async abort() {},
      async dispose() {},
    }),
  })
  return { manager }
}

async function makeSession(manager: AppSdkSessionManager) {
  const dir = mkdtempSync(join(tmpdir(), 'polo-sdk-timing-session-'))
  tempDirs.push(dir)
  const storage = new AppSdkStorage({ root: join(dir, 'sdk-storage') })
  const owner = {
    docKey: 'doc-timing:0',
    runtime: {
      identityKey: 'k-timing',
      identity: {
        accountId: crypto.randomUUID(),
        productSpaceId: crypto.randomUUID(),
        artifactInstanceId: crypto.randomUUID(),
        versionId: crypto.randomUUID(),
        version: '1.0.0',
      },
      executionId: 'exec-timing',
      runtimeGeneration: 1,
      scopeGeneration: 1,
      workspaceId: 'ws-timing',
      runtimeKind: 'static' as const,
      controller: new AbortController(),
    },
    storage,
    storageRootDir: join(dir, 'sdk-storage'),
    current: async () => true,
    emitEvent: () => {},
    emitToolCall: () => {},
  }
  const created = await manager.create(owner as never, { projectDir: 'projects/timing' })
  return { owner, sessionId: created.sessionId }
}

async function singleSubmittedRecord(): Promise<Record<string, unknown>> {
  await flushTimingQueue()
  expect(submitted).toHaveLength(1)
  expect(submitted[0]).toHaveLength(1)
  expect(writtenDiagRecords.filter(record => record.event === 'turn_timing')).toHaveLength(1)
  return submitted[0]![0]!
}

describe('app-sdk-session turn timing wiring (POO-437)', () => {
  test('a completed SDK turn emits exactly one sdk record: billing none, newSession false, agent-ready 0', async () => {
    const { manager } = makeManager(async (input, callbacks) => {
      callbacks.onEvent({ type: 'text', text: `Reply to ${input.text}`, delta: true })
      return { text: `Reply to ${input.text}`, settlement: 'confirmed' }
    })
    const { owner, sessionId } = await makeSession(manager)

    const result = await manager.prompt(owner.docKey, sessionId, crypto.randomUUID(), { text: 'hello' }, owner.current)
    expect(result.status).toBe('completed')

    const record = await singleSubmittedRecord()
    expect(record.sessionKind).toBe('sdk')
    expect(record.billing).toBe('none')
    expect(record.newSession).toBe(false)
    expect(record.sendToAgentReadyMs).toBe(0)
    expect(record.stopReason).toBe('end_turn')
    // The first text event marked the phase.
    expect(record.chatStartingToFirstTextMs).not.toBeNull()
    expect(record.totalMs).toBeGreaterThanOrEqual(0)
    expect(record.platform).toBe('darwin-arm64')
  }, 20_000)

  test('a cancelled SDK turn is aborted, and a failed turn is error — one record each', async () => {
    // Cancelled: the runtime abort lands mid-turn, the backend observes the
    // signal, and prompt resolves cancelled.
    const cancelled = makeManager(async (input) => {
      await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true }))
      return { text: '', settlement: 'no_charge' as const }
    })
    const cancelledSession = await makeSession(cancelled.manager)
    const promptPromise = cancelled.manager.prompt(cancelledSession.owner.docKey, cancelledSession.sessionId, crypto.randomUUID(), { text: 'cancel me' }, cancelledSession.owner.current)
    await Bun.sleep(5)
    cancelledSession.owner.runtime.controller.abort()
    const cancelledResult = await promptPromise
    expect(cancelledResult.status).toBe('cancelled')
    expect((await singleSubmittedRecord()).stopReason).toBe('aborted')

    // Failed: the backend reports a failure outcome.
    submitted = []
    writtenDiagRecords = []
    const failing = makeManager(async () => ({ text: '', errorCode: 'host_failed' as const, errorMessage: 'backend exploded', settlement: 'no_charge' as const }))
    const failingSession = await makeSession(failing.manager)
    const failedResult = await failing.manager.prompt(failingSession.owner.docKey, failingSession.sessionId, crypto.randomUUID(), { text: 'explode' }, failingSession.owner.current)
    expect(failedResult.status).toBe('failed')
    expect((await singleSubmittedRecord()).stopReason).toBe('error')
  }, 20_000)
})
