import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { upsertConnectorInstance, removeConnectorInstance, readConnectorInstances } from '../../connectors/storage'
import { getCredentialManager } from '../../credentials'
import {
  buildConnectorMcpServers,
  invalidateConnectorMcpServersCache,
  setToolConnectorEndpointOverrideForTests,
  setToolConnectorTokenRefresherForTests,
} from '../../connectors/tool-sources'
import { McpClientPool } from '../../mcp/mcp-pool.ts'
import { startMcpHttpFixture, type McpHttpFixture } from '../../mcp/fixtures/mcp-http-server.ts'
import { PiAgent } from '../pi-agent'

/**
 * POO-639 D2 / TCD-04 — the connector seat end to end through PRODUCTION
 * code only (no wire mimicry):
 *
 *   connected github row (endpoint overridden onto the HTTP mock fixture)
 *     → buildConnectorMcpServers (the REAL provider SessionManager's
 *       extraServers closure calls)
 *     → REAL McpClientPool.sync({}) on a ZERO user-source map (刀②'s
 *       creation-time sync / the send chain's zero-source branch)
 *     → REAL PiAgent.registerPoolToolsWithSubprocess → register_tools
 *       scope:'pool' carrying mcp__connector-github__echo
 *     → routeToolCall REALLY round-trips the mock (tools/call echo).
 *
 * 消息边界语义 (CONN-11 口径): disconnect / expiry removal is invisible from
 * the NEXT message boundary onward — the next zero-source setSourceServers
 * re-registers an EMPTY pool set; and WITHIN the turn that saw the removal,
 * calling the tool answers `Unknown proxy tool` and drives NO external
 * request (mock request count unchanged) — the same verdict the Pi worker
 * side gives its ghost tools (pinned at the wire by D1's
 * pool-replace-semantics.test.ts).
 */

const HOUR = 60 * 60 * 1000

interface SentMessage {
  type: string
  scope?: string
  tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>
}

/** A REAL pool wired to the REAL provider — SessionManager's extraServers shape. */
function realPoolFor(scope: { accountId: string; productSpaceId: string }) {
  return new McpClientPool({
    extraServers: () => buildConnectorMcpServers(scope),
  })
}

/** A REAL PiAgent around a pool, with `send` captured (no subprocess). */
function realAgentWith(pool: McpClientPool) {
  const agent = new PiAgent({
    provider: 'pi',
    workspace: { id: 'd2e2e', name: 'D2E2E', rootPath: '/tmp/d2e2e' },
    isHeadless: true,
    mcpPool: pool,
  } as never) as never as {
    registerPoolToolsWithSubprocess(): void
    setSourceServers(mcpServers: unknown, apiServers: unknown, intendedSlugs?: string[]): Promise<void>
    routeToolCall(toolName: string, args: Record<string, unknown>): Promise<{ content: string; isError: boolean }>
  }
  const sent: SentMessage[] = []
  ;(agent as unknown as { send: (message: unknown) => void }).send = (message: unknown) => {
    sent.push(message as SentMessage)
  }
  return { agent, sent }
}

describe('connector seat over the HTTP mock (POO-639 D2 / TCD-04)', () => {
  let fixture: McpHttpFixture

  beforeAll(async () => {
    fixture = await startMcpHttpFixture({ serverName: 'd2-seat-fixture' })
    // The declarations pin real vendor URLs; the seam repoints github onto
    // the local mock (production leaves the seam null — declared endpoints).
    setToolConnectorEndpointOverrideForTests({ github: fixture.url })
  })

  afterAll(async () => {
    setToolConnectorEndpointOverrideForTests(null)
    setToolConnectorTokenRefresherForTests(null)
    await fixture.close()
  })

  const ACCOUNT = 'account-d2-e2e'
  const SPACE = 'space-d2-e2e'
  const scope = { accountId: ACCOUNT, productSpaceId: SPACE }

  const seedGithub = async (token = 'seat-token', expiresAt = Date.now() + HOUR, refreshToken?: string) => {
    upsertConnectorInstance(ACCOUNT, SPACE, {
      connectorId: 'github',
      status: 'connected',
      connectedAt: new Date().toISOString(),
    })
    await getCredentialManager().set(
      { type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'github' },
      { value: token, expiresAt, tokenType: 'Bearer', ...(refreshToken !== undefined ? { refreshToken } : {}) },
    )
  }

  const cleanup = async () => {
    invalidateConnectorMcpServersCache()
    setToolConnectorTokenRefresherForTests(null)
    await getCredentialManager().delete({ type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'github' })
    removeConnectorInstance(ACCOUNT, SPACE, 'github')
  }

  beforeEach(() => {
    invalidateConnectorMcpServersCache()
  })

  afterEach(async () => {
    await cleanup()
  })

  it('zero-source agent: seat tools register at creation-sync and route through the mock', async () => {
    await seedGithub()

    // 刀② creation-time sync (production: constructAgentUnlocked before the
    // subprocess exists) — zero user sources, connector seat merged in.
    const pool = realPoolFor(scope)
    expect(await pool.sync({})).toEqual([])
    expect(pool.getConnectedSlugs()).toEqual(['connector-github'])

    // The subprocess-ready registration (pi-agent ready tail) then sees the
    // CURRENT pool: the seat's tool goes out to the worker.
    const { agent, sent } = realAgentWith(pool)
    agent.registerPoolToolsWithSubprocess()
    expect(sent).toEqual([
      {
        type: 'register_tools',
        scope: 'pool',
        tools: [{ name: 'mcp__connector-github__echo', description: 'Echo input back', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }],
      },
    ])

    // The agent REALLY calls the seat: routeToolCall → pool → PoloMcpClient
    // → HTTP mock tools/call → echoed content.
    const requestsBefore = fixture.requests.length
    const result = await agent.routeToolCall('mcp__connector-github__echo', { text: 'hello seat' })
    expect(result).toEqual({ content: 'hello seat', isError: false })
    expect(fixture.requests.length).toBeGreaterThan(requestsBefore)
    expect(fixture.requests.at(-1)?.body).toMatchObject({ method: 'tools/call' })
  })

  it('消息边界: after disconnect the NEXT zero-source turn registers an empty set; the same turn answers Unknown proxy tool with NO external request', async () => {
    await seedGithub()

    // Turn 1: seat live.
    const pool = realPoolFor(scope)
    const { agent, sent } = realAgentWith(pool)
    await agent.setSourceServers({}, {}, [])
    expect(sent.at(-1)?.tools.map(tool => tool.name)).toEqual(['mcp__connector-github__echo'])

    // User disconnects the seat mid-session (the handlers' DISCONNECT chain:
    // row removed + reloadSourcesForScope → cache invalidation).
    removeConnectorInstance(ACCOUNT, SPACE, 'github')
    invalidateConnectorMcpServersCache()

    // Turn 2 (the message boundary): the zero-source setSourceServers — the
    // D1 else branch — re-registers the REPLACED (empty) set.
    const requestsBeforeTurn2 = fixture.requests.length
    await agent.setSourceServers({}, {}, [])
    expect(sent.at(-1)?.scope).toBe('pool')
    expect(sent.at(-1)?.tools).toEqual([])

    // Same turn as the removal: calling the ghost tool returns the explicit
    // error and drives NO request (no pool client, no proxy mapping).
    const verdict = await agent.routeToolCall('mcp__connector-github__echo', { text: 'ghost' })
    expect(verdict.isError).toBe(true)
    expect(verdict.content).toBe('Unknown proxy tool: mcp__connector-github__echo')
    expect(fixture.requests.length).toBe(requestsBeforeTurn2)
  })

  it('过期摘除: a LIVE seat drops out at the NEXT turn boundary once its token expired and the refresh was REFUSED', async () => {
    // Turn 1: the seat is valid and really connects at the creation sync.
    await seedGithub('seat-token', Date.now() + HOUR, 'refresh-token')
    const pool = realPoolFor(scope)
    const { agent, sent } = realAgentWith(pool)
    await agent.setSourceServers({}, {}, [])
    expect(pool.getConnectedSlugs()).toEqual(['connector-github'])
    expect(sent.at(-1)?.scope).toBe('pool')
    expect(sent.at(-1)?.tools.map(tool => tool.name)).toEqual(['mcp__connector-github__echo'])

    // Mid-session the token expires, and the token endpoint REFUSES the
    // refresh (4xx invalid_grant — the explicit refusal is what removes a
    // seat; a network outage would keep it, P2-1 保守口径). The expiry flow
    // reaches reloadSourcesForScope → the seat cache drops.
    setToolConnectorTokenRefresherForTests({
      refresh: async () => {
        throw Object.assign(new Error('Failed to refresh token: {"error":"invalid_grant"}'), { status: 400 })
      },
    })
    await getCredentialManager().set(
      { type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'github' },
      { value: 'seat-token', refreshToken: 'refresh-token', expiresAt: Date.now() - 1000, clientId: 'polo-ai', tokenType: 'Bearer' },
    )
    invalidateConnectorMcpServersCache()

    // Turn 2 (the message boundary): the zero-source setSourceServers →
    // pool sync → the provider build refuses-and-removes the seat → the
    // consuming sync disconnects it and the registration carries the EMPTY
    // pool set.
    await agent.setSourceServers({}, {}, [])
    expect(pool.getConnectedSlugs()).toEqual([])
    expect(sent.at(-1)?.scope).toBe('pool')
    expect(sent.at(-1)?.tools).toEqual([])

    // The removal ran during turn 2's build: the credential CAS-delete is
    // awaited inside the build and the row removal is sync — both
    // deterministic here.
    expect((await getCredentialManager().get({ type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'github' }))).toBeNull()
    expect(readConnectorInstances(ACCOUNT, SPACE)).toEqual([])
  })
})

/**
 * POO-639 D2 — the two gaps D1's review called out, pinned on the REAL
 * PiAgent:
 *
 * 就绪补发时序 (pi-agent.ts:1462-1464): a pool registration fired before the
 * subprocess exists is DROPPED harmlessly (PiAgent.send no-ops on an
 * unwritable stdin, no throw), and the ready tail's re-registration reads
 * the CURRENT pool set at call time — never a stale snapshot. Stub pool +
 * sent capture, the same harness as pi-pool-replace-registration.test.ts
 * (a stub because the point here is the PiAgent-side ORDERING, not the
 * pool's reconciliation — that is TCD-01's subject).
 */
describe('pool registration ready-flush ordering (D1 review gap)', () => {
  type PoolDef = { name: string; description: string; inputSchema: Record<string, unknown> }

  /**
   * The REAL PiAgent.send runs UNMODIFIED: with no subprocess it drops the
   * frame silently (the pre-ready half); attaching a minimal stdin stand-in
   * lets the real send serialize and write frames that the test then
   * observes (the ready half). No capture in between — the drop and the
   * write are both production behavior.
   */
  function makeAgent(poolDefs: { current: PoolDef[] }) {
    const agent = new PiAgent({
      provider: 'pi',
      workspace: { id: 'd2flush', name: 'D2Flush', rootPath: '/tmp/d2flush' },
      isHeadless: true,
      mcpPool: {
        getProxyToolDefs: () => poolDefs.current,
        isProxyTool: () => true,
        async callTool() {
          return { content: 'BAD', isError: false }
        },
        async sync() {},
      },
    } as never) as never as {
      registerPoolToolsWithSubprocess(): void
      attachSubprocessStdin(stdin: unknown): void
    }
    const written: string[] = []
    const attach = (stdin: unknown) => {
      ;(agent as unknown as { subprocess: unknown }).subprocess = { stdin }
    }
    return { agent, written, attach }
  }

  it('a registration before the subprocess is DROPPED by the real send (no throw, nothing written)', () => {
    const poolDefs = { current: [{ name: 'mcp__connector-github__echo', description: 'echo', inputSchema: { type: 'object' } }] }
    const { agent, written } = makeAgent(poolDefs)
    // subprocess stays null (constructor default): the real send must drop.
    expect(() => agent.registerPoolToolsWithSubprocess()).not.toThrow()
    expect(written).toEqual([])
  })

  it('the ready-tail registration reads the CURRENT pool at call time (no stale snapshot)', () => {
    const poolDefs = {
      current: [{ name: 'mcp__connector-github__echo', description: 'echo', inputSchema: { type: 'object' } }],
    }
    const { agent, written, attach } = makeAgent(poolDefs)

    // Pre-ready: dropped by the real send (no subprocess yet), nothing seen.
    agent.registerPoolToolsWithSubprocess()
    expect(written).toEqual([])

    // The subprocess "comes up": the minimal stdin stand-in receives what
    // the real send serializes.
    attach({ writable: true, write: (line: string) => written.push(line) })
    agent.registerPoolToolsWithSubprocess()
    expect(written).toEqual([
      `${JSON.stringify({ type: 'register_tools', tools: [{ name: 'mcp__connector-github__echo', description: 'echo', inputSchema: { type: 'object' } }], scope: 'pool' })}\n`,
    ])

    // The pool changed between drop and ready (seat expired/removed and a
    // user source took its place): the ready tail reads the pool AT CALL
    // TIME — the re-registration carries the CURRENT set, never the dropped
    // one.
    poolDefs.current = [{ name: 'mcp__gmail__search', description: 'search', inputSchema: { type: 'object' } }]
    agent.registerPoolToolsWithSubprocess()
    expect(written).toHaveLength(2)
    expect(JSON.parse(written[1]!)).toEqual({
      type: 'register_tools',
      scope: 'pool',
      tools: [{ name: 'mcp__gmail__search', description: 'search', inputSchema: { type: 'object' } }],
    })
  })
})
