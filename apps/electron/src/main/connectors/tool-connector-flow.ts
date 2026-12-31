/**
 * POO-635 card B — the 应用连接 (tool connector) main-process flows.
 *
 * ONE module owns the whole tool-seat chain the credential wizard rides
 * (handlers/connectors.ts registers the RPC channels; card D's session
 * wiring imports the SAME materialize helper through card A's pure
 * function — never a re-implementation):
 *
 * - connectTool        校验 → materialize → 真连 probe → 写凭据 → 写
 *                      connected 行 → push → reload。连接成功才写凭据与行
 *                      (卡文五): a failed probe leaves NO row and NO key —
 *                      POO-637 评审修复 P1-2: a seat that was ALREADY
 *                      connected keeps its row (a failed reconnect never
 *                      deletes the good line).
 * - startToolOAuth     the oauth-seat sub-flow: PoloOAuth drives metadata
 *                      discovery → (dynamic | declared) client → browser →
 *                      localhost callback → exchange. resolve = 授权完成进入
 *                      校验步, reject = 用户取消或链路失败 (评审修订 8).
 * - cancelToolOAuth    cancels the in-flight flow — PoloOAuth.cancel()
 *                      rejects the pending code promise (评审修订 5), so the
 *                      awaiting startToolOAuth fails fast instead of hanging.
 * - notify...          expiry push lives in handlers/connectors.ts
 *                      (notifyToolConnectorExpired — shared cannot push).
 *
 * Failure buckets (评审修订 7 — validateMcpConnection has no structured
 * status, only the errorType heuristic): needs-auth→key_invalid,
 * failed→network, invalid-schema→tool_error; an OAuth chain failure rides
 * reason 'tool_oauth_failed'.
 *
 * Isolated-lane seam: the REAL probes never run in tests — the *.isolated
 * lane pins a fake probe pair through setToolConnectorProbesForTests
 * (module state is per-process there; production never calls the setter).
 */

import type { RpcServer } from '@polo-ai/server-core/transport'
import { pushTyped } from '@polo-ai/server-core/transport'
import {
  getToolConnectorPackage,
  isToolConnectorId,
  materializeRequest,
  TOOL_CONNECTOR_OAUTH_TOKEN_FIELD,
  type AnyConnectorId,
  type ConnectionInstance,
  type ConnectorConnectFailureReason,
  type ConnectorFailureDetail,
  type ToolConnectorCredentialValues,
  type ToolConnectorPackage,
  type ToolConnectorRequest,
} from '@polo-ai/shared/connectors'
import { readConnectorInstances, removeConnectorInstance, upsertConnectorInstance } from '@polo-ai/shared/connectors/storage'
import { getCredentialManager } from '@polo-ai/shared/credentials'
import { PoloOAuth, type OAuthCallbacks, type OAuthTokens } from '@polo-ai/shared/auth'
import { validateMcpConnection, validateStdioMcpConnection } from '@polo-ai/shared/mcp'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'

/** 评审修订 9: the tool wizard's oauth registration client_name (card E's
 * operations registry). The module default CLIENT_NAME stays untouched. */
const TOOL_OAUTH_CLIENT_NAME = 'Polo AI'

// ---------------------------------------------------------------------------
// Probes — the "real connect" half of the chain
// ---------------------------------------------------------------------------

/** The probe verdict, reduced to the failure buckets the card maps. */
export type ToolProbeOutcome =
  | { ok: true }
  | { ok: false; errorType: 'needs-auth' | 'failed' | 'invalid-schema'; error: string }

export interface ToolConnectorProbeSeam {
  probeHttp: (input: { url: string; headers: Record<string, string> }) => Promise<ToolProbeOutcome>
  probeStdio: (input: { command: string; args: string[]; env: Record<string, string> }) => Promise<ToolProbeOutcome>
}

/**
 * The production probes ride the SAME validators the onboarding flow uses
 * (PoloMcpClient HTTP-only — SSE never validated; stdio spawns the pinned
 * command). The mapped errorType is the heuristic's own vocabulary, so the
 * failure-bucket mapping below stays total.
 */
const defaultProbeSeam: ToolConnectorProbeSeam = {
  probeHttp: async ({ url, headers }) => {
    const result = await validateMcpConnection({ mcpUrl: url, mcpHeaders: headers })
    if (result.success) return { ok: true }
    return {
      ok: false,
      errorType: result.errorType === 'needs-auth' || result.errorType === 'invalid-schema'
        ? result.errorType
        : 'failed',
      error: result.error ?? 'validation failed',
    }
  },
  probeStdio: async ({ command, args, env }) => {
    const result = await validateStdioMcpConnection({ command, args, env })
    if (result.success) return { ok: true }
    return {
      ok: false,
      errorType: result.errorType === 'needs-auth' || result.errorType === 'invalid-schema'
        ? result.errorType
        : 'failed',
      error: result.error ?? 'validation failed',
    }
  },
}

let probeSeam: ToolConnectorProbeSeam = defaultProbeSeam

/**
 * Isolated-lane seam: pin fake probes (never the real network) and restore
 * with null. Module state is safe — every *.isolated.ts runs its own process
 * and production never calls the setter.
 */
export function setToolConnectorProbesForTests(seam: Partial<ToolConnectorProbeSeam> | null): void {
  probeSeam = seam
    ? { ...defaultProbeSeam, ...seam }
    : defaultProbeSeam
}

/** 评审修订 7 — probe errorType → (reason, detail) for the one toast map. */
function mapProbeFailure(outcome: { errorType: 'needs-auth' | 'failed' | 'invalid-schema' }): {
  reason: ConnectorConnectFailureReason
  detail?: ConnectorFailureDetail
} {
  switch (outcome.errorType) {
    case 'needs-auth':
      // The endpoint refused the presented credential — the 七语桶
      // connector.fail.detail.keyInvalid copy.
      return { reason: 'auth_failed', detail: 'key_invalid' }
    case 'invalid-schema':
      // The seat answered but its tool schemas are unusable.
      return { reason: 'cli_error', detail: 'tool_error' }
    case 'failed':
    default:
      return { reason: 'network_error', detail: 'network' }
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** The per-instance key shape every in-flight map here uses. */
function instanceKey(accountId: string, productSpaceId: string, connectorId: string): string {
  return `${accountId}::${productSpaceId}::${connectorId}`
}

/** The handlers-side CHANGED push shape, mirrored (flow never imports
 * handlers — handlers imports flow; keeping the arrow one-way kills the
 * circular-import risk). */
function pushToolInstancesChanged(
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  instances: ConnectionInstance[],
  lastConnectFailure?: {
    connectorId: AnyConnectorId
    reason: ConnectorConnectFailureReason
    detail?: ConnectorFailureDetail
  },
): void {
  pushTyped(server, RPC_CHANNELS.connectors.CHANGED, { to: 'all' }, {
    accountId,
    productSpaceId,
    instances,
    ...(lastConnectFailure ? { lastConnectFailure } : {}),
  })
}

/** Fail the connect honestly: clear what THIS connect wrote and nothing
 * else, then one CHANGED push carrying the mapped bucket for the renderer
 * toast. POO-637 评审修复 P1-2: `hadConnectedRow` marks a seat that was
 * ALREADY connected when this attempt started — a failed reconnect (置换密钥
 * 手误、网络抖动、OAuth 重新授权失败) must NOT delete the good row: the old
 * row stays and the old credential was never overwritten (persist only runs
 * after a successful probe), so the seat keeps working. Only a connect with
 * no pre-existing connected row cleans the key slot. */
function failToolConnect(
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  connectorId: ToolConnectorPackage['id'],
  reason: ConnectorConnectFailureReason,
  detail?: ConnectorFailureDetail,
  options?: { hadConnectedRow?: boolean },
): void {
  try {
    const instances = options?.hadConnectedRow
      ? readConnectorInstances(accountId, productSpaceId)
      : removeConnectorInstance(accountId, productSpaceId, connectorId)
    pushToolInstancesChanged(server, accountId, productSpaceId, instances, {
      connectorId,
      reason,
      ...(detail ? { detail } : {}),
    })
  } catch {
    // The scope store vanished (sandbox/tests) — the push is best-effort.
  }
  writeDiagEvent({
    event: 'connector_connect_finished',
    connector: connectorId,
    ok: false,
    reason,
    ...(detail ? { detail } : {}),
  })
}

// ---------------------------------------------------------------------------
// connectTool — 校验 → materialize → probe → 写凭据 → 写行 → push → reload
// ---------------------------------------------------------------------------

export interface ConnectToolInput {
  server: RpcServer
  accountId: string
  productSpaceId: string
  connectorId: string
  /** The credential wizard's field values, keyed by the package's field ids. */
  fields?: Record<string, string>
  /** The session manager (reloadSourcesForScope); optional in test hosts. */
  sessionManager?: unknown
}

/**
 * Connect ONE tool seat end to end. Throws (fail closed, coded errors) when
 * the seat id is foreign, a required field is missing, the package has no
 * endpoint, the probe fails, or the credential write fails — in EVERY failure
 * case the store keeps only what was there before this attempt (评审修复
 * P1-2: a pre-existing connected row survives; P2-1: a failed row-write rolls
 * the just-written credential back). Resolves with the connected row.
 */
export async function connectTool(input: ConnectToolInput): Promise<ConnectionInstance | null> {
  const { server, accountId, productSpaceId, connectorId, fields } = input
  // 校验 1: the seat id. CONNECT/CLAIM_CODE keep their own four-id guards in
  // the handlers file — tool ids NEVER pass through those channels.
  if (!isToolConnectorId(connectorId)) throw new Error('CONNECTORS_ID_INVALID')
  const pkg = getToolConnectorPackage(connectorId)!
  const key = instanceKey(accountId, productSpaceId, connectorId)
  // POO-637 评审修复 P1-2: snapshot whether a connected row ALREADY exists
  // for this key — a failed attempt on such a seat must not delete it.
  const hadConnectedRow = readConnectorInstances(accountId, productSpaceId)
    .some(row => row.connectorId === connectorId && row.status === 'connected')
  const failOptions = { hadConnectedRow }

  // 校验 2 (required fields) + materialize (card A's pure function — shared
  // with card D). Both throw before anything is probed or written.
  let request: ToolConnectorRequest
  let values: ToolConnectorCredentialValues
  let oauthTokens: (OAuthTokens & { clientId: string }) | undefined
  try {
    const resolved = await resolveToolCredentialValues(accountId, productSpaceId, pkg, fields)
    values = resolved.values
    oauthTokens = resolved.oauthTokens
    request = materializeRequest(pkg, values)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('CONNECTORS_TOOL_FIELDS_MISSING')) throw error
    // materializeRequest throws TOOL_CONNECTOR_ENDPOINT_MISSING:<id> for a
    // package without an endpoint — never reachable for a listed seat, kept
    // fail closed.
    throw new Error('CONNECTORS_TOOL_ENDPOINT_MISSING')
  }

  // 真连 probe — the ONLY "network" step; nothing is written before it.
  const outcome = request.type === 'http'
    ? await probeSeam.probeHttp({ url: request.url, headers: request.headers })
    : await probeSeam.probeStdio({ command: request.command, args: request.args, env: request.env })
  if (!outcome.ok) {
    // 失败桶映射 (评审修订 7): needs-auth→key_invalid、failed→network、
    // invalid-schema→tool_error. No residue from THIS attempt (评审修复
    // P1-2: an existing connected row survives a failed reconnect).
    const failure = mapProbeFailure(outcome)
    failToolConnect(server, accountId, productSpaceId, connectorId, failure.reason, failure.detail, failOptions)
    throw new Error('CONNECTORS_TOOL_CONNECT_FAILED')
  }

  // 连接成功才写凭据与行 (卡文五) — credential FIRST; a failed write fails
  // closed (network_error push) before any row exists.
  try {
    await persistToolCredential(accountId, productSpaceId, pkg, values, oauthTokens)
  } catch {
    failToolConnect(server, accountId, productSpaceId, connectorId, 'network_error', undefined, failOptions)
    throw new Error('CONNECTORS_TOOL_CONNECT_FAILED')
  }
  // The handoff is consumed by THIS connect — a later reconnect re-reads the
  // stored credential (or runs a fresh oauth), never a stale memory token.
  pendingToolOAuthTokens.delete(key)

  let instances: ConnectionInstance[]
  try {
    instances = upsertConnectorInstance(accountId, productSpaceId, {
      connectorId,
      status: 'connected',
      connectedAt: new Date().toISOString(),
    })
  } catch {
    // POO-637 评审修复 P2-1: the credential write succeeded but the row
    // write failed — roll the JUST-WRITTEN credential back, or it strands
    // as an orphan key with no row. (A pre-existing connected row survives
    // untouched, per P1-2.)
    await getCredentialManager().delete({
      type: 'connector',
      accountId,
      spaceId: productSpaceId,
      connectorId,
    }).catch(() => {})
    failToolConnect(server, accountId, productSpaceId, connectorId, 'network_error', undefined, failOptions)
    throw new Error('CONNECTORS_TOOL_CONNECT_FAILED')
  }
  pushToolInstancesChanged(server, accountId, productSpaceId, instances)
  writeDiagEvent({ event: 'connector_connect_finished', connector: connectorId, ok: true })

  // reload the scope's LIVE sessions so they pick the seat's MCP server up
  // at once (评审修订 2's public seam). Best-effort: the credential and the
  // row are already committed — a reload hiccup never un-connects the card.
  const sessionManager = input.sessionManager as
    | { reloadSourcesForScope?: (scope: { accountId: string; productSpaceId: string }) => Promise<void> }
    | undefined
  if (typeof sessionManager?.reloadSourcesForScope === 'function') {
    await sessionManager
      .reloadSourcesForScope({ accountId, productSpaceId })
      .catch(() => {})
  }
  return instances.find(row => row.connectorId === connectorId) ?? null
}

/**
 * Resolve the credential values the materialize step consumes (apikey seats:
 * keyed by field id; oauth seats: the reserved accessToken key; none: empty).
 * A missing REQUIRED apikey field throws BEFORE any probe runs.
 */
async function resolveToolCredentialValues(
  accountId: string,
  productSpaceId: string,
  pkg: ToolConnectorPackage,
  fields?: Record<string, string>,
): Promise<{ values: ToolConnectorCredentialValues; oauthTokens?: OAuthTokens & { clientId: string } }> {
  if (pkg.auth.kind === 'apikey') {
    const values: Record<string, string> = {}
    const missing: string[] = []
    for (const field of pkg.auth.fields) {
      const raw = fields?.[field.id]?.trim() ?? ''
      if (raw === '') {
        if (field.required) missing.push(field.id)
        continue
      }
      values[field.id] = raw
    }
    if (missing.length > 0) throw new Error(`CONNECTORS_TOOL_FIELDS_MISSING:${missing.join(',')}`)
    return { values }
  }
  if (pkg.auth.kind === 'oauth') {
    // The oauth token rides the in-flight handoff (startToolOAuth just
    // granted) or the stored credential of a previous successful connect
    // (re-connect with a still-valid token). Neither → the probe runs
    // unauthenticated and the endpoint's needs-auth bucket explains it.
    const pending = pendingToolOAuthTokens.get(instanceKey(accountId, productSpaceId, pkg.id))
    if (pending) {
      return {
        values: { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: pending.tokens.accessToken },
        oauthTokens: { ...pending.tokens, clientId: pending.clientId },
      }
    }
    try {
      const stored = await getCredentialManager().get({
        type: 'connector',
        accountId,
        spaceId: productSpaceId,
        connectorId: pkg.id,
      })
      if (stored?.value) {
        return {
          values: { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: stored.value },
          oauthTokens: {
            accessToken: stored.value,
            refreshToken: stored.refreshToken,
            expiresAt: stored.expiresAt,
            tokenType: stored.tokenType ?? 'Bearer',
            clientId: stored.clientId ?? 'polo-ai',
          },
        }
      }
    } catch {
      // No/unreadable credential — the probe answers the honest bucket.
    }
    return { values: {} }
  }
  return { values: {} }
}

/**
 * 连接成功才写凭据 (卡文五): OAuth seats store the FULL set in the connector
 * slot (value/refreshToken/expiresAt/clientId/tokenType); apikey seats store
 * value=值 for a single field and a JSON string for multi-field packages;
 * 'none' seats store nothing.
 */
async function persistToolCredential(
  accountId: string,
  productSpaceId: string,
  pkg: ToolConnectorPackage,
  values: ToolConnectorCredentialValues,
  oauthTokens?: OAuthTokens & { clientId: string },
): Promise<void> {
  if (pkg.auth.kind === 'oauth' && oauthTokens) {
    await getCredentialManager().set({
      type: 'connector',
      accountId,
      spaceId: productSpaceId,
      connectorId: pkg.id,
    }, {
      value: oauthTokens.accessToken,
      ...(oauthTokens.refreshToken !== undefined ? { refreshToken: oauthTokens.refreshToken } : {}),
      ...(oauthTokens.expiresAt !== undefined ? { expiresAt: oauthTokens.expiresAt } : {}),
      clientId: oauthTokens.clientId,
      ...(oauthTokens.tokenType !== undefined ? { tokenType: oauthTokens.tokenType } : {}),
    })
    return
  }
  if (pkg.auth.kind === 'apikey') {
    const entries = Object.entries(values)
    if (entries.length === 0) return
    // 单字段 value=值；多字段 JSON 串 (卡文五)。
    const stored = entries.length === 1
      ? { value: entries[0]![1] }
      : { value: JSON.stringify(values) }
    await getCredentialManager().set({
      type: 'connector',
      accountId,
      spaceId: productSpaceId,
      connectorId: pkg.id,
    }, stored)
  }
  // auth kind 'none' — nothing to store.
}

// ---------------------------------------------------------------------------
// startToolOAuth / cancelToolOAuth — the oauth-seat sub-flow
// ---------------------------------------------------------------------------

/** Live oauth flows, keyed like the instances they belong to (the REAL
 * PoloOAuth or a scripted isolated-lane double — both answer the same two
 * methods). */
const pendingToolOAuth = new Map<string, ToolConnectorOAuthLike>()
/**
 * The granted token handoff between startToolOAuth and the connectTool call
 * that follows it in the wizard (评审修订 8: resolve = 授权完成进入校验步).
 * Cleared on cancel; connectTool reads it once per connect.
 */
const pendingToolOAuthTokens = new Map<string, { tokens: OAuthTokens; clientId: string }>()

function makeToolOAuthCallbacks(connectorId: string): OAuthCallbacks {
  return {
    // Progress chatter is UI-facing; the main-side flow keeps no log of it
    // (the diag discipline: counts and codes only, never URL/token content).
    // Chain failures land in failToolConnect; a user cancel stays silent.
    onStatus: () => {},
    onError: () => {},
  }
}

/**
 * The PoloOAuth construction seam. Production builds the REAL class (the
 * oauth sub-flow's metadata/registration/browser chain); the isolated lane
 * injects a scripted double — the REAL flow never runs in tests (红线: no
 * localhost callback servers, no browser opens, no fetch to oauth
 * endpoints).
 */
export interface ToolConnectorOAuthLike {
  authenticate: (options?: { clientId?: string }) => Promise<{ tokens: OAuthTokens; clientId: string }>
  cancel: () => void
}

let toolOAuthFactory: (config: { mcpUrl: string; clientName?: string }, callbacks: OAuthCallbacks) => ToolConnectorOAuthLike =
  (config, callbacks) => new PoloOAuth(config, callbacks)

/** Isolated-lane seam: pin a fake oauth flow; restore with null. */
export function setToolConnectorOAuthFactoryForTests(
  factory: ((config: { mcpUrl: string; clientName?: string }, callbacks: OAuthCallbacks) => ToolConnectorOAuthLike) | null,
): void {
  toolOAuthFactory = factory ?? ((config, callbacks) => new PoloOAuth(config, callbacks))
}

export interface StartToolOAuthInput {
  server: RpcServer
  accountId: string
  productSpaceId: string
  connectorId: string
}

/**
 * Run the oauth sub-flow for ONE tool seat and RESOLVE when the
 * authorization completed (the wizard then moves to its validation step —
 * connectTool consumes the handoff). Rejects on a user cancel ('OAuth flow
 * cancelled') or a chain failure, pushing reason 'tool_oauth_failed' for the
 * chain-failure case (a deliberate user cancel pushes nothing, mirroring the
 * messaging flows' U4-D-2 discipline).
 */
export async function startToolOAuth(input: StartToolOAuthInput): Promise<void> {
  const { server, accountId, productSpaceId, connectorId } = input
  const pkg = getToolConnectorPackage(connectorId)
  if (!pkg || !isToolConnectorId(connectorId)) throw new Error('CONNECTORS_ID_INVALID')
  if (pkg.auth.kind !== 'oauth') throw new Error('CONNECTORS_TOOL_NOT_OAUTH')
  if (pkg.endpoint?.kind !== 'http') throw new Error('CONNECTORS_TOOL_ENDPOINT_MISSING')

  const key = instanceKey(accountId, productSpaceId, connectorId)
  // POO-637 评审修复 P1-2: same reconnect discipline as connectTool — a
  // chain failure on an ALREADY-connected seat must not delete its row.
  const hadConnectedRow = readConnectorInstances(accountId, productSpaceId)
    .some(row => row.connectorId === connectorId && row.status === 'connected')
  // One live flow per seat: a re-start cancels the previous one (the driver
  // whitelist discipline, module-local here).
  pendingToolOAuth.get(key)?.cancel()
  writeDiagEvent({ event: 'connector_connect_started', connector: connectorId })
  // 评审修订 9: clientName 'Polo AI' explicitly — the module default stays
  // untouched. 评审修订 4: registerClient now throws the TYPED registration
  // error, so the 401/403 fallback inside authenticate() is reachable.
  const oauth = toolOAuthFactory(
    { mcpUrl: pkg.endpoint.url, clientName: TOOL_OAUTH_CLIENT_NAME },
    makeToolOAuthCallbacks(connectorId),
  )
  pendingToolOAuth.set(key, oauth)
  try {
    // A DECLARED static clientId (card A's package field) skips dynamic
    // registration entirely; the fallback ladder covers the gated case.
    const { tokens, clientId } = await oauth.authenticate(
      pkg.auth.clientId ? { clientId: pkg.auth.clientId } : undefined,
    )
    // POO-637 评审修复 P1-1 (写 handoff 前查一次): a cancel/re-start slipped
    // in while authenticate was resolving — this flow no longer owns the
    // seat key, so the granted tokens must NOT ride the handoff into the
    // next connectTool call. Throwing the canonical message keeps the
    // user-cancel semantics (no failure push).
    if (pendingToolOAuth.get(key) !== oauth) {
      throw new Error('OAuth flow cancelled')
    }
    pendingToolOAuthTokens.set(key, { tokens, clientId })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message !== 'OAuth flow cancelled') {
      // 链路失败 (metadata/registration/browser/exchange) — the honest
      // tool_oauth_failed push (评审修复 P1-2: an existing connected row
      // survives); the wizard's waiting step ALSO sees the reject (评审修订 8).
      failToolConnect(server, accountId, productSpaceId, connectorId, 'tool_oauth_failed', undefined, { hadConnectedRow })
    }
    throw error instanceof Error ? error : new Error(message)
  } finally {
    if (pendingToolOAuth.get(key) === oauth) pendingToolOAuth.delete(key)
  }
}

/**
 * Cancel the in-flight oauth sub-flow of ONE seat. PoloOAuth.cancel()
 * rejects the pending code promise and clears the watchdog (评审修订 5) —
 * the awaiting startToolOAuth rejects with 'OAuth flow cancelled', the
 * wizard's waiting step unblocks, and NO failure push fires (a user cancel
 * is not a failure). Idempotent: no live flow is a no-op.
 */
export function cancelToolOAuth(accountId: string, productSpaceId: string, connectorId: string): void {
  const key = instanceKey(accountId, productSpaceId, connectorId)
  const oauth = pendingToolOAuth.get(key)
  pendingToolOAuth.delete(key)
  pendingToolOAuthTokens.delete(key)
  oauth?.cancel()
}
