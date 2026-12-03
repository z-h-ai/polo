import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve as resolvePath } from 'path'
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
import { setSearchPlatform } from '../../../services/search'
import type { PlatformServices } from '../../../runtime/platform'

// POO-254: SEARCH_CONTENT must scan the AUTHORITATIVE session directories of
// every in-scope, non-hidden session — including per-project stores — built
// as an ALLOWLIST before the rg scan, instead of scanning the legacy root
// and post-filtering. rg hits outside the allowlist are dropped even when
// ripgrep returns them.

const accountA = 'account-a'
const accountB = 'account-b'
const personalId = 'space-personal'
const WORKSPACE_ID = 'ws_test'

type Handler = (context: never, ...args: unknown[]) => unknown

// ---- Delegating module seams (armed per-test, real behavior by default) ----

const servicesModule = await import('@polo-ai/server-core/services')
const realSearchSessions = servicesModule.searchSessions
interface CapturedSearchCall {
  dirs: string | readonly string[]
  options: Record<string, unknown>
}
let capturedSearchCalls: CapturedSearchCall[] = []
let fakeSearchResults: Array<{ sessionId: string; matchCount: number; matches: unknown[] }> | null = null

mock.module('@polo-ai/server-core/services', () => ({
  ...servicesModule,
  searchSessions: async (query: string, dirs: string | readonly string[], options: Record<string, unknown>) => {
    capturedSearchCalls.push({ dirs, options })
    if (fakeSearchResults) return fakeSearchResults
    return realSearchSessions(query, dirs as never, options as never)
  },
}))

const sharedConfigModule = await import('@polo-ai/shared/config')
let fixtureRoot: string | null = null
mock.module('@polo-ai/shared/config', () => ({
  ...sharedConfigModule,
  getWorkspaceByNameOrId: (nameOrId: string) =>
    nameOrId === WORKSPACE_ID && fixtureRoot
      ? { id: WORKSPACE_ID, name: 'T', rootPath: fixtureRoot, createdAt: 0 }
      : null,
}))

// Imported AFTER the mock.module registrations so the handler binds to the
// patched registries (repo convention for dynamic-import seams).
const { SessionManager, createManagedSession } = await import('../../../sessions/SessionManager.ts')
const { registerSessionsHandlers } = await import('../sessions.ts')

type SessionManagerInstance = InstanceType<typeof SessionManager>

const repoRoot = resolvePath(import.meta.dir, '../../../../../../..')

describe('SEARCH_CONTENT trusted-scope allowlist scanning (POO-254)', () => {
  let tmpRoot: string
  let storage: InstanceType<typeof import('@polo-ai/shared/sessions/session-storage.ts').WorkspaceSessionStorage>
  let sm: SessionManagerInstance
  let handlers: Map<string, Handler>
  let signedInAccountId: string | null
  let getSessionsRootCalls: number

  const context = { clientId: 'renderer', workspaceId: WORKSPACE_ID, webContentsId: null, signal: new AbortController().signal }

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-search254-'))
    fixtureRoot = tmpRoot
    capturedSearchCalls = []
    fakeSearchResults = null
    getSessionsRootCalls = 0

    resetProductSpaceExecutionRegistryForTests()
    signedInAccountId = accountA
    setTrustedProductSpaceAccountProvider(async () => signedInAccountId)
    setSyncTrustedProductSpaceAccountId(accountA)
    setRuntimeActiveProductSpaceAccount(accountA)
    setRuntimeActiveProductSpace(personalId)

    const { WorkspaceSessionStorage } = await import('@polo-ai/shared/sessions/session-storage.ts')
    storage = new WorkspaceSessionStorage()
    sm = new SessionManager()
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()

    // Count getSessionsRoot calls — POO-254 removes the only SEARCH_CONTENT
    // caller; the method itself stays for interface stability.
    const realGetSessionsRoot = sm.getSessionsRoot.bind(sm)
    ;(sm as unknown as { getSessionsRoot: (workspaceId: string) => string | null }).getSessionsRoot = (
      workspaceId: string,
    ) => {
      getSessionsRootCalls++
      return realGetSessionsRoot(workspaceId)
    }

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

    // Real-rg fallback (test 1 runs the actual scan): resolve vendored ripgrep.
    setSearchPlatform({
      appRootPath: repoRoot,
      resourcesPath: '',
      isPackaged: false,
      appVersion: 'test',
      imageProcessor: {} as never,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    } as unknown as PlatformServices)
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
    fixtureRoot = null
    fakeSearchResults = null
  })

  function seedSession(input: {
    id: string
    productSpaceId?: string
    accountId?: string
    projectId?: string
    hidden?: boolean
  }): void {
    const workspace = { id: WORKSPACE_ID, name: 'T', rootPath: tmpRoot, createdAt: Date.now() }
    const stored = {
      id: input.id,
      workspaceRootPath: tmpRoot,
      name: input.id,
      productSpaceId: input.productSpaceId,
      accountId: input.accountId,
      projectId: input.projectId,
      hidden: input.hidden,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, contextTokens: 0 },
    }
    const managed = createManagedSession(stored, workspace as never, { messagesLoaded: true })
    managed.productSpaceId = input.productSpaceId
    managed.accountId = input.accountId
    if (input.projectId) managed.projectId = input.projectId
    if (input.hidden) managed.hidden = true
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(input.id, managed)
  }

  function writeSessionJsonl(id: string, storeRoot: 'legacy' | 'project', keyword: string): string {
    const dir = storeRoot === 'legacy'
      ? join(tmpRoot, 'sessions', id)
      : join(tmpRoot, 'project-sessions', 'proj-1', 'sessions', id)
    mkdirSync(dir, { recursive: true })
    const lines = [
      JSON.stringify({ id: 'hdr', type: 'summary', title: 'header line' }),
      JSON.stringify({ id: 'm-0', type: 'user', content: `asked about ${keyword} in turn 0` }),
    ]
    writeFileSync(join(dir, 'session.jsonl'), lines.join('\n') + '\n')
    return dir
  }

  function invoke(channel: string, ...args: unknown[]) {
    const handler = handlers.get(channel)
    if (!handler) throw new Error(`missing handler: ${channel}`)
    return handler(context as never, ...args)
  }

  it('scans the deduplicated …/sessions store roots of in-scope, non-hidden sessions and enforces the session-dir allowlist', async () => {
    seedSession({ id: 's-ok', productSpaceId: personalId, accountId: accountA })
    seedSession({ id: 's-ok2', productSpaceId: personalId, accountId: accountA })
    seedSession({ id: 's-proj', productSpaceId: personalId, accountId: accountA, projectId: 'proj-1' })
    seedSession({ id: 's-proj2', productSpaceId: personalId, accountId: accountA, projectId: 'proj-1' })
    seedSession({ id: 's-hidden', productSpaceId: personalId, accountId: accountA, hidden: true })
    seedSession({ id: 's-other', productSpaceId: personalId, accountId: accountB })

    const legacyDir = writeSessionJsonl('s-ok', 'legacy', 'poo254handler')
    writeSessionJsonl('s-ok2', 'legacy', 'poo254handler')
    const projectDir = writeSessionJsonl('s-proj', 'project', 'poo254handler')
    writeSessionJsonl('s-proj2', 'project', 'poo254handler')
    // Out-of-allowlist sessions also have scannable content on disk — rg
    // reaches them inside the scanned roots, but the allowlist drops them.
    writeSessionJsonl('s-hidden', 'legacy', 'poo254handler')
    writeSessionJsonl('s-other', 'legacy', 'poo254handler')

    const results = await invoke(RPC_CHANNELS.sessions.SEARCH_CONTENT, WORKSPACE_ID, 'poo254handler', 't1') as Array<{ sessionId: string }>
    const ids = results.map(r => r.sessionId).sort()
    expect(ids).toEqual(['s-ok', 's-ok2', 's-proj', 's-proj2'])

    // rg receives the DEDUPLICATED parent of each allowed session dir — the
    // store roots — once each, no matter how many sessions a store holds.
    expect(capturedSearchCalls).toHaveLength(1)
    const { dirs, options } = capturedSearchCalls[0]
    expect([...dirs as readonly string[]].map(d => resolvePath(d)).sort()).toEqual(
      [
        resolvePath(join(tmpRoot, 'sessions')),
        resolvePath(join(tmpRoot, 'project-sessions', 'proj-1', 'sessions')),
      ].sort(),
    )
    // The allowlist callback is wired through to the service.
    expect(typeof options.acceptSessionDir).toBe('function')
    const accept = options.acceptSessionDir as (dir: string) => boolean
    expect(accept(resolvePath(legacyDir))).toBe(true)
    expect(accept(resolvePath(projectDir))).toBe(true)
    // Another dir under the same scanned root is rejected.
    expect(accept(resolvePath(join(tmpRoot, 'sessions', 'not-allowed')))).toBe(false)
    // Dirs of hidden / out-of-scope sessions are rejected by the allowlist.
    expect(accept(resolvePath(join(tmpRoot, 'sessions', 's-hidden')))).toBe(false)
    expect(accept(resolvePath(join(tmpRoot, 'sessions', 's-other')))).toBe(false)
  })

  it('drops rg hits for hidden and out-of-scope sessions via the allowlist', async () => {
    seedSession({ id: 's-ok', productSpaceId: personalId, accountId: accountA })
    seedSession({ id: 's-hidden', productSpaceId: personalId, accountId: accountA, hidden: true })
    seedSession({ id: 's-other', productSpaceId: personalId, accountId: accountB })

    // Simulate rg returning hits for sessions whose dirs were never scanned
    // (e.g. stale legacy-root copies inside a scanned root).
    fakeSearchResults = [
      { sessionId: 's-ok', matchCount: 2, matches: [] },
      { sessionId: 's-hidden', matchCount: 7, matches: [] },
      { sessionId: 's-other', matchCount: 9, matches: [] },
    ]

    const results = await invoke(RPC_CHANNELS.sessions.SEARCH_CONTENT, WORKSPACE_ID, 'anything', 't2') as Array<{ sessionId: string }>
    expect(results.map(r => r.sessionId)).toEqual(['s-ok'])
    expect(capturedSearchCalls.length).toBeGreaterThanOrEqual(1)
  })

  it('no longer calls sessionManager.getSessionsRoot', async () => {
    seedSession({ id: 's-ok', productSpaceId: personalId, accountId: accountA })

    await invoke(RPC_CHANNELS.sessions.SEARCH_CONTENT, WORKSPACE_ID, 'needle', 't3')
    expect(getSessionsRootCalls).toBe(0)
  })

  it('fails closed with [] and never calls searchSessions when the trusted scope vanishes mid-flight', async () => {
    seedSession({ id: 's-ok', productSpaceId: personalId, accountId: accountA })

    // The trusted fence is valid at RPC entry (token capture succeeds), then
    // collapses while the handler is inside its awaited getSessions() — the
    // mid-handler scope capture must fail closed BEFORE any rg scan.
    const realGetSessions = sm.getSessions.bind(sm)
    ;(sm as unknown as { getSessions: (workspaceId?: string) => unknown }).getSessions = (workspaceId?: string) => {
      setRuntimeActiveProductSpace(null)
      return Promise.resolve(realGetSessions(workspaceId))
    }

    const results = await invoke(RPC_CHANNELS.sessions.SEARCH_CONTENT, WORKSPACE_ID, 'needle', 't4')
    expect(results).toEqual([])
    expect(capturedSearchCalls).toHaveLength(0)
  })
})
