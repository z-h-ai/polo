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

// POO-479 unit 4 review (P2-4) — the terminal table (plan §3 终态 → 主进程
// 处理) at the SessionManager level, driven through the REAL sendMessage with
// a fake agent whose chat() yields the worker's `turn_outcome` (polo_turn_end)
// ahead of `complete`. Every row pins:
//   - the onProcessingStopped ROUTE (complete = goal continuation fires, no
//     failure marked at stop; error = failure marked, goal aborted),
//   - the timing record's stopReason and the retries sum,
//   - the stop-note field (statusType) the renderer localizes from,
//   - the turn_outcome diag record.
// Ruling ⑥ (plan §7): the `error` row closes through the COMPLETE route —
// the baseline behaviour; stalled/no_response/compaction_failed keep the
// error route.

const AUTO = {
  continuations: 2,
  thinkingRetries: 1,
  emptyRetries: 1,
  toolBlocks: 0,
  limitDowngrades: 2,
  overflowResends: 1,
  compactions: 1,
  segments: 0,
}
const RETRIES_SUM = 2 + 1 + 1 + 2 + 1

type GoalCall = { method: string; outcome?: string }

describe('terminal table: turn_outcome → routing, timing, notes, diag (POO-479)', () => {
  let tmpRoot: string
  const tmpRoots: string[] = []
  let sm: SessionManager
  let submitted: Array<Array<Record<string, unknown>>>
  let writtenDiagRecords: DiagLogRecord[]
  let unsubscribeDiag: (() => void) | undefined
  let goalCalls: GoalCall[]

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-terminal-'))
    tmpRoots.push(tmpRoot)
    sm = new SessionManager()
    submitted = []
    writtenDiagRecords = []
    goalCalls = []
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
    // Spy on the goal controller's turn-end decisions (the private getter is
    // backed by _goalController — pre-seeding it skips construction). The
    // send-path members (bindTurn / observeTurnEvent / settle) are no-op
    // stubs: this file judges the TERMINAL routing, not goal binding.
    ;(sm as unknown as { _goalController?: unknown })._goalController = {
      bindTurn: async () => ({ bound: false, reason: 'no running goal' }),
      observeTurnEvent: async () => { },
      noteProducedAssistantMessage: () => false,
      admitSupplementFromQueue: () => false,
      settlePendingVerification: async () => ({}),
      onTurnComplete: async (_managed: unknown, _binding: unknown, context: { outcome?: string }) => {
        goalCalls.push({ method: 'onTurnComplete', outcome: context?.outcome })
      },
      onTurnAborted: async () => {
        goalCalls.push({ method: 'onTurnAborted' })
      },
    }
  })

  afterEach(async () => {
    unsubscribeDiag?.()
    unsubscribeDiag = undefined
    setAdminClientIdentity(null)
    resetTurnTimingForTests()
    resetTimingSinkForTests()
    disableDiagLog()
    await sessionPersistenceQueue.flushAll().catch(() => {})
  })

  afterAll(async () => {
    await sessionPersistenceQueue.flushAll().catch(() => {})
    for (const dir of tmpRoots.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  type FakeAgent = Record<string, unknown> & {
    chat: (message: string) => AsyncGenerator<unknown>
  }

  function makeFakeAgent(yields: Array<Record<string, unknown>>): FakeAgent {
    const agent = {
      allowRequestUserInput: false,
      allowRenderUi: false,
      allowGenerateApp: false,
      allowGoalUpdate: false,
      allowLocalFolderAsking: false,
      allowProjectContext: false,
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
      chat: async function* () {
        for (const event of yields) yield event
      },
    }
    ;(agent as Record<string, unknown>).disposeForRestart = async () => {}
    return agent as unknown as FakeAgent
  }

  function buildSession(id: string, opts: { goalBound?: boolean } = {}) {
    const workspace = {
      id: 'ws_terminal',
      name: 'Terminal Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    }
    const managed = createManagedSession(
      { id, name: 'terminal table test' },
      workspace as never,
      { messagesLoaded: true },
    )
    if (opts.goalBound) {
      ;(managed as unknown as { goalRuntime: { turn: unknown } }).goalRuntime = {
        turn: { goalId: 'goal-1', runGeneration: 1, generation: 1 },
      }
    }
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, managed)
    return managed
  }

  /** The yields for a turn that ends with the given worker outcome. */
  function yieldsFor(outcome: string, extra: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
    return [
      ...extra,
      {
        type: 'turn_outcome',
        outcome,
        auto: AUTO,
        reasons: outcome === 'error' ? [] : ['whatever'],
      },
      { type: 'complete' },
    ]
  }

  async function singleSubmittedRecord(): Promise<Record<string, unknown>> {
    await flushTimingQueue()
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toHaveLength(1)
    return submitted[0]![0]!
  }

  function diagOutcome(): Record<string, unknown> | undefined {
    return writtenDiagRecords.find(record => record.event === 'turn_outcome') as Record<string, unknown> | undefined
  }

  function noteOf(managed: unknown): { statusType?: string } | undefined {
    return (managed as { messages: Array<{ statusType?: string }> }).messages.find(m => m.statusType === 'no_response' || m.statusType === 'turn_incomplete' || m.statusType === 'turn_stalled' || m.statusType === 'compaction_failed')
  }

  // --- the COMPLETE route ---

  it('completed: complete route, end_turn timing, no note, diag outcome', async () => {
    const managed = buildSession('term-completed', { goalBound: true })
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent(yieldsFor('completed', [
      { type: 'text_complete', text: 'done', isIntermediate: false, turnId: 't1' },
    ]))

    await sm.sendMessage('term-completed', 'hello', undefined, undefined, { invocationSource: 'desktop' })
    const record = await singleSubmittedRecord()
    // Step 7/8 invoke the goal controller via setImmediate — flush the
    // macrotask queue so THIS turn's decision is on the record.
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(record.stopReason).toBe('end_turn')
    expect(record.retries).toBe(RETRIES_SUM)
    expect(noteOf(managed)).toBeUndefined()
    // Complete route: no failure marked AT STOP, goal continuation fired.
    expect((managed as unknown as { lastTurnFailure?: unknown }).lastTurnFailure).toBeUndefined()
    expect(goalCalls.map(call => call.method)).toEqual(['onTurnComplete'])
    expect(diagOutcome()).toMatchObject({ event: 'turn_outcome', outcome: 'completed' })
  }, 20_000)

  it('aborted (user stop): the interrupt route owns the exit', async () => {
    const managed = buildSession('term-aborted') as unknown as { agent?: unknown; stopRequested: boolean } & Record<string, unknown>
    const yields: Array<Record<string, unknown>> = [
      { type: 'text_delta', text: 'partial' },
      { type: 'turn_outcome', outcome: 'aborted', auto: AUTO, reasons: [] },
      { type: 'complete' },
    ]
    const agent = {
      ...(makeFakeAgent(yields) as Record<string, unknown>),
    }
    // Flip stopRequested right before the complete event yields (a user stop
    // that landed while the worker was finalizing its aborted turn).
    const originalChat = (agent as { chat: (message: string) => AsyncGenerator<unknown> }).chat
    ;(agent as { chat: (message: string) => AsyncGenerator<unknown> }).chat = async function* (message: string) {
      for (const event of yields) {
        if (event.type === 'complete') managed.stopRequested = true
        yield event
      }
      void originalChat
    }
    ;(managed as unknown as { agent?: unknown }).agent = agent

    await sm.sendMessage('term-aborted', 'hello', undefined, undefined, { invocationSource: 'desktop' })
    const record = await singleSubmittedRecord()
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(record.stopReason).toBe('aborted')
    expect(noteOf(managed)).toBeUndefined()
    expect(goalCalls).toEqual([])
  }, 20_000)

  it('error (ruling ⑥): the COMPLETE route — goal continuation fires, timing stopReason error, no note', async () => {
    const managed = buildSession('term-error', { goalBound: true })
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent(yieldsFor('error', [
      { type: 'error', message: 'provider 500' },
    ]))

    await sm.sendMessage('term-error', 'hello', undefined, undefined, { invocationSource: 'desktop' })
    const record = await singleSubmittedRecord()
    await new Promise(resolve => setTimeout(resolve, 20))

    // Ruling ⑥: complete route — the goal controller keeps driving (it will
    // self-heal through next-turn agent rebuild), the turn closes completed.
    expect(goalCalls.map(call => call.method)).toEqual(['onTurnComplete'])
    expect(record.stopReason).toBe('error')
    expect(record.retries).toBe(RETRIES_SUM)
    // The error EVENT already marked the failure (baseline behaviour — the
    // next prompt rebuilds the agent); the COMPLETE stop adds nothing.
    expect((managed as unknown as { lastTurnFailure?: { code?: string } }).lastTurnFailure).toBeDefined()
    expect(noteOf(managed)).toBeUndefined()
    expect(diagOutcome()).toMatchObject({ event: 'turn_outcome', outcome: 'error' })
  }, 20_000)

  it('incomplete: complete route with the turn_incomplete note and output_limit timing', async () => {
    const managed = buildSession('term-incomplete', { goalBound: true })
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent(yieldsFor('incomplete'))

    await sm.sendMessage('term-incomplete', 'hello', undefined, undefined, { invocationSource: 'desktop' })
    const record = await singleSubmittedRecord()
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(record.stopReason).toBe('output_limit')
    expect(noteOf(managed)).toMatchObject({ statusType: 'turn_incomplete' })
    expect(goalCalls.map(call => call.method)).toEqual(['onTurnComplete'])
    expect((managed as unknown as { lastTurnFailure?: unknown }).lastTurnFailure).toBeUndefined()
    expect(diagOutcome()).toMatchObject({ event: 'turn_outcome', outcome: 'incomplete' })
  }, 20_000)

  it('thinking_only: complete route with the turn_incomplete note and thinking_only timing', async () => {
    const managed = buildSession('term-thinking', { goalBound: true })
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent(yieldsFor('thinking_only'))

    await sm.sendMessage('term-thinking', 'hello', undefined, undefined, { invocationSource: 'desktop' })
    const record = await singleSubmittedRecord()
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(record.stopReason).toBe('thinking_only')
    expect(noteOf(managed)).toMatchObject({ statusType: 'turn_incomplete' })
    expect(goalCalls.map(call => call.method)).toEqual(['onTurnComplete'])
  }, 20_000)

  it('empty_response: complete route with the no_response note and empty_response timing', async () => {
    const managed = buildSession('term-empty', { goalBound: true })
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent(yieldsFor('empty_response'))

    await sm.sendMessage('term-empty', 'hello', undefined, undefined, { invocationSource: 'desktop' })
    const record = await singleSubmittedRecord()
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(record.stopReason).toBe('empty_response')
    expect(noteOf(managed)).toMatchObject({ statusType: 'no_response' })
    expect(goalCalls.map(call => call.method)).toEqual(['onTurnComplete'])
    expect(diagOutcome()).toMatchObject({ event: 'turn_outcome', outcome: 'empty_response' })
  }, 20_000)

  // --- the ERROR route ---

  it.each(['stalled', 'no_response', 'compaction_failed'] as const)('%s: the error route — failure marked at stop, goal aborted, no goal continuation', async (outcome) => {
    const managed = buildSession(`term-${outcome}`, { goalBound: true })
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent(yieldsFor(outcome))

    await sm.sendMessage(`term-${outcome}`, 'hello', undefined, undefined, { invocationSource: 'desktop' })
    const record = await singleSubmittedRecord()
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(record.stopReason).toBe(outcome)
    expect(record.retries).toBe(RETRIES_SUM)
    // Error route: the stop marked the failure (next prompt rebuilds the
    // agent) and the goal was aborted — NOT continued.
    expect((managed as unknown as { lastTurnFailure?: unknown }).lastTurnFailure).toBeDefined()
    expect(goalCalls.map(call => call.method)).toEqual(['onTurnAborted'])
    expect(diagOutcome()).toMatchObject({ event: 'turn_outcome', outcome })
    // The matching stop note is on the transcript with its machine statusType.
    const expectedStatusType = outcome === 'stalled' ? 'turn_stalled' : outcome === 'no_response' ? 'no_response' : 'compaction_failed'
    expect(noteOf(managed)).toMatchObject({ statusType: expectedStatusType })
  }, 20_000)

  it('the error terminal without an error event still closes through the COMPLETE route (ruling ⑥, adapter-degraded outcome)', async () => {
    // The adapter maps an unknown polo_turn_end.outcome to 'error' (its own
    // test pins that); here the SessionManager side proves the degraded
    // error terminal takes the COMPLETE route even when processEvent never
    // saw an error event — the stop itself marks nothing on this route.
    const managed = buildSession('term-unknown', { goalBound: true })
    ;(managed as unknown as { agent?: unknown }).agent = makeFakeAgent(yieldsFor('error'))

    await sm.sendMessage('term-unknown', 'hello', undefined, undefined, { invocationSource: 'desktop' })
    await flushTimingQueue()
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(goalCalls.map(call => call.method)).toEqual(['onTurnComplete'])
    expect((managed as unknown as { lastTurnFailure?: unknown }).lastTurnFailure).toBeUndefined()
  }, 20_000)

  it('login expiry: attemptAuthRetry resends through a rebuilt agent, the retry completes through the goal continuation (pipeline intact under ruling ⑥)', async () => {
    const managed = buildSession('term-auth-expiry', { goalBound: true })
    let chatCalls = 0
    const firstAgent = {
      ...makeFakeAgent([]),
      chat: async function* () {
        chatCalls += 1
        yield {
          type: 'typed_error',
          error: { code: 'expired_oauth_token', title: 'Auth expired', message: 'oauth token expired', details: [], actions: [], canRetry: true },
        }
        yield { type: 'turn_outcome', outcome: 'error', auto: AUTO, reasons: [] }
        yield { type: 'complete' }
      },
    } as unknown as Record<string, unknown>
    ;(managed as unknown as { agent?: unknown }).agent = firstAgent
    // attemptAuthRetry nulls the agent and resends — the rebuild factory must
    // produce the FRESH agent whose turn completes normally.
    ;(sm as unknown as { getOrCreateAgent: (m: { agent?: unknown }) => Promise<unknown> }).getOrCreateAgent = async (m) => {
      if (m.agent) return m.agent
      const fresh = makeFakeAgent(yieldsFor('completed', [
        { type: 'text_complete', text: 'recovered after refresh', isIntermediate: false, turnId: 't2' },
      ]))
      const originalChat = (fresh as { chat: (message: string) => AsyncGenerator<unknown> }).chat
      ;(fresh as { chat: (message: string) => AsyncGenerator<unknown> }).chat = async function* (message: string) {
        chatCalls += 1
        yield* originalChat(message)
      }
      m.agent = fresh
      return fresh
    }

    await sm.sendMessage('term-auth-expiry', 'hello', undefined, undefined, { invocationSource: 'desktop' })
    // The retry turn runs on a setImmediate off the auth-retry path.
    await new Promise(resolve => setTimeout(resolve, 100))
    await flushTimingQueue()
    await new Promise(resolve => setTimeout(resolve, 20))

    // The token refresh actually resent: the rebuilt agent served a second turn.
    expect(chatCalls).toBe(2)
    // The retry turn COMPLETED and its stop drove the goal continuation —
    // the goal keeps being driven after the auth recovery (ruling ⑥ keeps
    // the baseline pipeline; the error ROW itself routes complete, pinned in
    // the ruling-⑥ test above).
    expect(goalCalls.filter(call => call.method === 'onTurnComplete').length).toBeGreaterThanOrEqual(1)
    // No turnStop note anywhere on the auth-recovery flow — the error row
    // must not have grown one under ruling ⑥.
    expect(noteOf(managed)).toBeUndefined()
  }, 20_000)
})
