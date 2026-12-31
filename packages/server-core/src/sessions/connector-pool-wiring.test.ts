import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createManagedSession, SessionManager } from './SessionManager.ts'
import { upsertConnectorInstance, removeConnectorInstance } from '@polo-ai/shared/connectors/storage'
import { getCredentialManager } from '@polo-ai/shared/credentials'
import {
  buildConnectorMcpServers,
  invalidateConnectorMcpServersCache,
  setToolConnectorEndpointOverrideForTests,
} from '@polo-ai/shared/connectors/tool-sources'
import { McpClientPool } from '@polo-ai/shared/mcp'
import { startMcpHttpFixture, type McpHttpFixture } from '@polo-ai/shared/mcp/fixtures/http-mcp-server'

/**
 * POO-639 D2 / TCD-03 — the SessionManager side of the connector-seat
 * session wiring:
 *
 * ① 企业空间 scope 注入: a session bound to a trusted scope
 *    (accountId × ProductSpace — the enterprise space kind included) gets an
 *    extraServers provider on its MCP pool (connectorExtraServersFor) whose
 *    build really resolves the scope's seats against the store and serves a
 *    REAL pool sync over the HTTP mock fixture.
 * ② desktopManaged 不注入: a CLI desktop-managed authority gets NO provider
 *    (and the construction gate skips the pool itself, unchanged).
 * ③ reloadSourcesForScope drops the seat cache (评审修订 4's invalidation
 *    seam): a connect/disconnect flow reaching it is visible on the NEXT
 *    build without waiting out the TTL.
 * ④ 创建时无条件 sync（刀②）: the creation-time pool sync now sits OUTSIDE
 *    the needsHttpPoolServer branch in constructAgentUnlocked (which is
 *    constant-false for both shipped backends — pre-fix a zero-source
 *    session's pool never synced before the first send). That 3-line move is
 *    pinned structurally: this suite drives the SAME seams the construction
 *    site calls (connectorExtraServersFor → pool → sync({})) and asserts the
 *    zero-user-source sync lands the seats; the moved call itself is the
 *    6-line diff the reviewer reads (易错①: the sync must not stay gated —
 *    verified by reading constructAgentUnlocked).
 * ⑤ 非发送路径的 stdio 口径（评审修订 3，如实版）: the unconditional sync
 *    runs inside constructAgentUnlocked. The temporary title agents
 *    (generateTitle/refreshTitle) are built via createBackendFromConnection
 *    with NO pool and never touch this path — they spawn no stdio. The
 *    sdk-fork BRANCH PREFLIGHT (createSession → getOrCreateAgent) DOES go
 *    through constructAgentUnlocked and can pull a stdio source up at
 *    creation; that spawn is covered by the preflight's own failure rollback
 *    (rollbackFailedBranchCreation) and the session dispose paths. This
 *    suite cannot construct a full agent without a live LLM connection —
 *    the structural fact is recorded here on purpose.
 *
 * (易错③: reloadSessionSources' early return for
 * isPersonalContextStrippedSessionRecord sessions is EXPECTED behavior —
 * the enterprise session picks connector seats up on its next send's
 * zero-source setSourceServers — NOT a bug to fix; no test pins a reload
 * there on purpose.)
 */

const ACCOUNT = 'account-d2-wiring'
const SPACE = 'space-d2-wiring'

describe('SessionManager connector-seat pool wiring (POO-639 D2 / TCD-03)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof SessionManager>
  let smDesktop: InstanceType<typeof SessionManager>
  let fixture: McpHttpFixture
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }

  beforeAll(async () => {
    fixture = await startMcpHttpFixture()
  })

  afterAll(async () => {
    await fixture.close()
  })

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-d2-wiring-'))
    setToolConnectorEndpointOverrideForTests({ github: fixture.url })
    workspace = { id: 'ws_d2w', name: 'D2 Wiring Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    smDesktop = new SessionManager({ workspace: workspace as never, cliAuthority: { desktopManaged: true } as never })
  })

  afterEach(() => {
    invalidateConnectorMcpServersCache()
    setToolConnectorEndpointOverrideForTests(null)
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  afterAll(async () => {
    await getCredentialManager().delete({ type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'github' })
    removeConnectorInstance(ACCOUNT, SPACE, 'github')
  })

  function scopedManaged() {
    return createManagedSession(
      { id: 'd2w-session', createdAt: Date.now() } as never,
      workspace as never,
      { accountId: ACCOUNT, productSpaceId: SPACE, messagesLoaded: true, messages: [] as never },
    )
  }

  function scopelessManaged() {
    return createManagedSession(
      { id: 'd2w-local', createdAt: Date.now() } as never,
      workspace as never,
      { messagesLoaded: true, messages: [] as never },
    )
  }

  async function seedGithubSeat() {
    upsertConnectorInstance(ACCOUNT, SPACE, {
      connectorId: 'github',
      status: 'connected',
      connectedAt: new Date().toISOString(),
    })
    await getCredentialManager().set(
      { type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'github' },
      { value: 'seat-token', expiresAt: Date.now() + 60 * 60 * 1000, tokenType: 'Bearer' },
    )
  }

  it('① 企业空间 scope: the scoped session gets a provider that resolves the seat and feeds a REAL zero-user-source pool sync', async () => {
    await seedGithubSeat()
    invalidateConnectorMcpServersCache()

    const managed = scopedManaged()
    const provider = (sm as unknown as {
      connectorExtraServersFor: (m: unknown) => (() => Promise<Record<string, unknown>>) | undefined
    }).connectorExtraServersFor(managed)
    expect(typeof provider).toBe('function')

    // The provider resolves the REAL store: github repointed at the mock.
    const seats = await provider!()
    expect(seats['connector-github'])?.toEqual({
      type: 'http',
      url: fixture.url,
      headers: { Authorization: 'Bearer seat-token' },
    })

    // And a pool carrying it connects the seat on a zero-user-source sync —
    // the exact shape constructAgentUnlocked's unconditional creation sync
    // (刀②) and the send chain's zero-source branch produce.
    const pool = new McpClientPool({ extraServers: provider as () => Promise<Record<string, never>> })
    expect(await pool.sync({})).toEqual([])
    expect(pool.getConnectedSlugs()).toEqual(['connector-github'])
    expect(pool.getProxyToolDefs().map(def => def.name)).toEqual(['mcp__connector-github__echo'])
  })

  it('② desktopManaged: no provider (and the pool itself stays unconstructed by the unchanged gate)', async () => {
    const managed = scopedManaged()
    const provider = (smDesktop as unknown as {
      connectorExtraServersFor: (m: unknown) => unknown
    }).connectorExtraServersFor(managed)
    expect(provider).toBeUndefined()
  })

  it('② a session with NO trusted scope gets no provider either', () => {
    const provider = (sm as unknown as {
      connectorExtraServersFor: (m: unknown) => unknown
    }).connectorExtraServersFor(scopelessManaged())
    expect(provider).toBeUndefined()
  })

  it('③ reloadSourcesForScope drops the seat cache — the next build re-reads (invalidation seam)', async () => {
    await seedGithubSeat()
    invalidateConnectorMcpServersCache()

    // First build: cache warm.
    const first = await buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE })
    const firstSeat = first['connector-github']
    expect(firstSeat?.type === 'http' && firstSeat.headers?.['Authorization']).toBe('Bearer seat-token')

    // WITHOUT invalidation the cache would serve the old map; the reload seam
    // (what connect/disconnect/expiry flows call) must force a re-read.
    await getCredentialManager().set(
      { type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'github' },
      { value: 'rotated-token', expiresAt: Date.now() + 60 * 60 * 1000, tokenType: 'Bearer' },
    )
    const stale = await buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE })
    const staleSeat = stale['connector-github']
    expect(staleSeat?.type === 'http' && staleSeat.headers?.['Authorization']).toBe('Bearer seat-token')

    await sm.reloadSourcesForScope({ accountId: ACCOUNT, productSpaceId: SPACE })
    const fresh = await buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE })
    expect(fresh['connector-github']?.type === 'http' && fresh['connector-github'].headers?.['Authorization']).toBe('Bearer rotated-token')
  })
})
