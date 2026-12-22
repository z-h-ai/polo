/**
 * POO-467 — notification center through the SessionManager.
 *
 * Pins the main-process bell state machine against a TEMP workspace (never
 * the real user store): the fresh→seen move on read (进了那个对话也算看过),
 * markNotificationsSeen (panel eye rule / 全部已读), the aggregate's groups
 * and one-row-per-session rule, account/space isolation, the 「等你处理」
 * set/clear lifecycle, and the stale-safe active-viewing clear (A5).
 *
 * Run: `bun test packages/server-core/src/sessions/notification-center-manager.test.ts`
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { StoredSession } from '@polo-ai/shared/sessions'
import type { Message } from '@polo-ai/core/types'
import { createManagedSession, SessionManager } from './SessionManager.ts'
import { SEEN_LEDGER_CAP, readSeenEntries, setNotificationCenterRoot } from './notification-center.ts'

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
  }): ManagedRecord {
    const stored = {
      id: input.id,
      workspaceRootPath: tmpRoot,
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
      productSpaceId: SPACE, accountId: ACCOUNT_A, workspaceId: WS_ID,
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
      { productSpaceId: SPACE, accountId: ACCOUNT_A, workspaceId: WS_ID },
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
    await sm.markNotificationsSeen(['nt-a'], { productSpaceId: SPACE, accountId: ACCOUNT_A, workspaceId: WS_ID })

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

  it('clearActiveViewingSessionFor never clobbers a newer binding (A5 stale-clear guard)', () => {
    sm.setActiveViewingSession('nt-view-a', WS_ID)
    // The user switches; the stale clear from the OLD chat page must be a no-op.
    sm.setActiveViewingSession('nt-view-b', WS_ID)
    sm.clearActiveViewingSessionFor('nt-view-a', WS_ID)
    // Still bound to the newer session: verified via the private map.
    const binding = (sm as unknown as { activeViewingSession: Map<string, string> }).activeViewingSession
    expect(binding.get(WS_ID)).toBe('nt-view-b')
    // The matching clear works.
    sm.clearActiveViewingSessionFor('nt-view-b', WS_ID)
    expect(binding.get(WS_ID)).toBeUndefined()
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
