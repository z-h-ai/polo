import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { removeConnectorInstance, upsertConnectorInstance, readConnectorInstances } from '../storage'
import { getCredentialManager } from '../../credentials'
import {
  buildConnectorMcpServers,
  invalidateConnectorMcpServersCache,
  setToolConnectorEndpointOverrideForTests,
  setToolConnectorTokenRefresherForTests,
  type ConnectorExpiredEvent,
} from '../tool-sources'

/**
 * POO-639 D2 / TCD-02 — buildConnectorMcpServers read/refresh/cooldown/
 * removal semantics against the REAL instance store + credential store
 * (the bun test preload isolates POLO_AI_CONFIG_DIR per test unit —
 * storage.test.ts's env-closure discipline is already satisfied; the
 * credential store is file-backed AES on a machine key, no keychain).
 *
 * The oauth refresh rides the module's token-refresher seam (same isolated
 * discipline as tool-connector-flow's probe seam): NO network in tests.
 *
 * 定盘 contract under test:
 * - 读时刷新: a token inside its final five minutes refreshes BEFORE the
 *   seat is served, and the result is written back to the connector slot;
 * - 失败已过期: an already-expired token whose refresh fails removes the row
 *   AND the credential, fires onExpired, and OMITS the seat from the SAME
 *   call's return value (the consuming pool sync disconnects it at once);
 * - 失败未过期: a still-valid token keeps serving (old token) and arms a
 *   per-instance five-minute cool-down — the doomed refresh is not retried;
 * - 短 TTL 缓存 (评审修订 4): a fresh cache serves the previous map without
 *   re-reading rows/credentials/refreshing.
 */

const ACCOUNT = 'account-d2'
const SPACE = 'space-d2'

const HOUR = 60 * 60 * 1000

/** A github row + its stored oauth credential in the connector slot. */
async function seedGithubOAuth(expiresAt: number, token = 'stale-token', refreshToken = 'refresh-token'): Promise<void> {
  upsertConnectorInstance(ACCOUNT, SPACE, {
    connectorId: 'github',
    status: 'connected',
    connectedAt: new Date().toISOString(),
  })
  await getCredentialManager().set(
    { type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'github' },
    { value: token, refreshToken, expiresAt, clientId: 'github-client', tokenType: 'Bearer' },
  )
}

async function storedGithubCredential(): Promise<{ value: string; refreshToken?: string; expiresAt?: number; clientId?: string } | null> {
  return getCredentialManager().get({ type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'github' })
}

/** One scripted refresh outcome per call, with a call counter. */
function scriptRefresher(outcomes: Array<'ok' | 'fail'>, tokens?: string[]): { refreshes: () => number } {
  let calls = 0
  setToolConnectorTokenRefresherForTests({
    refresh: async ({ refreshToken }) => {
      const outcome = outcomes[Math.min(calls, outcomes.length - 1)]
      calls++
      if (outcome === 'fail') throw new Error('refresh endpoint refused')
      return {
        accessToken: tokens?.[calls - 1] ?? `fresh-token-${calls}`,
        refreshToken: refreshToken,
        expiresAt: Date.now() + HOUR,
        tokenType: 'Bearer',
      }
    },
  })
  return { refreshes: () => calls }
}

describe('buildConnectorMcpServers (POO-639 D2 / TCD-02)', () => {
  beforeEach(() => {
    invalidateConnectorMcpServersCache()
    setToolConnectorEndpointOverrideForTests(null)
    setToolConnectorTokenRefresherForTests(null)
  })

  afterEach(async () => {
    setToolConnectorTokenRefresherForTests(null)
    setToolConnectorEndpointOverrideForTests(null)
    invalidateConnectorMcpServersCache()
    await getCredentialManager().delete({ type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'github' })
    await getCredentialManager().delete({ type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'tianyancha' })
    // The instance store is shared across the test unit's isolated dir —
    // drop every row this suite seeded so the next test reads a clean scope.
    for (const connectorId of ['github', 'tianyancha', 'kdocs', 'feishu'] as const) {
      removeConnectorInstance(ACCOUNT, SPACE, connectorId)
    }
  })

  it('a comfortably-valid oauth token is served as-is — no refresh attempt', async () => {
    await seedGithubOAuth(Date.now() + HOUR) // far from the 5-minute window
    const { refreshes } = scriptRefresher(['ok'])

    const servers = await buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE })
    expect(servers['connector-github']).toEqual({
      type: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer stale-token' },
    })
    expect(refreshes()).toBe(0)
  })

  it('读时刷新: a token inside its 5-minute window refreshes and writes back', async () => {
    await seedGithubOAuth(Date.now() + 4 * 60 * 1000) // inside the window
    const { refreshes } = scriptRefresher(['ok'], ['fresh-token-1'])

    const servers = await buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE })
    const refreshedSeat = servers['connector-github']
    expect(refreshedSeat?.type).toBe('http')
    expect(refreshedSeat?.type === 'http' && refreshedSeat.headers?.['Authorization']).toBe('Bearer fresh-token-1')
    expect(refreshes()).toBe(1)

    // Write-back: the connector slot now holds the refreshed token set.
    const stored = await storedGithubCredential()
    expect(stored?.value).toBe('fresh-token-1')
    expect(stored?.refreshToken).toBe('refresh-token')
    expect(stored?.clientId).toBe('github-client')
    expect((stored?.expiresAt ?? 0)).toBeGreaterThan(Date.now() + 50 * 60 * 1000)
  })

  it('失败已过期: expired token + failed refresh → row AND credential go, onExpired fires, seat omitted from THIS build', async () => {
    await seedGithubOAuth(Date.now() - 1000) // already expired
    const { refreshes } = scriptRefresher(['fail'])
    const expired: ConnectorExpiredEvent[] = []

    const servers = await buildConnectorMcpServers(
      { accountId: ACCOUNT, productSpaceId: SPACE },
      { onExpired: (event) => expired.push(event) },
    )

    // The SAME call's return omits the seat (定盘: 外层 sync 当即 disconnect).
    expect(servers['connector-github']).toBeUndefined()
    expect(refreshes()).toBe(1)
    expect(expired).toEqual([{ accountId: ACCOUNT, productSpaceId: SPACE, connectorId: 'github' }])

    // The row is gone; the credential delete is fire-and-forget — drain it.
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(readConnectorInstances(ACCOUNT, SPACE)).toEqual([])
    expect(await storedGithubCredential()).toBeNull()

    // And a rebuild after invalidation yields no seat (nothing left to read).
    invalidateConnectorMcpServersCache()
    expect((await buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE }))['connector-github']).toBeUndefined()
  })

  it('失败未过期: failed refresh on a valid token keeps the OLD token and arms the 5-minute cool-down', async () => {
    await seedGithubOAuth(Date.now() + 4 * 60 * 1000) // inside the window, NOT expired
    const { refreshes } = scriptRefresher(['fail', 'fail'])

    const servers = await buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE })
    expect(servers['connector-github']?.type === 'http' && servers['connector-github'].headers?.['Authorization']).toBe('Bearer stale-token')

    // Second build (cache dropped): the cool-down suppresses the retry.
    invalidateConnectorMcpServersCache()
    const servers2 = await buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE })
    expect(servers2['connector-github']?.type === 'http' && servers2['connector-github'].headers?.['Authorization']).toBe('Bearer stale-token')
    expect(refreshes()).toBe(1) // exactly ONE doomed attempt within the window

    // No row was removed, no credential burned.
    expect(readConnectorInstances(ACCOUNT, SPACE)).toHaveLength(1)
    expect((await storedGithubCredential())?.value).toBe('stale-token')
  })

  it('短 TTL 缓存: a fresh cache re-serves the map without a rebuild; invalidation re-reads', async () => {
    await seedGithubOAuth(Date.now() + HOUR)
    const { refreshes } = scriptRefresher(['ok'])

    const first = await buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE })
    expect(first['connector-github']).toBeDefined()

    // Within the TTL: same map object served, no store/credential work.
    const second = await buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE })
    expect(second).toBe(first)
    expect(refreshes()).toBe(0)

    // Invalidation (reloadSourcesForScope's seam) forces a real rebuild.
    invalidateConnectorMcpServersCache({ accountId: ACCOUNT, productSpaceId: SPACE })
    const third = await buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE })
    const rebuilt = third['connector-github']
    expect(rebuilt?.type).toBe('http')
    expect(rebuilt?.type === 'http' && rebuilt.headers?.['Authorization']).toBe('Bearer stale-token')
    expect(refreshes()).toBe(0) // write-back from a build keeps the token valid — no refresh loop
  })

  it('apikey seats inject their credential through the package injections; none-auth seats need no credential', async () => {
    upsertConnectorInstance(ACCOUNT, SPACE, {
      connectorId: 'tianyancha',
      status: 'connected',
      connectedAt: new Date().toISOString(),
    })
    await getCredentialManager().set(
      { type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'tianyancha' },
      { value: 'tyc-api-key-value' },
    )
    // kdocs is auth kind 'none' — the connect flow stores NOTHING for it.
    upsertConnectorInstance(ACCOUNT, SPACE, {
      connectorId: 'kdocs',
      status: 'connected',
      connectedAt: new Date().toISOString(),
    })

    const servers = await buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE })
    // 天眼查: bare Authorization value (default '{{value}}' template — no Bearer).
    expect(servers['connector-tianyancha']).toEqual({
      type: 'http',
      url: 'https://mcp.tianyancha.com/v1',
      headers: { Authorization: 'tyc-api-key-value' },
    })
    expect(servers['connector-kdocs']).toEqual({
      type: 'http',
      url: 'https://mcp-center.wps.cn/skill_hub/mcp',
      headers: {},
    })
  })

  it('rows that are not connected http tool seats never surface: connecting rows, messaging rows, broken apikey payloads', async () => {
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'github', status: 'connecting' })
    // feishu is a MESSAGING bundle row — not a session tool source.
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'feishu', status: 'connected' })
    // mysql is a multi-field apikey seat: its payload is a JSON string keyed
    // by field id — a corrupt payload yields no values → the seat is omitted
    // (fail closed) rather than armed with an empty credential.
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'mysql', status: 'connected' })
    await getCredentialManager().set(
      { type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'mysql' },
      { value: '{not-json' },
    )

    const servers = await buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE })
    expect(Object.keys(servers)).toEqual([])
  })

  it('never throws: a build over a scope with no rows returns {} and resolves', async () => {
    const servers = await buildConnectorMcpServers({ accountId: 'nobody', productSpaceId: 'nowhere' })
    expect(servers).toEqual({})
  })
})
