import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

/**
 * POO-639 D2 review P2-3 — the PRODUCTION construction path pins both D2
 * knives, closing the "structural fact" gap connector-pool-wiring.test.ts
 * recorded on purpose:
 *
 *   a REAL getOrCreateAgent on a ZERO-source scoped managed session
 *     → constructAgentUnlocked
 *       → 刀①: the pool is constructed WITH the extraServers provider
 *         (connectorExtraServersFor — a scoped session, not desktopManaged)
 *       → 刀②: the creation-time pool sync runs UNCONDITIONALLY (outside
 *         the needsHttpPoolServer branch, which is constant-false for both
 *         shipped backends — re-gate the sync and this suite goes RED, the
 *         卡文易错① regression)
 *     → the REAL pool syncs the REAL provider build over the HTTP mock
 *       fixture → connector-github is CONNECTED with zero user sources.
 *
 * The backend FACTORY is the one seam stubbed (createBackendFromResolvedContext
 * → a permissive stub agent): constructing a full PiAgent needs a live
 * runtime; everything D2 owns (pool construction args, the unconditional
 * sync, the seat connection) runs BEFORE the factory and is exercised for
 * real. The scope-less control proves the seat only rides a trusted scope.
 */

// ---------------------------------------------------------------------------
// Module seams — installed BEFORE SessionManager (and its imports) load.
// ---------------------------------------------------------------------------

const actualBackendModule = await import('@polo-ai/shared/agent/backend')

/** A permissive stub agent: postInit resolves, every method is a no-op. */
function makeStubAgent(): unknown {
  return new Proxy({}, {
    get: (_target, prop) => {
      if (prop === 'then') return undefined // never a thenable
      if (prop === 'postInit') return async () => ({})
      if (prop === 'isProcessing') return () => false
      if (prop === 'dispose') return async () => {}
      return (..._args: unknown[]) => undefined
    },
    set: () => true,
  })
}

let stubConstructions = 0
mock.module('@polo-ai/shared/agent/backend', () => ({
  ...actualBackendModule,
  createBackendFromResolvedContext: () => {
    stubConstructions++
    return makeStubAgent()
  },
}))

const { SessionManager, createManagedSession, setSessionPlatform } = await import('./SessionManager.ts')

// The construction tail resolves host runtime paths — the same one-time
// platform installation the other SessionManager suites do (e.g.
// create-session-thinking-fields.test.ts).
const platformRoot = mkdtempSync(join(tmpdir(), 'sm-d2-create-platform-'))
setSessionPlatform({
  appRootPath: platformRoot,
  resourcesPath: platformRoot,
  isPackaged: false,
  logger: { info() {}, warn() {}, error() {}, debug() {} },
} as never)

const { upsertConnectorInstance, removeConnectorInstance } = await import('@polo-ai/shared/connectors/storage')
const { getCredentialManager } = await import('@polo-ai/shared/credentials')
const {
  invalidateConnectorMcpServersCache,
  setToolConnectorEndpointOverrideForTests,
} = await import('@polo-ai/shared/connectors/tool-sources')
const { startMcpHttpFixture } = await import('@polo-ai/shared/mcp/fixtures/http-mcp-server')
type McpHttpFixture = Awaited<ReturnType<typeof startMcpHttpFixture>>

const ACCOUNT = 'account-d2-create'
const SPACE = 'space-d2-create'
const HOUR = 60 * 60 * 1000

describe('connector seats ride the creation-time pool sync (POO-639 D2 review P2-3)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof SessionManager>
  let fixture: McpHttpFixture
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }
  const built: Array<ManagedSessionShape> = []

  /** The slice of ManagedSession this suite touches. */
  type ManagedSessionShape = {
    id: string
    mcpPool?: {
      getConnectedSlugs(): string[]
      disconnectAll(): Promise<void>
    }
    agent?: unknown
    accountId?: string
    productSpaceId?: string
  }

  beforeAll(async () => {
    fixture = await startMcpHttpFixture()
  })

  afterAll(async () => {
    await fixture.close()
    await getCredentialManager().delete({ type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'github' })
    removeConnectorInstance(ACCOUNT, SPACE, 'github')
    rmSync(platformRoot, { recursive: true, force: true })
  })

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-d2-create-'))
    setToolConnectorEndpointOverrideForTests({ github: fixture.url })
    workspace = { id: 'ws_d2create', name: 'D2 Creation Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    sm.setEventSink((() => {}) as never)
  })

  afterEach(async () => {
    setToolConnectorEndpointOverrideForTests(null)
    invalidateConnectorMcpServersCache()
    for (const managed of built) {
      await managed.mcpPool?.disconnectAll().catch(() => {})
      const sessions = (sm as unknown as { sessions: Map<string, unknown> }).sessions
      sessions.delete(managed.id)
    }
    built.length = 0
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function scopedManaged(): ManagedSessionShape {
    const managed = createManagedSession(
      { id: 'd2-create-scoped', createdAt: Date.now() } as never,
      workspace as never,
      { accountId: ACCOUNT, productSpaceId: SPACE, messagesLoaded: true, messages: [] as never },
    ) as unknown as ManagedSessionShape
    built.push(managed)
    return managed
  }

  function scopelessManaged(): ManagedSessionShape {
    const managed = createManagedSession(
      { id: 'd2-create-plain', createdAt: Date.now() } as never,
      workspace as never,
      { messagesLoaded: true, messages: [] as never },
    ) as unknown as ManagedSessionShape
    built.push(managed)
    return managed
  }

  async function seedGithubSeat() {
    upsertConnectorInstance(ACCOUNT, SPACE, {
      connectorId: 'github',
      status: 'connected',
      connectedAt: new Date().toISOString(),
    })
    await getCredentialManager().set(
      { type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'github' },
      { value: 'seat-token', expiresAt: Date.now() + HOUR, tokenType: 'Bearer' },
    )
  }

  it('刀①+刀②: a scoped zero-source session — getOrCreateAgent builds the pool WITH extraServers and the UNCONDITIONAL creation sync connects the seat', async () => {
    await seedGithubSeat()
    invalidateConnectorMcpServersCache()

    const managed = scopedManaged()
    // The REAL production entry: lifecycle lock → context resolution →
    // constructAgentUnlocked (pool creation + creation-time sync + factory).
    await (sm as unknown as { getOrCreateAgent: (m: unknown) => Promise<unknown> }).getOrCreateAgent(managed)

    expect(stubConstructions).toBeGreaterThan(0) // construction ran through the factory seam
    expect(managed.agent).toBeDefined()
    expect(managed.mcpPool).toBeDefined()

    // 刀② pinned at the REAL site: the creation-time sync ran with ZERO user
    // sources and the connector seat is CONNECTED. Re-gate the sync inside
    // needsHttpPoolServer (constant-false) or drop 刀①'s extraServers arg and
    // this assertion goes red — the 卡文易错① regression.
    expect(managed.mcpPool!.getConnectedSlugs()).toEqual(['connector-github'])
  })

  it('a scope-less zero-source session: no extraServers provider, no connector seat on the creation sync', async () => {
    await seedGithubSeat()
    invalidateConnectorMcpServersCache()

    const managed = scopelessManaged()
    await (sm as unknown as { getOrCreateAgent: (m: unknown) => Promise<unknown> }).getOrCreateAgent(managed)

    expect(managed.mcpPool).toBeDefined()
    // The seat exists in the store but THIS session has no trusted scope —
    // the pool syncs the empty user-source set and connects nothing.
    expect(managed.mcpPool!.getConnectedSlugs()).toEqual([])
  })
})
