// Hermetic config root FIRST: CONFIG_DIR is captured at module load, and the
// machine's real ~/.polo-ai (admin-managed default connection) must not leak
// into this fixture — see ./__tests__/hermetic-config-root.ts.
import './__tests__/hermetic-config-root.ts'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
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
import { PLAN_DIRECTIVE_SENTENCES, PLAN_MAX_FACTS } from './plan-controller.ts'
import { LAST_SYSTEM_STOP_FOLLOWS_SENTENCE } from './last-stop-sanitize.ts'
import { disableDiagLog, enableDiagLog, onDiagEvent, type DiagLogRecord } from '@polo-ai/shared/diagnostics'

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
  type VerifyResponse = { requestId: string; ok: boolean; verdict?: unknown; error?: string }
  type QueryCall = { request: Record<string, unknown>; options: Record<string, unknown> }

  function makeFakeAgent(
    yields: Array<Record<string, unknown>>,
    chatCalls?: ChatCall[],
    hook?: (managed: Record<string, unknown>) => void,
    // POO-481 U5: the pi-native surfaces the verification path touches —
    // the isolated query and the worker-protocol answer. Tests script the
    // query and capture the responses.
    verify?: {
      queryLlm: (request: Record<string, unknown>, options: Record<string, unknown>) => Promise<{ text: string; warning?: string }>
      responses: VerifyResponse[]
      queryCalls?: QueryCall[]
    },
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
      ...(verify
        ? {
            queryLlm: async (request: Record<string, unknown>, options: Record<string, unknown>) => {
              verify.queryCalls?.push({ request, options })
              return verify.queryLlm(request, options)
            },
            respondPlanVerify: (response: VerifyResponse) => {
              verify.responses.push(response)
            },
          }
        : {}),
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
      // readSessionHeader returns NULL inside the persistence queue's
      // unlink→rename window (the open fails) — the predicate must read
      // null as "not yet written", never TypeError on `header.plan`.
      const header = readSessionHeader(filePath) as unknown as Record<string, unknown> | null
      return (header?.plan as PlanRecord | undefined)?.status === 'paused'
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
    // (Review P0-b/E5: the chat.plan.resumeMessage key is a permanent locale
    // entry — the persisted bubble is the translated copy, never the raw key:
    // the key would otherwise sit in the session JSONL forever.)
    const messages = (managed as { messages: Array<{ role: string; content: string }> }).messages
    expect(messages.some(m => m.role === 'user' && m.content === 'Continue')).toBe(true)
    expect(messages.some(m => m.role === 'user' && m.content === 'chat.plan.resumeMessage')).toBe(false)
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
  // Review P1-a: a paused(app_quit) / stopped list resumed by a plain
  // message must come back ACTIVE — otherwise the next Stop is a no-op
  // and the resume directive sentences repeat forever.
  // ------------------------------------------------------------------

  it('review P1-a: a paused(app_quit) list worked on by a plain message turns active, Stop then pauses it, the next message stays paused', async () => {
    const chatCalls: ChatCall[] = []
    const paused: PlanRecord = { ...makePlan(), status: 'paused', pauseReason: 'app_quit' }
    const managed = buildSession('plan-p1a-quit', { plan: paused })
    // Turn A — the first plain message after the restart; the worker picks
    // the list up and reports a progressed ACTIVE snapshot.
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'text_complete', text: 'Picked the list back up.', isIntermediate: false, turnId: 't-a' },
      { type: 'plan_update', snapshot: { ...makePlan(), status: 'active', revision: 4 } },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ], chatCalls)
    await sm.sendMessage('plan-p1a-quit', 'go on', undefined, undefined, { invocationSource: 'desktop' })

    // The TURN'S payload was already active (review P1-a's contract) while
    // the reminder still explained the restart — the one-time sentence.
    const turnA = chatCalls[0]!
    expect(turnA.options?.planTurn).toMatchObject({ continuation: true })
    expect((turnA.options?.planTurn as { record: PlanRecord }).record.status).toBe('active')
    expect((turnA.options?.planTurn as { record: PlanRecord }).record.pauseReason).toBeUndefined()
    expect(turnA.message).toContain(PLAN_DIRECTIVE_SENTENCES.resume_after_restart)
    // After the turn the persisted record is active — no stale app_quit.
    expect((managed as { plan?: PlanRecord }).plan?.status).toBe('active')
    expect((managed as { plan?: PlanRecord }).plan?.pauseReason).toBeUndefined()

    // Turn B — the user presses Stop while the model works the active list.
    ;(managed as unknown as { agent: unknown }).agent = {
      ...(makeFakeAgent([], chatCalls) as Record<string, unknown>),
      chat: async function* (message: string, _attachments: unknown, options: Record<string, unknown>) {
        chatCalls.push({ message, options })
        yield { type: 'text_delta', text: 'working…' }
        const deadline = Date.now() + 4000
        const state = managed as unknown as { stopRequested: boolean }
        while (!state.stopRequested && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        yield { type: 'turn_outcome', outcome: 'aborted', auto: WORKER_AUTO, reasons: [] }
        yield { type: 'complete' }
      },
    }
    const sendPromise = sm.sendMessage('plan-p1a-quit', 'and then', undefined, undefined, { invocationSource: 'desktop' })
    await waitFor(() => (managed as unknown as { isProcessing: boolean }).isProcessing)
    await sm.cancelProcessing('plan-p1a-quit', false)
    await sendPromise
    // Stop on the live list PAUSES it (never a degraded response_interrupted).
    expect((managed as { plan?: PlanRecord }).plan?.status).toBe('paused')
    expect((managed as { plan?: PlanRecord }).plan?.pauseReason).toBe('user_stop')
    const marker = notesOf(managed).find(note => note.statusType === 'plan_paused')
    expect(marker).toBeDefined()

    // Turn C — a plain message does NOT resume the user-paused list, and the
    // resume_after_restart sentence never comes back.
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'text_complete', text: 'noted', isIntermediate: false, turnId: 't-c' },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ], chatCalls)
    await sm.sendMessage('plan-p1a-quit', 'plain reply', undefined, undefined, { invocationSource: 'desktop' })
    const turnC = chatCalls.at(-1)!
    expect(turnC.options?.planTurn).toMatchObject({ continuation: false })
    expect(turnC.message).not.toContain(PLAN_DIRECTIVE_SENTENCES.resume_after_restart)
    expect((managed as { plan?: PlanRecord }).plan?.status).toBe('paused')
  })

  it('review P1-a: a stopped(incomplete) list resumed by a plain message turns active and never repeats the system-stop sentence', async () => {
    const chatCalls: ChatCall[] = []
    const stopped: PlanRecord = { ...makePlan(), status: 'stopped', stopReason: 'incomplete' }
    const managed = buildSession('plan-p1a-stopped', { plan: stopped })
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'text_complete', text: 'Finished the pages.', isIntermediate: false, turnId: 't-a' },
      { type: 'plan_update', snapshot: { ...makePlan(), status: 'active', revision: 4 } },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ], chatCalls)
    await sm.sendMessage('plan-p1a-stopped', 'continue', undefined, undefined, { invocationSource: 'desktop' })

    // Turn A carried the one-time「上次没写完」sentence and the ACTIVE payload.
    const turnA = chatCalls[0]!
    expect(turnA.message).toContain(PLAN_DIRECTIVE_SENTENCES.resume_after_system_stop)
    expect((turnA.options?.planTurn as { record: PlanRecord }).record.status).toBe('active')
    expect((turnA.options?.planTurn as { record: PlanRecord }).record.stopReason).toBeUndefined()
    expect((managed as { plan?: PlanRecord }).plan?.status).toBe('active')
    expect((managed as { plan?: PlanRecord }).plan?.stopReason).toBeUndefined()

    // Turn B — a further plain message resumes a live list WITHOUT the
    // system-stop sentence (it would be stale now) and Stop pauses it.
    ;(managed as unknown as { agent: unknown }).agent = {
      ...(makeFakeAgent([], chatCalls) as Record<string, unknown>),
      chat: async function* (message: string, _attachments: unknown, options: Record<string, unknown>) {
        chatCalls.push({ message, options })
        yield { type: 'text_delta', text: 'working…' }
        const deadline = Date.now() + 4000
        const state = managed as unknown as { stopRequested: boolean }
        while (!state.stopRequested && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        yield { type: 'turn_outcome', outcome: 'aborted', auto: WORKER_AUTO, reasons: [] }
        yield { type: 'complete' }
      },
    }
    const sendPromise = sm.sendMessage('plan-p1a-stopped', 'next', undefined, undefined, { invocationSource: 'desktop' })
    await waitFor(() => (managed as unknown as { isProcessing: boolean }).isProcessing)
    await waitFor(() => chatCalls.length >= 2)
    const turnB = chatCalls.at(-1)!
    expect(turnB.options?.planTurn).toMatchObject({ continuation: true })
    expect(turnB.message).not.toContain(PLAN_DIRECTIVE_SENTENCES.resume_after_system_stop)
    await sm.cancelProcessing('plan-p1a-stopped', false)
    await sendPromise
    expect((managed as { plan?: PlanRecord }).plan?.status).toBe('paused')
    expect((managed as { plan?: PlanRecord }).plan?.pauseReason).toBe('user_stop')
    expect(notesOf(managed).some(note => note.statusType === 'plan_paused')).toBe(true)
  })

  // ------------------------------------------------------------------
  // Review P2-5: a second Stop on the same (already paused) turn keeps the
  // plan_paused marker — never a response_interrupted downgrade.
  // ------------------------------------------------------------------

  it('review P2-5: a double Stop keeps the plan_paused marker shape and bumps the revision once', async () => {
    const chatCalls: ChatCall[] = []
    const managed = buildSession('plan-double-stop', { plan: makePlan() })
    ;(managed as unknown as { agent: unknown }).agent = {
      ...(makeFakeAgent([], chatCalls) as Record<string, unknown>),
      chat: async function* (message: string, _attachments: unknown, options: Record<string, unknown>) {
        chatCalls.push({ message, options })
        yield { type: 'text_delta', text: 'working…' }
        const deadline = Date.now() + 4000
        const state = managed as unknown as { stopRequested: boolean }
        while (!state.stopRequested && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        yield { type: 'turn_outcome', outcome: 'aborted', auto: WORKER_AUTO, reasons: [] }
        yield { type: 'complete' }
      },
    }
    const sendPromise = sm.sendMessage('plan-double-stop', 'go', undefined, undefined, { invocationSource: 'desktop' })
    await waitFor(() => (managed as unknown as { isProcessing: boolean }).isProcessing)
    await sm.cancelProcessing('plan-double-stop', false)
    // The double-click lands while the first Stop is still settling.
    await sm.cancelProcessing('plan-double-stop', false)
    await sendPromise

    // The authoritative pause happened EXACTLY once…
    expect((managed as { plan?: PlanRecord }).plan?.status).toBe('paused')
    expect((managed as { plan?: PlanRecord }).plan?.pauseReason).toBe('user_stop')
    expect((managed as { plan?: PlanRecord }).plan?.revision).toBe(makePlan().revision + 1)
    // …and the TAIL marker is still the plan_paused one (both markers are).
    // notesOf does NOT include the plain response_interrupted marker — filter
    // the raw transcript (same as the narrowing tests) so a degraded marker
    // cannot hide.
    const markers = ((managed as unknown as { messages: Array<Record<string, unknown>> }).messages)
      .filter(note => note.statusType === 'plan_paused' || note.statusType === 'response_interrupted')
    expect(markers.map(note => note.statusType)).toEqual(['plan_paused', 'plan_paused'])
  })

  // ------------------------------------------------------------------
  // Review re-stop narrowing (E3): the P2-5 exemption is SAME-TURN only —
  // on a LATER unrelated turn (continuation=false, no re-injection) a Stop
  // marks the plain response_interrupted; the paused list is left untouched.
  // ------------------------------------------------------------------

  it('review re-stop narrowing: a later unrelated turn interrupted by Stop marks response_interrupted, not plan_paused', async () => {
    const chatCalls: ChatCall[] = []
    const managed = buildSession('plan-restop-later', { plan: makePlan() })
    // Turn 1 — a live turn on the standalone active list; Stop pauses it.
    ;(managed as unknown as { agent: unknown }).agent = {
      ...(makeFakeAgent([], chatCalls) as Record<string, unknown>),
      chat: async function* (message: string, _attachments: unknown, options: Record<string, unknown>) {
        chatCalls.push({ message, options })
        yield { type: 'text_delta', text: 'working…' }
        const deadline = Date.now() + 4000
        const state = managed as unknown as { stopRequested: boolean }
        while (!state.stopRequested && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        yield { type: 'turn_outcome', outcome: 'aborted', auto: WORKER_AUTO, reasons: [] }
        yield { type: 'complete' }
      },
    }
    const firstSend = sm.sendMessage('plan-restop-later', 'hello', undefined, undefined, { invocationSource: 'desktop' })
    await waitFor(() => (managed as unknown as { isProcessing: boolean }).isProcessing)
    await sm.cancelProcessing('plan-restop-later', false)
    await firstSend
    expect((managed as { plan?: PlanRecord }).plan?.status).toBe('paused')
    expect((managed as { plan?: PlanRecord }).plan?.pauseReason).toBe('user_stop')
    expect(notesOf(managed).filter(note => note.statusType === 'plan_paused')).toHaveLength(1)

    // Turn 2 — an unrelated plain message (continuation=false, no
    // re-injection), a live turn the user then stops.
    ;(managed as unknown as { agent: unknown }).agent = {
      ...(makeFakeAgent([], chatCalls) as Record<string, unknown>),
      chat: async function* (message: string, _attachments: unknown, options: Record<string, unknown>) {
        chatCalls.push({ message, options })
        yield { type: 'text_delta', text: 'answering…' }
        const deadline = Date.now() + 4000
        const state = managed as unknown as { stopRequested: boolean }
        while (!state.stopRequested && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        yield { type: 'turn_outcome', outcome: 'aborted', auto: WORKER_AUTO, reasons: [] }
        yield { type: 'complete' }
      },
    }
    const secondSend = sm.sendMessage('plan-restop-later', 'another thought', undefined, undefined, { invocationSource: 'desktop' })
    await waitFor(() => (managed as unknown as { isProcessing: boolean }).isProcessing)
    await sm.cancelProcessing('plan-restop-later', false)
    await secondSend

    // The second turn was NOT a plan-continuation turn.
    const second = chatCalls.at(-1)!
    expect(second.options?.planTurn).toMatchObject({ continuation: false })
    expect(second.message).not.toContain('Current task list')

    // The Stop on the unrelated turn marks the plain response_interrupted —
    // never a second plan_paused. (notesOf does NOT include the plain
    // response_interrupted marker — read the raw transcript instead.)
    const markers = ((managed as unknown as { messages: Array<Record<string, unknown>> }).messages)
      .filter(note => note.statusType === 'plan_paused' || note.statusType === 'response_interrupted')
    expect(markers.map(note => note.statusType)).toEqual(['plan_paused', 'response_interrupted'])

    // The list itself is untouched: still paused(user_stop).
    expect((managed as { plan?: PlanRecord }).plan?.status).toBe('paused')
    expect((managed as { plan?: PlanRecord }).plan?.pauseReason).toBe('user_stop')
  })

  it('review re-stop narrowing 2: a silent-cancelled unrelated turn whose Stop lands in the drain window marks response_interrupted, not plan_paused', async () => {
    // plan §6: ONLY the same-turn double-click of the Stop that PAUSED the
    // list may re-emit plan_paused. A silent cancel in a later unrelated
    // turn (no-motion watchdog / redirect — all funnel into
    // cancelProcessing(id, true, …), the direct call below is that exact
    // entry) arms stopRequested WITHOUT ending the turn, so a stopRequested
    // probe mis-counts this turn's user Stop as a re-stop of the pausing
    // one. Same-turn identity is the processingGeneration stamp left by the
    // pausing Stop, not the stopRequested flag.
    const managed = buildSession('plan-restop-silent', {
      plan: { ...makePlan(), status: 'paused', pauseReason: 'user_stop' },
    })
    // The turn stays live through BOTH cancels (a wedged turn drains
    // slowly) — the user Stop must land inside the drain window.
    let releaseTurn: () => void = () => {}
    const gate = new Promise<void>(resolve => { releaseTurn = resolve })
    ;(managed as unknown as { agent: unknown }).agent = {
      ...(makeFakeAgent([]) as Record<string, unknown>),
      chat: async function* () {
        yield { type: 'text_delta', text: 'wedged…' }
        await gate
        yield { type: 'turn_outcome', outcome: 'aborted', auto: WORKER_AUTO, reasons: [] }
        yield { type: 'complete' }
      },
    }
    const send = sm.sendMessage('plan-restop-silent', 'another thought', undefined, undefined, { invocationSource: 'desktop' })
    await waitFor(() => (managed as unknown as { isProcessing: boolean }).isProcessing)

    // The unrelated turn silently cancels first (watchdog-shaped).
    await sm.cancelProcessing('plan-restop-silent', true)
    // The user's Stop lands in the drain window (isProcessing still true).
    await sm.cancelProcessing('plan-restop-silent', false)
    releaseTurn()
    await send

    // The marker is the plain response_interrupted — NOT a second
    // plan_paused. The silent cancel never emits a marker, so the
    // transcript carries exactly one of them from this turn.
    const markers = ((managed as unknown as { messages: Array<Record<string, unknown>> }).messages)
      .filter(note => note.statusType === 'plan_paused' || note.statusType === 'response_interrupted')
    expect(markers.map(note => note.statusType)).toEqual(['response_interrupted'])

    // The list itself is untouched: still paused(user_stop).
    expect((managed as { plan?: PlanRecord }).plan?.status).toBe('paused')
    expect((managed as { plan?: PlanRecord }).plan?.pauseReason).toBe('user_stop')
  })

  // ------------------------------------------------------------------
  // Review P2-4: the app-quit backfill idempotency guard swallows ONLY an
  // app-quit marker — a Stop button's plan_paused tail is a different event.
  // ------------------------------------------------------------------

  it('review P2-4: a Stop-button plan_paused tail (no interruptReason) does not suppress the app-quit backfill', async () => {
    const managed = buildSession('plan-guard-1', { plan: { ...makePlan(), status: 'paused', pauseReason: 'user_stop' } })
    ;(managed as unknown as { messages: Array<Record<string, unknown>> }).messages.push({
      id: 'i-stop-1', role: 'info', content: 'Paused · 2 steps left', timestamp: 2,
      statusType: 'plan_paused', planRemaining: 2,
    })
    const marked = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'plan-guard-1', workspaceId: WORKSPACE_ID, at: 1700000020000 },
    ])
    expect(marked).toHaveLength(1)
    // The backfilled marker carries the app-quit reason, so a SECOND quit
    // backfill is still idempotent.
    const tail = (managed as unknown as { messages: Array<Record<string, unknown>> }).messages.at(-1)!
    expect(tail.statusType).toBe('response_interrupted')
    expect(tail.interruptReason).toBe('app-quit')
    const second = await sm.markSessionsInterruptedByAppQuit([
      { sessionId: 'plan-guard-1', workspaceId: WORKSPACE_ID, at: 1700000030000 },
    ])
    expect(second).toHaveLength(0)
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

  it('review P2-2: the todo tool\'s own list update is not collected as a plan fact (card C — the list echo is not evidence)', async () => {
    const chatCalls: ChatCall[] = []
    const managed = buildSession('plan-facts-todo', { plan: makePlan() })
    const todoEcho = makePlan().items.map(i => ({ content: i.content, status: i.status }))
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'tool_start', toolName: 'TodoWrite', toolUseId: 'todo-1', input: { todos: todoEcho } },
      { type: 'tool_result', toolUseId: 'todo-1', toolName: 'TodoWrite', result: 'Task list updated — 1 of 3 done.', isError: false },
      // A real work tool right after — still collected.
      { type: 'tool_start', toolName: 'Write', toolUseId: 'w1', input: { file_path: '/ws/src/a.ts', content: 'x' } },
      { type: 'tool_result', toolUseId: 'w1', toolName: 'Write', result: 'ok', isError: false },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ], chatCalls)

    await sm.sendMessage('plan-facts-todo', 'go', undefined, undefined, { invocationSource: 'desktop' })

    const facts = (managed as { plan?: PlanRecord }).plan?.facts ?? []
    // The list self-report burned no fact window…
    expect(facts.some(fact => fact.toolName === 'TodoWrite')).toBe(false)
    expect(facts.some(fact => fact.toolName === 'todo')).toBe(false)
    // …while the real tool call still did.
    expect(facts.some(fact => fact.toolName === 'Write' && fact.resultSummary === 'ok')).toBe(true)
  })

  it('review P2-7: facts staged before a mid-turn supersede do not merge into the NEW list', async () => {
    const managed = buildSession('plan-supersede-facts', { plan: makePlan() })
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'tool_start', toolName: 'Write', toolUseId: 'w1', input: { file_path: '/ws/old.ts', content: 'x' } },
      { type: 'tool_result', toolUseId: 'w1', toolName: 'Write', result: 'ok', isError: false },
      {
        type: 'plan_update',
        supersededId: 'plan-s1-1',
        snapshot: { ...makePlan(), id: 'plan-fresh-2', revision: 7, items: [{ id: 't1', content: 'Fresh step', status: 'pending', credited: false }], trace: [], writtenPaths: [], facts: [] },
      },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ])

    await sm.sendMessage('plan-supersede-facts', 'new task', undefined, undefined, { invocationSource: 'desktop' })

    const plan = (managed as { plan?: PlanRecord }).plan!
    expect(plan.id).toBe('plan-fresh-2')
    // The retired list's history lives in the transcript — never merged.
    expect(plan.facts).toHaveLength(0)
    expect(plan.writtenPaths).toHaveLength(0)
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

    // Review fix (POO-481 U4 re-review): the doneLine must arrive
    // INTERPOLATED — the test env i18n resolves to the en fallback, so the
    // stored content / info message read "Completed 3 steps", never the raw
    // {{total}} placeholder.
    expect(doneRow?.content).toBe('Completed 3 steps')
    expect(doneRow?.content).not.toContain('{{')
    const doneInfo = events.find(event => event.type === 'info' && event.statusType === 'plan_completed')
    expect(doneInfo).toBeDefined()
    expect(doneInfo?.message).toBe('Completed 3 steps')
    expect(String(doneInfo?.message)).not.toContain('{{')
  })

  it('review P2-3: a NON-plan turn re-listing an already completed list does not push a second plan_completed row', async () => {
    const chatCalls: ChatCall[] = []
    const managed = buildSession('plan-done-dup', { plan: makePlan() })
    const doneItems = makePlan().items.map(i => ({ ...i, status: 'completed' as const, credited: true }))
    const doneSnapshot = { ...makePlan(), revision: 6, status: 'completed' as const, items: doneItems }
    // Turn 1 — an eligible desktop turn completes the list.
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'plan_update', snapshot: doneSnapshot },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ], chatCalls)
    await sm.sendMessage('plan-done-dup', 'build it', undefined, undefined, { invocationSource: 'desktop' })
    const countAfterTurn1 = notesOf(managed).filter(note => note.statusType === 'plan_completed').length
    expect(countAfterTurn1).toBe(1)

    // Turn 2 — a NON-eligible turn (no options → no plan field): the worker
    // keeps its completed record and re-reports it verbatim (re-listed steps).
    ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
      { type: 'plan_update', snapshot: { ...doneSnapshot, items: makePlan().items.map(i => ({ ...i, status: 'pending' as const, credited: false })) } },
      { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
      { type: 'complete' },
    ], chatCalls)
    await sm.sendMessage('plan-done-dup', 'do it again')
    expect(chatCalls.at(-1)!.options?.planTurn).toBeUndefined()

    const countAfterTurn2 = notesOf(managed).filter(note => note.statusType === 'plan_completed').length
    expect(countAfterTurn2).toBe(countAfterTurn1)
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

  // ------------------------------------------------------------------
  // POO-481 U5 — the independent verification round-trip (plan §6 核验):
  // the fake agent simulates the WORKER side of the wire (it yields
  // `plan_verify_request`, waits for the main process' respondPlanVerify,
  // then reports the post-verdict state), while the MAIN side runs the real
  // plan-verification module against a scripted queryLlm.
  // ------------------------------------------------------------------

  /** All three seeded steps completed, list still active (the worker parks its turn on the verify). */
  function allDoneActivePlan(): PlanRecord {
    return {
      ...makePlan(),
      items: makePlan().items.map(i => ({ ...i, status: 'completed' as const, credited: true })),
    }
  }

  /** The completed snapshot the worker reports after a PASSED verdict. */
  function completedSnapshot(): PlanRecord {
    return { ...allDoneActivePlan(), status: 'completed' as const, revision: 7 }
  }

  function passedVerdict(): string {
    return JSON.stringify({
      overall: 'passed',
      items: makePlan().items.map(i => ({ id: i.id, passed: true })),
      summary: 'Every step is verified done.',
    })
  }

  function failedVerdict(): string {
    return JSON.stringify({
      overall: 'failed',
      items: [
        { id: 't1', passed: true },
        { id: 't2', passed: false, note: 'the pages file is missing' },
        { id: 't3', passed: true },
      ],
      summary: 'One step did not hold up.',
    })
  }

  // U7: the reopen-time verify_failed trace row. The worker writes it with
  // failedCount = THIS verification's failed count (1 — t2), done = the done
  // count AFTER the reopen (t1 + t3 = 2); later snapshots carry the
  // cumulative trace, so the row rides the redo round's snapshots too.
  const traceWithVerifyFailed: PlanRecord['trace'] = [
    { kind: 'nudge', done: 1 },
    { kind: 'verify_failed', done: 2, failedCount: 1 },
  ]

  /** The reopen snapshot: t2 pending + uncredited, the verify_failed trace row carries failedCount. */
  function reopenedSnapshotWithTrace(): PlanRecord {
    return {
      ...makePlan(),
      revision: 8,
      verificationFailures: 1,
      items: makePlan().items.map(i => ({ ...i, status: (i.id === 't2' ? 'pending' : i.status) as never, credited: i.id === 't2' ? false : i.credited })),
      trace: traceWithVerifyFailed.map(row => ({ ...row })),
    }
  }

  /** The redo round's all-done snapshot — the verify_failed row stays in the trace. */
  function allDoneSnapshotWithTrace(): PlanRecord {
    return { ...allDoneActivePlan(), revision: 9, verificationFailures: 1, trace: traceWithVerifyFailed.map(row => ({ ...row })) }
  }

  /** The completed snapshot after the PASSED redo verdict — same cumulative trace. */
  function completedSnapshotWithTrace(): PlanRecord {
    return { ...allDoneSnapshotWithTrace(), status: 'completed' as const, revision: 10 }
  }

  function startDiagCapture(): { records: DiagLogRecord[]; stop: () => void } {
    const records: DiagLogRecord[] = []
    enableDiagLog({ filePath: join(tmpRoot, 'logs', 'diag.log') })
    const unsubscribe = onDiagEvent(record => records.push(record))
    return {
      records,
      stop: () => {
        unsubscribe()
        disableDiagLog()
      },
    }
  }

  it('U5 round-trip (REAL order): the verify request arrives BEFORE the merged reply — the reply excerpt plus THIS turn\'s facts and written file ride the material; a passed verdict answers ok:true and the plan_completed row lands', async () => {
    const chatCalls: ChatCall[] = []
    const responses: VerifyResponse[] = []
    const queryCalls: QueryCall[] = []
    const diag = startDiagCapture()
    // The file this turn "wrote" — a REAL file the fenced evidence reader can
    // read back into the material (the 必修1 regression pin needs a readable
    // excerpt, not just a path). It lives under a homedir scratch so the
    // fence's built-in allowed set admits it: macOS os.tmpdir() spells
    // /var/folders/… while the file's realpath is /private/var/folders/… and
    // the raw-prefix containment compares DIFFERENT spellings (the test
    // workspace is not registered in the config registry, so no extraDirs
    // rescue). homedir() has no such symlink, and afterEach cleans it up.
    const evidenceRoot = mkdtempSync(join(homedir(), '.polo-plan-verify-evidence-'))
    try {
      const writtenAbs = join(evidenceRoot, 'notes', 'report.md')
      mkdirSync(dirname(writtenAbs), { recursive: true })
      writeFileSync(writtenAbs, 'REPORT_MARKER quarterly numbers', 'utf8')
      const managed = buildSession('plan-verify-pass', { plan: allDoneActivePlan() })
      ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
        // THIS turn's tool evidence, captured at the real execution point
        // into the turn-local staging arrays (planFacts / planWrittenPaths).
        { type: 'tool_start', toolName: 'Write', toolUseId: 'w1', input: { file_path: writtenAbs, content: 'x' } },
        { type: 'tool_result', toolUseId: 'w1', toolName: 'Write', result: 'ok', isError: false },
        // THE REAL WORKER ORDER (U5 review 必修2): the hold gate keeps the
        // merged reply parked through the whole verification wait, so the
        // request arrives BEFORE any final text reaches the transcript —
        // the reply excerpt rides the request itself. The probe that caught
        // the bug: with the OLD fake order (text_complete first) the
        // transcript read happened to find the reply and everything looked
        // green; in this order the old code's material said "(empty)" and
        // the strict rules failed every item.
        { type: 'plan_verify_request', requestId: 'rv-pass-1', replyExcerpt: 'I wrote the report; every step is done.' },
        // The merged reply is only released at finalize (after the verdict).
        { type: 'text_complete', text: 'All steps are done.', isIntermediate: false, turnId: 't1' },
        // The worker resumes AFTER the response: the passed verdict → the
        // completed snapshot → the normal terminal.
        { type: 'plan_update', snapshot: completedSnapshot() },
        { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
        { type: 'complete' },
      ], chatCalls, undefined, {
        responses,
        queryCalls,
        queryLlm: async () => ({ text: passedVerdict() }),
      })

      await sm.sendMessage('plan-verify-pass', 'finish it', undefined, undefined, { invocationSource: 'desktop' })

      // Exactly ONE response, on the worker protocol, carrying the verdict.
      expect(responses).toHaveLength(1)
      expect(responses[0]).toEqual({ requestId: 'rv-pass-1', ok: true, verdict: JSON.parse(passedVerdict()) })

      // The query contract: temperature 0, the pinned schema, no tools.
      expect(queryCalls).toHaveLength(1)
      const request = queryCalls[0]!.request
      const options = queryCalls[0]!.options
      expect(request.temperature).toBe(0)
      expect(request.outputSchema).toMatchObject({ properties: { overall: { enum: ['passed', 'failed'] } } })
      expect(options.isolation).toBe('no-tools')

      const prompt = String(request.prompt)
      // The objective and the list ids ride as before.
      expect(prompt).toContain('Build the report app')
      expect(prompt).toContain('t1 [x] Write the shell')
      // 必修2 regression pin: the reply reached the material THROUGH the
      // request's replyExcerpt. No final text had landed in the transcript
      // when the material was assembled — the removed session-level
      // last-assistant scan would have produced "(empty)" here.
      expect(prompt).toContain('I wrote the report; every step is done.')
      // 必修1 regression pin: THIS turn's staged evidence is in the material
      // even though the turn-end merge has not run — the Write's fact row
      // AND the fenced excerpt of the file the turn wrote.
      expect(prompt).toContain('#1 Write')
      expect(prompt).toContain('[file] ')
      expect(prompt).toContain(realpathSync(writtenAbs))
      expect(prompt).toContain('REPORT_MARKER quarterly numbers')

      // The WORKER's completed snapshot merged onto the persisted copy —
      // the main process never flips the status itself.
      const plan = (managed as { plan?: PlanRecord }).plan
      expect(plan?.status).toBe('completed')
      expect(plan?.revision).toBe(7)

      // The terminal table pushed the plan_completed row.
      const doneRow = notesOf(managed).find(note => note.statusType === 'plan_completed')
      expect(doneRow).toBeDefined()

      // The attempt + result landed on the diag surface.
      const diagRecord = diag.records.find(record => record.event === 'plan_verify')
      expect(diagRecord).toMatchObject({ ok: true, outcome: 'passed' })
      expect(diagRecord?.failedCount).toBeUndefined()
    } finally {
      diag.stop()
      rmSync(evidenceRoot, { recursive: true, force: true })
    }
  })

  it('U5 round-trip: a failed verdict answers ok:true with the verdict — the worker reopens, the main never mutates the list itself', async () => {
    const chatCalls: ChatCall[] = []
    const responses: VerifyResponse[] = []
    const diag = startDiagCapture()
    try {
      const managed = buildSession('plan-verify-fail', { plan: allDoneActivePlan() })
      ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
        { type: 'text_complete', text: 'Claiming done.', isIntermediate: false, turnId: 't1' },
        { type: 'plan_verify_request', requestId: 'rv-fail-1' },
        // The worker reopens the failed step (pending, uncredited) and keeps
        // going; the round ends completed with the verify-failed reason.
        { type: 'plan_update', snapshot: { ...makePlan(), revision: 8, items: makePlan().items.map(i => ({ ...i, status: (i.id === 't2' ? 'pending' : i.status) as never, credited: i.id === 't2' ? false : i.credited })) } },
        { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: ['plan_verify_failed'] },
        { type: 'complete' },
      ], chatCalls, undefined, {
        responses,
        queryLlm: async () => ({ text: failedVerdict() }),
      })

      await sm.sendMessage('plan-verify-fail', 'go', undefined, undefined, { invocationSource: 'desktop' })

      // ok:true rides the RAW verdict — the worker re-runs the SAME strict
      // parse (the shared resolveVerificationOutcome) and owns the reopen.
      expect(responses).toHaveLength(1)
      expect(responses[0]!.ok).toBe(true)
      expect(responses[0]!.verdict).toEqual(JSON.parse(failedVerdict()))

      // The reopened state came from the WORKER's snapshot merge — the main
      // process answered the query, it did not touch the items itself.
      const plan = (managed as { plan?: PlanRecord }).plan
      expect(plan?.status).toBe('active')
      expect(plan?.items.find(i => i.id === 't2')?.status).toBe('pending')
      expect(plan?.items.find(i => i.id === 't2')?.credited).toBe(false)
      expect(notesOf(managed).find(note => note.statusType === 'plan_completed')).toBeUndefined()

      const diagRecord = diag.records.find(record => record.event === 'plan_verify')
      expect(diagRecord).toMatchObject({ ok: true, outcome: 'failed', failedCount: 1 })
    } finally {
      diag.stop()
    }
  })

  it('U7: the reopen-time verify_failed row\'s failedCount survives applyPlanSnapshotState into the persisted trace and the plan_completed row\'s planSummary.trace', async () => {
    const chatCalls: ChatCall[] = []
    const responses: VerifyResponse[] = []
    const queryCalls: QueryCall[] = []
    const diag = startDiagCapture()
    try {
      const managed = buildSession('plan-verify-trace', { plan: allDoneActivePlan() })
      ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
        // Round 1: the verdict fails t2 — the worker reopens it and writes the
        // verify_failed trace row carrying THIS verification's failed count.
        { type: 'text_complete', text: 'Claiming done.', isIntermediate: false, turnId: 't1' },
        { type: 'plan_verify_request', requestId: 'rv-trace-1' },
        { type: 'plan_update', snapshot: reopenedSnapshotWithTrace() },
        // Round 2: the redo round re-completes the step; the cumulative trace
        // (the verify_failed row still in it) rides every later snapshot, and
        // the passed verdict finalizes the list.
        { type: 'plan_update', snapshot: allDoneSnapshotWithTrace() },
        { type: 'text_complete', text: 'Redone and holds up.', isIntermediate: false, turnId: 't1' },
        { type: 'plan_verify_request', requestId: 'rv-trace-2' },
        { type: 'plan_update', snapshot: completedSnapshotWithTrace() },
        { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
        { type: 'complete' },
      ], chatCalls, undefined, {
        responses,
        queryCalls,
        queryLlm: async () => ({ text: queryCalls.length === 1 ? failedVerdict() : passedVerdict() }),
      })

      await sm.sendMessage('plan-verify-trace', 'go', undefined, undefined, { invocationSource: 'desktop' })

      // Two round-trips: the failed verdict first, then the passed one.
      expect(responses).toHaveLength(2)
      expect(responses[0]).toMatchObject({ ok: true, verdict: JSON.parse(failedVerdict()) })
      expect(responses[1]).toMatchObject({ ok: true, verdict: JSON.parse(passedVerdict()) })

      // ① The reopen-time row survived applyPlanSnapshotState — the persisted
      //    trace carries failedCount = the failed count (the renderer reads
      //    the row's own count because total − done is only an estimate once
      //    the redo round grows the list).
      const plan = (managed as { plan?: PlanRecord }).plan
      const persistedRow = plan?.trace.find(row => row.kind === 'verify_failed')
      expect(persistedRow).toMatchObject({ done: 2, failedCount: 1 })

      // ② The same row reaches the plan_completed row's planSummary.trace —
      //    the whole chain: worker snapshot → applyPlanSnapshotState →
      //    plan.trace → pushPlanCompletedNote → planSummary.trace.
      const doneRow = notesOf(managed).find(note => note.statusType === 'plan_completed')
      expect(doneRow).toBeDefined()
      const summary = doneRow?.planSummary as { trace?: PlanRecord['trace'] } | undefined
      const summaryRow = summary?.trace?.find(row => row.kind === 'verify_failed')
      expect(summaryRow).toMatchObject({ done: 2, failedCount: 1 })
    } finally {
      diag.stop()
    }
  })

  it('U5 error ruling ①: a failed query answers ok:false (worker treats as passed), writes the diag, and the turn still completes', async () => {
    const chatCalls: ChatCall[] = []
    const responses: VerifyResponse[] = []
    const diag = startDiagCapture()
    try {
      const managed = buildSession('plan-verify-error', { plan: allDoneActivePlan() })
      ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
        { type: 'text_complete', text: 'All steps are done.', isIntermediate: false, turnId: 't1' },
        { type: 'plan_verify_request', requestId: 'rv-err-1' },
        { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: ['plan_verify_error'] },
        { type: 'complete' },
      ], chatCalls, undefined, {
        responses,
        queryLlm: async () => { throw new Error('model offline') },
      })

      await sm.sendMessage('plan-verify-error', 'finish', undefined, undefined, { invocationSource: 'desktop' })

      // ok:false + the error text — the worker treats it as PASSED (裁决①).
      expect(responses).toHaveLength(1)
      expect(responses[0]!.ok).toBe(false)
      expect(String(responses[0]!.error)).toContain('model offline')

      // The list was NOT completed by the main process (the worker decides;
      // in this simulation it stays on the seeded record).
      expect((managed as { plan?: PlanRecord }).plan?.status).toBe('active')

      const diagRecord = diag.records.find(record => record.event === 'plan_verify')
      expect(diagRecord).toMatchObject({ ok: false, outcome: 'query_failed' })
      expect(String(diagRecord?.errorSummary)).toContain('model offline')
    } finally {
      diag.stop()
    }
  })

  it('U5 error ruling ①: an unparseable verdict answers ok:false too (never a fabricated pass)', async () => {
    const chatCalls: ChatCall[] = []
    const responses: VerifyResponse[] = []
    const diag = startDiagCapture()
    try {
      const managed = buildSession('plan-verify-unparseable', { plan: allDoneActivePlan() })
      ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
        { type: 'text_complete', text: 'Done, trust me.', isIntermediate: false, turnId: 't1' },
        { type: 'plan_verify_request', requestId: 'rv-unparseable-1' },
        { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: ['plan_verify_error'] },
        { type: 'complete' },
      ], chatCalls, undefined, {
        responses,
        queryLlm: async () => ({ text: 'Everything is definitely finished.' }),
      })

      await sm.sendMessage('plan-verify-unparseable', 'finish', undefined, undefined, { invocationSource: 'desktop' })

      expect(responses).toHaveLength(1)
      expect(responses[0]!.ok).toBe(false)
      expect(String(responses[0]!.error)).toContain('JSON')
      expect(diag.records.find(record => record.event === 'plan_verify')).toMatchObject({ ok: false, outcome: 'unparseable' })
      expect((managed as { plan?: PlanRecord }).plan?.status).toBe('active')
    } finally {
      diag.stop()
    }
  })

  it('U5 cancel semantics: Stop mid-verification answers NOTHING (no ok:false), the late query result is discarded, the turn finalizes aborted', async () => {
    const chatCalls: ChatCall[] = []
    const responses: VerifyResponse[] = []
    const diag = startDiagCapture()
    try {
      const managed = buildSession('plan-verify-cancel', { plan: makePlan() })
      // The scripted query parks until its OWN signal aborts, then returns a
      // fully-passed verdict — the perfect trap: if the cancel path answered,
      // a completed list would appear on a turn the user just stopped.
      ;(managed as unknown as { agent: unknown }).agent = {
        ...(makeFakeAgent([], chatCalls, undefined, {
          responses,
          queryLlm: async (_request, options) => {
            const signal = options.signal as AbortSignal
            const deadline = Date.now() + 4000
            while (!signal.aborted && Date.now() < deadline) {
              await new Promise(resolve => setTimeout(resolve, 5))
            }
            return { text: passedVerdict() }
          },
        }) as Record<string, unknown>),
        chat: async function* (message: string, _attachments: unknown, options: Record<string, unknown>) {
          chatCalls.push({ message, options })
          yield { type: 'text_delta', text: 'wrapping up…' }
          yield { type: 'text_complete', text: 'All steps are done.', isIntermediate: false, turnId: 't1' }
          yield { type: 'plan_verify_request', requestId: 'rv-cancel-1' }
          // Park like the worker holding its turn; the Stop lands while the
          // verification query is in flight.
          const deadline = Date.now() + 4000
          const state = managed as unknown as { stopRequested: boolean }
          while (!state.stopRequested && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 10))
          }
          yield { type: 'turn_outcome', outcome: 'aborted', auto: WORKER_AUTO, reasons: [] }
          yield { type: 'complete' }
        },
      }

      const sendPromise = sm.sendMessage('plan-verify-cancel', 'finish it', undefined, undefined, { invocationSource: 'desktop' })
      await waitFor(() => (managed as unknown as { isProcessing: boolean }).isProcessing)
      // Wait until the verification query is actually parked.
      await waitFor(() => chatCalls.length >= 1)
      await sm.cancelProcessing('plan-verify-cancel', false)
      await sendPromise

      // THE contract: a cancel answers NOTHING — no ok:false (which the
      // worker would read as a verification error → 按通过 → the list would
      // be completed on an aborted turn), and no late ok:true either.
      expect(responses).toHaveLength(0)

      // The list is NOT completed. The U4 Stop path paused it user_stop.
      const plan = (managed as { plan?: PlanRecord }).plan
      expect(plan?.status).toBe('paused')
      expect(plan?.pauseReason).toBe('user_stop')

      // The turn ended normally (the send resolved; the aborted terminal came
      // through — the interruption marker exists).
      const marker = ((managed as unknown as { messages: Array<Record<string, unknown>> }).messages)
        .filter(note => note.statusType === 'plan_paused' || note.statusType === 'response_interrupted')
      expect(marker.length).toBeGreaterThanOrEqual(1)

      // The diag records the cancellation (never a verdict).
      const diagRecord = diag.records.find(record => record.event === 'plan_verify')
      expect(diagRecord).toMatchObject({ ok: false, outcome: 'cancelled' })
    } finally {
      diag.stop()
    }
  })

  it('U5 review 建议1: a Stop landing BEFORE the verify request is consumed skips the query unanswered — no paid call, no response, cancelled diag', async () => {
    const chatCalls: ChatCall[] = []
    const responses: VerifyResponse[] = []
    const queryCalls: QueryCall[] = []
    const diag = startDiagCapture()
    try {
      const managed = buildSession('plan-verify-stop-early', { plan: allDoneActivePlan() })
      ;(managed as unknown as { agent: unknown }).agent = {
        ...(makeFakeAgent([], chatCalls, undefined, {
          responses,
          queryCalls,
          // The paid query would answer a perfect pass — the trap: without
          // the stopRequested gate the request would still be consumed, the
          // query would run, and an ok:true would ride out that the worker
          // (already aborted) drops on the floor.
          queryLlm: async () => ({ text: passedVerdict() }),
        }) as Record<string, unknown>),
        chat: async function* (message: string, _attachments: unknown, options: Record<string, unknown>) {
          chatCalls.push({ message, options })
          yield { type: 'text_delta', text: 'wrapping up…' }
          // The user's Stop lands BEFORE the verify request is even yielded —
          // cancelProcessing finds no `managed.planVerify` controller to
          // abort (the probe that caught this: the slot was still empty).
          const state = managed as unknown as { stopRequested: boolean }
          const deadline = Date.now() + 4000
          while (!state.stopRequested && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 10))
          }
          yield { type: 'plan_verify_request', requestId: 'rv-stop-early-1' }
          // The worker gives the wait up on its own abort path and finalizes
          // aborted; the held reply still lands.
          yield { type: 'text_complete', text: 'All steps are done.', isIntermediate: false, turnId: 't1' }
          yield { type: 'turn_outcome', outcome: 'aborted', auto: WORKER_AUTO, reasons: [] }
          yield { type: 'complete' }
        },
      }

      const sendPromise = sm.sendMessage('plan-verify-stop-early', 'finish it', undefined, undefined, { invocationSource: 'desktop' })
      await waitFor(() => (managed as unknown as { isProcessing: boolean }).isProcessing)
      await sm.cancelProcessing('plan-verify-stop-early', false)
      await sendPromise

      // THE gate: the query never ran (zero paid calls) and NOTHING answered
      // the request — the worker owns the aborted turn.
      expect(queryCalls).toHaveLength(0)
      expect(responses).toHaveLength(0)

      // The early skip lands the cancelled diag (same取消口径 as a mid-query
      // cancel), with no verdict-shaped record.
      const diagRecord = diag.records.find(record => record.event === 'plan_verify')
      expect(diagRecord).toMatchObject({ ok: false, outcome: 'cancelled' })

      // The list was NOT completed — and on an ALL-DONE list the U4 pause
      // does not apply either (it requires uncompleted steps): the aborted
      // turn leaves the status untouched (plan §3 aborted 不动状态).
      const plan = (managed as { plan?: PlanRecord }).plan
      expect(plan?.status).toBe('active')
    } finally {
      diag.stop()
    }
  })

  it('U5 review P3 (取消门残留窗口): a request arriving AFTER the forced cleanup (stopRequested reset, isProcessing false) skips unanswered — no query, no response, cancelled diag', async () => {
    const chatCalls: ChatCall[] = []
    const responses: VerifyResponse[] = []
    const queryCalls: QueryCall[] = []
    const diag = startDiagCapture()
    try {
      const managed = buildSession('plan-verify-late-request', { plan: allDoneActivePlan() })
      ;(managed as unknown as { agent: unknown }).agent = {
        ...(makeFakeAgent([], chatCalls, undefined, {
          responses,
          queryCalls,
          // The paid query would answer a perfect pass — the trap: the old
          // gate (stopRequested only) passes once the forced cleanup has
          // RESET the flag, so the late request would run the query and
          // answer a worker whose abort path already gave up the wait.
          queryLlm: async () => ({ text: passedVerdict() }),
        }) as Record<string, unknown>),
        chat: async function* (message: string, _attachments: unknown, options: Record<string, unknown>) {
          chatCalls.push({ message, options })
          yield { type: 'text_delta', text: 'wrapping up…' }
          // The Stop lands (cancelProcessing arms stopRequested), then the
          // forced cleanup settles the turn — onProcessingStopped resets
          // stopRequested=false AND isProcessing=false — while this stream
          // is still draining: the exact Stop-5s-fallback window. The late
          // verify request arrives NOW.
          const state = managed as unknown as { stopRequested: boolean; isProcessing: boolean }
          const deadline = Date.now() + 4000
          while (!state.stopRequested && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 10))
          }
          state.stopRequested = false
          state.isProcessing = false
          yield { type: 'plan_verify_request', requestId: 'rv-late-1' }
          // The worker gives the wait up on its own abort path and finalizes
          // aborted; the held reply still lands.
          yield { type: 'text_complete', text: 'All steps are done.', isIntermediate: false, turnId: 't1' }
          yield { type: 'turn_outcome', outcome: 'aborted', auto: WORKER_AUTO, reasons: [] }
          yield { type: 'complete' }
        },
      }

      const sendPromise = sm.sendMessage('plan-verify-late-request', 'finish it', undefined, undefined, { invocationSource: 'desktop' })
      await waitFor(() => (managed as unknown as { isProcessing: boolean }).isProcessing)
      await sm.cancelProcessing('plan-verify-late-request', false)
      await sendPromise

      // THE gate: the query never ran and NOTHING answered — the turn is
      // already settled, the request is dead on arrival.
      expect(queryCalls).toHaveLength(0)
      expect(responses).toHaveLength(0)

      // Same取消口径 as the stop-requested skip: the cancelled diag, no
      // verdict-shaped record.
      const diagRecord = diag.records.find(record => record.event === 'plan_verify')
      expect(diagRecord).toMatchObject({ ok: false, outcome: 'cancelled' })

      // The aborted turn leaves the list untouched (plan §3).
      const plan = (managed as { plan?: PlanRecord }).plan
      expect(plan?.status).toBe('active')
    } finally {
      diag.stop()
    }
  })

  it('U5 review P3 (seq 绕回): a FULL record window renumbers the staged facts from the LAST seq — the material never duplicates a number', async () => {
    const chatCalls: ChatCall[] = []
    const responses: VerifyResponse[] = []
    const queryCalls: QueryCall[] = []
    const diag = startDiagCapture()
    try {
      // The persisted record's window is FULL (40 rows) and its seqs are
      // 11..50 — older rows already slid out, so facts.length (40) is NOT
      // the last seq. The staged fact is turn-local #1; the material must
      // renumber it #51 (the merge arithmetic's last-seq base), not #41 —
      // #41 already belongs to the record (the old `facts.length + 1` base
      // produced two #41 rows).
      const windowFullPlan: PlanRecord = {
        ...allDoneActivePlan(),
        facts: Array.from({ length: PLAN_MAX_FACTS }, (_, index) => ({
          seq: 11 + index,
          toolName: 'Read',
          inputSummary: `earlier row ${index + 1}`,
        })),
      }
      const managed = buildSession('plan-verify-seq-wrap', { plan: windowFullPlan })
      ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
        { type: 'tool_start', toolName: 'Write', toolUseId: 'w1', input: { file_path: '/ws/out.md', content: 'x' } },
        { type: 'tool_result', toolUseId: 'w1', toolName: 'Write', result: 'ok', isError: false },
        { type: 'plan_verify_request', requestId: 'rv-seq-1', replyExcerpt: 'I finished the last step.' },
        { type: 'plan_update', snapshot: completedSnapshot() },
        { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
        { type: 'complete' },
      ], chatCalls, undefined, {
        responses,
        queryCalls,
        queryLlm: async () => ({ text: passedVerdict() }),
      })

      await sm.sendMessage('plan-verify-seq-wrap', 'finish it', undefined, undefined, { invocationSource: 'desktop' })

      expect(responses).toHaveLength(1)
      expect(responses[0]!.ok).toBe(true)
      expect(queryCalls).toHaveLength(1)
      const prompt = String(queryCalls[0]!.request.prompt)
      // The staged row continues the record's LAST seq (50) → #51 (the
      // windowed slice keeps it — it is the newest row).
      expect(prompt).toContain('#51 Write')
      // The old base would have staged it #41, colliding with the record's
      // own #41 row.
      expect(prompt).not.toContain('#41 Write')
    } finally {
      diag.stop()
    }
  })

  it('U5 review P3 (材料路径去重): the SAME path written twice in one turn shows ONE material [file] block — the excerpt budget is not spent twice', async () => {
    const chatCalls: ChatCall[] = []
    const responses: VerifyResponse[] = []
    const queryCalls: QueryCall[] = []
    const diag = startDiagCapture()
    // A REAL file both staged writes point at (the fence must read it back
    // once — homedir scratch, same fence-admission reasoning as the
    // round-trip test above).
    const evidenceRoot = mkdtempSync(join(homedir(), '.polo-plan-verify-dedup-'))
    try {
      const writtenAbs = join(evidenceRoot, 'notes', 'report.md')
      mkdirSync(dirname(writtenAbs), { recursive: true })
      writeFileSync(writtenAbs, 'REPORT_MARKER quarterly numbers', 'utf8')
      const managed = buildSession('plan-verify-dedup', { plan: allDoneActivePlan() })
      ;(managed as unknown as { agent: unknown }).agent = makeFakeAgent([
        { type: 'tool_start', toolName: 'Write', toolUseId: 'w1', input: { file_path: writtenAbs, content: 'x' } },
        { type: 'tool_result', toolUseId: 'w1', toolName: 'Write', result: 'ok', isError: false },
        // The SAME file written AGAIN this turn — two staged rows, one path.
        { type: 'tool_start', toolName: 'Write', toolUseId: 'w2', input: { file_path: writtenAbs, content: 'y' } },
        { type: 'tool_result', toolUseId: 'w2', toolName: 'Write', result: 'ok', isError: false },
        { type: 'plan_verify_request', requestId: 'rv-dedup-1', replyExcerpt: 'I wrote the report; every step is done.' },
        { type: 'plan_update', snapshot: completedSnapshot() },
        { type: 'turn_outcome', outcome: 'completed', auto: WORKER_AUTO, reasons: [] },
        { type: 'complete' },
      ], chatCalls, undefined, {
        responses,
        queryCalls,
        queryLlm: async () => ({ text: passedVerdict() }),
      })

      await sm.sendMessage('plan-verify-dedup', 'finish it', undefined, undefined, { invocationSource: 'desktop' })

      expect(responses).toHaveLength(1)
      expect(responses[0]!.ok).toBe(true)
      expect(queryCalls).toHaveLength(1)
      const prompt = String(queryCalls[0]!.request.prompt)
      const realPath = realpathSync(writtenAbs)
      // ONE [file] block for the twice-written path — the old staging fed
      // the path twice (two fence reads, twice the 24k budget).
      expect(prompt.split('[file] ').length - 1).toBe(1)
      expect(prompt).toContain(realPath)
      expect(prompt).toContain('REPORT_MARKER quarterly numbers')
    } finally {
      diag.stop()
      rmSync(evidenceRoot, { recursive: true, force: true })
    }
  })
})
