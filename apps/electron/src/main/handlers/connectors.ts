import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import { pushTyped } from '@polo-ai/server-core/transport'
// Catalog guards come from the renderer-safe barrel; the node-only instance
// storage rides its own subpath (never pulled into the renderer bundle).
import { getConnectorCatalogEntry, isConnectorId, type ConnectionInstance, type ConnectorId } from '@polo-ai/shared/connectors'
import { readConnectorInstances, removeConnectorInstance, upsertConnectorInstance } from '@polo-ai/shared/connectors/storage'
import type { HandlerDeps } from './handler-deps'
import { deriveTrustedScopeTriple } from './tab-browser'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.connectors.GET,
  RPC_CHANNELS.connectors.CONNECT,
  RPC_CHANNELS.connectors.DISCONNECT,
] as const

export interface ConnectorHandlerDeps {
  windowManager?: HandlerDeps['windowManager']
}

/**
 * POO-486 U0 — connector instance handlers (LOCAL_ONLY, GUI group).
 *
 * Scope discipline is the tab-browser/payment one: the trusted
 * account+ProductSpace+Workspace triple is derived Main-side on EVERY call
 * (deriveTrustedScopeTriple); the renderer never names the scope. A signed-out
 * local-account window (null triple) has no connector store — GET answers an
 * empty list and CONNECT/DISCONNECT fail closed (CONNECTORS_SCOPE_REQUIRED).
 *
 * U0 STUB: CONNECT only flips local instance state — 'connecting' now,
 * 'connected' after a 2-second simulated handshake — so the market UI, the
 * tab plumbing and the push channel are exercisable end to end. U2+ replaces
 * `scheduleSimulatedConnect` with the real per-bundle connect flows; the
 * channel contract, storage writes and CHANGED pushes stay as-is.
 */

/** In-flight simulated handshakes, keyed like the instances they flip. */
const pendingConnectTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearPendingConnect(key: string): void {
  const timer = pendingConnectTimers.get(key)
  if (timer) {
    clearTimeout(timer)
    pendingConnectTimers.delete(key)
  }
}

function pushInstancesChanged(
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  instances: ConnectionInstance[],
): void {
  pushTyped(server, RPC_CHANNELS.connectors.CHANGED, { to: 'all' }, {
    accountId,
    productSpaceId,
    instances,
  })
}

/**
 * The U2+ seam: today a fixed 2s handshake flips 'connecting' → 'connected'.
 * The timer is unref'd so a pending simulation never keeps the app alive at
 * quit; a disconnect (or a scope change tearing the store) cancels it.
 */
function scheduleSimulatedConnect(
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  connectorId: ConnectorId,
): void {
  const key = `${accountId}::${productSpaceId}::${connectorId}`
  clearPendingConnect(key)
  const timer = setTimeout(() => {
    pendingConnectTimers.delete(key)
    try {
      const instances = upsertConnectorInstance(accountId, productSpaceId, {
        connectorId,
        status: 'connected',
        connectedAt: new Date().toISOString(),
      })
      pushInstancesChanged(server, accountId, productSpaceId, instances)
    } catch {
      // The scope store vanished mid-simulation (sandbox/tests) — nothing to
      // update; the next GET re-syncs the renderer to the real state.
    }
  }, 2_000)
  timer.unref?.()
  pendingConnectTimers.set(key, timer)
}

export function registerConnectorHandlers(server: RpcServer, deps: ConnectorHandlerDeps = {}): void {
  server.handle(RPC_CHANNELS.connectors.GET, async (ctx) => {
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    // Signed-out local-account window: no account → no store, all cards idle.
    if (!triple) return []
    return readConnectorInstances(triple.accountId, triple.productSpaceId)
  })

  server.handle(RPC_CHANNELS.connectors.CONNECT, async (ctx, rawConnectorId: unknown) => {
    if (typeof rawConnectorId !== 'string' || !isConnectorId(rawConnectorId)) {
      throw new Error('CONNECTORS_ID_INVALID')
    }
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    if (!triple) throw new Error('CONNECTORS_SCOPE_REQUIRED')
    const connectorId = rawConnectorId
    // Catalog proof (defense in depth — isConnectorId already implies this).
    if (!getConnectorCatalogEntry(connectorId)) throw new Error('CONNECTORS_ID_INVALID')
    const instances = upsertConnectorInstance(triple.accountId, triple.productSpaceId, {
      connectorId,
      status: 'connecting',
    })
    pushInstancesChanged(server, triple.accountId, triple.productSpaceId, instances)
    scheduleSimulatedConnect(server, triple.accountId, triple.productSpaceId, connectorId)
    return instances.find(row => row.connectorId === connectorId) ?? null
  })

  server.handle(RPC_CHANNELS.connectors.DISCONNECT, async (ctx, rawConnectorId: unknown) => {
    if (typeof rawConnectorId !== 'string' || !isConnectorId(rawConnectorId)) {
      throw new Error('CONNECTORS_ID_INVALID')
    }
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    if (!triple) throw new Error('CONNECTORS_SCOPE_REQUIRED')
    clearPendingConnect(`${triple.accountId}::${triple.productSpaceId}::${rawConnectorId}`)
    const instances = removeConnectorInstance(triple.accountId, triple.productSpaceId, rawConnectorId)
    pushInstancesChanged(server, triple.accountId, triple.productSpaceId, instances)
  })
}
