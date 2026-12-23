import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

const { SessionManager, createManagedSession } = await import('./SessionManager.ts')
const {
  SESSION_PERSISTENT_FIELDS,
  getSessionFilePath,
  writeSessionJsonl,
  readSessionHeader,
  loadSession,
  updateSessionMetadata,
  readSessionMetadataFromRecord,
  defaultWorkspaceSessionStorage,
} = await import('@polo-ai/shared/sessions')
type StoredSession = import('@polo-ai/shared/sessions').StoredSession
type AgentEvent = import('@polo-ai/shared/agent').AgentEvent
const { sessionPersistenceQueue } = await import('@polo-ai/shared/sessions/persistence-queue')
const { setupI18n } = await import('@polo-ai/shared/i18n')
setupI18n([])
// The merged platform fences the session-event boundary on the committed
// ProductSpace — establish the same runtime space context the desktop
// runtime always has (same fixture shape as no-motion-resend.test.ts).
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('../handlers/rpc/trusted-product-space-account')
import type { PlanRecord } from '@polo-ai/shared/protocol'
import { PLAN_DIRECTIVE_SENTENCES } from './plan-controller.ts'
import { LAST_SYSTEM_STOP_FOLLOWS_SENTENCE } from './last-stop-sanitize.ts'

const TEST_ACCOUNT_ID = 'account-plan-session'
const TEST_SPACE_ID = 'space-plan-session'
const WORKSPACE_ID = 'ws_plan_session'

// POO-481 U4 — the plan (task list) at the SessionManager level:
//  - persistence: the metadata whitelist keys (plan / planProjectionRevision)
//    round-trip through the JSONL header (restart read-back) and through the
//    header-only updateSessionMetadata write;
//  - cold start: a list found active becomes paused(app_quit), the header
//    advances its projection revision, and the app-quit backfill marks the
//    session with the plan_paused marker (interruptReason preserved);
//  - planResume: the full flow (refusals → active + counters zeroed + the
//    visible「继续」send carrying the resume_after_user_stop reminder);
//  - Stop: a standalone active list pauses user_stop, publishes a projection
//    and the marker becomes plan_paused with the remaining count; the next
//    plain message does NOT resume it (continuation=false, no re-injection);
//  - terminal-table linkage: plan_completed row with planSummary, the
//    plan_no_progress note, the four stop notes carrying planRemaining, and
//    the goal-round exemption;
//  - prompt.plan assembly: eligible turns ALWAYS carry planTurn, non-eligible
//    (internal / goal-bound) turns carry NO plan field at all (worker
//    zero-change contract); plan_update events merge onto the persisted copy
//    and facts / writtenPaths collect on plan turns only.

function makePlan(overrides: Partial<PlanRecord> = {}): PlanRecord {
  return {
    id: 'plan-s1-1',
    status: 'active',
    objective: 'Build the report app',
    items: [
      { id: 't1', content: 'Write the shell', status: 'completed', credited: true },
      { id: 't2', content: 'Write the pages', status: 'in_progress', credited: false },
      { id: 't3', content: 'Polish styles', status: 'pending', credited: false },
    ],
    noProgressRounds: 0,
    verificationFailures: 0,
    trace: [{ kind: 'nudge', done: 1 }],
    writtenPaths: [],
    facts: [],
    createdAt: 1000,
    updatedAt: 1000,
    revision: 3,
  }
}

const WORKER_AUTO = {
  continuations: 0,
  thinkingRetries: 0,
  emptyRetries: 0,
  toolBlocks: 0,
  limitDowngrades: 0,
  overflowResends: 0,
  compactions: 0,
  segments: 0,
  planNudges: 0,
}

describe('plan (task list) at the SessionManager level (POO-481 U4)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof import('./SessionManager').SessionManager>
  let events: Array<Record<string, unknown>>
  const seededSessionIds = new Set<string>()

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-plan-session-'))
    sm = new SessionManager()
    events = []
    setSyncTrustedProductSpaceAccountId(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpaceAccount(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpace(TEST_SPACE_ID)
    setTrustedProductSpaceAccountProvider(async () => TEST_ACCOUNT_ID)
    sm.setEventSink(((_channel: string, _target: unknown, event: Record<string, unknown>) => {
      events.push(event)
    }) as never)
    // The goal controller is STUBBED (same discipline as turn-terminal-table):
    // this file judges the plan wiring, not goal binding. The stub binds when
    // the seeded record carries goalRuntime.turn (the goal-round cases) and
    // binds nothing otherwise.
    ;(sm as unknown as { _goalController?: unknown })._goalController = {
      bindTurn: (managed: { goalRuntime?: { turn?: unknown } }) =>
        managed.goalRuntime?.turn
          ? { bound: true, binding: managed.goalRuntime.turn }
          : { bound: false, reason: 'no running goal' },
      observeTurnEvent: async () => { },
      noteProducedAssistantMessage: () => false,
      admitSupplementFromQueue: () => false,
      settlePendingVerification: async () => ({}),
      onTurnComplete: async () => { },
      onTurnAborted: async () => { },
    }
  })

  afterEach(async () => {
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    const queue = (sm as unknown as { sessionStorage: { persistenceQueue: { cancel: (id: string) => void } } }).sessionStorage.persistenceQueue
    for (const id of seededSessionIds) {
      try { queue.cancel(id) } catch { /* ignore */ }
    }
    seededSessionIds.clear()
    await sessionPersistenceQueue.flushAll().catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 20))
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function buildWorkspace() {
    return {
      id: WORKSPACE_ID,
      name: 'Plan Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    } as never
  }

  function planEvents(): Array<Record<string, unknown>> {
    return events.filter(event => event.type === 'plan_projection')
  }

  type ChatCall = { message: string; options: Record<string, unknown> | undefined }

  function makeFakeAgent(
    yields: Array<Record<string, unknown>>,
    chatCalls?: ChatCall[],
    hook?: (managed: Record<string, unknown>) => void,
  ): Record<string, unknown> {
    const agent = {
      allowRequestUserInput: false,
      allowRenderUi: false,
      allowGenerateApp: false,
      allowGoalUpdate: false,
      allowLocalFolderAsking: false,
      allowProjectContext: false,
      allowFileEditAt: false,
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
      chat: async function* (message: string, _attachments: unknown, options: Record<string, unknown>) {
        chatCalls?.push({ message, options })
        hook?.(managedRef)
        for (const event of yields) yield event
      },
    }
    ;(agent as Record<string, unknown>).disposeForRestart = async () => {}
    return agent
  }

  /** The managed record of the CURRENTLY seeded session (resolved lazily). */
  let managedRef: Record<string, unknown>

  function buildSession(sessionId: string, opts: { plan?: PlanRecord; goalBound?: boolean } = {}) {
    const managed = createManagedSession(
      { id: sessionId, name: 'plan session test' },
      buildWorkspace(),
      {
        messagesLoaded: true,
        productSpaceId: TEST_SPACE_ID,
        accountId: TEST_ACCOUNT_ID,
        ...(opts.plan ? { plan: opts.plan } : {}),
      } as never,
    )
    if (opts.goalBound) {
      ;(managed as unknown as { goalRuntime: { turn: unknown } }).goalRuntime = {
        turn: { goalId: 'goal-1', runGeneration: 1, generation: 1 },
      }
    }
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    managedRef = managed as unknown as Record<string, unknown>
    seededSessionIds.add(sessionId)
    return managed
  }

  function notesOf(managed: unknown): Array<Record<string, unknown>> {
    return ((managed as { messages: Array<Record<string, unknown>> }).messages || []).filter(
      m => typeof m.statusType === 'string'
        && (m.statusType.startsWith('plan_')
          || m.statusType === 'turn_incomplete'
          || m.statusType === 'turn_stalled'
          || m.statusType === 'no_response'
          || m.statusType === 'compaction_failed'),
    )
  }

  async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('waitFor timed out')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  // ------------------------------------------------------------------
  // Persistence: metadata whitelist + restart read-back
  // ------------------------------------------------------------------

  it('the persistence whitelist carries plan and planProjectionRevision', () => {
    const fields = SESSION_PERSISTENT_FIELDS as readonly string[]
    expect(fields).toContain('plan')
    expect(fields).toContain('planProjectionRevision')
  })

  it('a seeded record round-trips its plan through the JSONL header (restart read-back)', async () => {
    const plan = makePlan()
    const sessionId = 'plan-persist-1'
    const filePath = getSessionFilePath(tmpRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      name: 'plan persistence',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      plan,
      planProjectionRevision: 4,
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as StoredSession
    writeSessionJsonl(filePath, stored)

    // The header on disk carries the fields…
    const header = readSessionHeader(filePath) as unknown as Record<string, unknown>
    expect(header.plan).toMatchObject({ id: plan.id, status: 'active' })
    expect(header.planProjectionRevision).toBe(4)
    // …a full load reads them back…
    const loaded = loadSession(tmpRoot, sessionId) as unknown as Record<string, unknown>
    expect((loaded.plan as PlanRecord).id).toBe(plan.id)
    expect(loaded.planProjectionRevision).toBe(4)
    // …and the cold metadata path (hydrateSessionFromDiskMetadata's input)
    // carries them so a restart hydrates the persisted copy.
    const meta = readSessionMetadataFromRecord(filePath, tmpRoot, defaultWorkspaceSessionStorage) as unknown as Record<string, unknown>
    expect((meta.plan as PlanRecord).id).toBe(plan.id)
    expect(meta.planProjectionRevision).toBe(4)
  })

  it('updateSessionMetadata writes the plan header-only (the cold-start write path)', async () => {
    const sessionId = 'plan-persist-2'
    const filePath = getSessionFilePath(tmpRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    writeSessionJsonl(filePath, {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [{ id: 'u1', type: 'user', content: 'hi', timestamp: 1 }],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as StoredSession)

    await updateSessionMetadata(tmpRoot, sessionId, { plan: makePlan(), planProjectionRevision: 2 })
    const header = readSessionHeader(filePath) as unknown as Record<string, unknown>
    expect((header.plan as PlanRecord).id).toBe('plan-s1-1')
    expect(header.planProjectionRevision).toBe(2)
    // The message body is untouched (header-only write).
    const loaded = loadSession(tmpRoot, sessionId) as { messages: Array<{ id: string }> }
    expect(loaded.messages).toHaveLength(1)
  })

  // ------------------------------------------------------------------
  // Cold start: active → paused(app_quit) + plan_paused app-quit marker
  // ------------------------------------------------------------------

  it('cold start pauses an active list as paused(app_quit), advances the revision, and the app-quit backfill marks plan_paused', async () => {
    const sessionId = 'plan-cold-1'
    const filePath = getSessionFilePath(tmpRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    writeSessionJsonl(filePath, {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      productSpaceId: TEST_SPACE_ID,
      accountId: TEST_ACCOUNT_ID,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      plan: makePlan(),
      planProjectionRevision: 3,
      messages: [{ id: 'u1', type: 'user', content: 'build it', timestamp: 1 }],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as StoredSession)

    const meta = readSessionMetadataFromRecord(filePath, tmpRoot, defaultWorkspaceSessionStorage) as never
    const managed = (sm as unknown as {
      hydrateSessionFromDiskMetadata: (meta: never, workspace: never, wsDefault?: string) => unknown
    }).hydrateSessionFromDiskMetadata(meta, buildWorkspace())
    seededSessionIds.add(sessionId)

    // The recovery is fire-and-forget — wait for the header write to land.
    await waitFor(() => {
      const header = readSessionHeader(filePath) as unknown as Record<string, unknown>
      return (header.plan as PlanRecord | undefined)?.status === 'paused'
    })

    const coldPlan = (managed as { plan?: PlanRecord }).plan
    expect(coldPlan?.status).toBe('paused')
    expect(coldPlan?.pauseReason).toBe('app_quit')
    expect(coldPlan?.revision).toBe(makePlan().revision + 1)
    // The projection revision ADVANCED past the persisted 3 and was written.
    expect((managed as { planProjectionRevision?: number }).planProjectionRevision).toBe(4)
    const header = readSessionHeader(filePath) as unknown as Record<string, unknown>
    expect(header.planProjectionRevision).toBe(4)
    // A projection event went out (revision 4 > the pre-crash 3).
    const projection = planEvents().at(-1) as { projection?: { revision: number; plan?: PlanRecord } }
    expect(projection?.projection?.revision).toBe(4)
    expect(projection?.projection?.plan?.status).toBe('paused')

    // The app-quit backfill marks this session with the plan_paused marker
    // (remaining steps + the preserved app-quit reason).
    const marked = await sm.markSessionsInterruptedByAppQuit([
      { sessionId, workspaceId: WORKSPACE_ID, at: 1700000010000 },
    ])
    expect(marked).toHaveLength(1)
    const messages = (managed as { messages: Array<Record<string, unknown>> }).messages
    const marker = messages.at(-1) as Record<string, unknown>
    expect(marker.statusType).toBe('plan_paused')
    expect(marker.interruptReason).toBe('app-quit')
    expect(marker.planRemaining).toBe(2)
    // Idempotent: a second run recognizes the plan_paused marker too.
    const second = await sm.markSessionsInterruptedByAppQuit([
      { sessionId, workspaceId: WORKSPACE_ID, at: 1700000010000 },
    ])
    expect(second).toHaveLength(0)
  })

  it('a session WITHOUT a plan keeps the plain response_interrupted app-quit marker', async () => {
    const sessionId = 'plan-cold-plain'
    const filePath = getSessionFilePath(tmpRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    writeSessionJsonl(filePath, {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      productSpaceId: TEST_SPACE_ID,
      accountId: TEST_ACCOUNT_ID,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [{ id: 'u1', type: 'user', content: 'hi', timestamp: 1 }],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as StoredSession)
    const meta = readSessionMetadataFromRecord(filePath, tmpRoot, defaultWorkspaceSessionStorage) as never
    const managed = (sm as unknown as {
      hydrateSessionFromDiskMetadata: (meta: never, workspace: never, wsDefault?: string) => unknown
    }).hydrateSessionFromDiskMetadata(meta, buildWorkspace())
    seededSessionIds.add(sessionId)
    await new Promise(resolve => setTimeout(resolve, 50))

    await sm.markSessionsInterruptedByAppQuit([{ sessionId, workspaceId: WORKSPACE_ID, at: 1700000010000 }])
    const marker = (managed as { messages: Array<Record<string, unknown>> }).messages.at(-1) as Record<string, unknown>
    expect(marker.statusType).toBe('response_interrupted')
    expect(marker.interruptReason).toBe('app-quit')
  })

  // ------------------------------------------------------------------
  // planResume: the full flow
  // ------------------------------------------------------------------

  it('planResume refuses processing sessions, missing and terminal plans', async () => {
    const managed = buildSession('plan-resume-refused', { plan: { ...makePlan(), status: 'completed' } })
    expect(await sm.planResume('plan-resume-refused')).toMatchObject({ ok: false })
    ;(managed as unknown as { plan?: PlanRecord }).plan = undefined
    expect(await sm.planResume('plan-resume-refused')).toMatchObject({ ok: false })
    ;(managed as unknown as { plan?: PlanRecord }).plan = makePlan()
    ;(managed as unknown as { isProcessing: boolean }).isProcessing = true
    expect(await sm.planResume('plan-resume-refused')).toMatchObject({ ok: false, error: 'session is processing' })
    expect(await sm.planResume('missing-session')).toMatchObject({ ok: false })
  })

  it('planResume activates the list, zeroes counters, publishes a projection and sends the「继续」message with the resume reminder', async () => {
    const chatCalls: ChatCall[] = []
    const paused: PlanRecord = {
      ...makePlan(),
      status: 'paused',
      pauseReason: 'user_stop',
      noProgressRounds: 2,
      verificationFailures: 1,
    }
    const managed = buildSession('plan-resume-1', { plan: paused })
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'text_complete', text: 'Continuing from where we left off.', isIntermediate: false, turnId: 't1' },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ], chatCalls)

    const outcome = await sm.planResume('plan-resume-1')
    expect(outcome).toEqual({ ok: true })

    // The authoritative state was written BEFORE the send.
    expect((managed as { plan?: PlanRecord }).plan?.status).toBe('active')
    expect((managed as { plan?: PlanRecord }).plan?.pauseReason).toBeUndefined()
    expect((managed as { plan?: PlanRecord }).plan?.noProgressRounds).toBe(0)
    expect((managed as { plan?: PlanRecord }).plan?.verificationFailures).toBe(0)
    expect(planEvents().length).toBeGreaterThanOrEqual(1)

    // The visible「继续」send went through the production path: a user
    // bubble exists and the turn carried the resume directive reminder.
    // (The bubble text is i18n-driven: the chat.plan.resumeMessage key lands
    // with the U8 locale batch — until then i18next echoes the key.)
    const messages = (managed as { messages: Array<{ role: string; content: string }> }).messages
    expect(messages.some(m => m.role === 'user' && (m.content === 'Continue' || m.content === 'chat.plan.resumeMessage'))).toBe(true)
    expect(chatCalls).toHaveLength(1)
    const prompt = chatCalls[0]!
    expect(prompt.options?.planTurn).toMatchObject({ continuation: true })
    expect((prompt.options?.planTurn as { record: PlanRecord }).record.status).toBe('active')
    expect(prompt.message).toContain(PLAN_DIRECTIVE_SENTENCES.resume_after_user_stop)
    expect(prompt.message).toContain('Current task list (1 of 3 done):')
    expect(prompt.message).toContain(LAST_SYSTEM_STOP_FOLLOWS_SENTENCE)

    // A projection rode the resume (active again).
    const lastProjection = planEvents().at(-1) as { projection?: { plan?: PlanRecord } }
    expect(lastProjection?.projection?.plan?.status).toBe('active')
  })

  // ------------------------------------------------------------------
  // Stop: paused(user_stop) + projection + plan_paused marker + no auto-resume
  // ------------------------------------------------------------------

  it('Stop on a standalone active list pauses it, emits the plan_paused marker, and the next plain message does NOT resume', async () => {
    const chatCalls: ChatCall[] = []
    const managed = buildSession('plan-stop-1', { plan: makePlan() })
    let aborted = false
    ;(managed as unknown as { agent: unknown }).agent = {
      ...(makeFakeAgent([], chatCalls) as Record<string, unknown>),
      chat: async function* (message: string, _attachments: unknown, options: Record<string, unknown>) {
        chatCalls.push({ message, options })
        yield { type: 'text_delta', text: 'working…' }
        // Park until the Stop request lands (bounded), then drain the abort.
        const deadline = Date.now() + 4000
        const state = managed as unknown as { stopRequested: boolean }
        while (!state.stopRequested && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        aborted = true
        yield { type: 'turn_outcome', outcome: 'aborted', auto: WORKER_AUTO, reasons: [] }
        yield { type: 'complete' }
      },
    }

    const sendPromise = sm.sendMessage('plan-stop-1', 'hello', undefined, undefined, { invocationSource: 'desktop' })
    await waitFor(() => (managed as unknown as { isProcessing: boolean }).isProcessing)
    await sm.cancelProcessing('plan-stop-1', false)
    await sendPromise
    expect(aborted).toBe(true)

    // The list paused user_stop with its own revision bump and a projection.
    const plan = (managed as { plan?: PlanRecord }).plan
    expect(plan?.status).toBe('paused')
    expect(plan?.pauseReason).toBe('user_stop')
    expect(plan?.revision).toBe(makePlan().revision + 1)
    const projection = planEvents().at(-1) as { projection?: { plan?: PlanRecord } }
    expect(projection?.projection?.plan?.pauseReason).toBe('user_stop')

    // The marker is plan_paused with the remaining count (not the plain
    // response_interrupted one).
    const marker = notesOf(managed).find(note => note.statusType === 'plan_paused')
    expect(marker).toBeDefined()
    expect(marker?.planRemaining).toBe(2)

    // The NEXT plain message does NOT resume: continuation=false, no
    // re-injection reminder, the record still paused.
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'text_complete', text: 'noted', isIntermediate: false, turnId: 't2' },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ], chatCalls)
    await sm.sendMessage('plan-stop-1', 'another thought', undefined, undefined, { invocationSource: 'desktop' })
    const second = chatCalls.at(-1)!
    expect(second.options?.planTurn).toMatchObject({ continuation: false })
    expect((second.options?.planTurn as { record?: PlanRecord }).record?.status).toBe('paused')
    expect(second.message).not.toContain('Current task list')
    expect((managed as { plan?: PlanRecord }).plan?.status).toBe('paused')
  })

  // ------------------------------------------------------------------
  // prompt.plan assembly + plan_update merge + fact collection
  // ------------------------------------------------------------------

  it('an eligible desktop turn carries planTurn and the re-injection reminder; plan_update merges and facts collect', async () => {
    const chatCalls: ChatCall[] = []
    const managed = buildSession('plan-turn-1', { plan: makePlan() })
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'tool_start', toolName: 'Write', toolUseId: 'w1', input: { file_path: '/ws/src/pages.ts', content: 'x' } },
      { type: 'tool_result', toolUseId: 'w1', toolName: 'Write', result: 'ok', isError: false },
      { type: 'plan_update', snapshot: { ...makePlan(), revision: 4, items: makePlan().items.map(i => ({ ...i, status: (i.id === 't3' ? 'completed' : i.status) as never })) } },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ], chatCalls)

    await sm.sendMessage('plan-turn-1', 'go on', undefined, undefined, { invocationSource: 'desktop' })

    // The prompt carried the plan field (record facts-stripped) and the
    // re-injection reminder with the plain continue directive.
    const call = chatCalls[0]!
    const planTurn = call.options?.planTurn as { record: PlanRecord; continuation: boolean }
    expect(planTurn.continuation).toBe(true)
    expect(planTurn.record.id).toBe('plan-s1-1')
    expect(planTurn.record.facts).toEqual([])
    expect(call.message).toContain('Current task list (1 of 3 done):')
    expect(call.message).toContain(`Continue from the remaining steps if the message above relates to this task; do not redo completed steps. ${LAST_SYSTEM_STOP_FOLLOWS_SENTENCE}`)

    // The worker snapshot merged onto the persisted copy; a projection rode out.
    expect((managed as { plan?: PlanRecord }).plan?.revision).toBe(4)
    expect((managed as { plan?: PlanRecord }).plan?.items.find(i => i.id === 't3')?.status).toBe('completed')
    expect(planEvents().length).toBeGreaterThanOrEqual(1)

    // Facts collected on the plan turn: the Write start/result pair landed on
    // one fact row; the written path rode writtenPaths.
    const plan = (managed as { plan?: PlanRecord }).plan!
    expect(plan.facts.some(fact => fact.toolName === 'Write' && fact.resultSummary !== undefined)).toBe(true)
    expect(plan.writtenPaths).toContain('/ws/src/pages.ts')
  })

  it('a NON-eligible (internal) turn carries NO plan field, no reminder, and collects no facts', async () => {
    const chatCalls: ChatCall[] = []
    const seeded: PlanRecord = { ...makePlan(), facts: [{ seq: 1, toolName: 'Bash', inputSummary: 'run command: ls' }] }
    const managed = buildSession('plan-turn-internal', { plan: seeded })
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'tool_start', toolName: 'Write', toolUseId: 'w1', input: { file_path: '/ws/nope.ts', content: 'x' } },
      { type: 'plan_update', snapshot: { ...makePlan(), revision: 9 } },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ], chatCalls)

    await sm.sendMessage('plan-turn-internal', 'internal ping')

    const call = chatCalls[0]!
    expect(call.options?.planTurn).toBeUndefined()
    expect(call.message).not.toContain('Current task list')
    // The snapshot merge still records (the copy stays in sync)…
    expect((managed as { plan?: PlanRecord }).plan?.revision).toBe(9)
    // …but no facts were collected on a non-plan turn.
    expect((managed as { plan?: PlanRecord }).plan?.facts).toHaveLength(1)
    expect((managed as { plan?: PlanRecord }).plan?.writtenPaths).toHaveLength(0)
  })

  it('a GOAL-bound turn carries NO plan field and no re-injection (goal rounds ride the continuation prompt)', async () => {
    const chatCalls: ChatCall[] = []
    const managed = buildSession('plan-turn-goal', { plan: makePlan(), goalBound: true })
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'text_complete', text: 'goal round', isIntermediate: false, turnId: 't1' },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ], chatCalls)

    await sm.sendMessage('plan-turn-goal', 'goal ping', undefined, undefined, { invocationSource: 'desktop' })

    const call = chatCalls[0]!
    expect(call.options?.planTurn).toBeUndefined()
    expect(call.message).not.toContain('Current task list')
  })

  // ------------------------------------------------------------------
  // Terminal-table linkage
  // ------------------------------------------------------------------

  it('an all-completed snapshot this turn pushes the plan_completed info row with planSummary', async () => {
    const managed = buildSession('plan-terminal-done', { plan: makePlan() })
    const doneSnapshot = {
      ...makePlan(),
      revision: 6,
      status: 'completed' as const,
      items: makePlan().items.map(i => ({ ...i, status: 'completed' as const, credited: true })),
      trace: [{ kind: 'nudge' as const, done: 1 }, { kind: 'continue' as const, done: 2 }, { kind: 'compact' as const, phase: 'mid' as const, done: 3 }],
    }
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'plan_update', snapshot: doneSnapshot },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ])

    await sm.sendMessage('plan-terminal-done', 'finish it', undefined, undefined, { invocationSource: 'desktop' })

    const notes = notesOf(managed)
    const doneRow = notes.find(note => note.statusType === 'plan_completed')
    expect(doneRow).toBeDefined()
    const summary = doneRow?.planSummary as { total: number; items: Array<{ status: string }>; trace: unknown[] }
    expect(summary.total).toBe(3)
    expect(summary.items.every(item => item.status === 'completed')).toBe(true)
    expect(summary.trace).toHaveLength(3)
  })

  it('a no-progress stop this turn pushes the plan_no_progress note with the remaining count', async () => {
    const managed = buildSession('plan-terminal-stall', { plan: makePlan() })
    const stoppedSnapshot = { ...makePlan(), revision: 6, status: 'stopped' as const, stopReason: 'no_progress' as const, noProgressRounds: 2 }
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'plan_update', snapshot: stoppedSnapshot },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: ['plan_no_progress'] },
      { type: 'complete' },
    ])

    await sm.sendMessage('plan-terminal-stall', 'go', undefined, undefined, { invocationSource: 'desktop' })

    const note = notesOf(managed).find(row => row.statusType === 'plan_no_progress')
    expect(note).toBeDefined()
    expect(note?.planRemaining).toBe(2)
  })

  it('the four stop-explaining notes carry planRemaining on a standalone turn with uncompleted steps', async () => {
    // incomplete row (the complete route)
    const managedA = buildSession('plan-note-incomplete', { plan: makePlan() })
    ;(managedA as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'text_complete', text: 'partial', isIntermediate: false, turnId: 't1' },
      { type: 'turn_outcome', outcome: 'incomplete', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ])
    await sm.sendMessage('plan-note-incomplete', 'go', undefined, undefined, { invocationSource: 'desktop' })
    const noteA = notesOf(managedA).find(row => row.statusType === 'turn_incomplete')
    expect(noteA).toBeDefined()
    expect(noteA?.planRemaining).toBe(2)

    // stalled row (the error route)
    const managedB = buildSession('plan-note-stalled', { plan: makePlan() })
    ;(managedB as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'turn_outcome', outcome: 'stalled', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ])
    await sm.sendMessage('plan-note-stalled', 'go', undefined, undefined, { invocationSource: 'desktop' })
    const noteB = notesOf(managedB).find(row => row.statusType === 'turn_stalled')
    expect(noteB).toBeDefined()
    expect(noteB?.planRemaining).toBe(2)

    // A session WITHOUT a plan keeps the notes field-free.
    const managedC = buildSession('plan-note-nolist')
    ;(managedC as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'text_complete', text: 'partial', isIntermediate: false, turnId: 't1' },
      { type: 'turn_outcome', outcome: 'incomplete', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ])
    await sm.sendMessage('plan-note-nolist', 'go', undefined, undefined, { invocationSource: 'desktop' })
    const noteC = ((managedC as unknown as { messages: Array<Record<string, unknown>> }).messages || [])
      .find(row => row.statusType === 'turn_incomplete')
    expect(noteC).toBeDefined()
    expect(noteC?.planRemaining).toBeUndefined()
  })

  it('a GOAL round suppresses the plan notes and the planRemaining small print', async () => {
    const managed = buildSession('plan-note-goal', { plan: makePlan(), goalBound: true })
    const stoppedSnapshot = { ...makePlan(), revision: 6, status: 'stopped' as const, stopReason: 'no_progress' as const }
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'plan_update', snapshot: stoppedSnapshot },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: ['plan_no_progress'] },
      { type: 'complete' },
    ])
    await sm.sendMessage('plan-note-goal', 'go', undefined, undefined, { invocationSource: 'desktop' })
    // Ruling ⑧ (extended): a goal round renders neither the plan_no_progress
    // note nor the small print on the stop notes.
    expect(notesOf(managed).find(row => row.statusType === 'plan_no_progress')).toBeUndefined()
  })

  it('a plan replaced mid-turn (supersededId) swaps the persisted record wholesale', async () => {
    const managed = buildSession('plan-supersede', { plan: makePlan() })
    const newPlan: PlanRecord = { ...makePlan(), id: 'plan-s1-2', objective: 'New task', items: [{ id: 't1', content: 'Fresh step', status: 'pending', credited: false }], revision: 1, writtenPaths: [], facts: [] }
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'plan_update', supersededId: 'plan-s1-1', snapshot: newPlan },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ])
    await sm.sendMessage('plan-supersede', 'new task', undefined, undefined, { invocationSource: 'desktop' })
    const plan = (managed as { plan?: PlanRecord }).plan!
    expect(plan.id).toBe('plan-s1-2')
    // A different id replaces the whole record — the old list's main-owned
    // data never leaks into the new one.
    expect(plan.writtenPaths).toEqual([])
    expect(plan.facts).toEqual([])
  })

  it('planProjection returns the authoritative projection (or undefined before anything existed)', () => {
    buildSession('plan-proj-1', { plan: makePlan() })
    const projection = sm.planProjection('plan-proj-1')
    expect(projection).toMatchObject({ revision: 0, sessionId: 'plan-proj-1' })
    expect((projection!.plan as PlanRecord).id).toBe('plan-s1-1')
    expect(sm.planProjection('missing-session')).toBeUndefined()
  })
})
