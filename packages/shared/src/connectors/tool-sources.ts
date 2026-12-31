/**
 * POO-639 card D2 — connector seats as SESSION MCP sources.
 *
 * ONE function answers "which http tool seats does THIS trusted scope
 * (accountId × ProductSpace) expose to live sessions":
 * `buildConnectorMcpServers(scope, { onExpired })` reads the connected
 * instance rows (connectors/storage), keeps the transport==='http' seats,
 * refreshes an oauth token that is inside its 5-minute expiry window
 * (read-time refresh — PoloOAuth.refreshAccessToken, result written back to
 * the connector credential slot), materializes each seat through card A's
 * pure `materializeRequest`, and returns the slug → SdkMcpServerConfig map
 * the session's MCP pool merges via its extraServers hook (slug =
 * `connector-<id>`).
 *
 * Discipline (「Pi 摘除方案定盘」 onExpired rules + 评审修订 4/5):
 * - NEVER THROWS, all the way down — the hook runs inside the pool's sync()
 *   and inside the SessionManager's agent-creation chain; a throw here would
 *   skip the USER sources' sync. Every per-seat failure degrades to "omit
 *   that seat" (or "serve the old token"), never an exception.
 * - The seat whose oauth refresh failed with an ALREADY-EXPIRED token is
 *   removed (row + credential) and MUST be omitted from THE SAME call's
 *   return value — the outer pool sync then disconnects it immediately.
 *   `onExpired` itself only deletes the row + credential and pushes
 *   auth_expired (card B's notifyToolConnectorExpired, injected by the main
 *   process — shared cannot push); it must NOT re-enter a source reload.
 * - A refresh failure on a NOT-yet-expired token keeps the old token and
 *   arms a per-instance 5-minute cooldown so every message does not retry
 *   the same doomed refresh.
 * - A short TTL cache (评审修订 4) sits in front of the row read + credential
 *   decryption + refresh HTTP — per-message builds within the TTL reuse the
 *   previous map. Invalidation rides `invalidateConnectorMcpServersCache`,
 *   called by SessionManager.reloadSourcesForScope (the seam the
 *   connect/disconnect/expire flows already drive), or expires by itself.
 *
 * Node-only (file-locked storage + credential store + oauth HTTP): consumed
 * through the `@polo-ai/shared/connectors/tool-sources` subpath export —
 * never through the renderer-safe `./connectors` barrel.
 */

import { readConnectorInstances, removeConnectorInstance } from './storage'
import {
  getToolConnectorPackage,
  materializeRequest,
  TOOL_CONNECTOR_OAUTH_TOKEN_FIELD,
  type ToolConnectorCredentialValues,
} from './tool-package'
import { getCredentialManager } from '../credentials'
import { PoloOAuth, type OAuthTokens } from '../auth'
import type { SdkMcpServerConfig } from '../agent/backend/types'
import { debug } from '../utils/debug'
import type { AnyConnectorId } from './types'

/** The trusted scope one seat map belongs to. */
export interface ConnectorSourceScope {
  accountId: string
  productSpaceId: string
}

/** The seat that expired-and-removed itself during a build. */
export interface ConnectorExpiredEvent {
  accountId: string
  productSpaceId: string
  connectorId: AnyConnectorId
}

export interface BuildConnectorMcpServersOptions {
  /**
   * Card B's notifyToolConnectorExpired, injected by the main process.
   * DELETE ROW + DELETE CREDENTIAL + PUSH ONLY — never a source reload
   * (the pool sync consuming this build's return value re-registers the
   * shrunken tool set; a reload here would re-enter the sync).
   */
  onExpired?: (event: ConnectorExpiredEvent) => void
}

/**
 * The refresh seam. Production rides the REAL PoloOAuth (metadata discovery
 * + token endpoint); the isolated lane pins a scripted double — no network
 * in tests. Same discipline as tool-connector-flow's probe/oauth seams.
 */
export interface ToolConnectorTokenRefresher {
  refresh(input: { mcpUrl: string; refreshToken: string; clientId: string }): Promise<OAuthTokens>
}

const defaultTokenRefresher: ToolConnectorTokenRefresher = {
  refresh: async ({ mcpUrl, refreshToken, clientId }) => {
    const oauth = new PoloOAuth({ mcpUrl }, { onStatus: () => {}, onError: () => {} })
    return oauth.refreshAccessToken(refreshToken, clientId)
  },
}

let tokenRefresher = defaultTokenRefresher

/** Isolated-lane seam: pin a fake refresher; restore with null. */
export function setToolConnectorTokenRefresherForTests(seam: Partial<ToolConnectorTokenRefresher> | null): void {
  tokenRefresher = seam
    ? { ...defaultTokenRefresher, ...seam }
    : defaultTokenRefresher
}

/**
 * Isolated-lane seam: repoint seat ids at LOCAL http endpoints (the HTTP mock
 * MCP fixture). Production leaves it null and every seat rides its declared
 * package endpoint; the seam exists because the declarations pin real
 * vendor URLs that no test may reach. Consulted ONLY in this session-build
 * path — the connect flow's probe keeps validating the declared endpoint.
 */
let endpointOverrideForTests: Record<string, string> | null = null

export function setToolConnectorEndpointOverrideForTests(overrides: Record<string, string> | null): void {
  endpointOverrideForTests = overrides
}

// ---------------------------------------------------------------------------
// Timings — the three windows the card fixes.
// ---------------------------------------------------------------------------

/** How long one built seat map is reused without re-reading rows/credentials. */
const CACHE_TTL_MS = 5_000
/** Refresh when the token enters its final five minutes (读时刷新窗口). */
const REFRESH_AHEAD_MS = 5 * 60 * 1000
/** After a FAILED refresh on a still-valid token, do not retry for five minutes. */
const REFRESH_COOLDOWN_MS = 5 * 60 * 1000

interface ConnectorServersCacheEntry {
  servers: Record<string, SdkMcpServerConfig>
  builtAt: number
}

/** Per-scope short TTL cache (评审修订 4). */
const serversCache = new Map<string, ConnectorServersCacheEntry>()

/**
 * Refresh-attempt cooldowns for FAILED refreshes on NOT-yet-expired tokens,
 * keyed per instance (`${accountId}::${productSpaceId}::${connectorId}` —
 * the same shape the connect flow's instanceKey uses).
 */
const refreshCooldownUntil = new Map<string, number>()

function scopeCacheKey(scope: ConnectorSourceScope): string {
  return `${scope.accountId}::${scope.productSpaceId}`
}

function instanceScopeKey(scope: ConnectorSourceScope, connectorId: string): string {
  return `${scope.accountId}::${scope.productSpaceId}::${connectorId}`
}

/**
 * Drop the seat map cache — one scope, or everything when no scope is given.
 * Called by SessionManager.reloadSourcesForScope so a connect/disconnect/
 * expiry is visible to live sessions on their next build without waiting
 * out the TTL.
 */
export function invalidateConnectorMcpServersCache(scope?: ConnectorSourceScope): void {
  if (scope) serversCache.delete(scopeCacheKey(scope))
  else serversCache.clear()
  // A cache drop re-arms nothing: cooldowns keep their remaining window so a
  // doomed refresh is still not retried just because the cache was dropped.
}

// ---------------------------------------------------------------------------
// Per-seat credential resolution
// ---------------------------------------------------------------------------

/** Read ONE seat's stored credential; a broken store reads as absent. */
async function readSeatCredential(
  scope: ConnectorSourceScope,
  connectorId: string,
): Promise<{ value: string; refreshToken?: string; expiresAt?: number; clientId?: string; tokenType?: string } | null> {
  try {
    const stored = await getCredentialManager().get({
      type: 'connector',
      accountId: scope.accountId,
      spaceId: scope.productSpaceId,
      connectorId,
    })
    if (!stored || typeof stored.value !== 'string' || stored.value === '') return null
    return stored
  } catch (error) {
    debug('[connectors/tool-sources] credential read failed:', error)
    return null
  }
}

/**
 * apikey seats: single-field rows store the bare value; multi-field rows a
 * JSON string keyed by field id (the connect flow's write shape, mirrored).
 */
function resolveApikeyValues(fieldIds: readonly string[], storedValue: string): ToolConnectorCredentialValues {
  if (fieldIds.length <= 1) {
    const only = fieldIds[0]
    return only ? { [only]: storedValue } : {}
  }
  try {
    const parsed = JSON.parse(storedValue) as Record<string, unknown>
    const values: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') values[key] = value
    }
    return values
  } catch {
    return {}
  }
}

/**
 * The oauth read-time refresh. Returns the token values to materialize with,
 * or null when the seat must be OMITTED from this build (already-expired
 * token whose refresh failed — the removal side effect already ran).
 * Never throws: a refresh attempt is wrapped, cooldowns are honored.
 */
async function refreshOauthSeat(
  scope: ConnectorSourceScope,
  connectorId: string,
  mcpUrl: string,
  stored: { value: string; refreshToken?: string; expiresAt?: number; clientId?: string; tokenType?: string },
  options: BuildConnectorMcpServersOptions,
): Promise<ToolConnectorCredentialValues | null> {
  const instanceKey = instanceScopeKey(scope, connectorId)
  const expiresAt = typeof stored.expiresAt === 'number' ? stored.expiresAt : undefined
  const refreshDue = expiresAt !== undefined && expiresAt - REFRESH_AHEAD_MS <= Date.now()
  const expired = expiresAt !== undefined && expiresAt <= Date.now()

  // Nothing to do: token still comfortably valid, or nothing to refresh with.
  if (!refreshDue || !stored.refreshToken) {
    return { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: stored.value }
  }
  // Cool-down armed by an earlier failed refresh on this still-valid token:
  // serve the old token instead of retrying the doomed refresh every message.
  const cooldownUntil = refreshCooldownUntil.get(instanceKey)
  if (cooldownUntil !== undefined && cooldownUntil > Date.now()) {
    return { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: stored.value }
  }

  let refreshed: OAuthTokens
  try {
    refreshed = await tokenRefresher.refresh({
      mcpUrl,
      refreshToken: stored.refreshToken,
      clientId: stored.clientId ?? 'polo-ai',
    })
  } catch (error) {
    debug(`[connectors/tool-sources] token refresh failed for ${connectorId}:`, error)
    if (expired) {
      // Already-expired + refresh failed → the seat is done: row AND
      // credential go, onExpired pushes auth_expired. The SAME call's return
      // omits the seat (定盘) so the consuming pool sync disconnects it at
      // once. onExpired must never throw (card B guarantees) — belt and
      // braces here anyway: the removal below runs first.
      removeExpiredSeat(scope, connectorId, options)
      return null
    }
    // Still-valid token: keep serving it, arm the per-instance cool-down.
    refreshCooldownUntil.set(instanceKey, Date.now() + REFRESH_COOLDOWN_MS)
    return { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: stored.value }
  }

  // Refresh succeeded — write the full set back to the connector slot
  // (the connect flow's persist shape). A failed write-back still serves the
  // fresh token for THIS build; the next build simply refreshes again.
  try {
    await getCredentialManager().set({
      type: 'connector',
      accountId: scope.accountId,
      spaceId: scope.productSpaceId,
      connectorId,
    }, {
      value: refreshed.accessToken,
      ...(refreshed.refreshToken !== undefined ? { refreshToken: refreshed.refreshToken } : {}),
      ...(refreshed.expiresAt !== undefined ? { expiresAt: refreshed.expiresAt } : {}),
      clientId: stored.clientId ?? 'polo-ai',
      ...(refreshed.tokenType !== undefined ? { tokenType: refreshed.tokenType } : {}),
    })
  } catch (error) {
    debug(`[connectors/tool-sources] refresh write-back failed for ${connectorId}:`, error)
  }
  refreshCooldownUntil.delete(instanceKey)
  return { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: refreshed.accessToken }
}

/**
 * The already-expired removal: delete the credential, delete the row, push.
 * Order matters — the credential burn is fire-and-forget (card B's rule:
 * wechat holds no connector credential, but tool seats always do; the
 * unified delete tolerates an absent key), the row removal is sync, and
 * onExpired (the push) runs LAST so the renderer never sees a push for a
 * row that is already gone.
 */
function removeExpiredSeat(
  scope: ConnectorSourceScope,
  connectorId: string,
  options: BuildConnectorMcpServersOptions,
): void {
  try {
    void getCredentialManager().delete({
      type: 'connector',
      accountId: scope.accountId,
      spaceId: scope.productSpaceId,
      connectorId,
    }).catch(() => {})
  } catch {
    // Credential store gone (sandbox) — the row removal below still runs.
  }
  try {
    // Keep the store authoritative for the row; the removal helper lives in
    // connectors/storage (same one the disconnect handler uses).
    void removeConnectorInstance(scope.accountId, scope.productSpaceId, connectorId as AnyConnectorId)
  } catch (error) {
    debug('[connectors/tool-sources] expired row removal failed:', error)
  }
  try {
    options.onExpired?.({
      accountId: scope.accountId,
      productSpaceId: scope.productSpaceId,
      connectorId: connectorId as AnyConnectorId,
    })
  } catch (error) {
    // A throwing notifier must never break the build (never-throw discipline).
    debug('[connectors/tool-sources] onExpired notifier failed:', error)
  }
}

// ---------------------------------------------------------------------------
// The ONE builder
// ---------------------------------------------------------------------------

/**
 * Build the connector seats' MCP server configs for ONE trusted scope.
 * Returns `{}` for a scope with no connected http seats (the common
 * zero-source session) — and for EVERY failure: this function never throws.
 */
export async function buildConnectorMcpServers(
  scope: ConnectorSourceScope,
  options: BuildConnectorMcpServersOptions = {},
): Promise<Record<string, SdkMcpServerConfig>> {
  try {
    const cacheKey = scopeCacheKey(scope)
    const cached = serversCache.get(cacheKey)
    if (cached && Date.now() - cached.builtAt < CACHE_TTL_MS) {
      return cached.servers
    }

    const rows = readConnectorInstances(scope.accountId, scope.productSpaceId)
    const servers: Record<string, SdkMcpServerConfig> = {}

    for (const row of rows) {
      if (row.status !== 'connected') continue
      const pkg = getToolConnectorPackage(row.connectorId)
      // Messaging rows and foreign ids are not session tool sources.
      if (!pkg) continue
      // 一期会话接线只取 http 席（stdio 席是钉版子进程，不进会话池）。
      if (pkg.endpoint?.kind !== 'http') continue
      const connectorId: string = row.connectorId

      try {
        // The (possibly test-overridden) endpoint the seat materializes and
        // refreshes against — declared package endpoint in production.
        const overrideUrl = endpointOverrideForTests?.[row.connectorId]
        const endpoint = overrideUrl
          ? { kind: 'http' as const, url: overrideUrl }
          : pkg.endpoint

        let values: ToolConnectorCredentialValues = {}
        if (pkg.auth.kind !== 'none') {
          const stored = await readSeatCredential(scope, connectorId)
          // A connected row without a usable credential is a broken seat —
          // omit it (fail closed) rather than arming a guaranteed-401 client.
          // ('none' seats carry NO credential by design — the connect flow
          // stores nothing for them — so they skip this read entirely.)
          if (!stored) continue

          if (pkg.auth.kind === 'oauth') {
            const refreshed = await refreshOauthSeat(scope, connectorId, endpoint.url, stored, options)
            if (!refreshed) continue // expired-and-removed: omit from THIS build
            values = refreshed
          } else {
            values = resolveApikeyValues(pkg.auth.fields.map(f => f.id), stored.value)
          }
        }

        const request = materializeRequest({ ...pkg, endpoint }, values)
        if (request.type !== 'http') continue // unreachable for http seats — kept total
        servers[`connector-${connectorId}`] = { type: 'http', url: request.url, headers: request.headers }
      } catch (error) {
        // Per-seat degrade: one broken seat never drops its siblings.
        debug(`[connectors/tool-sources] seat ${connectorId} skipped:`, error)
      }
    }

    serversCache.set(cacheKey, { servers, builtAt: Date.now() })
    return servers
  } catch (error) {
    // Whole-build degrade (store vanished, unreadable file): no seats, no
    // throw — the USER sources' sync keeps running.
    debug('[connectors/tool-sources] build failed; no connector seats:', error)
    return {}
  }
}
