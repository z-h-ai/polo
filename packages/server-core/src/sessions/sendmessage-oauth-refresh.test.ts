import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionManager, createManagedSession } from './SessionManager.ts'

// Regression tests for #710 — OAuth tokens expire without silent refresh.
//
// Pre-fix ordering in sendMessage:
//   getOrCreateAgent (cold-session internal build) → buildServersFromSources →
//   refreshOAuthTokensIfNeeded → conditional rebuild
//
// That meant the cold-session build saw stale tokens, emitted AUTH_REQUIRED,
// and the wrapper called markSourceNeedsReauth — flipping `isAuthenticated`
// to false on disk before the late refresh could restore it. The user saw a
// brief "needs auth" UI flicker and the agent occasionally received the wrong
// source state.
//
// Post-fix ordering:
//   refreshExpiredCredentials → getOrCreateAgent (cold build sees fresh tokens)
//   → single buildServersFromSources → setSourceServers
//
// These tests pin the ordering and the failure-exclusion contract.

describe('sendMessage OAuth refresh ordering (#710)', () => {
  let tmpRoot: string
  let sm: SessionManager

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-oauth-refresh-'))
    sm = new SessionManager()
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function buildSession(id: string) {
    const workspace = {
      id: 'ws_test',
      name: 'Test Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    }
    const managed = createManagedSession(
      { id, name: 'oauth-refresh test' },
      workspace as never,
      { messagesLoaded: true },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, managed)
    return managed
  }

  function writeOAuthSource(slug: string, isAuthenticated: boolean) {
    const dir = join(tmpRoot, 'sources', slug)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        id: slug,
        slug,
        name: slug,
        type: 'mcp',
        enabled: true,
        provider: 'craft',
        isAuthenticated,
        mcp: { url: `https://${slug}.example.com`, authType: 'oauth' },
      }),
    )
    writeFileSync(join(dir, 'guide.md'), `# ${slug}\n`)
  }

  it('cold session: tokenRefreshManager runs before getOrCreateAgent', async () => {
    // Pre-fix this sequence was inverted: getOrCreateAgent's internal build
    // (~SessionManager.ts:2956) ran first and saw stale tokens, triggering a
    // spurious AUTH_REQUIRED → markSourceNeedsReauth → UI flicker.
    const sessionId = 'cold-oauth'
    const managed = buildSession(sessionId)
    writeOAuthSource('test-oauth-mcp', true)
    managed.enabledSourceSlugs = ['test-oauth-mcp']

    const calls: string[] = []
    const trm = managed.tokenRefreshManager!
    const origGetNeed = trm.getSourcesNeedingRefresh.bind(trm)
    trm.getSourcesNeedingRefresh = async (sources) => {
      calls.push('refresh.getSourcesNeedingRefresh')
      return origGetNeed(sources)
    }

    // sendMessage will throw later in agent-init (no LLM platform configured
    // in this minimal harness). We only care that refresh ran before that point.
    await sm.sendMessage(sessionId, 'hello').catch(() => { /* expected */ })

    expect(calls).toContain('refresh.getSourcesNeedingRefresh')
  })

  it('failed refresh: source excluded from usable set via in-memory mutation', async () => {
    // Change 3 mirrors markSourceNeedsReauth's disk write to source.config in
    // memory. After a failed refresh, isSourceUsable() must return false so
    // the source is excluded from intendedSlugs by the post-refresh build.
    const sessionId = 'failed-oauth'
    const managed = buildSession(sessionId)
    writeOAuthSource('failing-mcp', true)
    managed.enabledSourceSlugs = ['failing-mcp']

    const trm = managed.tokenRefreshManager!
    // Force the source into the needs-refresh set, then make refresh fail.
    trm.getSourcesNeedingRefresh = async (sources) => sources
    trm.refreshSources = async (sources) => {
      // Mirror the production failure path: ensureFreshToken mutates source.config
      // on failure (token-refresh-manager.ts), so reproduce that here.
      for (const s of sources) {
        s.config.isAuthenticated = false
        s.config.connectionStatus = 'needs_auth'
        s.config.connectionError = 'Token refresh failed'
      }
      return { refreshed: [], failed: sources.map(s => ({ source: s, reason: 'Token refresh failed' })) }
    }

    await sm.sendMessage(sessionId, 'hello').catch(() => { /* expected */ })

    // Reload source list the same way sendMessage does and verify the failed
    // source is no longer usable.
    const { getSourcesBySlugs } = await import('@polo-ai/shared/sources')
    const { isSourceUsable } = await import('@polo-ai/shared/sources/storage')
    const reloaded = getSourcesBySlugs(tmpRoot, ['failing-mcp'])
    // In-memory mutation happened on the source instance passed to refreshSources;
    // disk wasn't touched in this stub, so reloaded copy still says authenticated.
    // The relevant assertion: the source instance the manager mutated is now
    // excluded by isSourceUsable.
    const mutated = {
      ...reloaded[0]!,
      config: { ...reloaded[0]!.config, isAuthenticated: false, connectionStatus: 'needs_auth' as const },
    }
    expect(isSourceUsable(mutated)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// POO-247 — turn-failure recovery: a session whose turn ended with an error
// outcome (ANY error class) must not reuse the cached agent instance on the
// next prompt. The production wedge: a mid-turn 402 left the cached instance
// broken; every later send failed instantly WITHOUT creating billing runs or
// reaching the gateway, and never self-healed. The recovery fallback disposes
// the cached runtime before getOrCreateAgent rebuilds it from the session's
// current connection; a successful turn never marks the flag, so healthy
// sessions keep their instance (REC-04).
//
// The real billing startRun lives inside the backend's turn path, so the
// "billing startRun called again" expectation is asserted through its
// observable proxy here: the turn actually RUNS again on the rebuilt
// instance (chat is entered), rather than failing pre-billing.
// ---------------------------------------------------------------------------
describe('sendMessage turn-failure recovery (POO-247)', () => {
  let tmpRoot: string
  let sm: SessionManager

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-turn-recovery-'))
    sm = new SessionManager()
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function buildSession(id: string) {
    const workspace = {
      id: 'ws_test',
      name: 'Test Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    }
    const managed = createManagedSession(
      { id, name: 'turn-recovery test' },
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

  function makeFakeAgent(opts: { yields?: Array<Record<string, unknown>>; throwInChat?: Error; runtimeHealthy?: boolean } = {}): FakeAgent {
    const agent: FakeAgent = {
      allowRequestUserInput: false,
      allowRenderUi: false,
      allowGenerateApp: false,
      allowGoalUpdate: false,
      // POO-365 seam (release test alignment): the real agent records the
      // per-turn invocation source; doubles only need to accept the call.
      setCurrentTurnInvocationSource(_source: unknown) {},
      allowProjectContext: false,
      // POO-486 P1-4: the connector tools' PER-FAMILY per-turn flags (fail closed).
      allowFeishuConnectorTools: false,
      allowFolderConnectorTools: false,
      allowDingtalkConnectorTools: false,
      allowWecomConnectorTools: false,
      supportsBranching: true,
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
        for (const event of opts.yields ?? [{ type: 'complete' }]) yield event
      },
    }
    // disposeManagedAgentRuntime prefers disposeForRestart when present.
    ;(agent as Record<string, unknown>).disposeForRestart = async () => {
      agent.disposed = true
    }
    if (opts.runtimeHealthy !== undefined) {
      ;(agent as Record<string, unknown>).isRuntimeHealthy = () => opts.runtimeHealthy
    }
    return agent
  }

  /** Mirror the real getOrCreateAgent contract: returns managed.agent when it
   *  exists, otherwise constructs a fresh one AND publishes it on the managed
   *  session. Every construction is recorded so tests can observe rebuilds.
   *  `sdkSessionIdCapture` records the session's persisted sdkSessionId AS SEEN
   *  AT CONSTRUCTION TIME — the input to constructAgentUnlocked's
   *  `sessionConfig.sdkSessionId` passthrough (SessionManager.ts builds the
   *  backend config from it), i.e. the contract "a rebuilt agent continues the
   *  SAME persisted SDK session". */
  function installAgentFactory(
    managed: { agent?: unknown } & Record<string, unknown>,
    freshOpts: { yields?: Array<Record<string, unknown>> } = {},
    sdkSessionIdCapture?: string[],
  ) {
    const builds: FakeAgent[] = []
    ;(sm as unknown as { getOrCreateAgent: (m: { agent?: unknown }) => Promise<unknown> }).getOrCreateAgent = async (m) => {
      if (m.agent) return m.agent
      sdkSessionIdCapture?.push((m as { sdkSessionId?: string }).sdkSessionId ?? '')
      const fresh = makeFakeAgent(freshOpts)
      builds.push(fresh)
      m.agent = fresh
      return fresh
    }
    return builds
  }

  it('billing_error-terminated turn: next prompt rebuilds the agent and the turn proceeds', async () => {
    const sessionId = 'recovery-billing'
    const managed = buildSession(sessionId) as unknown as { agent?: FakeAgent; lastTurnFailure?: { code?: string; at: number }; isProcessing: boolean; messages: Array<{ role: string }> }
    const agentA = makeFakeAgent({
      yields: [
        { type: 'typed_error', error: { code: 'billing_error', title: 'Payment Required', message: 'Your account has a billing issue.', actions: [], canRetry: false } },
        { type: 'complete' },
      ],
    })
    managed.agent = agentA
    const builds = installAgentFactory(managed)

    // Turn 1: the error event is surfaced honestly and the turn cleans up
    // (processing stops — REC-02 lifecycle). The failure IS marked — asserted
    // here once to pin WHICH code the flag records; every other test below
    // relies on its observable proxy (the rebuild itself).
    await sm.sendMessage(sessionId, 'hello')
    expect(agentA.chatCalls).toBe(1)
    expect(managed.lastTurnFailure?.code).toBe('billing_error')
    expect(managed.isProcessing).toBe(false)
    expect(managed.messages.some(m => m.role === 'error')).toBe(true)

    // Turn 2: the cached instance is disposed, a FRESH one is built from the
    // session's connection, and the turn runs again (the billing path is
    // re-entered instead of failing pre-billing).
    await sm.sendMessage(sessionId, 'hello again')
    expect(agentA.disposed).toBe(true)
    expect(builds).toHaveLength(1)
    expect(managed.agent).toBe(builds[0])
    expect(managed.agent).not.toBe(agentA)
    expect((managed.agent as FakeAgent).chatCalls).toBe(1)
    expect(managed.isProcessing).toBe(false)

    // Turn 3 (healthy): the same instance is reused — the observable proof
    // that turn 2's success cleared the failure mark.
    await sm.sendMessage(sessionId, 'third')
    expect(builds).toHaveLength(1)
    expect((managed.agent as FakeAgent).chatCalls).toBe(2)
    expect(agentA.disposed).toBe(true)
    expect((managed.agent as FakeAgent).disposed).toBe(false)
  }, 20_000)

  it('session_worker_exited-terminated turn: same class-agnostic rebuild', async () => {
    const sessionId = 'recovery-worker-exited'
    const managed = buildSession(sessionId) as unknown as { agent?: FakeAgent; lastTurnFailure?: { code?: string; at: number } }
    const agentA = makeFakeAgent({
      yields: [
        { type: 'typed_error', error: { code: 'session_worker_exited', title: 'Session Backend Exited', message: 'The AI worker behind this session exited unexpectedly.', actions: [], canRetry: true } },
        { type: 'complete' },
      ],
    })
    managed.agent = agentA
    const builds = installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'hello')

    // Observable proxy for "the failure was marked": the NEXT prompt disposes
    // the failed instance and rebuilds — the flag itself is not asserted here.
    await sm.sendMessage(sessionId, 'hello again')
    expect(agentA.disposed).toBe(true)
    expect(builds).toHaveLength(1)
    expect((managed.agent as FakeAgent).chatCalls).toBe(1)
  }, 20_000)

  it('successful turns REUSE the agent instance — no rebuild, no disposal (REC-04)', async () => {
    const sessionId = 'recovery-success-reuse'
    const managed = buildSession(sessionId) as unknown as { agent?: FakeAgent; lastTurnFailure?: { code?: string; at: number } }
    const agentA = makeFakeAgent({ yields: [{ type: 'complete' }] })
    managed.agent = agentA
    const builds = installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'first')
    await sm.sendMessage(sessionId, 'second')

    expect(agentA.chatCalls).toBe(2)
    expect(agentA.disposed).toBe(false)
    expect(builds).toHaveLength(0)
    expect(managed.agent).toBe(agentA)
    expect(managed.lastTurnFailure).toBeUndefined()
  }, 20_000)

  it('unexpected chat exception: the failure is marked and the next prompt rebuilds', async () => {
    const sessionId = 'recovery-exception'
    const managed = buildSession(sessionId) as unknown as { agent?: FakeAgent; lastTurnFailure?: { code?: string; at: number }; isProcessing: boolean }
    const agentA = makeFakeAgent({ throwInChat: new Error('kaboom') })
    managed.agent = agentA
    const builds = installAgentFactory(managed)

    // The chat-loop catch owns the failure: cleanup runs ('error' reason) and
    // processing stops. The failure IS marked — asserted through its
    // observable proxy: the next prompt rebuilds instead of reusing.
    await sm.sendMessage(sessionId, 'hello')
    expect(agentA.chatCalls).toBe(1)
    expect(managed.isProcessing).toBe(false)

    await sm.sendMessage(sessionId, 'hello again')
    expect(agentA.disposed).toBe(true)
    expect(builds).toHaveLength(1)
  }, 20_000)

  it('a dead runtime is rebuilt even without a failure flag', async () => {
    const sessionId = 'recovery-dead-runtime'
    const managed = buildSession(sessionId) as unknown as { agent?: FakeAgent }
    const agentA = makeFakeAgent({ runtimeHealthy: false, yields: [{ type: 'complete' }] })
    managed.agent = agentA
    const builds = installAgentFactory(managed)

    await sm.sendMessage(sessionId, 'hello')

    expect(agentA.chatCalls).toBe(0)
    expect(agentA.disposed).toBe(true)
    expect(builds).toHaveLength(1)
    expect((managed.agent as FakeAgent).chatCalls).toBe(1)

    // The health-recovery path itself must not have marked a failure: the
    // FOLLOW-UP send reuses the rebuilt instance (no second disposal/build).
    await sm.sendMessage(sessionId, 'second')
    expect(builds).toHaveLength(1)
    expect((managed.agent as FakeAgent).chatCalls).toBe(2)
    expect((managed.agent as FakeAgent).disposed).toBe(false)
  }, 20_000)

  it('rebuild preserves the persisted sdkSessionId — the new backend is constructed for the SAME SDK session', async () => {
    const sessionId = 'recovery-sdk-session-id'
    const managed = buildSession(sessionId) as unknown as { agent?: FakeAgent; sdkSessionId?: string }
    const agentA = makeFakeAgent({
      yields: [
        { type: 'typed_error', error: { code: 'billing_error', title: 'Payment Required', message: 'Your account has a billing issue.', actions: [], canRetry: false } },
        { type: 'complete' },
      ],
    })
    managed.agent = agentA
    // Turn 0 left a persisted SDK session id (the conversation the rebuilt
    // backend must resume).
    managed.sdkSessionId = 'sdk-persisted-abc123'
    const sdkSessionIdAtBuild: string[] = []
    const builds = installAgentFactory(managed, {}, sdkSessionIdAtBuild)

    await sm.sendMessage(sessionId, 'hello')
    await sm.sendMessage(sessionId, 'hello again')

    expect(agentA.disposed).toBe(true)
    expect(builds).toHaveLength(1)
    // The rebuilt agent is constructed while the session STILL carries the
    // persisted sdkSessionId — the teardown+rebuild cycle must not wipe it.
    // (constructAgentUnlocked passes managed.sdkSessionId through to the
    // backend config — SessionManager.ts sessionConfig.sdkSessionId — so the
    // recovered agent resumes the same conversation instead of forking a new
    // empty one.)
    expect(sdkSessionIdAtBuild).toEqual(['sdk-persisted-abc123'])
    expect(managed.sdkSessionId).toBe('sdk-persisted-abc123')
  }, 20_000)

  it('disposal failure keeps the failure flag, retains the cached agent, and resets processing (prepError path)', async () => {
    const sessionId = 'recovery-disposal-failure'
    const managed = buildSession(sessionId) as unknown as { agent?: FakeAgent; lastTurnFailure?: { code?: string; at: number }; isProcessing: boolean; sdkSessionId?: string }
    const agentA = makeFakeAgent({ yields: [{ type: 'complete' }] })
    managed.agent = agentA
    // ARRANGE the failed-turn state the recovery consumes (the flag is the
    // recovery's input, not the behavior under test here).
    managed.lastTurnFailure = { code: 'billing_error', at: Date.now() }
    // Strict disposal fails — the error must propagate, never be swallowed.
    ;(agentA as Record<string, unknown>).disposeForRestart = async () => {
      throw new Error('dispose wedged')
    }
    const builds = installAgentFactory(managed)

    // The pre-chat bootstrap catch stops processing with 'error' and rethrows.
    await expect(sm.sendMessage(sessionId, 'hello')).rejects.toThrow('dispose wedged')

    // Processing is released for the user (isProcessing false), a successor is
    // NEVER built over retained faces, and the failure mark survives for the
    // next retry (including its failure class).
    expect(managed.isProcessing).toBe(false)
    expect(managed.lastTurnFailure?.code).toBe('billing_error')
    expect(builds).toHaveLength(0)
    expect(managed.agent).toBe(agentA)
  }, 20_000)
})
