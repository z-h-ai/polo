/**
 * POO-467 整合修复 — the RPC-level set/clear interleaving on the viewing
 * token registration.
 *
 * The setActiveViewing command parks its binding behind
 * `await sessionManager.getSession(sessionId)` (loadMessagesFromDisk async
 * window). A clear for the SAME token that lands inside that window used to
 * no-op against the not-yet-bound token and the late set then bound it —
 * a registration the user had already left, pinned "watching" forever. The
 * fix tombstones every clear arrival (bounded LRU): tokens are
 * single-registration (the shell mints a fresh one per view change), so a
 * set arriving after its own clear is an out-of-order replay and must bind
 * nothing — neither its dead registration nor the successor's set(B).
 *
 * 整合修复二轮 adds the RPC wiring contracts on top: the window claim rides
 * into the attention criteria ONLY when the host wires a focus source
 * (windowManager recognizes the window — remote servers keep the legacy
 * 「注册＝在看」 semantics), and the server-owned client binding follows a
 * registration that actually took effect (a tombstoned late set must not
 * drag it off the successor — cf. main 7b9996272).
 *
 * Run: `bun test packages/server-core/src/handlers/rpc/__tests__/viewing-token-interleaving.test.ts`
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { HandlerFn, RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../../handler-deps'
import {
  resetProductSpaceExecutionRegistryForTests,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../trusted-product-space-account'
import { getClientActiveSession } from '../client-active-session'
import { setNotificationCenterRoot } from '../../../sessions/notification-center.ts'

const accountA = 'account-a'
const personalId = 'space-personal'
const WORKSPACE_ID = 'ws_viewing'

type Handler = (context: never, ...args: unknown[]) => unknown

// Imported AFTER the env seams are armed (repo convention for dynamic-import
// seams).
const { SessionManager, createManagedSession, setSessionRuntimeHooks } = await import('../../../sessions/SessionManager.ts')
const { registerSessionsHandlers } = await import('../sessions.ts')

type SessionManagerInstance = InstanceType<typeof SessionManager>
type ManagedSessionRecord = ReturnType<typeof createManagedSession>

describe('viewing token RPC set/clear interleaving (POO-467 整合修复)', () => {
  let tmpRoot: string
  let sm: SessionManagerInstance
  let handlers: Map<string, Handler>
  let server: RpcServer

  const context = { clientId: 'renderer', workspaceId: WORKSPACE_ID, webContentsId: 7, signal: new AbortController().signal }

  const tokensOf = () => (sm as unknown as {
    activeViewingTokens: Map<string, { sessionId: string; workspaceId: string; webContentsId?: number }>
  }).activeViewingTokens

  const tombstonesOf = () => (sm as unknown as { clearedViewingTokens: Map<string, true> }).clearedViewingTokens

  const seedSession = (id: string): ManagedSessionRecord => {
    const workspace = { id: WORKSPACE_ID, name: 'V', rootPath: tmpRoot, createdAt: Date.now() }
    const stored = {
      id,
      workspaceRootPath: tmpRoot,
      name: id,
      productSpaceId: personalId,
      accountId: accountA,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, contextTokens: 0 },
    }
    const managed = createManagedSession(stored, workspace as never, { messagesLoaded: true })
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, managed)
    return managed
  }

  const invoke = (channel: string, ...args: unknown[]) => {
    const handler = handlers.get(channel)
    if (!handler) throw new Error(`missing handler: ${channel}`)
    return handler(context as never, ...args)
  }

  /** Re-register the sessions handlers under DIFFERENT host deps (the handler map entries are overwritten). */
  const registerHandlersWith = (windowManager: unknown | undefined): void => {
    handlers = new Map()
    registerSessionsHandlers(server, {
      sessionManager: sm,
      platform: {
        logger: {
          info: () => {},
          warn: () => {},
          error: () => {},
          debug: () => {},
        },
      },
      ...(windowManager !== undefined ? { windowManager } : {}),
    } as unknown as HandlerDeps)
  }

  /** The local Electron host shape: windowManager recognizes window 7 (focus source wired). */
  let windowManagerStub: unknown

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'viewing-interleaving-'))
    resetProductSpaceExecutionRegistryForTests()
    setTrustedProductSpaceAccountProvider(async () => accountA)
    setSyncTrustedProductSpaceAccountId(accountA)
    setRuntimeActiveProductSpaceAccount(accountA)
    setRuntimeActiveProductSpace(personalId)
    setNotificationCenterRoot(join(tmpRoot, 'nt-root'))

    sm = new SessionManager()
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()

    server = {
      handle(channel: string, handler: HandlerFn) {
        handlers.set(channel, handler)
      },
      push() {},
      async invokeClient() {
        return null
      },
    } as unknown as RpcServer
    // 本地 Electron 宿主的形状：windowManager 认得窗口 7（焦点源已接线）。
    windowManagerStub = {
      getWorkspaceForWindow: () => null,
      getWindowByWebContentsId: (webContentsId: number) => (webContentsId === 7 ? { destroyed: false } : null),
    }
    registerHandlersWith(windowManagerStub)
  })

  afterEach(() => {
    setSessionRuntimeHooks({ updateBadgeCount: () => {}, onReminderEvent: () => {} })
    setNotificationCenterRoot(null)
    resetProductSpaceExecutionRegistryForTests()
    setSyncTrustedProductSpaceAccountId(null)
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('a clear landing in the setActiveViewing await window tombstoned the token — the late set binds nothing and the successor set(B) survives', async () => {
    seedSession('sess-late')
    seedSession('sess-b')

    // The shell registers the view: the set command starts and parks behind
    // the awaited getSession (its loadMessagesFromDisk window).
    const setPromise = invoke(RPC_CHANNELS.sessions.COMMAND, 'sess-late', {
      type: 'setActiveViewing',
      token: 'tok-late',
      workspaceId: WORKSPACE_ID,
    })
    // The clear lands INSIDE that window — the token is not bound yet, so
    // the CAS misses; the arrival still ends the registration (tombstone).
    await invoke(RPC_CHANNELS.sessions.COMMAND, 'sess-late', {
      type: 'clearActiveViewing',
      sessionId: 'sess-late',
      token: 'tok-late',
      workspaceId: WORKSPACE_ID,
    })
    // The parked set finally resolves — the late set must NOT resurrect the
    // dead registration.
    await setPromise
    expect(tokensOf().get('tok-late')).toBeUndefined()
    expect(tombstonesOf().has('tok-late')).toBe(true)

    // The successor view binds normally...
    await invoke(RPC_CHANNELS.sessions.COMMAND, 'sess-b', {
      type: 'setActiveViewing',
      token: 'tok-b',
      workspaceId: WORKSPACE_ID,
    })
    expect(tokensOf().get('tok-b')).toMatchObject({ sessionId: 'sess-b', workspaceId: WORKSPACE_ID, webContentsId: 7 })
    // ...and another late replay of the dead token neither revives nor
    // displaces it.
    sm.setActiveViewingSession('sess-late', WORKSPACE_ID, 'tok-late')
    expect(tokensOf().get('tok-late')).toBeUndefined()
    expect(tokensOf().get('tok-b')).toMatchObject({ sessionId: 'sess-b' })
  })

  it('the tombstone is a bounded LRU — the oldest dead token is evicted at the cap', () => {
    seedSession('sess-cap')
    for (let i = 0; i <= 200; i++) {
      sm.clearActiveViewingSession(`tok-cap-${i}`, 'sess-cap', WORKSPACE_ID)
    }
    expect(tombstonesOf().size).toBeLessThanOrEqual(200)
    expect(tombstonesOf().has('tok-cap-0')).toBe(false) // oldest evicted
    expect(tombstonesOf().has('tok-cap-200')).toBe(true) // newest kept
    // An evicted token can bind again (it is ancient history, not a live race).
    sm.setActiveViewingSession('sess-cap', WORKSPACE_ID, 'tok-cap-0')
    expect(tokensOf().get('tok-cap-0')).toMatchObject({ sessionId: 'sess-cap' })
  })

  // ------------------------------------------------------------------
  // 整合修复二轮 — RPC wiring contracts on top of the token model.
  // ------------------------------------------------------------------

  const onProcessingStopped = (id: string, reason: 'complete' | 'interrupted') =>
    (sm as unknown as {
      onProcessingStopped(id: string, reason: 'complete' | 'interrupted'): Promise<void>
    }).onProcessingStopped(id, reason)

  const seedCompletionMessages = (managed: ReturnType<typeof createManagedSession>): void => {
    managed.messages = [
      { id: `${managed.id}-u`, role: 'user', content: '写个周报', timestamp: Date.now() },
      { id: `${managed.id}-a`, role: 'assistant', content: '第一版写好了', timestamp: Date.now(), isIntermediate: false },
    ] as never
  }

  it('A: a host with NO focus source keeps 注册＝在看 — the RPC drops the window claim and the completion stays silent', async () => {
    // 远程 server：没有 windowManager，也就永远收不到 setWindowFocused。
    registerHandlersWith(undefined)
    const managed = seedSession('sess-remote')
    managed.hasUnread = false
    seedCompletionMessages(managed)
    const reminderEvents: Array<{ sessionId: string; kind: string; isViewing: boolean }> = []
    setSessionRuntimeHooks({ updateBadgeCount: () => {}, onReminderEvent: (event) => reminderEvents.push(event as never) })

    const registered = await invoke(RPC_CHANNELS.sessions.COMMAND, 'sess-remote', {
      type: 'setActiveViewing',
      token: 'tok-remote',
      workspaceId: WORKSPACE_ID,
    })
    // 注册生效且不带窗口认领 —— token 不进入注意力判据，回退「注册＝在看」。
    expect(registered).toBe(true)
    expect(tokensOf().get('tok-remote')).toMatchObject({ sessionId: 'sess-remote', workspaceId: WORKSPACE_ID })
    expect(tokensOf().get('tok-remote')?.webContentsId).toBeUndefined()

    // 完成回路：从未有过焦点推送，但注册即在看 → 完成静默（无假未读、无提醒）。
    await onProcessingStopped('sess-remote', 'complete')
    expect(managed.hasUnread).toBe(false)
    expect(managed.lastFresh).toBeUndefined()
    expect(reminderEvents).toHaveLength(0)
    expect(sm.getNotificationCenter({ productSpaceId: personalId, accountId: accountA }).fresh).toHaveLength(0)
  })

  it('A: a host WITH a focus source keeps the attention semantics — the token carries its window and a blurred completion still rings', async () => {
    const managed = seedSession('sess-local')
    managed.hasUnread = false
    seedCompletionMessages(managed)
    const reminderEvents: Array<{ sessionId: string; kind: string; isViewing: boolean }> = []
    setSessionRuntimeHooks({ updateBadgeCount: () => {}, onReminderEvent: (event) => reminderEvents.push(event as never) })

    await invoke(RPC_CHANNELS.sessions.COMMAND, 'sess-local', {
      type: 'setActiveViewing',
      token: 'tok-local',
      workspaceId: WORKSPACE_ID,
    })
    // 焦点源宿主：windowManager 认得窗口 7 → token 带上所属窗口（既有行为不受影响）。
    expect(tokensOf().get('tok-local')).toMatchObject({ sessionId: 'sess-local', webContentsId: 7 })

    // 在看完成 → 静默；失焦后完成 → 未读 + 提醒事实带 isViewing=false（FOCUS-2 的 RPC 侧同款）。
    sm.setWindowFocused(7, true)
    await onProcessingStopped('sess-local', 'complete')
    expect(managed.hasUnread).toBe(false)
    expect(reminderEvents).toHaveLength(0)

    sm.setWindowFocused(7, false)
    managed.messages = [
      ...(managed.messages as unknown as Array<Record<string, unknown>>),
      { id: 'sess-local-a2', role: 'assistant', content: '第二版写好了', timestamp: Date.now(), isIntermediate: false },
    ] as never
    await onProcessingStopped('sess-local', 'complete')
    expect(managed.hasUnread).toBe(true)
    expect(reminderEvents.at(-1)).toMatchObject({ sessionId: managed.id, kind: 'done', isViewing: false })
  })

  it('C: a late set(A) blocked by the tombstone cannot rebind the client either — the binding stays at the successor B', async () => {
    seedSession('sess-a2')
    seedSession('sess-b2')

    // set(A) 生效：client 绑定 A。
    const setA = await invoke(RPC_CHANNELS.sessions.COMMAND, 'sess-a2', {
      type: 'setActiveViewing',
      token: 'tok-a2',
      workspaceId: WORKSPACE_ID,
    })
    expect(setA).toBe(true)
    expect(getClientActiveSession('renderer', WORKSPACE_ID)).toBe('sess-a2')

    // clear(A)：墓碑落库，注册结束。
    await invoke(RPC_CHANNELS.sessions.COMMAND, 'sess-a2', {
      type: 'clearActiveViewing',
      sessionId: 'sess-a2',
      token: 'tok-a2',
      workspaceId: WORKSPACE_ID,
    })

    // 后继 set(B)：client 绑定移到 B。
    await invoke(RPC_CHANNELS.sessions.COMMAND, 'sess-b2', {
      type: 'setActiveViewing',
      token: 'tok-b2',
      workspaceId: WORKSPACE_ID,
    })
    expect(getClientActiveSession('renderer', WORKSPACE_ID)).toBe('sess-b2')

    // 迟到的 set(A) 重放（穿过 getSession await 窗口）：被墓碑挡下，
    // 既不复活绑定，也不把 client 绑定从 B 拖回 A（main 7b9996272 同款缺陷）。
    const lateSetA = await invoke(RPC_CHANNELS.sessions.COMMAND, 'sess-a2', {
      type: 'setActiveViewing',
      token: 'tok-a2',
      workspaceId: WORKSPACE_ID,
    })
    expect(lateSetA).toBe(false)
    expect(tokensOf().get('tok-a2')).toBeUndefined()
    expect(tombstonesOf().has('tok-a2')).toBe(true)
    expect(getClientActiveSession('renderer', WORKSPACE_ID)).toBe('sess-b2')
  })
})
