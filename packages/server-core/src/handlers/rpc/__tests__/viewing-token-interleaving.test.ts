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

const accountA = 'account-a'
const personalId = 'space-personal'
const WORKSPACE_ID = 'ws_viewing'

type Handler = (context: never, ...args: unknown[]) => unknown

// Imported AFTER the env seams are armed (repo convention for dynamic-import
// seams).
const { SessionManager, createManagedSession } = await import('../../../sessions/SessionManager.ts')
const { registerSessionsHandlers } = await import('../sessions.ts')

type SessionManagerInstance = InstanceType<typeof SessionManager>

describe('viewing token RPC set/clear interleaving (POO-467 整合修复)', () => {
  let tmpRoot: string
  let sm: SessionManagerInstance
  let handlers: Map<string, Handler>

  const context = { clientId: 'renderer', workspaceId: WORKSPACE_ID, webContentsId: 7, signal: new AbortController().signal }

  const tokensOf = () => (sm as unknown as {
    activeViewingTokens: Map<string, { sessionId: string; workspaceId: string; webContentsId?: number }>
  }).activeViewingTokens

  const tombstonesOf = () => (sm as unknown as { clearedViewingTokens: Map<string, true> }).clearedViewingTokens

  const seedSession = (id: string): void => {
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
  }

  const invoke = (channel: string, ...args: unknown[]) => {
    const handler = handlers.get(channel)
    if (!handler) throw new Error(`missing handler: ${channel}`)
    return handler(context as never, ...args)
  }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'viewing-interleaving-'))
    resetProductSpaceExecutionRegistryForTests()
    setTrustedProductSpaceAccountProvider(async () => accountA)
    setSyncTrustedProductSpaceAccountId(accountA)
    setRuntimeActiveProductSpaceAccount(accountA)
    setRuntimeActiveProductSpace(personalId)

    sm = new SessionManager()
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()

    handlers = new Map()
    const server: RpcServer = {
      handle(channel: string, handler: HandlerFn) {
        handlers.set(channel, handler)
      },
      push() {},
      async invokeClient() {
        return null
      },
    } as unknown as RpcServer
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
      windowManager: {
        getWorkspaceForWindow: () => null,
      },
    } as unknown as HandlerDeps)
  })

  afterEach(() => {
    resetProductSpaceExecutionRegistryForTests()
    setSyncTrustedProductSpaceAccountId(null)
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('a clear landing in the setActiveViewing await window tomstoned the token — the late set binds nothing and the successor set(B) survives', async () => {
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
})
