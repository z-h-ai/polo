/**
 * POO-468 — the reminder FACTS the session layer reports (`onReminderEvent`
 * runtime hook), through the SessionManager.
 *
 * The session layer only reports WHAT happened after it is durable (the
 * viewing/focus/switch DECISION lives in the host's notification-decider):
 * a settled turn (done/failed fresh event) and a newly-waiting
 * permission/question each fire EXACTLY ONE event, carrying the bell copy
 * (summary / messageId), the session name fallback, and the authoritative
 * viewing flag. Hidden sessions (mini agents) and archived ones never fire.
 *
 * Run: `bun test packages/server-core/src/sessions/reminder-events.test.ts`
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { StoredSession } from '@polo-ai/shared/sessions'
import type { Message } from '@polo-ai/core/types'
import { createManagedSession, SessionManager, setSessionRuntimeHooks, type SessionReminderEvent } from './SessionManager.ts'
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId } = await import('../handlers/rpc/trusted-product-space-account')
import { setNotificationCenterRoot } from './notification-center.ts'

const SPACE = 'space-reminder'
const ACCOUNT_A = 'acc-reminder'
const WS_ID = 'ws_reminder'

type ManagedRecord = ReturnType<typeof createManagedSession>
const sessionsOf = (sm: SessionManager) =>
  (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions

describe('SessionManager reminder events (POO-468)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }
  let reminderEvents: SessionReminderEvent[]

  const seed = (input: {
    id: string
    accountId?: string
    productSpaceId?: string
    hasUnread?: boolean
    isProcessing?: boolean
    hidden?: boolean
    isArchived?: boolean
    name?: string
    needsAttention?: boolean
    needsKind?: 'permission' | 'question' | 'credential'
    needsSummary?: string
    messages?: Array<Partial<Message>>
    turnStartFinalMessageId?: string
  }): ManagedRecord => {
    const stored = {
      id: input.id,
      workspaceRootPath: workspace.rootPath,
      name: input.name ?? input.id,
      productSpaceId: input.productSpaceId ?? SPACE,
      accountId: input.accountId ?? ACCOUNT_A,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      lastMessageAt: Date.now(),
      messages: (input.messages ?? []).map(m => ({
        id: m.id ?? `m-${input.id}`,
        role: m.role ?? 'assistant',
        content: m.content ?? '',
        timestamp: Date.now(),
      })),
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, contextTokens: 0 },
    } as unknown as StoredSession
    const managed = createManagedSession(stored as never, workspace as never, { messagesLoaded: true })
    if (input.hasUnread !== undefined) managed.hasUnread = input.hasUnread
    if (input.isProcessing) managed.isProcessing = true
    if (input.hidden !== undefined) managed.hidden = input.hidden
    if (input.isArchived !== undefined) managed.isArchived = input.isArchived
    if (input.needsAttention !== undefined) {
      managed.needsAttention = input.needsAttention
      managed.needsKind = input.needsKind
      managed.needsSummary = input.needsSummary
    }
    if (input.turnStartFinalMessageId !== undefined) managed.turnStartFinalMessageId = input.turnStartFinalMessageId
    sessionsOf(sm).set(input.id, managed)
    return managed
  }

  const pendingMap = () => (sm as unknown as {
    pendingPermissionRequests: Map<string, { sessionId: string; type?: string }>
  }).pendingPermissionRequests

  const setNeedsAttention = (managed: ManagedRecord, kind: 'permission' | 'question' | 'credential', summary: string) =>
    (sm as unknown as {
      setNeedsAttention(m: ManagedRecord, kind: 'permission' | 'question' | 'credential', summary: string): Promise<void>
    }).setNeedsAttention(managed, kind, summary)

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-reminder-'))
    setNotificationCenterRoot(join(tmpRoot, 'nt-root'))
    workspace = { id: WS_ID, name: 'Reminder', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    setSyncTrustedProductSpaceAccountId(ACCOUNT_A)
    setRuntimeActiveProductSpaceAccount(ACCOUNT_A)
    setRuntimeActiveProductSpace(SPACE)
    reminderEvents = []
    setSessionRuntimeHooks({
      updateBadgeCount: () => {},
      onReminderEvent: (event) => reminderEvents.push(event),
    })
  })

  afterEach(() => {
    setNotificationCenterRoot(null)
    setSessionRuntimeHooks({ updateBadgeCount: () => {}, onReminderEvent: () => {} })
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('a newly-waiting permission fires exactly one reminder fact (kind/summary/ids carried)', async () => {
    const managed = seed({ id: 'rem-perm', name: '权限会话' })
    pendingMap().set('rem-perm-req', { sessionId: managed.id, type: 'bash' })

    await setNeedsAttention(managed, 'permission', '运行 bash?')

    expect(reminderEvents.length).toBe(1)
    expect(reminderEvents[0]).toMatchObject({
      sessionId: managed.id,
      workspaceId: WS_ID,
      kind: 'permission',
      sessionName: '权限会话',
      isViewing: false,
    })
    expect(reminderEvents[0]!.summary).toContain('bash')
  })

  it('a watched conversation still reports the FACT — with isViewing=true (the host decides)', async () => {
    const managed = seed({ id: 'rem-viewed' })
    pendingMap().set('rem-viewed-req', { sessionId: managed.id, type: 'bash' })
    sm.setActiveViewingSession(managed.id, WS_ID, 'tok-rem-viewed')

    await setNeedsAttention(managed, 'permission', '运行 bash?')

    expect(reminderEvents.length).toBe(1)
    expect(reminderEvents[0]!.isViewing).toBe(true)
  })

  it('a no-change waiting stamp (same kind+summary) does not fire again', async () => {
    const managed = seed({ id: 'rem-dup' })
    pendingMap().set('rem-dup-req', { sessionId: managed.id, type: 'bash' })

    await setNeedsAttention(managed, 'permission', '运行 bash?')
    await setNeedsAttention(managed, 'permission', '运行 bash?')

    expect(reminderEvents.length).toBe(1)
  })

  it('hidden sessions (mini agents) never fire; archived ones neither', async () => {
    const hidden = seed({ id: 'rem-hidden', hidden: true })
    pendingMap().set('rem-hidden-req', { sessionId: hidden.id, type: 'bash' })
    await setNeedsAttention(hidden, 'permission', 'run?')
    expect(reminderEvents.length).toBe(0)

    const archived = seed({ id: 'rem-archived', isArchived: true })
    pendingMap().set('rem-archived-req', { sessionId: archived.id, type: 'bash' })
    await setNeedsAttention(archived, 'permission', 'run?')
    expect(reminderEvents.length).toBe(0)
  })

  it('a question handoff fires exactly once despite the pre-stamp (the shared tail fires it)', async () => {
    const managed = seed({ id: 'rem-question', needsAttention: false })
    const request = {
      requestId: `q-${managed.id}`,
      sessionId: managed.id,
      createdAt: Date.now(),
      questions: [{ question: '继续用 A 还是 B？' }],
      invocationSource: 'desktop',
    } as never
    managed.pendingQuestion = request
    // The question paths PRE-STAMP (their durable commit carries the fields).
    ;(sm as unknown as {
      markNeedsAttentionInMemory(m: ManagedRecord, kind: 'question', summary: string): boolean
    }).markNeedsAttentionInMemory.call(sm, managed, 'question', (sm as unknown as {
      deriveQuestionNeedsSummary(request: unknown): string
    }).deriveQuestionNeedsSummary.call(sm, request))

    await (sm as unknown as {
      handoffAfterQuestionCommitted(m: ManagedRecord, request: unknown, toolMsg: undefined): Promise<void>
    }).handoffAfterQuestionCommitted(managed, request, undefined)

    expect(reminderEvents.length).toBe(1)
    expect(reminderEvents[0]!.kind).toBe('question')
    expect(managed.needsAttention).toBe(true)
  })

  it('a settled turn fires the fresh fact: done with the final message id, failed from the error row', async () => {
    // A completed turn with a NEW final assistant message and nobody watching.
    // (createManagedSession starts every record with an EMPTY message array —
    // messages arrive via the same override the turn path populates.)
    const done = seed({ id: 'rem-done', name: '做完会话', hasUnread: false, isProcessing: false })
    done.messages = [
      { id: 'rem-done-u', role: 'user', content: '写个周报', timestamp: Date.now() },
      { id: 'rem-done-a', role: 'assistant', content: '周报写好了', timestamp: Date.now(), isIntermediate: false },
    ] as Message[]
    await (sm as unknown as {
      onProcessingStopped(id: string, reason: 'complete'): Promise<void>
    }).onProcessingStopped('rem-done', 'complete')

    const doneEvent = reminderEvents.find(e => e.sessionId === done.id)
    expect(doneEvent).toBeDefined()
    expect(doneEvent!.kind).toBe('done')
    expect(doneEvent!.messageId).toBe('rem-done-a')
    expect(doneEvent!.summary).toContain('周报')
    expect(doneEvent!.isViewing).toBe(false)
    expect(done.hasUnread).toBe(true)
  })

  // Review m5 (POO-468): a repeat completion over an ALREADY-unread session
  // refreshes the lastFresh row / badge but fires no second reminder — one
  // conversation = one live reminder (「同一对话算 1 件」).
  it('consecutive completions while still unread fire exactly ONE reminder (review m5)', async () => {
    const repeat = seed({ id: 'rem-repeat', name: '连做会话', hasUnread: false, isProcessing: false })
    repeat.messages = [
      { id: 'rem-repeat-u', role: 'user', content: '写周报', timestamp: Date.now() },
      { id: 'rem-repeat-a1', role: 'assistant', content: '第一版好了', timestamp: Date.now(), isIntermediate: false },
    ] as Message[]
    await (sm as unknown as {
      onProcessingStopped(id: string, reason: 'complete'): Promise<void>
    }).onProcessingStopped('rem-repeat', 'complete')

    expect(reminderEvents.length).toBe(1)
    expect(reminderEvents[0]!.kind).toBe('done')
    expect((reminderEvents[0]!.summary as string)).toContain('第一版')
    expect(repeat.hasUnread).toBe(true)

    // Second completion, still nobody watching: the fresh row advances…
    repeat.messages = [
      ...repeat.messages,
      { id: 'rem-repeat-u2', role: 'user', content: '再改一版', timestamp: Date.now() },
      { id: 'rem-repeat-a2', role: 'assistant', content: '第二版好了', timestamp: Date.now(), isIntermediate: false },
    ] as Message[]
    await (sm as unknown as {
      onProcessingStopped(id: string, reason: 'complete'): Promise<void>
    }).onProcessingStopped('rem-repeat', 'complete')

    // …but NO second reminder fires — the badge/lastFresh carry the update.
    expect(reminderEvents.length).toBe(1)
    expect(repeat.hasUnread).toBe(true)
    expect(repeat.lastFresh?.messageId).toBe('rem-repeat-a2')
  })

  it('a failed turn reports 没跑成 (kind=failed), not 有新回复 — NT-CHNL-06', async () => {
    const failed = seed({ id: 'rem-failed', name: '失败会话', hasUnread: false, isProcessing: false })
    failed.messages = [
      { id: 'rem-failed-u', role: 'user', content: '跑一下', timestamp: Date.now() },
      { id: 'rem-failed-e', role: 'error', content: 'API 超时：上游无响应', timestamp: Date.now() },
    ] as Message[]
    await (sm as unknown as {
      onProcessingStopped(id: string, reason: 'error'): Promise<void>
    }).onProcessingStopped('rem-failed', 'error')

    const failedEvent = reminderEvents.find(e => e.sessionId === failed.id)
    expect(failedEvent).toBeDefined()
    expect(failedEvent!.kind).toBe('failed')
    expect(failedEvent!.messageId).toBe('rem-failed-e')
    expect(failedEvent!.summary).toContain('超时')
  })

  // BUG-2 (POO-467/468 E2E): the REAL failure shape — typed_error / plain
  // error end the generator without a complete event and without throwing,
  // so the turn settles through the finally block with 'interrupted' and
  // stopRequested still false. It must fire the same 没跑成 fact.
  it('a worker-crash turn (interrupted settle, no stop request, trailing error row) fires the failed fact too', async () => {
    const crashed = seed({ id: 'rem-crashed', name: '崩溃会话', hasUnread: false, isProcessing: false })
    crashed.messages = [
      { id: 'rem-crashed-u', role: 'user', content: '跑一下', timestamp: Date.now() },
      { id: 'rem-crashed-e', role: 'error', content: '会话后端已退出：session_worker_exited', timestamp: Date.now() },
    ] as Message[]

    await (sm as unknown as {
      onProcessingStopped(id: string, reason: 'interrupted'): Promise<void>
    }).onProcessingStopped('rem-crashed', 'interrupted')

    const crashedEvent = reminderEvents.find(e => e.sessionId === crashed.id)
    expect(crashedEvent).toBeDefined()
    expect(crashedEvent!.kind).toBe('failed')
    expect(crashedEvent!.messageId).toBe('rem-crashed-e')
    expect(crashedEvent!.summary).toContain('session_worker_exited')
    expect(crashed.hasUnread).toBe(true)
  })

  it('the user\'s own interrupted stop never fires a fact — even over an error row (BUG-2 counterpart)', async () => {
    const stopped = seed({ id: 'rem-stopped', name: '停止会话', hasUnread: false, isProcessing: false })
    stopped.messages = [
      { id: 'rem-stopped-u', role: 'user', content: '跑一下', timestamp: Date.now() },
      { id: 'rem-stopped-e', role: 'error', content: 'API 超时', timestamp: Date.now() },
    ] as Message[]
    stopped.stopRequested = true

    await (sm as unknown as {
      onProcessingStopped(id: string, reason: 'interrupted'): Promise<void>
    }).onProcessingStopped('rem-stopped', 'interrupted')

    expect(reminderEvents.length).toBe(0)
    expect(stopped.hasUnread).toBe(false)
  })

  it('a turn the user watched settles silently — no reminder fact at all', async () => {
    const watched = seed({ id: 'rem-watched', hasUnread: false, isProcessing: false })
    watched.messages = [
      { id: 'rem-watched-u', role: 'user', content: 'hi', timestamp: Date.now() },
      { id: 'rem-watched-a', role: 'assistant', content: 'hello', timestamp: Date.now(), isIntermediate: false },
    ] as Message[]
    sm.setActiveViewingSession('rem-watched', WS_ID, 'tok-rem-watched')

    await (sm as unknown as {
      onProcessingStopped(id: string, reason: 'complete'): Promise<void>
    }).onProcessingStopped('rem-watched', 'complete')

    expect(reminderEvents.length).toBe(0)
    // Watched ⇒ read: the event never enters the bell either (467 rule).
  })
})
