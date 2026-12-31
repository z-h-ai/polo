import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { removeConnectorInstance, upsertConnectorInstance, readConnectorInstances } from '../storage'
import { getCredentialManager } from '../../credentials'
import {
  buildConnectorMcpServers,
  invalidateConnectorMcpServersCache,
  setToolConnectorEndpointOverrideForTests,
  setToolConnectorTokenRefresherForTests,
  _resetConnectorRefreshCooldownsForTests,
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
 * 定盘 contract under test (D2 评审修复后的口径):
 * - 读时刷新: a token inside its final five minutes refreshes BEFORE the
 *   seat is served, and the result is CASed back to the connector slot;
 * - 失败已过期 + 端点明确拒绝 (4xx / invalid_grant): the row AND credential
 *   go (the credential burn is the ownership-checked CAS delete), onExpired
 *   fires, and the seat is OMITTED from the SAME call's return value;
 * - 失败已过期 + 网络类失败 (断网/5xx/超时): the seat is omitted but the row
 *   AND credential SURVIVE (P2-1 保守口径 — auth/state.ts:158-160), the
 *   refresh lands in the same five-minute cool-down;
 * - CAS 失败不误摘: a concurrent rotation winning the swap between this
 *   build's read and its CAS keeps the row and serves the newer credential;
 * - 并发去重 (P1): two same-scope builds on a cold cache share ONE build —
 *   exactly one refresh HTTP;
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

/** One scripted refresh outcome per call, with a call counter. An Error
 *  outcome is THROWN as-is — a 4xx/invalid_grant error classifies as an
 *  explicit refusal, a plain error as a network-ish failure (P2-1). */
function scriptRefresher(outcomes: Array<'ok' | Error>, tokens?: string[]): { refreshes: () => number } {
  let calls = 0
  setToolConnectorTokenRefresherForTests({
    refresh: async ({ refreshToken }) => {
      const outcome = outcomes[Math.min(calls, outcomes.length - 1)]
      calls++
      if (outcome !== 'ok') throw outcome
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

/** The typed refusal the real PoloOAuth throws on a 4xx from the endpoint. */
function refreshRefused(): Error {
  return Object.assign(new Error('Failed to refresh token: {"error":"invalid_grant"}'), { status: 400 })
}

/** A network-shaped failure: NOT a refusal — the conservative branch (P2-1). */
function refreshUnreachable(): Error {
  return new Error('fetch failed: refresh endpoint unreachable')
}

describe('buildConnectorMcpServers (POO-639 D2 / TCD-02)', () => {
  beforeEach(() => {
    invalidateConnectorMcpServersCache()
    // Cooldowns survive cache invalidations on purpose — the suite shares one
    // scope+instance across cases, so each case starts with a clean slate.
    _resetConnectorRefreshCooldownsForTests()
    setToolConnectorEndpointOverrideForTests(null)
    setToolConnectorTokenRefresherForTests(null)
  })

  afterEach(async () => {
    setToolConnectorTokenRefresherForTests(null)
    setToolConnectorEndpointOverrideForTests(null)
    invalidateConnectorMcpServersCache()
    _resetConnectorRefreshCooldownsForTests()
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

  it('失败已过期 + 端点明确拒绝: expired token + REFUSED refresh → row AND credential go (CAS delete), onExpired fires, seat omitted from THIS build', async () => {
    await seedGithubOAuth(Date.now() - 1000) // already expired
    const { refreshes } = scriptRefresher([refreshRefused()])
    const expired: ConnectorExpiredEvent[] = []

    const servers = await buildConnectorMcpServers(
      { accountId: ACCOUNT, productSpaceId: SPACE },
      { onExpired: (event) => expired.push(event) },
    )

    // The SAME call's return omits the seat (定盘: 外层 sync 当即 disconnect).
    expect(servers['connector-github']).toBeUndefined()
    expect(refreshes()).toBe(1)
    expect(expired).toEqual([{ accountId: ACCOUNT, productSpaceId: SPACE, connectorId: 'github' }])

    // The row is gone and the credential CAS-delete is AWAITED inside the
    // build — both assertions are deterministic, no drain needed.
    expect(readConnectorInstances(ACCOUNT, SPACE)).toEqual([])
    expect(await storedGithubCredential()).toBeNull()

    // And a rebuild after invalidation yields no seat (nothing left to read).
    invalidateConnectorMcpServersCache()
    expect((await buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE }))['connector-github']).toBeUndefined()
  })

  it('失败已过期 + 网络类失败（P2-1 保守口径）: expired token + unreachable refresh → seat omitted but row AND credential SURVIVE, cool-down armed, onExpired NOT fired', async () => {
    await seedGithubOAuth(Date.now() - 1000) // already expired
    const { refreshes } = scriptRefresher([refreshUnreachable(), refreshUnreachable()])
    const expired: ConnectorExpiredEvent[] = []

    const servers = await buildConnectorMcpServers(
      { accountId: ACCOUNT, productSpaceId: SPACE },
      { onExpired: (event) => expired.push(event) },
    )

    // Omitted from THIS build (an expired token cannot serve)…
    expect(servers['connector-github']).toBeUndefined()
    expect(refreshes()).toBe(1)
    // …but NOT proven dead: the row and credential stay, no push went out.
    expect(expired).toEqual([])
    expect(readConnectorInstances(ACCOUNT, SPACE)).toHaveLength(1)
    expect((await storedGithubCredential())?.value).toBe('stale-token')

    // The cool-down arms: the next build (cache dropped) omits again WITHOUT
    // retrying the doomed refresh.
    invalidateConnectorMcpServersCache()
    const servers2 = await buildConnectorMcpServers(
      { accountId: ACCOUNT, productSpaceId: SPACE },
      { onExpired: (event) => expired.push(event) },
    )
    expect(servers2['connector-github']).toBeUndefined()
    expect(refreshes()).toBe(1)
    expect(expired).toEqual([])
    expect(readConnectorInstances(ACCOUNT, SPACE)).toHaveLength(1)
  })

  it('CAS 失败不误摘（P1）: a concurrent rotation winning the swap keeps the row and the build serves the NEWER credential', async () => {
    await seedGithubOAuth(Date.now() - 1000) // expired, refreshable
    const expired: ConnectorExpiredEvent[] = []
    // The scripted refresher simulates the concurrent winner: it rotates the
    // credential FIRST, then its own HTTP fails with an explicit refusal —
    // this build's CAS therefore compares against a stale generation.
    setToolConnectorTokenRefresherForTests({
      refresh: async () => {
        await getCredentialManager().set(
          { type: 'connector', accountId: ACCOUNT, spaceId: SPACE, connectorId: 'github' },
          { value: 'newer-token', refreshToken: 'refresh-token', expiresAt: Date.now() + HOUR, clientId: 'github-client', tokenType: 'Bearer' },
        )
        throw refreshRefused()
      },
    })

    const servers = await buildConnectorMcpServers(
      { accountId: ACCOUNT, productSpaceId: SPACE },
      { onExpired: (event) => expired.push(event) },
    )

    // The lost CAS means the seat is NOT dead: no removal side effects, and
    // the newer credential is served.
    expect(expired).toEqual([])
    expect(readConnectorInstances(ACCOUNT, SPACE)).toHaveLength(1)
    expect((await storedGithubCredential())?.value).toBe('newer-token')
    expect(servers['connector-github']?.type === 'http' && servers['connector-github'].headers?.['Authorization']).toBe('Bearer newer-token')
  })

  it('P1 并发去重: two same-scope builds on a cold cache share ONE build — one refresh, one write-back, both served', async () => {
    await seedGithubOAuth(Date.now() + 4 * 60 * 1000) // inside the window
    const { refreshes } = scriptRefresher(['ok'], ['fresh-token-1'])

    // The pendingBuilds entry is registered synchronously before the first
    // await of build #1, so caller #2 deterministically latches onto it.
    const [first, second] = await Promise.all([
      buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE }),
      buildConnectorMcpServers({ accountId: ACCOUNT, productSpaceId: SPACE }),
    ])

    expect(refreshes()).toBe(1)
    expect(first).toBe(second) // the SAME built map shared between callers
    const seat = first['connector-github']
    expect(seat?.type === 'http' && seat.headers?.['Authorization']).toBe('Bearer fresh-token-1')

    // The seat is still very much there: row + CASed credential.
    expect(readConnectorInstances(ACCOUNT, SPACE)).toHaveLength(1)
    expect((await storedGithubCredential())?.value).toBe('fresh-token-1')
  })

  it('失败未过期: failed refresh on a valid token keeps the OLD token and arms the 5-minute cool-down', async () => {
    await seedGithubOAuth(Date.now() + 4 * 60 * 1000) // inside the window, NOT expired
    const { refreshes } = scriptRefresher([refreshUnreachable(), refreshUnreachable()])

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

  it('rows that are not connected http tool seats never surface: connecting rows, messaging rows, stdio seats', async () => {
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'github', status: 'connecting' })
    // feishu is a MESSAGING bundle row — not a session tool source.
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'feishu', status: 'connected' })
    // mysql is a multi-field apikey seat — and a STDIO seat: 一期会话接线只取
    // http 席，so it is filtered at the TRANSPORT check before any credential
    // read. (P3-2's corrupt-payload → values-empty → omit branch is NOT
    // exercisable through the builder: every declared multi-field apikey seat
    // is stdio, and every http apikey seat is single-field — whose bare write
    // shape always resolves non-empty. The honest reason this case pins the
    // transport filter is recorded here on purpose.)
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
