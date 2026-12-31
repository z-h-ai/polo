import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { McpClientPool } from '../mcp-pool.ts'
import type { SdkMcpServerConfig } from '../../agent/backend/types.ts'
import { startMcpHttpFixture, type McpHttpFixture } from '../fixtures/mcp-http-server.ts'

/**
 * POO-639 D2 / TCD-01 — the pool's extraServers hook:
 *
 * 1. 合流生效: a provider-supplied connector seat joins the desired set on a
 *    ZERO-user-source sync (the shape every zero-source session rides);
 * 2. 撞名连接器优先: a user-configured slug equal to a connector slug loses —
 *    the merged desired set carries the CONNECTOR's config (易错④);
 * 3. 摘除: an empty provider map drops the seat from the pool again;
 * 4. 零回归: the pre-existing sync behaviors — user-source connect,
 *    config-change reconnect (fresh Authorization), disconnect and
 *    onToolsChanged firing — are untouched (and the HTTP mock fixture gets a
 *    real transport exercise: initialize + tools/list + 401 gate).
 */

const stdioFixture = join(import.meta.dir, 'fixtures', 'mcp-server-good.mjs')

/** The SdkMcpServerConfig a provider (connector seats) would return. */
const connectorSeat = (fixtureUrl: string) => ({
  type: 'http' as const,
  url: fixtureUrl,
  headers: { Authorization: 'Bearer seat-token' },
})

describe('McpClientPool extraServers hook (POO-639 D2)', () => {
  let fixture: McpHttpFixture

  beforeAll(async () => {
    fixture = await startMcpHttpFixture()
  })

  afterAll(async () => {
    await fixture.close()
  })

  it('merges connector seats into a zero-user-source sync (TCD-01 合流生效)', async () => {
    let extra: Record<string, SdkMcpServerConfig> = { 'connector-github': connectorSeat(fixture.url) }
    const pool = new McpClientPool({ extraServers: async () => extra })

    const failures = await pool.sync({})
    expect(failures).toEqual([])
    expect(pool.getConnectedSlugs()).toEqual(['connector-github'])
    expect(pool.getProxyToolDefs().map(def => def.name)).toEqual(['mcp__connector-github__echo'])

    // Provider returns {} (seat expired/removed): the NEXT sync drops it —
    // the desired-set reconciliation covers provider slugs like user slugs.
    extra = {}
    await pool.sync({})
    expect(pool.getConnectedSlugs()).toEqual([])
    expect(pool.isProxyTool('mcp__connector-github__echo')).toBe(false)

    // The mock really answered initialize + tools/list for the seat.
    const listedMethods = fixture.requests
      .map(request => request.body ? (request.body as { method?: string }).method : undefined)
      .filter(Boolean)
    expect(listedMethods).toContain('initialize')
    expect(listedMethods).toContain('tools/list')
  })

  it('a user slug colliding with a connector slug loses — the connector config wins (易错④)', async () => {
    const userArm = {
      type: 'http' as const,
      url: fixture.url,
      headers: { Authorization: 'Bearer USER-CONFIG-TOKEN' },
    }
    const connectorArm = {
      type: 'http' as const,
      url: fixture.url,
      headers: { Authorization: 'Bearer CONNECTOR-SEAT-TOKEN' },
    }
    // Expose the desired-set outcome: the ACTIVE config for the slug must be
    // the connector's (a subclass reads the protected map — same package).
    class InspectablePool extends McpClientPool {
      activeConfigFor(slug: string) {
        return this.activeConfigs.get(slug)
      }
    }
    const pool = new InspectablePool({
      extraServers: async () => ({ connector: connectorArm }),
    })

    await pool.sync({ connector: userArm })
    const active = pool.activeConfigFor('connector')
    expect(active?.type).toBe('http')
    expect(active?.type === 'http' && active.headers?.['Authorization']).toBe('Bearer CONNECTOR-SEAT-TOKEN')

    // Same collision on a stdio user config: the connector still wins and the
    // stdio source never spawns (the merged map carries the http seat).
    await pool.disconnect('connector')
    await pool.sync({ connector: { type: 'stdio', command: process.execPath, args: [stdioFixture] } })
    const activeAfterStdio = pool.activeConfigFor('connector')
    expect(activeAfterStdio?.type).toBe('http')
    expect(activeAfterStdio?.type === 'http' && activeAfterStdio.headers?.['Authorization']).toBe('Bearer CONNECTOR-SEAT-TOKEN')
  })

  it('a THROWING provider only skips the connector seats — user sources still sync', async () => {
    const pool = new McpClientPool({
      extraServers: async () => {
        throw new Error('provider bug')
      },
    })
    const failures = await pool.sync({
      user: connectorSeat(fixture.url),
    })
    expect(failures).toEqual([])
    expect(pool.getConnectedSlugs()).toEqual(['user'])
  })

  it('zero regression: user-source connect → config-change reconnect → disconnect, with onToolsChanged per sync', async () => {
    let auth = 'Bearer token-v1'
    const pool = new McpClientPool({
      extraServers: async () => ({}),
    })
    const changed: number[] = []
    pool.onToolsChanged = () => changed.push(changed.length + 1)

    // Connect a user source over the mock's http transport.
    expect(await pool.sync({ linear: { type: 'http', url: fixture.url, headers: { Authorization: auth } } })).toEqual([])
    expect(pool.getConnectedSlugs()).toEqual(['linear'])
    const requestsAfterConnect = fixture.requests.length
    expect(requestsAfterConnect).toBeGreaterThan(0)

    // Config change (fresh token) → reconnect (mcpConfigChanged path).
    auth = 'Bearer token-v2'
    expect(await pool.sync({ linear: { type: 'http', url: fixture.url, headers: { Authorization: auth } } })).toEqual([])
    expect(pool.getConnectedSlugs()).toEqual(['linear'])
    // The reconnect really re-drove the transport (initialize + tools/list again).
    expect(fixture.requests.length).toBeGreaterThan(requestsAfterConnect + 1)

    // Unchanged config → NO reconnect (existing client kept).
    const beforeStable = fixture.requests.length
    expect(await pool.sync({ linear: { type: 'http', url: fixture.url, headers: { Authorization: auth } } })).toEqual([])
    expect(fixture.requests.length).toBe(beforeStable)

    // Disconnect: removal from the desired set closes the client.
    expect(await pool.sync({})).toEqual([])
    expect(pool.getConnectedSlugs()).toEqual([])

    // Every sync fired onToolsChanged (existing behavior untouched).
    expect(changed.length).toBe(4)
  })

  it('the fixture answers 401 per header (按头可返 401) and PoloMcpClient surfaces it', async () => {
    fixture.requireBearer = 'seat-secret'
    const pool = new McpClientPool({})
    const failures = await pool.sync({
      gated: { type: 'http', url: fixture.url, headers: { Authorization: 'Bearer WRONG' } },
    })
    expect(failures).toEqual(['gated'])
    expect(pool.isConnected('gated')).toBe(false)
    const last = fixture.requests.at(-1)
    expect(last?.headers?.authorization).toBe('Bearer WRONG')

    // The right token opens the seat.
    expect(await pool.sync({
      gated: { type: 'http', url: fixture.url, headers: { Authorization: 'Bearer seat-secret' } },
    })).toEqual([])
    expect(pool.isConnected('gated')).toBe(true)
    fixture.requireBearer = null
  })
})
