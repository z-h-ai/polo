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
 * Discipline (「Pi 摘除方案定盘」 onExpired rules + 评审修订 4/5 + D2 评审修复):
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
 *   (D2 评审修订 — 待卡面确认: "removal" now requires the token endpoint to
 *   have EXPLICITLY REFUSED the refresh, a 4xx / invalid_grant word family.
 *   A network outage, a timeout or a 5xx is NOT proof the seat is dead: the
 *   row + credential survive, the seat is merely omitted from that build and
 *   a 5-minute cooldown keeps the doomed refresh from retrying every message
 *   — the same conservative stance as auth/state.ts:158-160.)
 * - A refresh failure on a NOT-yet-expired token keeps the old token and
 *   arms a per-instance 5-minute cooldown so every message does not retry
 *   the same doomed refresh.
 * - Concurrent safety (D2 评审修复 P1): same-scope builds in flight are
 *   SHARED (a `pendingBuilds` map — two sessions of one scope on a cold
 *   cache run ONE build, one refresh), and the refresh itself rides the
 *   cross-process lease + re-read + compareAndSwap discipline the repo
 *   already established for LLM OAuth rotation (auth/state.ts) — a stale
 *   refresher can never overwrite or delete a newer credential, and only a
 *   WON CAS may delete the credential and remove the row.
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
  type ToolConnectorId,
} from './tool-package'
import { getCredentialManager } from '../credentials'
import { PoloOAuth, type OAuthTokens } from '../auth'
import type { SdkMcpServerConfig } from '../agent/backend/types'
import { debug } from '../utils/debug'

/** The trusted scope one seat map belongs to. */
export interface ConnectorSourceScope {
  accountId: string
  productSpaceId: string
}

/** The seat that expired-and-removed itself during a build. */
export interface ConnectorExpiredEvent {
  accountId: string
  productSpaceId: string
  /**
   * D2 评审修复 P2-4: session tool seats only — narrowed from AnyConnectorId
   * (messaging rows never reach this builder), so card B's
   * notifyToolConnectorExpired takes the id without a cast.
   */
  connectorId: ToolConnectorId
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
 * Test helper (exported for testing only, mirroring auth/state.ts's
 * _resetRefreshMutex): clear every refresh cooldown. Cooldowns intentionally
 * SURVIVE cache invalidations, so a suite sharing one scope+instance across
 * tests needs this to start each case clean.
 */
export function _resetConnectorRefreshCooldownsForTests(): void {
  refreshCooldownUntil.clear()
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
/**
 * D2 评审修复 P2-2: the refresh HTTP rides the send/creation critical path —
 * a hung token endpoint must not stall pre-chat prep or
 * constructAgentUnlocked (inside the lifecycle lock). The whole refresh
 * (metadata discovery + POST) is raced against this cap; a timeout falls
 * into the NOT-rejected failure branch (omit-if-expired + cooldown, never a
 * removal).
 */
const REFRESH_TIMEOUT_MS = 12_000

interface ConnectorServersCacheEntry {
  servers: Record<string, SdkMcpServerConfig>
  builtAt: number
}

/** Per-scope short TTL cache (评审修订 4). */
const serversCache = new Map<string, ConnectorServersCacheEntry>()

/**
 * D2 评审修复 P1: per-scope IN-FLIGHT builds. Two sessions of one scope
 * hitting a cold cache together share ONE build — one refresh HTTP — instead
 * of racing two identical refreshes against one credential.
 */
const pendingBuilds = new Map<string, Promise<Record<string, SdkMcpServerConfig>>>()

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

/** The connector-slot credential id for one seat. */
function connectorCredentialId(scope: ConnectorSourceScope, connectorId: string) {
  return { type: 'connector' as const, accountId: scope.accountId, spaceId: scope.productSpaceId, connectorId }
}

/**
 * Drop the seat map cache — one scope, or everything when no scope is given.
 * Called by SessionManager.reloadSourcesForScope so a connect/disconnect/
 * expiry is visible to live sessions on their next build without waiting
 * out the TTL.
 */
export function invalidateConnectorMcpServersCache(scope?: ConnectorSourceScope): void {
  if (scope) {
    serversCache.delete(scopeCacheKey(scope))
    // An in-flight build that predates the invalidation is stale by
    // definition — drop it too, so the next caller starts a FRESH build
    // instead of latching onto the pre-invalidation one.
    pendingBuilds.delete(scopeCacheKey(scope))
  } else {
    serversCache.clear()
    pendingBuilds.clear()
  }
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
 * apikey seats: the stored payload mirrors the connect flow's write shape
 * (tool-connector-flow persistToolCredential): a values record keyed by
 * field id when MORE THAN ONE field carried a value, the BARE value when
 * exactly one did (single-field packages included), nothing stored when zero
 * did. The read therefore keys on the PAYLOAD — a parsed string-valued
 * object is the record, anything else is the bare value — not on the
 * declared field count, so both sides stay symmetric even when optional
 * fields were left empty (D2 评审修复 P3-2).
 */
function resolveApikeyValues(fieldIds: readonly string[], storedValue: string): ToolConnectorCredentialValues {
  let parsed: unknown
  try {
    parsed = JSON.parse(storedValue)
  } catch {
    parsed = undefined
  }
  if (
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    && Object.values(parsed as Record<string, unknown>).some(v => typeof v === 'string')
  ) {
    const values: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && value !== '') values[key] = value
    }
    if (Object.keys(values).length > 0) return values
  }
  // The bare single-value write shape. Only a single-declared-field package
  // can resolve it to a field id; a multi-field declaration cannot know
  // WHICH field a bare value belongs to and resolves to nothing (the caller
  // omits the seat — fail closed, the write side never produces this shape).
  const only = fieldIds.length === 1 ? fieldIds[0] : undefined
  return only ? { [only]: storedValue } : {}
}

// ---------------------------------------------------------------------------
// Refresh failure classification + timeout (D2 评审修复 P2-1 / P2-2)
// ---------------------------------------------------------------------------

/**
 * Did the token endpoint EXPLICITLY refuse this refresh? Only a refusal may
 * remove an expired seat (D2 评审修复 P2-1 — auth/state.ts:158-160: "Be
 * conservative - don't clear for network errors"): an HTTP 4xx from the
 * endpoint (PoloOAuth throws the typed McpTokenRefreshError carrying the
 * status and body) or the invalid_grant word family. Network failures,
 * timeouts, 5xx and unknown errors NEVER classify as a refusal.
 */
function isTokenRefreshRejected(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status
  if (typeof status === 'number' && status >= 400 && status < 500) return true
  const message = error instanceof Error ? error.message : String(error)
  return (
    message.includes('invalid_grant') ||
    message.includes('invalid_refresh_token') ||
    message.includes('Refresh token not found or invalid')
  )
}

/**
 * The refresh with a hard cap (P2-2). A timed-out attempt keeps running in
 * the background (the seam carries no abort signal) — its late rejection is
 * swallowed so it can never surface as an unhandled rejection after the
 * race settled.
 */
async function refreshWithTimeout(input: { mcpUrl: string; refreshToken: string; clientId: string }): Promise<OAuthTokens> {
  const attempt = tokenRefresher.refresh(input)
  attempt.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      attempt,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`token refresh timed out after ${REFRESH_TIMEOUT_MS}ms`)),
          REFRESH_TIMEOUT_MS,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// The oauth read-time refresh — lease + re-read + CAS (D2 评审修复 P1)
// ---------------------------------------------------------------------------

/**
 * The oauth read-time refresh. Returns the token values to materialize with,
 * or null when the seat must be OMITTED from this build. Never throws.
 *
 * Concurrency discipline mirrors the LLM OAuth rotation (auth/state.ts):
 * the refresh runs under a cross-process exclusive lease keyed per seat,
 * re-reads the credential once the lease is held, CASes the rotation back
 * against the generation it read, and CAS-deletes (row + onExpired) only
 * when a dead seat's credential is still the one it read — a concurrent
 * rotation always wins and its newer credential is served instead.
 */
async function refreshOauthSeat(
  scope: ConnectorSourceScope,
  connectorId: ToolConnectorId,
  mcpUrl: string,
  stored: { value: string; refreshToken?: string; expiresAt?: number; clientId?: string; tokenType?: string },
  options: BuildConnectorMcpServersOptions,
): Promise<ToolConnectorCredentialValues | null> {
  const instanceKey = instanceScopeKey(scope, connectorId)
  const expiresAt = typeof stored.expiresAt === 'number' ? stored.expiresAt : undefined
  const refreshDue = expiresAt !== undefined && expiresAt - REFRESH_AHEAD_MS <= Date.now()
  const expired = expiresAt !== undefined && expiresAt <= Date.now()

  // Nothing to do: token still comfortably valid.
  if (!refreshDue) {
    return { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: stored.value }
  }
  // ALREADY expired with nothing to refresh with: definitively dead — the
  // same ownership-checked removal an explicitly-refused refresh takes
  // (P3-3: this is the 「明确失效」 branch, not the conservative network one).
  if (!stored.refreshToken) {
    if (expired) return removeExpiredSeatIfStillOurs(scope, connectorId, stored, options)
    return { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: stored.value }
  }
  // Cool-down armed by an earlier failed refresh on this token: not-yet-
  // expired tokens keep serving the old value; ALREADY-expired ones are
  // omitted for this build (an expired token is useless to a session) — the
  // row and credential stay untouched either way (P2-1 保守口径).
  const cooldownUntil = refreshCooldownUntil.get(instanceKey)
  if (cooldownUntil !== undefined && cooldownUntil > Date.now()) {
    return expired ? null : { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: stored.value }
  }

  try {
    return await getCredentialManager().withExclusiveLease(
      `tool-connector-refresh:${instanceKey}`,
      async () => {
        // Re-read under the lease: a preceding refresher (this or another
        // process) may have rotated the credential while we waited.
        let current = stored
        try {
          const persisted = await getCredentialManager().getPersisted(
            connectorCredentialId(scope, connectorId),
          )
          if (persisted && typeof persisted.value === 'string' && persisted.value !== '') current = persisted
        } catch (error) {
          debug(`[connectors/tool-sources] lease re-read failed for ${connectorId}:`, error)
        }

        const currentExpiresAt = typeof current.expiresAt === 'number' ? current.expiresAt : undefined
        const currentExpired = currentExpiresAt !== undefined && currentExpiresAt <= Date.now()
        const currentRefreshDue = currentExpiresAt !== undefined && currentExpiresAt - REFRESH_AHEAD_MS <= Date.now()

        // Someone refreshed for us while we waited — serve the fresh token.
        if (!currentRefreshDue) {
          return { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: current.value }
        }
        if (!current.refreshToken) {
          if (currentExpired) return removeExpiredSeatIfStillOurs(scope, connectorId, current, options)
          return { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: current.value }
        }
        // The wait for the lease may also have armed a cooldown.
        const leaseCooldown = refreshCooldownUntil.get(instanceKey)
        if (leaseCooldown !== undefined && leaseCooldown > Date.now()) {
          return currentExpired ? null : { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: current.value }
        }

        let refreshed: OAuthTokens
        try {
          refreshed = await refreshWithTimeout({
            mcpUrl,
            refreshToken: current.refreshToken,
            clientId: current.clientId ?? 'polo-ai',
          })
        } catch (error) {
          debug(`[connectors/tool-sources] token refresh failed for ${connectorId}:`, error)
          if (currentExpired) {
            if (isTokenRefreshRejected(error)) {
              // The endpoint explicitly refused: the seat is definitively
              // dead → ownership-checked removal, omitted from THIS build
              // (定盘: 外层 sync 当即 disconnect).
              return removeExpiredSeatIfStillOurs(scope, connectorId, current, options)
            }
            // Network outage / 5xx / timeout (P2-1, 待卡面确认): NOT proof
            // of death — keep the row AND credential, omit this build, arm
            // the cooldown so the next message does not retry the doomed
            // refresh.
            refreshCooldownUntil.set(instanceKey, Date.now() + REFRESH_COOLDOWN_MS)
            return null
          }
          // Still-valid token: keep serving it, arm the per-instance cooldown.
          refreshCooldownUntil.set(instanceKey, Date.now() + REFRESH_COOLDOWN_MS)
          return { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: current.value }
        }

        // Refresh succeeded — CAS the full set back to the connector slot
        // (the connect flow's persist shape). A LOST swap means a concurrent
        // rotation won: serve ITS token. A failed CAS (unsupported backend,
        // store error) still serves the fresh token for THIS build; the next
        // build simply refreshes again.
        try {
          const swap = await getCredentialManager().compareAndSwap(
            connectorCredentialId(scope, connectorId),
            { value: current.value, refreshToken: current.refreshToken },
            {
              value: refreshed.accessToken,
              ...(refreshed.refreshToken !== undefined ? { refreshToken: refreshed.refreshToken } : {}),
              ...(refreshed.expiresAt !== undefined ? { expiresAt: refreshed.expiresAt } : {}),
              clientId: current.clientId ?? 'polo-ai',
              ...(refreshed.tokenType !== undefined ? { tokenType: refreshed.tokenType } : {}),
            },
          )
          if (!swap.updated) {
            debug(`[connectors/tool-sources] connector credential changed during refresh for ${connectorId}; keeping the newer token`)
            refreshCooldownUntil.delete(instanceKey)
            if (!swap.current || typeof swap.current.value !== 'string' || swap.current.value === '') return null
            return { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: swap.current.value }
          }
        } catch (error) {
          debug(`[connectors/tool-sources] refresh write-back failed for ${connectorId}:`, error)
        }
        refreshCooldownUntil.delete(instanceKey)
        return { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: refreshed.accessToken }
      },
    )
  } catch (error) {
    // The lease itself failed (no CAS/lease backend, broken store) — degrade
    // to the token this build already read. Never throw (定盘纪律).
    debug(`[connectors/tool-sources] refresh lease failed for ${connectorId}:`, error)
    return expired ? null : { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: stored.value }
  }
}

/**
 * The already-expired removal, ownership-checked (D2 评审修复 P1): the
 * credential is CAS-DELETED against the token generation this build read;
 * the row removal and the onExpired push run ONLY when the CAS wins. A lost
 * swap means a concurrent writer rotated/replaced the credential — the seat
 * is NOT proven dead anymore and the newer credential is served instead
 * (same discipline as auth/state.ts's failed-refresh clearing).
 *
 * Returns the values to serve after a LOST swap, or null when the seat was
 * removed (or the swap could not run — conservative: no removal) and must be
 * omitted from this build. Never throws.
 */
async function removeExpiredSeatIfStillOurs(
  scope: ConnectorSourceScope,
  connectorId: ToolConnectorId,
  current: { value: string; refreshToken?: string },
  options: BuildConnectorMcpServersOptions,
): Promise<ToolConnectorCredentialValues | null> {
  const instanceKey = instanceScopeKey(scope, connectorId)
  let removed = false
  let newer: { value: string } | null = null
  try {
    const swap = await getCredentialManager().compareAndSwap(
      connectorCredentialId(scope, connectorId),
      { value: current.value, refreshToken: current.refreshToken },
      null,
    )
    removed = swap.updated
    newer = swap.updated ? null : (swap.current ?? null)
  } catch (error) {
    debug(`[connectors/tool-sources] expired-seat CAS failed for ${connectorId}; keeping the row:`, error)
  }
  if (!removed) {
    if (newer && typeof newer.value === 'string' && newer.value !== '') {
      return { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: newer.value }
    }
    // The credential is gone/unreadable or the CAS could not run: omit this
    // build and arm the cooldown — a possibly-dead seat is never retried
    // every message, and never deleted on an unproven claim.
    refreshCooldownUntil.set(instanceKey, Date.now() + REFRESH_COOLDOWN_MS)
    return null
  }
  removeExpiredSeat(scope, connectorId, options)
  return null
}

/**
 * The removal tail: delete the row, push. The CREDENTIAL burn already
 * happened as the ownership-checked CAS in `removeExpiredSeatIfStillOurs` —
 * callers only reach here on a won swap, so the renderer never sees a push
 * for a row that is already gone. Row removal is sync; onExpired (card B's
 * push) runs LAST and is contained (never-throw discipline).
 */
function removeExpiredSeat(
  scope: ConnectorSourceScope,
  connectorId: ToolConnectorId,
  options: BuildConnectorMcpServersOptions,
): void {
  try {
    // Keep the store authoritative for the row; the removal helper lives in
    // connectors/storage (same one the disconnect handler uses).
    void removeConnectorInstance(scope.accountId, scope.productSpaceId, connectorId)
  } catch (error) {
    debug('[connectors/tool-sources] expired row removal failed:', error)
  }
  try {
    options.onExpired?.({
      accountId: scope.accountId,
      productSpaceId: scope.productSpaceId,
      connectorId,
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
 * The per-scope build body. Never rejects (every failure degrades to a
 * partial/empty map); the pendingBuilds bookkeeping lives in
 * buildConnectorMcpServers.
 */
async function buildScopeServers(
  scope: ConnectorSourceScope,
  options: BuildConnectorMcpServersOptions,
): Promise<Record<string, SdkMcpServerConfig>> {
  const rows = readConnectorInstances(scope.accountId, scope.productSpaceId)
  const servers: Record<string, SdkMcpServerConfig> = {}

  for (const row of rows) {
    if (row.status !== 'connected') continue
    const pkg = getToolConnectorPackage(row.connectorId)
    // Messaging rows and foreign ids are not session tool sources.
    if (!pkg) continue
    // 一期会话接线只取 http 席（stdio 席是钉版子进程，不进会话池）。
    if (pkg.endpoint?.kind !== 'http') continue
    // The package id IS the row id for tool rows (getToolConnectorPackage
    // matched it) — kept as the declared ToolConnectorId so the removal and
    // the onExpired event carry the narrowed type (P2-4) with no cast.
    const connectorId: ToolConnectorId = pkg.id

    try {
      // The (possibly test-overridden) endpoint the seat materializes and
      // refreshes against — declared package endpoint in production.
      const overrideUrl = endpointOverrideForTests?.[connectorId]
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
          if (!refreshed) continue // expired-and-removed (or conservatively omitted): out of THIS build
          values = refreshed
        } else {
          values = resolveApikeyValues(pkg.auth.fields.map(f => f.id), stored.value)
          // P3-2: the write side stores NOTHING when zero fields carried a
          // value, and an unresolvable multi-field payload reads as empty —
          // omit the seat (fail closed) rather than arming a credential-less
          // client.
          if (Object.keys(values).length === 0) continue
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

  serversCache.set(scopeCacheKey(scope), { servers, builtAt: Date.now() })
  return servers
}

/**
 * Build the connector seats' MCP server configs for ONE trusted scope.
 * Returns `{}` for a scope with no connected http seats (the common
 * zero-source session) — and for EVERY failure: this function never throws.
 */
export async function buildConnectorMcpServers(
  scope: ConnectorSourceScope,
  options: BuildConnectorMcpServersOptions = {},
): Promise<Record<string, SdkMcpServerConfig>> {
  const cacheKey = scopeCacheKey(scope)
  try {
    const cached = serversCache.get(cacheKey)
    if (cached && Date.now() - cached.builtAt < CACHE_TTL_MS) {
      return cached.servers
    }

    // P1: a same-scope build already in flight is SHARED — this caller
    // awaits it instead of racing its own refresh against the same
    // credential. (The entry is set synchronously before the first await of
    // the build body, so a concurrent caller can never slip past it.)
    const pending = pendingBuilds.get(cacheKey)
    if (pending) {
      try {
        return await pending
      } catch (error) {
        // Unreachable (builds never reject) — belt and braces for the
        // never-throw discipline.
        debug('[connectors/tool-sources] shared build failed; no connector seats:', error)
        return {}
      }
    }

    const build = buildScopeServers(scope, options)
    pendingBuilds.set(cacheKey, build)
    try {
      return await build
    } finally {
      pendingBuilds.delete(cacheKey)
    }
  } catch (error) {
    // Whole-build degrade (store vanished, unreadable file): no seats, no
    // throw — the USER sources' sync keeps running.
    debug('[connectors/tool-sources] build failed; no connector seats:', error)
    return {}
  }
}
