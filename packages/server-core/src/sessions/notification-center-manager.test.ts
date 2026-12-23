/**
 * POO-467 — notification center through the SessionManager.
 *
 * Pins the main-process bell state machine against a TEMP workspace (never
 * the real user store): the fresh→seen move on read (进了那个对话也算看过),
 * markNotificationsSeen (panel eye rule / 全部已读), the aggregate's groups
 * and one-row-per-session rule, account/space isolation, the 「等你处理」
 * set/clear lifecycle, and the stale-safe active-viewing clear (A5). The
 * POO-467 review round adds: the permission-card lifecycle at turn end (B1),
 * the question push (B2), message-scoped seen identity (B3), the viewing
 * token race (M1 — per-token CAS in the token ownership model), the single
 * badge formula (M2), the watched-session bell skip (M3), the global seen
 * merge (M5), and the sweep/stop semantics (m3/m5). The 整合修复 round adds
 * the window-focus attention layer (失焦＝不看了, FOCUS-1/2/3) and its
 * replay semantics on top of the token set; the 整合修复二轮 adds FOCUS-4
 * (失焦完成 → 回焦收敛已读 → 离开不再响的完整回路).
 *
 * Run: `bun test packages/server-core/src/sessions/notification-center-manager.test.ts`
 */
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { StoredSession } from '@polo-ai/shared/sessions'
import type { Message } from '@polo-ai/core/types'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { createManagedSession, SessionManager, setSessionRuntimeHooks } from './SessionManager.ts'
// The review-fix describe exercises the INTERNAL emit paths, whose scope is
// derived from the trusted runtime fence (same setup as
// pending-title-generation.test.ts).
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId } = await import('../handlers/rpc/trusted-product-space-account')
import {
  SEEN_LEDGER_CAP,
  markSeen as ledgerMarkSeen,
  readSeenEntries,
  setNotificationCenterRoot,
} from './notification-center.ts'

const SPACE = 'space-nt-center'
const ACCOUNT_A = 'acc-nt-a'
const ACCOUNT_B = 'acc-nt-b'
const WS_ID = 'ws_nt'

type ManagedRecord = ReturnType<typeof createManagedSession>
const sessionsOf = (sm: SessionManager) =>
  (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions

describe('SessionManager notification center (POO-467)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-nt-center-'))
    setNotificationCenterRoot(join(tmpRoot, 'nt-root'))
    workspace = { id: WS_ID, name: 'NT Center', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
  })

  afterEach(() => {
    setNotificationCenterRoot(null)
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function seed(input: {
    id: string
    accountId?: string
    productSpaceId?: string
    hasUnread?: boolean
    isProcessing?: boolean
    needsAttention?: boolean
    needsKind?: 'permission' | 'question' | 'credential'
    needsSummary?: string
    lastFresh?: { kind: 'done' | 'failed'; summary: string; messageId?: string; at: number }
    // Stamped via `as never` in the tests — only identity matters here.
    pendingQuestion?: unknown
    pendingAuthRequest?: unknown
    messages?: Array<Partial<Message>>
    name?: string
    /** M5: seed the session into a SECOND workspace (its own ledger root). */
    workspace?: { id: string; name: string; rootPath: string; createdAt: number }
  }): ManagedRecord {
    const targetWorkspace = input.workspace ?? workspace
    const stored = {
      id: input.id,
      workspaceRootPath: targetWorkspace.rootPath,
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
    const managed = createManagedSession(stored as never, targetWorkspace as never, { messagesLoaded: true })
    if (input.hasUnread !== undefined) managed.hasUnread = input.hasUnread
    if (input.isProcessing) managed.isProcessing = true
    if (input.needsAttention !== undefined) {
      managed.needsAttention = input.needsAttention
      managed.needsKind = input.needsKind
      managed.needsSummary = input.needsSummary
    }
    if (input.lastFresh) managed.lastFresh = input.lastFresh
    if (input.pendingQuestion) managed.pendingQuestion = input.pendingQuestion as never
    if (input.pendingAuthRequest) managed.pendingAuthRequest = input.pendingAuthRequest as never
    sessionsOf(sm).set(input.id, managed)
    return managed
  }

  it('markSessionRead moves the fresh event into the seen ledger (进了那个对话也算看过)', async () => {
    seed({
      id: 'nt-read-move',
      hasUnread: true,
      lastFresh: { kind: 'done', summary: '做完了：草稿已写好', messageId: 'm-final', at: 1000 },
    })

    await sm.markSessionRead('nt-read-move')
    const managed = sessionsOf(sm).get('nt-read-move')!
    expect(managed.hasUnread).toBe(false)
    expect(managed.lastFresh).toBeUndefined()

    const snapshot = sm.getNotificationCenter({ productSpaceId: SPACE, accountId: ACCOUNT_A })
    expect(snapshot.fresh.length).toBe(0)
    expect(snapshot.seen.length).toBe(1)
    expect(snapshot.seen[0]!.sessionId).toBe('nt-read-move')
    expect(snapshot.seen[0]!.messageId).toBe('m-final')
    expect(snapshot.seen[0]!.seenAt).toBeGreaterThan(0)
  })

  it('markNotificationsSeen (panel eye rule / 全部已读) clears unread and lands seen rows', async () => {
    seed({ id: 'nt-eye-1', hasUnread: true, lastFresh: { kind: 'done', summary: 'a', at: 1000 } })
    seed({ id: 'nt-eye-2', hasUnread: true, lastFresh: { kind: 'failed', summary: 'b', at: 2000 } })
    seed({ id: 'nt-eye-live', hasUnread: true, isProcessing: true, lastFresh: { kind: 'done', summary: 'busy', at: 3000 } })

    const result = await sm.markNotificationsSeen(['nt-eye-1', 'nt-eye-2', 'nt-eye-live'], {
      productSpaceId: SPACE, accountId: ACCOUNT_A,
    })
    // A processing session has nothing visible to have seen.
    expect(result.marked).toEqual(['nt-eye-1', 'nt-eye-2'])

    const snapshot = sm.getNotificationCenter({ productSpaceId: SPACE, accountId: ACCOUNT_A })
    expect(snapshot.fresh.length).toBe(0)
    expect(snapshot.needs.length).toBe(0)
    expect(snapshot.seen.map(s => s.sessionId)).toEqual(['nt-eye-2', 'nt-eye-1'])
    // 没跑成排在做完了前面 (fresh ordering), newest-first within a kind.
  })

  it('the aggregate groups: needs first (one row per session), fresh (failed first), running counts only', () => {
    seed({ id: 'nt-run', hasUnread: false, isProcessing: true })
    seed({
      id: 'nt-needs',
      hasUnread: true,
      needsAttention: true,
      needsKind: 'question',
      needsSummary: '按含税还是不含税？',
      lastFresh: { kind: 'done', summary: 'old', at: 500 },
      // A needs row requires a LIVE pending card — a header flag without one
      // is stale (crash ate the clear) and must not ring.
      pendingQuestion: { requestId: 'q-1', sessionId: 'nt-needs', createdAt: Date.now(), questions: [], invocationSource: 'desktop' } as never,
    })
    seed({ id: 'nt-stale-flag', hasUnread: false, needsAttention: true, needsKind: 'permission', needsSummary: 'stale' })
    seed({ id: 'nt-failed', hasUnread: true, lastFresh: { kind: 'failed', summary: '网络中断', at: 3000 } })
    seed({ id: 'nt-done', hasUnread: true, lastFresh: { kind: 'done', summary: '写好了', at: 4000 } })
    seed({ id: 'nt-hidden', hasUnread: true, lastFresh: { kind: 'done', summary: 'x', at: 5000 }, productSpaceId: 'space-other' })

    const snapshot = sm.getNotificationCenter({ productSpaceId: SPACE, accountId: ACCOUNT_A })
    // Needs wins over fresh for the SAME conversation (one row).
    expect(snapshot.needs.map(n => n.sessionId)).toEqual(['nt-needs'])
    expect(snapshot.needs[0]!.kind).toBe('question')
    expect(snapshot.fresh.map(f => f.sessionId)).toEqual(['nt-failed', 'nt-done'])
    expect(snapshot.runningCount).toBe(1)
    // Other-space session is invisible.
    expect([...snapshot.needs, ...snapshot.fresh].some(i => i.sessionId === 'nt-hidden')).toBe(false)
  })

  it('the seen ledger caps at 20 through markNotificationsSeen (K5-A)', async () => {
    for (let i = 0; i < SEEN_LEDGER_CAP + 5; i++) {
      seed({ id: `nt-cap-${i}`, hasUnread: true, lastFresh: { kind: 'done', summary: `s${i}`, at: 1000 + i } })
    }
    await sm.markNotificationsSeen(
      Array.from({ length: SEEN_LEDGER_CAP + 5 }, (_, i) => `nt-cap-${i}`),
      { productSpaceId: SPACE, accountId: ACCOUNT_A },
    )
    const snapshot = sm.getNotificationCenter({ productSpaceId: SPACE, accountId: ACCOUNT_A })
    expect(snapshot.seen.length).toBe(SEEN_LEDGER_CAP)
    // The earliest-seen ones dropped.
    expect(snapshot.seen.some(s => s.sessionId === 'nt-cap-0')).toBe(false)
    expect(snapshot.seen.some(s => s.sessionId === `nt-cap-${SEEN_LEDGER_CAP + 4}`)).toBe(true)
  })

  it('fresh/seen are isolated per account: a replaced account never sees the predecessor rows', async () => {
    seed({ id: 'nt-a', accountId: ACCOUNT_A, hasUnread: true, lastFresh: { kind: 'done', summary: 'a', at: 1000 } })
    seed({ id: 'nt-b', accountId: ACCOUNT_B, hasUnread: true, lastFresh: { kind: 'done', summary: 'b', at: 2000 } })
    await sm.markNotificationsSeen(['nt-a'], { productSpaceId: SPACE, accountId: ACCOUNT_A })

    const snapA = sm.getNotificationCenter({ productSpaceId: SPACE, accountId: ACCOUNT_A })
    const snapB = sm.getNotificationCenter({ productSpaceId: SPACE, accountId: ACCOUNT_B })
    expect(snapA.fresh.map(f => f.sessionId)).toEqual([])
    expect(snapA.seen.map(s => s.sessionId)).toEqual(['nt-a'])
    expect(snapB.fresh.map(f => f.sessionId)).toEqual(['nt-b'])
    expect(snapB.seen.length).toBe(0)
  })

  it('the unread summary counts needs-attention sessions too (badge = 未看新动态＋等你处理)', () => {
    seed({
      id: 'nt-sum-1',
      needsAttention: true,
      needsKind: 'permission',
      // Needs counts only with a LIVE pending card (stale-flag defense).
      pendingAuthRequest: { requestId: 'auth-1' } as never,
    })
    seed({ id: 'nt-sum-2', hasUnread: true })
    seed({ id: 'nt-sum-stale', needsAttention: true, needsKind: 'permission', needsSummary: 'stale' })
    const summary = sm.getUnreadSummary({ productSpaceId: SPACE, accountId: ACCOUNT_A })
    expect(summary.totalUnreadSessions).toBe(2)
    expect(summary.byWorkspace[WS_ID]).toBe(2)
  })

  it('needs-attention lifecycle: survives a turn end while pending, clears when nothing is left', async () => {
    const seeded = seed({ id: 'nt-need', needsAttention: false })
    // Land an initial record so the persistence asserts below read real bytes.
    ;(sm as unknown as { persistSession(m: ManagedRecord): void }).persistSession(seeded)
    await (sm as unknown as { flushSession(id: string): Promise<void> }).flushSession('nt-need')
    const storage = (sm as unknown as {
      sessionStorage: { getSessionFilePath(root: string, id: string): string }
    }).sessionStorage
    const recordPath = storage.getSessionFilePath(tmpRoot, 'nt-need')
    const readHeader = () => JSON.parse(readFileSync(recordPath, 'utf-8').split('\n')[0]!) as Record<string, unknown>

    const setNeeds = (sm as unknown as {
      setNeedsAttention(m: ManagedRecord, kind: 'question', summary: string): Promise<void>
    }).setNeedsAttention.bind(sm)
    await setNeeds(seeded, 'question', '有个问题：口径按哪个？')
    expect(seeded.needsAttention).toBe(true)
    // The set is durable (persistSession + flush inside setNeedsAttention).
    expect(readHeader().needsAttention).toBe(true)

    // The turn ends but the question handoff IS the waiting state — the red
    // row stays (spec: 等你处理没有「看过」，处理完才消).
    seeded.pendingQuestion = { requestId: 'q-1', sessionId: 'nt-need', createdAt: Date.now(), questions: [], invocationSource: 'desktop' } as never
    await (sm as unknown as {
      recomputeNeedsAttentionAfterTurnEnd(m: ManagedRecord): Promise<void>
    }).recomputeNeedsAttentionAfterTurnEnd(seeded)
    expect(seeded.needsAttention).toBe(true)

    // The user answers — nothing pending anymore → cleared in memory (the
    // resume turn's own end persists it; the aggregate stops counting it
    // immediately via the live-pending defense).
    seeded.pendingQuestion = undefined
    await (sm as unknown as {
      recomputeNeedsAttentionAfterResponse(sessionId: string): Promise<void>
    }).recomputeNeedsAttentionAfterResponse('nt-need')
    expect(seeded.needsAttention).toBe(false)
    expect(seeded.needsKind).toBeUndefined()

    // The aggregate already stopped counting the (now stale) header flag.
    const snapshot = sm.getNotificationCenter({ productSpaceId: SPACE, accountId: ACCOUNT_A })
    expect(snapshot.needs.length).toBe(0)

    // A RESTART repair: a fresh load of the record drops the stale flag.
    const fresh = createManagedSession(
      { ...seeded, pendingQuestion: undefined } as never,
      workspace as never,
      { messagesLoaded: false },
    )
    sessionsOf(sm).set('nt-need-reloaded', fresh)
    const reloaded = await sm.getSession('nt-need-reloaded')
    expect((reloaded as unknown as { needsAttention?: boolean } | null)?.needsAttention ?? false).toBe(false)
  })

  it('clearActiveViewingSessionFor never clobbers a newer binding (A5 stale-clear guard, token form)', () => {
    // Token ownership model: each registration carries the shell's fresh
    // per-view token.
    sm.setActiveViewingSession('nt-view-a', WS_ID, 'tok-view-a')
    // The user switches; the stale clear from the OLD chat page must be a no-op.
    sm.setActiveViewingSession('nt-view-b', WS_ID, 'tok-view-b')
    sm.clearActiveViewingSessionFor('nt-view-a', WS_ID)
    // Still bound to the newer session: verified via the private token map —
    // the stale clear removed A's own token and never touched B's.
    const tokens = (sm as unknown as {
      activeViewingTokens: Map<string, { sessionId: string; workspaceId: string }>
    }).activeViewingTokens
    expect(tokens.get('tok-view-b')).toMatchObject({ sessionId: 'nt-view-b' })
    expect(tokens.get('tok-view-a')).toBeUndefined()
    // The matching clear works.
    sm.clearActiveViewingSessionFor('nt-view-b', WS_ID)
    expect(tokens.get('tok-view-b')).toBeUndefined()
  })

  it('failed-turn fresh builders: error row wins with its own message id', () => {
    const seeded = seed({ id: 'nt-fail-builder' })
    // createManagedSession starts every record with an empty message array
    // (messages arrive via overrides, as the turn path populates them).
    seeded.messages = [
      { id: 'm-assistant', role: 'assistant', content: '部分完成的内容', timestamp: Date.now(), isIntermediate: false },
      { id: 'm-error', role: 'error', content: '网络连接中断，请重试', timestamp: Date.now() },
    ] as Message[]
    const buildFailed = (sm as unknown as {
      buildFailedFresh(m: ManagedRecord): { kind: 'done' | 'failed'; summary: string; messageId?: string }
    }).buildFailedFresh.bind(sm)
    const fresh = buildFailed(seeded)
    expect(fresh.kind).toBe('failed')
    expect(fresh.messageId).toBe('m-error')
    expect(fresh.summary).toBe('网络连接中断，请重试')
  })
})

describe('POO-467 review fixes (B1/B2/B3/M1/M2/M3/M5/m3/m5)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }
  let bellEvents: Array<{ channel: string; payload: unknown }>
  let badgeCalls: Array<{ count: number; hasNeeds?: boolean }>

  const seed = (input: {
    id: string
    accountId?: string
    productSpaceId?: string
    hasUnread?: boolean
    isProcessing?: boolean
    needsAttention?: boolean
    needsKind?: 'permission' | 'question' | 'credential'
    needsSummary?: string
    lastFresh?: { kind: 'done' | 'failed'; summary: string; messageId?: string; at: number }
    pendingQuestion?: unknown
    pendingAuthRequest?: unknown
    messages?: Array<Partial<Message>>
    name?: string
    workspace?: { id: string; name: string; rootPath: string; createdAt: number }
  }): ManagedRecord => {
    const targetWorkspace = input.workspace ?? workspace
    const stored = {
      id: input.id,
      workspaceRootPath: targetWorkspace.rootPath,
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
    const managed = createManagedSession(stored as never, targetWorkspace as never, { messagesLoaded: true })
    if (input.hasUnread !== undefined) managed.hasUnread = input.hasUnread
    if (input.isProcessing) managed.isProcessing = true
    if (input.needsAttention !== undefined) {
      managed.needsAttention = input.needsAttention
      managed.needsKind = input.needsKind
      managed.needsSummary = input.needsSummary
    }
    if (input.lastFresh) managed.lastFresh = input.lastFresh
    if (input.pendingQuestion) managed.pendingQuestion = input.pendingQuestion as never
    if (input.pendingAuthRequest) managed.pendingAuthRequest = input.pendingAuthRequest as never
    sessionsOf(sm).set(input.id, managed)
    return managed
  }

  /** A LIVE pending question stamped for `id` (the waiting state's live card). */
  const liveQuestion = (id: string) => ({
    requestId: `q-${id}`,
    sessionId: id,
    createdAt: Date.now(),
    questions: [],
    invocationSource: 'desktop',
  } as never)

  const pendingMap = () => (sm as unknown as {
    pendingPermissionRequests: Map<string, { sessionId: string; type?: string; browserScope?: unknown }>
  }).pendingPermissionRequests

  const bellSnapshots = () => bellEvents.filter(e => e.channel === RPC_CHANNELS.sessions.NOTIFICATION_CENTER_CHANGED)

  const snap = () => sm.getNotificationCenter({ productSpaceId: SPACE, accountId: ACCOUNT_A })

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-nt-review-'))
    setNotificationCenterRoot(join(tmpRoot, 'nt-root'))
    workspace = { id: WS_ID, name: 'NT Review', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    // The internal emit paths derive their scope from the trusted fence.
    setSyncTrustedProductSpaceAccountId(ACCOUNT_A)
    setRuntimeActiveProductSpaceAccount(ACCOUNT_A)
    setRuntimeActiveProductSpace(SPACE)
    bellEvents = []
    sm.setEventSink(((channel: string, _target: unknown, payload: unknown) => {
      bellEvents.push({ channel, payload })
    }) as never)
    badgeCalls = []
    setSessionRuntimeHooks({ updateBadgeCount: (count: number, meta?: { hasNeeds?: boolean }) => {
      badgeCalls.push({ count, hasNeeds: meta?.hasNeeds })
    } })
  })

  afterEach(() => {
    setNotificationCenterRoot(null)
    setSessionRuntimeHooks({ updateBadgeCount: () => {} })
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  // --- B1: the permission card dies with its turn ---

  it('B1 permission lifecycle: a card still up at turn end clears (挂起→回合结束→清)', async () => {
    const managed = seed({ id: 'nt-perm-end', needsAttention: false })
    ;(sm as unknown as { persistSession(m: ManagedRecord): void }).persistSession(managed)
    await (sm as unknown as { flushSession(id: string): Promise<void> }).flushSession(managed.id)
    // The card went out (generic 'bash' request) — the bell waits.
    pendingMap().set('perm-end-req', { sessionId: managed.id, type: 'bash' })
    await (sm as unknown as {
      setNeedsAttention(m: ManagedRecord, kind: 'permission', summary: string): Promise<void>
    }).setNeedsAttention(managed, 'permission', '运行 bash?')
    expect(managed.needsAttention).toBe(true)
    expect(snap().needs.map(n => n.sessionId)).toEqual([managed.id])

    // The turn ends — the agent that presented the card is gone.
    await (sm as unknown as {
      onProcessingStopped(id: string, reason: 'complete'): Promise<void>
    }).onProcessingStopped(managed.id, 'complete')

    expect(pendingMap().has('perm-end-req')).toBe(false)
    expect(managed.needsAttention).toBe(false)
    expect(snap().needs.length).toBe(0)
  })

  it('B1 permission lifecycle: answering the card clears (应答→清)', async () => {
    const managed = seed({ id: 'nt-perm-answer', needsAttention: false })
    ;(sm as unknown as { persistSession(m: ManagedRecord): void }).persistSession(managed)
    await (sm as unknown as { flushSession(id: string): Promise<void> }).flushSession(managed.id)
    ;(managed as unknown as { agent?: unknown }).agent = { respondToPermission: () => {} }
    pendingMap().set('perm-answer-req', { sessionId: managed.id, type: 'bash' })
    await (sm as unknown as {
      setNeedsAttention(m: ManagedRecord, kind: 'permission', summary: string): Promise<void>
    }).setNeedsAttention(managed, 'permission', '运行 bash?')
    expect(snap().needs.length).toBe(1)

    const responded = sm.respondToPermission(managed.id, 'perm-answer-req', true, false)
    expect(responded).toBe(true)
    expect(pendingMap().has('perm-answer-req')).toBe(false)
    expect(managed.needsAttention).toBe(false)
    expect(snap().needs.length).toBe(0)
  })

  it('B1 permission lifecycle: a user stop clears (停止→清)', async () => {
    const managed = seed({ id: 'nt-perm-stop', needsAttention: false, hasUnread: false })
    ;(sm as unknown as { persistSession(m: ManagedRecord): void }).persistSession(managed)
    await (sm as unknown as { flushSession(id: string): Promise<void> }).flushSession(managed.id)
    pendingMap().set('perm-stop-generic', { sessionId: managed.id, type: 'bash' })
    await (sm as unknown as {
      setNeedsAttention(m: ManagedRecord, kind: 'permission', summary: string): Promise<void>
    }).setNeedsAttention(managed, 'permission', '运行 bash?')

    // The stop's terminal path (what the 5s fallback and the drained
    // generator both land on).
    await (sm as unknown as {
      onProcessingStopped(id: string, reason: 'interrupted'): Promise<void>
    }).onProcessingStopped(managed.id, 'interrupted')

    expect(managed.needsAttention).toBe(false)
    expect(pendingMap().has('perm-stop-generic')).toBe(false)
    expect(snap().needs.length).toBe(0)
  })

  it('B1: the turn-end sweep leaves the GATED entries alone (publish/browser resolve through their own gates)', async () => {
    seed({ id: 'nt-perm-gated', hasUnread: false })
    pendingMap().set('perm-gated-publish', { sessionId: 'nt-perm-gated', type: 'publish_confirm' })
    pendingMap().set('perm-gated-browser', { sessionId: 'nt-perm-gated', type: 'browser_action', browserScope: {} as never })

    await (sm as unknown as {
      onProcessingStopped(id: string, reason: 'complete'): Promise<void>
    }).onProcessingStopped('nt-perm-gated', 'complete')

    expect(pendingMap().has('perm-gated-publish')).toBe(true)
    expect(pendingMap().has('perm-gated-browser')).toBe(true)
    pendingMap().delete('perm-gated-publish')
    pendingMap().delete('perm-gated-browser')
  })

  // --- B2: the question paths reach the bell ---

  it('B2: a question handoff pushes the bell aggregate even when the waiting stamp pre-landed', async () => {
    const managed = seed({ id: 'nt-question-push', needsAttention: false })
    ;(sm as unknown as { persistSession(m: ManagedRecord): void }).persistSession(managed)
    await (sm as unknown as { flushSession(id: string): Promise<void> }).flushSession(managed.id)
    const request = liveQuestion(managed.id)
    managed.pendingQuestion = request
    // The question paths PRE-STAMP the in-memory waiting state (the durable
    // commit carries it) — setNeedsAttention's change guard is a no-op. The
    // stamp uses the SAME derived summary the handoff will re-derive.
    const derivedSummary = (sm as unknown as {
      deriveQuestionNeedsSummary(request: unknown): string
    }).deriveQuestionNeedsSummary.call(sm, request)
    const stamped = (sm as unknown as {
      markNeedsAttentionInMemory(m: ManagedRecord, kind: 'question', summary: string): boolean
    }).markNeedsAttentionInMemory.call(sm, managed, 'question', derivedSummary)
    expect(stamped).toBe(true)
    const before = bellSnapshots().length

    await (sm as unknown as {
      handoffAfterQuestionCommitted(
        m: ManagedRecord,
        request: unknown,
        toolMsg: undefined,
      ): Promise<void>
    }).handoffAfterQuestionCommitted(managed, request, undefined)

    // WITHOUT the fix this is 0 — the pre-stamp swallowed the push.
    expect(bellSnapshots().length).toBe(before + 1)
    // The aggregate shows the red waiting row and the badge goes red.
    const snapshot = snap()
    expect(snapshot.needs.map(n => n.sessionId)).toEqual([managed.id])
    expect(snapshot.needs[0]!.kind).toBe('question')
    expect(badgeCalls.at(-1)).toMatchObject({ count: 1, hasNeeds: true })
  })

  // --- B3: identity is (sessionId, messageId) ---

  it('B3: a repeated conversation — the new event stays fresh beside the old seen row', () => {
    // The conversation's PREVIOUS event is already in the seen ledger.
    ledgerMarkSeen({
      accountId: ACCOUNT_A,
      workspaceRoot: tmpRoot,
      entries: [{
        sessionId: 'nt-reuse',
        kind: 'done',
        summary: '旧事件',
        messageId: 'm-old',
        at: 500,
        seenAt: 600,
        title: '重复的对话',
        productSpaceId: SPACE,
      }],
    })
    // The SAME conversation now has a NEW unread event.
    seed({ id: 'nt-reuse', hasUnread: true, lastFresh: { kind: 'done', summary: '新事件', messageId: 'm-new', at: 9000 } })

    const snapshot = snap()
    // The new event is a live fresh row — NOT swallowed by the old seen row.
    expect(snapshot.fresh).toHaveLength(1)
    expect(snapshot.fresh[0]).toMatchObject({ sessionId: 'nt-reuse', messageId: 'm-new' })
    // The old row stays in 「看过的」.
    expect(snapshot.seen).toHaveLength(1)
    expect(snapshot.seen[0]).toMatchObject({ sessionId: 'nt-reuse', messageId: 'm-old' })
  })

  it('B3: the same event listed as live AND seen collapses to the live row only', () => {
    seed({ id: 'nt-dup', hasUnread: true, lastFresh: { kind: 'failed', summary: '没跑成', messageId: 'm-dup', at: 7000 } })
    // The ledger also holds THAT event (unread was re-armed over a seen one).
    ledgerMarkSeen({
      accountId: ACCOUNT_A,
      workspaceRoot: tmpRoot,
      entries: [{
        sessionId: 'nt-dup',
        kind: 'failed',
        summary: '没跑成',
        messageId: 'm-dup',
        at: 7000,
        seenAt: 7500,
        title: 'nt-dup',
        productSpaceId: SPACE,
      }],
    })

    const snapshot = snap()
    expect(snapshot.fresh.map(f => f.sessionId)).toEqual(['nt-dup'])
    // The duplicate is filtered: the same event is never listed twice.
    expect(snapshot.seen).toHaveLength(0)
  })

  // --- M1: the viewing race (token form) ---
  // POO-467 merge note: main pinned this race with a generation/epoch CAS on
  // its per-workspace single binding. The token ownership model supersedes
  // that mechanism — every registration carries the shell's fresh per-view
  // token and the CAS clear resolves per-token — so the SAME scenarios are
  // pinned against the token set below.

  it('M1: a cleared token stays dead and only its FRESH successor token binds (per-token CAS)', () => {
    seed({ id: 'nt-view-m1' })
    const tokens = (sm as unknown as {
      activeViewingTokens: Map<string, { sessionId: string; workspaceId: string }>
    }).activeViewingTokens

    // The shell registers the view with its fresh per-view token...
    sm.setActiveViewingSession('nt-view-m1', WS_ID, 'tok-m1')
    expect(tokens.get('tok-m1')).toMatchObject({ sessionId: 'nt-view-m1' })
    // ...and the clear lands during the awaited registration (the user
    // already looked away).
    sm.clearActiveViewingSessionFor('nt-view-m1', WS_ID)
    expect(tokens.get('tok-m1')).toBeUndefined()

    // The stale token stays dead — nothing resurrects a binding the user
    // cleared. A re-registration mints a NEW token (shell single-emitter
    // contract), and only that fresh token binds.
    sm.setActiveViewingSession('nt-view-m1', WS_ID, 'tok-m1-next')
    expect(tokens.get('tok-m1-next')).toMatchObject({ sessionId: 'nt-view-m1' })
    expect(tokens.get('tok-m1')).toBeUndefined()
  })

  it('M1 residual race: A\'s stale clear resolves per-token — setB\'s binding is never touched (首次进入会话)', () => {
    seed({ id: 'nt-view-m1a' })
    seed({ id: 'nt-view-m1b' })
    const tokens = (sm as unknown as {
      activeViewingTokens: Map<string, { sessionId: string; workspaceId: string }>
    }).activeViewingTokens

    // setA lands first (first entry into the workspace — nothing bound yet).
    sm.setActiveViewingSession('nt-view-m1a', WS_ID, 'tok-m1a')
    expect(tokens.get('tok-m1a')).toMatchObject({ sessionId: 'nt-view-m1a' })

    // The user switches to B: setB carries ITS OWN fresh token and binds
    // beside A's still-registered token (the token set is multi-view).
    sm.setActiveViewingSession('nt-view-m1b', WS_ID, 'tok-m1b')
    expect(tokens.get('tok-m1b')).toMatchObject({ sessionId: 'nt-view-m1b' })

    // A's stale clear arrives AFTER setB bound: A's own token CAS resolves
    // independently — B's binding is never touched, and the user is NOT
    // bound back to A.
    sm.clearActiveViewingSession('tok-m1a', 'nt-view-m1a', WS_ID)
    expect(tokens.get('tok-m1a')).toBeUndefined()
    expect(tokens.get('tok-m1b')).toMatchObject({ sessionId: 'nt-view-m1b' })

    // A repeated stale clear is an inert no-op (token CAS miss).
    sm.clearActiveViewingSession('tok-m1a', 'nt-view-m1a', WS_ID)
    expect(tokens.get('tok-m1b')).toMatchObject({ sessionId: 'nt-view-m1b' })
  })

  // --- M2: ONE badge formula ---

  it('M2: the summary broadcast badges with the bell aggregate formula (processing not counted, red needs live cards)', () => {
    // A processing session whose unread flag is still set: the bell says
    // 正在跑不算 — the legacy unread-summary count would have said 1.
    seed({ id: 'nt-badge-running', hasUnread: true, isProcessing: true })
    // A stale waiting flag without a LIVE card must not paint the badge red.
    seed({ id: 'nt-badge-stale', needsAttention: true, needsKind: 'permission', needsSummary: 'stale' })

    ;(sm as unknown as { emitUnreadSummaryChanged(): void }).emitUnreadSummaryChanged()
    expect(badgeCalls.at(-1)).toMatchObject({ count: 0, hasNeeds: false })

    // A LIVE waiting card counts and turns the badge red.
    seed({ id: 'nt-badge-needs', needsAttention: true, needsKind: 'question', pendingQuestion: liveQuestion('nt-badge-needs') })
    ;(sm as unknown as { emitUnreadSummaryChanged(): void }).emitUnreadSummaryChanged()
    expect(badgeCalls.at(-1)).toMatchObject({ count: 1, hasNeeds: true })
  })

  // --- M3: a watched conversation does not ring ---

  it('M3: a viewed conversation leaves the bell and returns when the viewing clears', async () => {
    const managed = seed({
      id: 'nt-viewed',
      needsAttention: true,
      needsKind: 'permission',
      needsSummary: '运行 bash?',
      pendingQuestion: undefined,
    })
    ;(sm as unknown as { persistSession(m: ManagedRecord): void }).persistSession(managed)
    await (sm as unknown as { flushSession(id: string): Promise<void> }).flushSession(managed.id)
    // A permission card presented WHILE the user watches the conversation.
    pendingMap().set('viewed-perm-req', { sessionId: managed.id, type: 'bash' })
    await (sm as unknown as {
      setNeedsAttention(m: ManagedRecord, kind: 'permission', summary: string): Promise<void>
    }).setNeedsAttention(managed, 'permission', '运行 bash?')
    expect(snap().needs).toHaveLength(1)
    const pushesBefore = bellSnapshots().length

    // The user is LOOKING at it — the row is noise until they look away.
    sm.setActiveViewingSession(managed.id, WS_ID, 'tok-viewed')
    expect(snap().needs).toHaveLength(0)
    // The set re-broadcast (the panel drops the row without a push it would
    // never receive).
    expect(bellSnapshots().length).toBe(pushesBefore + 1)

    // Looking away (blur / unmount) — the conversation rings again.
    sm.clearActiveViewingSessionFor(managed.id, WS_ID)
    expect(snap().needs.map(n => n.sessionId)).toEqual([managed.id])
    expect(bellSnapshots().length).toBe(pushesBefore + 2)
    pendingMap().delete('viewed-perm-req')
  })

  // --- M5: the seen merge is global ---

  it('M5: seen rows merge globally across workspace roots — one 20 cap, space-filtered, newest seen first', () => {
    const rootB = join(tmpRoot, 'second-root')
    const workspaceB = { id: 'ws_nt_b', name: 'NT B', rootPath: rootB, createdAt: Date.now() }
    // 21 entries in root A's ledger (older seen) + 5 in root B's (newer seen)
    // → the GLOBAL newest-20 all come from root B; a cross-space entry in
    // root B's file (newest of all) is filtered before the cap.
    const rootAEntries = Array.from({ length: SEEN_LEDGER_CAP + 1 }, (_, i) => ({
      sessionId: `nt-m5-a-${i}`,
      kind: 'done' as const,
      summary: `a${i}`,
      messageId: `ma-${i}`,
      at: 1000 + i,
      seenAt: 1000 + i,
      title: `A${i}`,
      productSpaceId: SPACE,
    }))
    const rootBEntries = Array.from({ length: 6 }, (_, i) => ({
      sessionId: `nt-m5-b-${i}`,
      kind: 'done' as const,
      summary: `b${i}`,
      messageId: `mb-${i}`,
      at: 5000 + i,
      seenAt: 5000 + i,
      title: `B${i}`,
      // The LAST entry belongs to another space sharing this workspace root.
      productSpaceId: i === 5 ? 'space-other' : SPACE,
    }))
    ledgerMarkSeen({ accountId: ACCOUNT_A, workspaceRoot: tmpRoot, entries: rootAEntries })
    ledgerMarkSeen({ accountId: ACCOUNT_A, workspaceRoot: rootB, entries: rootBEntries })

    // Sessions exist in both roots so the aggregate reads BOTH ledger files.
    seed({ id: 'nt-m5-probe-a', workspace })
    seed({ id: 'nt-m5-probe-b', workspace: workspaceB })

    const snapshot = snap()
    expect(snapshot.seen).toHaveLength(SEEN_LEDGER_CAP)
    // Newest seen first across BOTH files; the cross-space row (seenAt 5005,
    // the newest) is gone, and the global cap dropped the OLDEST rows —
    // root A's seenAt 1000..1005 (a-0..a-5) fall out before any B row does.
    expect(snapshot.seen[0]).toMatchObject({ sessionId: 'nt-m5-b-4' })
    expect(snapshot.seen.some(s => s.sessionId === 'nt-m5-b-5')).toBe(false)
    expect(snapshot.seen.some(s => s.sessionId === 'nt-m5-a-0')).toBe(false)
    expect(snapshot.seen.some(s => s.sessionId === 'nt-m5-a-5')).toBe(false)
    expect(snapshot.seen.some(s => s.sessionId === 'nt-m5-a-6')).toBe(true)
    expect(snapshot.seen.some(s => s.sessionId === 'nt-m5-a-20')).toBe(true)
  })

  // --- m3: the sweep is the same "seen" act ---

  it('m3: markAllSessionsRead moves the fresh event into the seen ledger like the panel mark', async () => {
    seed({ id: 'nt-sweep', hasUnread: true, lastFresh: { kind: 'done', summary: '做完了', messageId: 'm-sweep', at: 4000 } })

    await sm.markAllSessionsRead(WS_ID, { productSpaceId: SPACE, accountId: ACCOUNT_A, workspaceId: WS_ID })

    const managed = sessionsOf(sm).get('nt-sweep')!
    expect(managed.hasUnread).toBe(false)
    expect(managed.lastFresh).toBeUndefined()
    const snapshot = snap()
    expect(snapshot.fresh).toHaveLength(0)
    expect(snapshot.seen).toHaveLength(1)
    expect(snapshot.seen[0]).toMatchObject({ sessionId: 'nt-sweep', messageId: 'm-sweep' })
  })

  // --- m5: the user's own stop never mints a 「没跑成」 row ---

  it('m5: the stop-fallback turn outcome settles as interrupted — no fresh row, no unread (驱 cancelProcessing 的 5 秒兜底)', async () => {
    const managed = seed({ id: 'nt-stop-fallback', hasUnread: false })
    ;(sm as unknown as { persistSession(m: ManagedRecord): void }).persistSession(managed)
    await (sm as unknown as { flushSession(id: string): Promise<void> }).flushSession(managed.id)
    // The 5s fallback fires on a USER stop whose generator hung: the turn
    // carries transcript content but settles via the interrupted reason.
    managed.messages = [
      { id: 'm-partial', role: 'assistant', content: '写了一半的内容', timestamp: Date.now(), isIntermediate: false },
    ] as Message[]
    // The stubbed agent absorbs the soft interrupt but never drains —
    // isProcessing stays on and ONLY the SessionManager's 5s fallback
    // (cancelProcessing → onProcessingStopped('interrupted')) can settle
    // the turn.
    let forceAborts = 0
    ;(managed as unknown as { agent?: unknown }).agent = {
      forceAbort: () => { forceAborts++ },
    }
    managed.stopRequested = true
    managed.isProcessing = true

    // Drive the REAL cancelProcessing entry: the previous version called
    // onProcessingStopped directly and never exercised the 5s fallback.
    jest.useFakeTimers()
    try {
      await sm.cancelProcessing(managed.id)
      expect(forceAborts).toBe(1)
      expect(managed.stopRequested).toBe(true)
      expect(managed.isProcessing).toBe(true) // the generator is still hung

      jest.advanceTimersByTime(5_000)
      // The fallback's onProcessingStopped is fire-and-forget async —
      // drain its microtasks before asserting the settlement.
      for (let i = 0; i < 10; i++) await Promise.resolve()

      expect(managed.isProcessing).toBe(false) // the fallback settled the turn
      expect(managed.hasUnread).toBe(false)
      expect(managed.lastFresh).toBeUndefined()
      const snapshot = snap()
      expect(snapshot.fresh).toHaveLength(0)
    } finally {
      jest.useRealTimers()
    }
  })

  // --- BUG-2 (POO-467/468 E2E): a real failed turn reaches the bell ---
  // typed_error / plain error END the generator naturally (no complete event,
  // no thrown exception), so the send's finally block settles the turn with
  // onProcessingStopped('interrupted') while stopRequested is still false.
  // That shape is 「没跑成」— unread + lastFresh(kind=failed, error copy) —
  // NOT the user's own stop.

  it('BUG-2: an interrupted settlement WITHOUT a stop request whose transcript ends on the error row marks unread + failed fresh (real failure, not user stop)', async () => {
    const managed = seed({ id: 'nt-crash-failed', hasUnread: false, isProcessing: true })
    ;(sm as unknown as { persistSession(m: ManagedRecord): void }).persistSession(managed)
    await (sm as unknown as { flushSession(id: string): Promise<void> }).flushSession(managed.id)
    // The transcript the worker-crash path leaves behind: the error event's
    // role:'error' row is the LAST row (processEvent pushed it before the
    // generator died without a complete event).
    managed.messages = [
      { id: 'nt-crash-u', role: 'user', content: '跑一下', timestamp: Date.now() },
      { id: 'nt-crash-e', role: 'error', content: '会话后端已退出: session_worker_exited', timestamp: Date.now() },
    ] as Message[]
    // NO stop request armed — nobody asked to stop; the backend just died.
    managed.stopRequested = false

    await (sm as unknown as {
      onProcessingStopped(id: string, reason: 'interrupted'): Promise<void>
    }).onProcessingStopped('nt-crash-failed', 'interrupted')

    expect(managed.isProcessing).toBe(false)
    expect(managed.hasUnread).toBe(true)
    expect(managed.lastFresh).toMatchObject({
      kind: 'failed',
      messageId: 'nt-crash-e',
    })
    expect(managed.lastFresh?.summary).toContain('session_worker_exited')
    const snapshot = snap()
    expect(snapshot.fresh.map(f => f.sessionId)).toEqual(['nt-crash-failed'])
    expect(snapshot.fresh[0]!.kind).toBe('failed')
    // Badge counts the failed row (neutral, no needs flag).
    expect(badgeCalls.at(-1)).toMatchObject({ count: 1, hasNeeds: false })
    // The bell aggregate push went out.
    expect(bellSnapshots().length).toBeGreaterThan(0)
  })

  it('BUG-2: an interrupted settlement WITH the stop request armed stays silent even over an error row (user stop wins)', async () => {
    const managed = seed({ id: 'nt-stop-over-error', hasUnread: false, isProcessing: true })
    ;(sm as unknown as { persistSession(m: ManagedRecord): void }).persistSession(managed)
    await (sm as unknown as { flushSession(id: string): Promise<void> }).flushSession(managed.id)
    managed.messages = [
      { id: 'nt-stop-u', role: 'user', content: '跑一下', timestamp: Date.now() },
      { id: 'nt-stop-e', role: 'error', content: 'API 超时', timestamp: Date.now() },
    ] as Message[]
    // The user DID stop this turn (cancelProcessing armed the request; the
    // 5s fallback included) — interrupted stays the user's own stop, no
    // 「没跑成」 row, no unread.
    managed.stopRequested = true

    await (sm as unknown as {
      onProcessingStopped(id: string, reason: 'interrupted'): Promise<void>
    }).onProcessingStopped('nt-stop-over-error', 'interrupted')

    expect(managed.hasUnread).toBe(false)
    expect(managed.lastFresh).toBeUndefined()
    const snapshot = snap()
    expect(snapshot.fresh).toHaveLength(0)
  })
})

// --- POO-467 整合修复: 失焦＝不看了 (attention vs ownership) ---
// The bell's 「正在看」 used to answer "a viewing token exists" — after the
// token-ownership merge a token survives every look-away (it is OWNERSHIP,
// feeding the leak-fix return chain), so completions/pending cards while the
// user is switched away or the window is closed stayed silent and broke the
// spec's visible promises (spec.md :69 补充二 / :76 / :84). The fix records
// each token's OWNING WINDOW at registration (RPC ctx webContentsId) and the
// bell now answers 「token 活 且 所属窗口有焦点」; the host window-manager's
// focus/blur/closed events drive the attention set (setWindowFocused) and
// every effective change replays the aggregate (M3 semantics for the focus
// dimension). The tests below pin the three user-visible scenarios; the
// ownership chain (gated handback / quit fallback) is pinned elsewhere
// (agent-subprocess-leak-repro) and untouched.
describe('POO-467 整合修复: window-focus attention (失焦＝不看了)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }
  let bellEvents: Array<{ channel: string; payload: unknown }>
  let badgeCalls: Array<{ count: number; hasNeeds?: boolean }>
  let reminderEvents: Array<{ sessionId: string; kind: string; isViewing: boolean }>

  const seed = (input: { id: string; hasUnread?: boolean }): ManagedRecord => {
    const stored = {
      id: input.id,
      workspaceRootPath: workspace.rootPath,
      name: input.id,
      productSpaceId: SPACE,
      accountId: ACCOUNT_A,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      lastMessageAt: Date.now(),
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, contextTokens: 0 },
    } as unknown as StoredSession
    const managed = createManagedSession(stored as never, workspace as never, { messagesLoaded: true })
    if (input.hasUnread !== undefined) managed.hasUnread = input.hasUnread
    sessionsOf(sm).set(input.id, managed)
    return managed
  }

  const pendingMap = () => (sm as unknown as {
    pendingPermissionRequests: Map<string, { sessionId: string; type?: string }>
  }).pendingPermissionRequests

  const setNeedsAttention = (managed: ManagedRecord, summary: string) =>
    (sm as unknown as {
      setNeedsAttention(m: ManagedRecord, kind: 'permission', summary: string): Promise<void>
    }).setNeedsAttention(managed, 'permission', summary)

  const onProcessingStopped = (id: string, reason: 'complete' | 'interrupted') =>
    (sm as unknown as {
      onProcessingStopped(id: string, reason: 'complete' | 'interrupted'): Promise<void>
    }).onProcessingStopped(id, reason)

  const tokens = () => (sm as unknown as {
    activeViewingTokens: Map<string, { sessionId: string; workspaceId: string; webContentsId?: number }>
  }).activeViewingTokens

  const snap = () => sm.getNotificationCenter({ productSpaceId: SPACE, accountId: ACCOUNT_A })
  const bellSnapshots = () => bellEvents.filter(e => e.channel === RPC_CHANNELS.sessions.NOTIFICATION_CENTER_CHANGED)

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-nt-focus-'))
    setNotificationCenterRoot(join(tmpRoot, 'nt-root'))
    workspace = { id: WS_ID, name: 'NT Focus', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    setSyncTrustedProductSpaceAccountId(ACCOUNT_A)
    setRuntimeActiveProductSpaceAccount(ACCOUNT_A)
    setRuntimeActiveProductSpace(SPACE)
    bellEvents = []
    badgeCalls = []
    reminderEvents = []
    sm.setEventSink(((channel: string, _target: unknown, payload: unknown) => {
      bellEvents.push({ channel, payload })
    }) as never)
    setSessionRuntimeHooks({
      updateBadgeCount: (count: number, meta?: { hasNeeds?: boolean }) => {
        badgeCalls.push({ count, hasNeeds: meta?.hasNeeds })
      },
      onReminderEvent: (event) => reminderEvents.push(event as never),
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

  it('FOCUS-1 (补充二) an auth card pending while the window blurs rings red at once — the row appears on the blur replay', async () => {
    const managed = seed({ id: 'nt-blur-needs' })
    pendingMap().set('nt-blur-needs-req', { sessionId: managed.id, type: 'bash' })
    await setNeedsAttention(managed, '运行 bash?')
    // Nobody viewing: the unhandled card rings.
    expect(snap().needs.map(n => n.sessionId)).toEqual([managed.id])

    // The user is LOOKING at it: window 11 focused, its token registered —
    // the row is noise and drops (with the replay push).
    sm.setActiveViewingSession(managed.id, WS_ID, 'tok-blur-needs', 11)
    sm.setWindowFocused(11, true)
    expect(snap().needs).toHaveLength(0)

    // 失焦 (switch away / hide) — attention gone, the OWNING-WINDOW token
    // stays registered: the unhandled card rings red AT ONCE (spec :69 —
    // 提醒看你在不在看，状态看事实), no further event needed. The blur's
    // attention change itself REPLAYS the aggregate exactly once (M3
    // semantics — the row appears on that push).
    const pushesBefore = bellSnapshots().length
    sm.setWindowFocused(11, false)
    expect(snap().needs.map(n => n.sessionId)).toEqual([managed.id])
    expect(badgeCalls.at(-1)).toMatchObject({ count: 1, hasNeeds: true })
    expect(bellSnapshots().length).toBe(pushesBefore + 1)
  })

  it('FOCUS-2 (spec :84) completing while the window is blurred leaves with isViewing=false — the system-notification half — and the ownership token stays', async () => {
    const done = seed({ id: 'nt-blur-done', hasUnread: false })
    done.messages = [
      { id: 'nt-blur-done-u', role: 'user', content: '写个周报', timestamp: Date.now() },
      { id: 'nt-blur-done-a', role: 'assistant', content: '第一版写好了', timestamp: Date.now(), isIntermediate: false },
    ] as Message[]
    sm.setActiveViewingSession(done.id, WS_ID, 'tok-blur-done', 12)
    sm.setWindowFocused(12, true)

    // Watched completion: read at once, nothing rings, no reminder fact.
    await onProcessingStopped('nt-blur-done', 'complete')
    expect(done.hasUnread).toBe(false)
    expect(reminderEvents).toHaveLength(0)

    // The user switches away (blur) — ownership untouched (the return chain
    // must still see the token; only the ATTENTION disappeared).
    sm.setWindowFocused(12, false)
    expect(tokens().get('tok-blur-done')).toMatchObject({ sessionId: done.id, workspaceId: WS_ID, webContentsId: 12 })

    // Completion while NOT looking: unread + lastFresh, and the reminder
    // fact leaves with isViewing=false — the host decider turns that into a
    // system notification when no Polo window is focused (关窗后跑完也要
    // 提醒, spec :84; pinned end-to-end in notifications-routing.isolated).
    done.messages = [
      ...done.messages,
      { id: 'nt-blur-done-a2', role: 'assistant', content: '第二版写好了', timestamp: Date.now(), isIntermediate: false },
    ] as Message[]
    await onProcessingStopped('nt-blur-done', 'complete')
    expect(done.hasUnread).toBe(true)
    expect(reminderEvents.at(-1)).toMatchObject({ sessionId: done.id, kind: 'done', isViewing: false })
  })

  it('FOCUS-3 回焦＝又在看: refocusing the window drops the needs row and restores silence', async () => {
    const managed = seed({ id: 'nt-refocus' })
    pendingMap().set('nt-refocus-req', { sessionId: managed.id, type: 'bash' })
    await setNeedsAttention(managed, '运行 bash?')
    sm.setActiveViewingSession(managed.id, WS_ID, 'tok-refocus', 13)
    // The window is blurred (no focus event yet): the card rings.
    expect(snap().needs.map(n => n.sessionId)).toEqual([managed.id])
    expect(badgeCalls.at(-1)).toMatchObject({ count: 1, hasNeeds: true })

    // 回焦 — the row drops at once and the badge goes quiet again.
    const pushesBefore = bellSnapshots().length
    sm.setWindowFocused(13, true)
    expect(snap().needs).toHaveLength(0)
    expect(badgeCalls.at(-1)).toMatchObject({ count: 0, hasNeeds: false })
    expect(bellSnapshots().length).toBe(pushesBefore + 1)
  })

  it('FOCUS-4 (整合修复二轮) 完整回路: 失焦完成 → 回焦收敛已读（有「看过的」留底）→ 离开后不再响', async () => {
    const done = seed({ id: 'nt-focus4', hasUnread: false })
    done.messages = [
      { id: 'nt-focus4-u', role: 'user', content: '写个周报', timestamp: Date.now() },
      { id: 'nt-focus4-a', role: 'assistant', content: '第一版写好了', timestamp: Date.now(), isIntermediate: false },
    ] as Message[]
    sm.setActiveViewingSession(done.id, WS_ID, 'tok-focus4', 14)
    sm.setWindowFocused(14, true)

    // 失焦期间完成（FOCUS-2 已钉住的一半）：不再在看 → 未读 + lastFresh，
    // 提醒事实带 isViewing=false。
    sm.setWindowFocused(14, false)
    done.messages = [
      ...done.messages,
      { id: 'nt-focus4-a2', role: 'assistant', content: '第二版写好了', timestamp: Date.now(), isIntermediate: false },
    ] as Message[]
    await onProcessingStopped('nt-focus4', 'complete')
    expect(done.hasUnread).toBe(true)
    expect(done.lastFresh).toBeTruthy()
    expect(reminderEvents.at(-1)).toMatchObject({ sessionId: done.id, kind: 'done', isViewing: false })

    // 回焦（含播种路径同款入口）：复用注册路径的已读规则——不在处理且有未读
    // → markSessionRead，再重播。hasUnread 收敛为 false，fresh 事件移入
    // seen 账本（进了那个对话也算看过）。
    const pushesBefore = bellSnapshots().length
    sm.setWindowFocused(14, true)
    expect(done.hasUnread).toBe(false)
    expect(done.lastFresh).toBeUndefined()
    expect(snap().fresh).toHaveLength(0)
    expect(snap().seen.map(s => s.sessionId)).toContain(done.id)
    expect(badgeCalls.at(-1)).toMatchObject({ count: 0, hasNeeds: false })
    expect(bellSnapshots().length).toBe(pushesBefore + 1)

    // 离开（token CAS clear）：没有未读也没有 fresh —— 不再响；seen 行留下
    // 但那是熄灭的留底，不进徽标。
    sm.clearActiveViewingSession('tok-focus4', done.id, WS_ID)
    expect(snap().fresh).toHaveLength(0)
    expect(snap().needs).toHaveLength(0)
    expect(badgeCalls.at(-1)).toMatchObject({ count: 0, hasNeeds: false })
  })
})
