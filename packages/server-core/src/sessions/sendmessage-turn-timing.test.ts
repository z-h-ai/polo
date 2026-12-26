// Hermetic config root FIRST: CONFIG_DIR is captured at module load, and the
// machine's real ~/.polo-ai (admin-managed default connection) must not leak
// into this fixture — see ./__tests__/hermetic-config-root.ts.
import './__tests__/hermetic-config-root.ts'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionManager, createManagedSession } from './SessionManager.ts'
import { setAdminClientIdentity } from '@polo-ai/shared/admin'
import { disableDiagLog, enableDiagLog, onDiagEvent, type DiagLogRecord } from '@polo-ai/shared/diagnostics'
import { flushTimingQueue, initTimingSink, resetTimingSinkForTests } from '@polo-ai/shared/diagnostics/timing-sink'
import { sessionPersistenceQueue } from '@polo-ai/shared/sessions/persistence-queue'
import { resetTurnTimingForTests } from './turn-timing'

// POO-437 review (medium-测试): the send path's timing WIRING had no behavior
// tests — all seven wiring mutants survived, including "delete all six
// recordExit calls". These tests drive the REAL sendMessage with a fake
// agent (the sendmessage-oauth-refresh harness) and pin, per exit:
//   - exactly ONE record per turn (complete / user stop / error / handoff),
//   - the stop reason each exit must carry (never a hard-written end_turn),
//   - the first-text / step / error-count / newSession facts,
//   - the desktop-only sampling gate (an internal turn records nothing).

describe('sendMessage turn timing wiring (POO-437)', () => {
  let tmpRoot: string
  const tmpRoots: string[] = []
  let sm: SessionManager
  let submitted: Array<Array<Record<string, unknown>>>
  let writtenDiagRecords: DiagLogRecord[]
  let unsubscribeDiag: (() => void) | undefined

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-turn-timing-'))
    tmpRoots.push(tmpRoot)
    sm = new SessionManager()
    submitted = []
    writtenDiagRecords = []
    setAdminClientIdentity({ version: '0.83.0', os: 'darwin', arch: 'arm64' })
    enableDiagLog({ filePath: join(tmpRoot, 'logs', 'diag.log') })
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
    // Drain the module-level persistence queue so this turn's in-flight
    // writes complete while their directory still exists. The directory is
    // NOT removed here: the send path has fire-and-forget lifecycle writes
    // (onProcessingStopped → updateSessionMetadata) whose last hops land
    // AFTER this test returned — deleting the dir under them fails the
    // write, and the resulting unhandled rejection poisons the NEXT test.
    await sessionPersistenceQueue.flushAll().catch(() => {})
  })

  afterAll(async () => {
    await sessionPersistenceQueue.flushAll().catch(() => {})
    for (const dir of tmpRoots.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function buildSession(id: string) {
    const workspace = {
      id: 'ws_test',
      name: 'Test Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    }
    const managed = createManagedSession(
      { id, name: 'turn-timing test' },
      workspace as never,
      { messagesLoaded: true },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, managed)
    return managed
  }

  type FakeAgent = {
    disposed: boolean
    chatCalls: number
    chat: (message: string) => AsyncGenerator<unknown>
  } & Record<string, unknown>

  function makeFakeAgent(opts: { yields?: Array<Record<string, unknown>>; throwInChat?: Error; beforeComplete?: () => void; delayAfterThinkingStartMs?: number } = {}): FakeAgent {
    const agent: FakeAgent = {
      allowRequestUserInput: false,
      allowRenderUi: false,
      allowGenerateApp: false,
      allowGoalUpdate: false,
      allowLocalFolderAsking: false,
      allowProjectContext: false,
      // POO-486 P1-4: the connector tools' PER-FAMILY per-turn flags (fail closed).
      allowFeishuConnectorTools: false,
      allowDingtalkConnectorTools: false,
      allowWecomConnectorTools: false,
      supportsBranching: true,
      setCurrentTurnInvocationSource(_source: unknown) {},
      getModel: () => 'fake-model',
      getSessionId: () => null,
      isProcessing: () => false,
      setAllSources: () => {},
      setSourceServers: async () => {},
      getSummarizeCallback: () => undefined,
      setSessionTurnGeneration: () => {},
      interruptForHandoff: () => {},
      forceAbort: () => {},
      respondToPermission: () => {},
      disposed: false,
      chatCalls: 0,
      chat: async function* () {
        agent.chatCalls += 1
        if (opts.throwInChat) throw opts.throwInChat
        for (const event of opts.yields ?? []) {
          if (event.type === 'complete' && opts.beforeComplete) opts.beforeComplete()
          yield event
          // A real gap between the thinking-segment start and the first
          // text delta, so the two performance stamps cannot round onto the
          // same millisecond (the strict-less assertion would be flaky).
          if (event.type === 'thinking_activity' && event.phase === 'start' && opts.delayAfterThinkingStartMs) {
            await new Promise(resolve => setTimeout(resolve, opts.delayAfterThinkingStartMs))
          }
        }
      },
    }
    ;(agent as Record<string, unknown>).disposeForRestart = async () => {
      agent.disposed = true
    }
    return agent
  }

  function installAgentFactory(managed: { agent?: unknown }) {
    const builds: FakeAgent[] = []
    ;(sm as unknown as { getOrCreateAgent: (m: { agent?: unknown }) => Promise<unknown> }).getOrCreateAgent = async (m) => {
      if (m.agent) return m.agent
      const fresh = makeFakeAgent()
      builds.push(fresh)
      m.agent = fresh
      return fresh
    }
    return builds
  }

  /** Flush the sink and return the ONE record the turn produced. */
  async function singleSubmittedRecord(): Promise<Record<string, unknown>> {
    await flushTimingQueue()
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toHaveLength(1)
    expect(writtenDiagRecords.filter(record => record.event === 'turn_timing')).toHaveLength(1)
    return submitted[0]![0]!
  }

  it('a desktop turn that completes emits exactly one record with pi-derived end_turn', async () => {
    const sessionId = 'timing-complete'
    const managed = buildSession(sessionId)
    const agent = makeFakeAgent({
      yields: [
        { type: 'text_delta', text: 'he' },
        { type: 'pi_turn_anchor', sdkMessageId: 'm1', sdkTurnAnchor: 'a1' },
        { type: 'text_delta', text: 'llo' },
        { type: 'text_complete', text: 'hello', isIntermediate: false, turnId: 't1' },
        { type: 'complete' },
      ],
    })
    ;(managed as unknown as { agent?: unknown }).agent = agent
    installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'hello', undefined, undefined, { invocationSource: 'desktop' })
    const record = await singleSubmittedRecord()

    expect(record.stopReason).toBe('end_turn')
    expect(record.sessionKind).toBe('desktop')
    expect(record.billing).toBe('none')
    expect(record.newSession).toBe(false)
    // The reused agent's ready phase is definitionally 0.
    expect(record.sendToAgentReadyMs).toBe(0)
    // The first text delta marked the phase (never null on a text turn).
    expect(record.chatStartingToFirstTextMs).not.toBeNull()
    expect(record.chatStartingToFirstActivityMs).not.toBeNull()
    // One pi_turn_anchor = one step.
    expect(record.steps).toBe(1)
    expect(record.totalMs).toBeGreaterThanOrEqual(0)
    expect(record.v).toBe(1)
    expect(record.platform).toBe('darwin-arm64')
    expect(agent.chatCalls).toBe(1)
  }, 20_000)

  it('a thinking segment starting before the first text separates first-activity from first-text (integration review item 1)', async () => {
    const sessionId = 'timing-thinking-first'
    const managed = buildSession(sessionId)
    const agent = makeFakeAgent({
      yields: [
        { type: 'thinking_activity', phase: 'start', turnId: 't1' },
        { type: 'thinking_activity', phase: 'end', turnId: 't1' },
        { type: 'text_delta', text: 'answer' },
        // A second stretch starting AFTER the first text: its mark must not
        // move the boundary (exactly-once per turn, like the other marks).
        { type: 'thinking_activity', phase: 'start', turnId: 't1' },
        { type: 'text_complete', text: 'answer', isIntermediate: false, turnId: 't1' },
        { type: 'complete' },
      ],
      delayAfterThinkingStartMs: 25,
    })
    ;(managed as unknown as { agent?: unknown }).agent = agent
    installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'hello', undefined, undefined, { invocationSource: 'desktop' })
    const record = await singleSubmittedRecord()

    expect(record.chatStartingToFirstActivityMs).not.toBeNull()
    expect(record.chatStartingToFirstTextMs).not.toBeNull()
    // The first thinking start is the earlier boundary; the second stretch's
    // start (after the text) must not have overwritten it.
    expect(record.chatStartingToFirstActivityMs as number).toBeLessThan(record.chatStartingToFirstTextMs as number)
  }, 20_000)

  it('a turn with no thinking keeps first-activity equal to first-text', async () => {
    const sessionId = 'timing-no-thinking'
    const managed = buildSession(sessionId)
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent({
      yields: [
        { type: 'text_delta', text: 'plain answer' },
        { type: 'text_complete', text: 'plain answer', isIntermediate: false, turnId: 't1' },
        { type: 'complete' },
      ],
    })
    installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'hello', undefined, undefined, { invocationSource: 'desktop' })
    const record = await singleSubmittedRecord()

    // With no earlier activity the tracker folds the first-activity mark into
    // the first text: one timestamp, two equal phases.
    expect(record.chatStartingToFirstActivityMs).not.toBeNull()
    expect(record.chatStartingToFirstTextMs).not.toBeNull()
    expect(record.chatStartingToFirstActivityMs).toBe(record.chatStartingToFirstTextMs)
  }, 20_000)

  it('a turn that ended on a tool boundary reports tool_use, not end_turn', async () => {
    const sessionId = 'timing-tool-use'
    const managed = buildSession(sessionId)
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent({
      yields: [
        { type: 'text_complete', text: 'running the tool', isIntermediate: true, turnId: 't1' },
        { type: 'complete' },
      ],
    })
    installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'hello', undefined, undefined, { invocationSource: 'desktop' })
    expect((await singleSubmittedRecord()).stopReason).toBe('tool_use')
  }, 20_000)

  it('a user stop is aborted — even though the backend still sends complete', async () => {
    const sessionId = 'timing-stop'
    const managed = buildSession(sessionId) as unknown as { agent?: FakeAgent; stopRequested: boolean } & Record<string, unknown>
    const agent = makeFakeAgent({
      yields: [{ type: 'text_delta', text: 'partial' }, { type: 'complete' }],
      beforeComplete: () => { managed.stopRequested = true },
    })
    ;(managed as unknown as { agent?: unknown }).agent = agent
    installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'hello', undefined, undefined, { invocationSource: 'desktop' })
    const record = await singleSubmittedRecord()
    expect(record.stopReason).toBe('aborted')
    // The stop moment must NOT be passed off as the first text.
    expect(record.chatStartingToFirstTextMs).not.toBeNull()
  }, 20_000)

  it('a chat error exit emits exactly one error record', async () => {
    const sessionId = 'timing-error'
    const managed = buildSession(sessionId)
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent({ throwInChat: new Error('kaboom') })
    installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'hello', undefined, undefined, { invocationSource: 'desktop' })
    const record = await singleSubmittedRecord()
    expect(record.stopReason).toBe('error')
    expect(record.httpErrors).toBe(0)
  }, 20_000)

  it('surfaced error events count as httpErrors', async () => {
    const sessionId = 'timing-http-error'
    const managed = buildSession(sessionId)
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent({
      yields: [
        { type: 'error', message: 'provider 500' },
        { type: 'complete' },
      ],
    })
    installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'hello', undefined, undefined, { invocationSource: 'desktop' })
    expect((await singleSubmittedRecord()).httpErrors).toBe(1)
  }, 20_000)

  it('a handoff (processing already stopped when complete arrives) is aborted', async () => {
    const sessionId = 'timing-handoff'
    const managed = buildSession(sessionId) as unknown as { agent?: FakeAgent; isProcessing: boolean } & Record<string, unknown>
    const agent = makeFakeAgent({
      yields: [{ type: 'text_delta', text: 'handing off' }, { type: 'complete' }],
      beforeComplete: () => { managed.isProcessing = false },
    })
    ;(managed as unknown as { agent?: unknown }).agent = agent
    installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'hello', undefined, undefined, { invocationSource: 'desktop' })
    expect((await singleSubmittedRecord()).stopReason).toBe('aborted')
  }, 20_000)

  it('a turn that completes and then errors emits only ONE record', async () => {
    const sessionId = 'timing-once'
    const managed = buildSession(sessionId)
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent({ yields: [{ type: 'complete' }] })
    installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'hello', undefined, undefined, { invocationSource: 'desktop' })
    await flushTimingQueue()
    expect(submitted.flat()).toHaveLength(1)
    expect(writtenDiagRecords.filter(record => record.event === 'turn_timing')).toHaveLength(1)
  }, 20_000)

  it('a fresh agent turn reports newSession=true with a measured ready phase', async () => {
    const sessionId = 'timing-new-session'
    const managed = buildSession(sessionId)
    const builds = installAgentFactory(managed)
    expect(managed.agent).toBeNull()

    await sm.sendMessage(sessionId, 'hello', undefined, undefined, { invocationSource: 'desktop' })
    const record = await singleSubmittedRecord()
    expect(builds).toHaveLength(1)
    expect(record.newSession).toBe(true)
    expect(record.sendToAgentReadyMs).not.toBeNull()
    expect(record.sendToAgentReadyMs as number).toBeGreaterThanOrEqual(0)
  }, 20_000)

  it('a non-desktop send (internal continuation) records NOTHING', async () => {
    const sessionId = 'timing-internal'
    const managed = buildSession(sessionId)
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent({ yields: [{ type: 'complete' }] })
    installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'hello')
    await flushTimingQueue()
    expect(submitted).toHaveLength(0)
    expect(writtenDiagRecords.filter(record => record.event === 'turn_timing')).toHaveLength(0)
  }, 20_000)

  it('an automation send records NOTHING', async () => {
    const sessionId = 'timing-automation'
    const managed = buildSession(sessionId)
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent({ yields: [{ type: 'complete' }] })
    installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'hello', undefined, undefined, { invocationSource: 'automation' })
    await flushTimingQueue()
    expect(submitted).toHaveLength(0)
    expect(writtenDiagRecords.filter(record => record.event === 'turn_timing')).toHaveLength(0)
  }, 20_000)

  it('without a declared client identity even a desktop send records NOTHING', async () => {
    setAdminClientIdentity(null)
    const sessionId = 'timing-no-identity'
    const managed = buildSession(sessionId)
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent({ yields: [{ type: 'complete' }] })
    installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'hello', undefined, undefined, { invocationSource: 'desktop' })
    await flushTimingQueue()
    expect(submitted).toHaveLength(0)
    expect(writtenDiagRecords.filter(record => record.event === 'turn_timing')).toHaveLength(0)
  }, 20_000)
})
