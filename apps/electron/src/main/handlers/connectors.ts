import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import { pushTyped } from '@polo-ai/server-core/transport'
// Catalog guards come from the renderer-safe barrel; the node-only instance
// storage rides its own subpath (never pulled into the renderer bundle).
import { getConnectorCatalogEntry, isConnectorId, isFolderConnectorId, type ConnectionInstance, type ConnectorId } from '@polo-ai/shared/connectors'
import { readConnectorInstances, removeConnectorInstance, upsertConnectorInstance } from '@polo-ai/shared/connectors/storage'
import { getCredentialManager } from '@polo-ai/shared/credentials'
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'
import { getFolderConnectorDriver } from '../connectors/folder-data-plane'
import type { FolderConnectSession } from '../connectors/folder-driver'
import { getFeishuConnectorDriver } from '../connectors/feishu-data-plane'
import type { FeishuConnectSession } from '../connectors/feishu-driver'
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

/** Optional CONNECT payload (POO-486 U1): the folder-custom picked directory. */
export interface ConnectorConnectOptions {
  /** folder-custom only: the absolute directory the user picked in the dialog. */
  folderPath?: string
}

/**
 * POO-486 U0/U1/U2 — connector instance handlers (LOCAL_ONLY, GUI group).
 *
 * Scope discipline is the tab-browser/payment one: the trusted
 * account+ProductSpace+Workspace triple is derived Main-side on EVERY call
 * (deriveTrustedScopeTriple); the renderer never names the scope. A signed-out
 * local-account window (null triple) has no connector store — GET answers an
 * empty list and CONNECT/DISCONNECT fail closed (CONNECTORS_SCOPE_REQUIRED).
 *
 * U1: the folder bundles run the REAL probe flow (a 10s reachability probe on
 * the mapped directory — macOS puts up the TCC dialog on the first access)
 * — see ../connectors/folder-driver. A failure (user_denied / timeout /
 * path_missing) returns the card to「未连接」and rides the CHANGED push's
 * lastConnectFailure so the renderer can say WHY in one toast.
 *
 * U2: the Feishu bundle runs the REAL device-code flow (the bundled lark-cli,
 * an instance-isolated config home, the browser-side authorization page) —
 * see ../connectors/feishu-driver. The remaining bundles keep the U0 stub
 * until their units land; the channel contract, storage writes and CHANGED
 * pushes are identical for all three.
 */

/** In-flight simulated handshakes, keyed like the instances they flip. */
const pendingConnectTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** Live Feishu device-code sessions, keyed like the instances they flip. */
const pendingFeishuSessions = new Map<string, FeishuConnectSession>()

/** Live folder probe sessions, keyed like the instances they flip. */
const pendingFolderSessions = new Map<string, FolderConnectSession>()

function clearPendingConnect(key: string): void {
  const timer = pendingConnectTimers.get(key)
  if (timer) {
    clearTimeout(timer)
    pendingConnectTimers.delete(key)
  }
  pendingFeishuSessions.get(key)?.cancel()
  pendingFolderSessions.get(key)?.cancel()
}

function pushInstancesChanged(
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  instances: ConnectionInstance[],
  lastConnectFailure?: { connectorId: ConnectorId; reason: 'user_denied' | 'timeout' | 'path_missing' },
): void {
  pushTyped(server, RPC_CHANNELS.connectors.CHANGED, { to: 'all' }, {
    accountId,
    productSpaceId,
    instances,
    ...(lastConnectFailure ? { lastConnectFailure } : {}),
  })
}

/**
 * The U1+/U2 seam for the NON-feishu bundles: a fixed 2s handshake flips
 * 'connecting' → 'connected'. The timer is unref'd so a pending simulation
 * never keeps the app alive at quit; a disconnect cancels it.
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

  server.handle(RPC_CHANNELS.connectors.CONNECT, async (ctx, rawConnectorId: unknown, rawOptions?: unknown) => {
    if (typeof rawConnectorId !== 'string' || !isConnectorId(rawConnectorId)) {
      throw new Error('CONNECTORS_ID_INVALID')
    }
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    if (!triple) throw new Error('CONNECTORS_SCOPE_REQUIRED')
    const connectorId = rawConnectorId
    // Catalog proof (defense in depth — isConnectorId already implies this).
    if (!getConnectorCatalogEntry(connectorId)) throw new Error('CONNECTORS_ID_INVALID')
    // POO-486 U1: only folder-custom carries a picked directory; a foreign
    // shape fails closed (a non-string or empty path is no path at all).
    const options = (rawOptions && typeof rawOptions === 'object' ? rawOptions : {}) as ConnectorConnectOptions
    const folderPath = options.folderPath
    if (connectorId === 'folder-custom' && (typeof folderPath !== 'string' || folderPath.trim().length === 0)) {
      throw new Error('CONNECTORS_FOLDER_PATH_REQUIRED')
    }
    const instances = upsertConnectorInstance(triple.accountId, triple.productSpaceId, {
      connectorId,
      status: 'connecting',
    })
    pushInstancesChanged(server, triple.accountId, triple.productSpaceId, instances)
    if (connectorId === 'feishu') {
      // POO-486 U2: the REAL device-code flow. The session whitelist lives in
      // the driver (one live session per instance); a second click on the
      // card while one is running fails closed.
      startFeishuConnect(server, deps, triple.accountId, triple.productSpaceId)
    } else if (isFolderConnectorId(connectorId)) {
      // POO-486 U1: the REAL probe flow (10s budget; macOS TCC dialog).
      startFolderConnect(server, triple.accountId, triple.productSpaceId, connectorId, folderPath)
    } else {
      scheduleSimulatedConnect(server, triple.accountId, triple.productSpaceId, connectorId)
    }
    return instances.find(row => row.connectorId === connectorId) ?? null
  })

  server.handle(RPC_CHANNELS.connectors.DISCONNECT, async (ctx, rawConnectorId: unknown) => {
    if (typeof rawConnectorId !== 'string' || !isConnectorId(rawConnectorId)) {
      throw new Error('CONNECTORS_ID_INVALID')
    }
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    if (!triple) throw new Error('CONNECTORS_SCOPE_REQUIRED')
    clearPendingConnect(`${triple.accountId}::${triple.productSpaceId}::${rawConnectorId}`)
    if (rawConnectorId === 'feishu') {
      // 断开 = 取消活会话 + 烧掉实例 config 目录（token 只活在里面）
      // + 清掉该实例的凭据键（无键时为 no-op）。
      getFeishuConnectorDriver().removeInstanceHome(triple.accountId, triple.productSpaceId)
      try {
        await getCredentialManager().delete({
          type: 'connector',
          accountId: triple.accountId,
          spaceId: triple.productSpaceId,
          connectorId: 'feishu',
        })
      } catch {
        // A missing key must not fail the disconnect.
      }
    }
    // Folders (U1): 断开 = 清状态 only — the session cancels above, the row
    // (and with it folder-custom's stored path) drops below; the USER'S files
    // are never touched.
    const instances = removeConnectorInstance(triple.accountId, triple.productSpaceId, rawConnectorId)
    pushInstancesChanged(server, triple.accountId, triple.productSpaceId, instances)
  })
}

/**
 * POO-486 U2 — the Feishu device-code connect flow (spec §5.1/§5.2). The card
 * sits on 'connecting' while the driver runs `config init --new` and polls
 * `auth status`; outcomes drive the rows:
 * - connected → upsert 'connected' (卡片翻绿),
 * - user_cancelled / any failure → back to 未连接 (row removed);
 *   the outcome family (user cancel vs failure vs timeout) only differs in
 *   the diag record, never in fabricated UI state.
 * Analytics (开始/完成/时长) ride the diag log — counts and codes only.
 */
function startFeishuConnect(
  server: RpcServer,
  deps: ConnectorHandlerDeps,
  accountId: string,
  productSpaceId: string,
): void {
  const driver = getFeishuConnectorDriver()
  const session = driver.startConnect(accountId, productSpaceId, {
    onVerificationUrl: (url) => {
      // The authorization page opens in the SYSTEM BROWSER through the
      // window-manager funnel (same classification as renderer opens).
      deps.windowManager?.openExternalUrl(url, 'connector-feishu')
    },
  })
  pendingFeishuSessions.set(`${accountId}::${productSpaceId}::feishu`, session)
  writeDiagEvent({ event: 'connector_connect_started', connector: 'feishu' })
  void session.done
    .then((outcome) => {
      if (outcome.outcome === 'connected') {
        try {
          const instances = upsertConnectorInstance(accountId, productSpaceId, {
            connectorId: 'feishu',
            status: 'connected',
            connectedAt: new Date().toISOString(),
          })
          pushInstancesChanged(server, accountId, productSpaceId, instances)
        } catch {
          // The scope store vanished mid-connect (sandbox/tests) — the next
          // GET re-syncs the renderer to the real state.
        }
        writeDiagEvent({ event: 'connector_connect_finished', connector: 'feishu', ok: true, durationMs: outcome.durationMs })
      } else {
        // Cancelled (user closed the browser / pressed again) or failed —
        // both return the card to「未连接」; the reason family stays in diag.
        try {
          const instances = removeConnectorInstance(accountId, productSpaceId, 'feishu')
          pushInstancesChanged(server, accountId, productSpaceId, instances)
        } catch {
          // Same store-vanished tolerance as above.
        }
        writeDiagEvent({
          event: 'connector_connect_finished',
          connector: 'feishu',
          ok: false,
          reason: outcome.reason,
          durationMs: outcome.durationMs,
        })
      }
    })
    .finally(() => {
      pendingFeishuSessions.delete(`${accountId}::${productSpaceId}::feishu`)
    })
}

/**
 * POO-486 U1 — the folder probe connect flow. The card sits on 'connecting'
 * while the driver runs the 10s reachability probe (macOS puts up the TCC
 * dialog on the first access); outcomes drive the rows:
 * - connected → upsert 'connected' with the root path (folder-custom's
 *   user-chosen directory persists on the row; fixed folders re-derive
 *   theirs from the OS on every use) — 卡片翻绿;
 * - user_denied / timeout / path_missing → back to 未连接 (row removed);
 *   the reason rides the CHANGED push's lastConnectFailure for the one
 *   renderer toast, and the diag record keeps the same family;
 * - cancelled (a disconnect during the probe) → nothing: the disconnect
 *   already removed the row and pushed.
 * Analytics (开始/完成/时长) ride the diag log — counts and codes only.
 */
function startFolderConnect(
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  connectorId: Extract<ConnectorId, 'folder-downloads' | 'folder-desktop' | 'folder-documents' | 'folder-custom'>,
  folderPath: string | undefined,
): void {
  // The 发起白名单 lives in the driver (one live probe per instance): a
  // second click while one runs throws CONNECT_FOLDER_SESSION_EXISTS and the
  // RPC fails closed, exactly like the Feishu session gate.
  const session = getFolderConnectorDriver().startConnect(accountId, productSpaceId, connectorId, folderPath)
  pendingFolderSessions.set(`${accountId}::${productSpaceId}::${connectorId}`, session)
  writeDiagEvent({ event: 'connector_connect_started', connector: connectorId })
  void session.done
    .then((outcome) => {
      if (outcome.outcome === 'connected') {
        try {
          const instances = upsertConnectorInstance(accountId, productSpaceId, {
            connectorId,
            status: 'connected',
            connectedAt: new Date().toISOString(),
            path: outcome.rootPath,
          })
          pushInstancesChanged(server, accountId, productSpaceId, instances)
        } catch {
          // The scope store vanished mid-connect (sandbox/tests) — the next
          // GET re-syncs the renderer to the real state.
        }
        writeDiagEvent({ event: 'connector_connect_finished', connector: connectorId, ok: true, durationMs: outcome.durationMs })
        return
      }
      if (outcome.outcome === 'cancelled') {
        // The disconnect owns the row/push — nothing to add here.
        return
      }
      try {
        const instances = removeConnectorInstance(accountId, productSpaceId, connectorId)
        pushInstancesChanged(server, accountId, productSpaceId, instances, {
          connectorId,
          reason: outcome.reason,
        })
      } catch {
        // Same store-vanished tolerance as above.
      }
      writeDiagEvent({
        event: 'connector_connect_finished',
        connector: connectorId,
        ok: false,
        reason: outcome.reason,
        durationMs: outcome.durationMs,
      })
    })
    .finally(() => {
      pendingFolderSessions.delete(`${accountId}::${productSpaceId}::${connectorId}`)
    })
}
