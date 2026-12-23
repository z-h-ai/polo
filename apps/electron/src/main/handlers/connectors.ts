import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import { pushTyped } from '@polo-ai/server-core/transport'
// Catalog guards come from the renderer-safe barrel; the node-only instance
// storage rides its own subpath (never pulled into the renderer bundle).
import { getConnectorCatalogEntry, isConnectorId, isFolderConnectorId, type ConnectionInstance, type ConnectorConnectFailureReason, type ConnectorId } from '@polo-ai/shared/connectors'
import { readConnectorInstances, removeConnectorInstance, upsertConnectorInstance } from '@polo-ai/shared/connectors/storage'
import { getCredentialManager } from '@polo-ai/shared/credentials'
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'
import type { WechatEventSubscriber } from '@polo-ai/messaging-gateway'
import { getDingtalkConnectorDriver } from '../connectors/dingtalk-data-plane'
import type { DingtalkConnectSession } from '../connectors/dingtalk-driver'
import { getFolderConnectorDriver } from '../connectors/folder-data-plane'
import type { FolderConnectSession } from '../connectors/folder-driver'
import { getFeishuConnectorDriver } from '../connectors/feishu-data-plane'
import type { FeishuConnectSession } from '../connectors/feishu-driver'
import { getWecomConnectorDriver } from '../connectors/wecom-data-plane'
import { parseWecomCredentialValue, type WecomConnectSession, type WecomCredentials } from '../connectors/wecom-driver'
import type { HandlerDeps } from './handler-deps'
import { deriveTrustedScopeTriple } from './tab-browser'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.connectors.GET,
  RPC_CHANNELS.connectors.CONNECT,
  RPC_CHANNELS.connectors.DISCONNECT,
  RPC_CHANNELS.connectors.TEST_WECOM,
] as const

export interface ConnectorHandlerDeps {
  windowManager?: HandlerDeps['windowManager']
  /** POO-486 U4: the WeChat channel lives in the workspace messaging gateway. */
  messagingRegistry?: HandlerDeps['messagingRegistry']
}

/**
 * Optional CONNECT payload (POO-486 U1/U3): the folder-custom picked
 * directory, and the WeCom robot credentials the modal's Test→Save gate
 * hands over (saved main-side into the credential store; never logged).
 */
export interface ConnectorConnectOptions {
  /** folder-custom only: the absolute directory the user picked in the dialog. */
  folderPath?: string
  /** wecom only: the robot credentials to save before connecting. */
  wecomCredentials?: { botId: string; secret: string; docMcpUrl?: string }
}

/**
 * POO-486 U0/U1/U2/U3 — connector instance handlers (LOCAL_ONLY, GUI group).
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

/** POO-486 U3: live DingTalk device-code sessions, keyed like the instances. */
const pendingDingtalkSessions = new Map<string, DingtalkConnectSession>()

/** POO-486 U3: live WeCom long connections, keyed like the instances. */
const pendingWecomSessions = new Map<string, WecomConnectSession>()

/**
 * POO-486 U4: workspaceId → the account+ProductSpace whose WeChat card
 * started the connect. The gateway channel is workspace-scoped while the
 * market cards are space-scoped; the WeChat event subscription resolves
 * workspace events back onto the right card.
 */
const wechatWorkspaceSpaces = new Map<string, { accountId: string; productSpaceId: string }>()

/**
 * POO-486 U4: gateway `unavailable`/auth-rejection reasons → the shared
 * connect-failure families the renderer's single toast map knows.
 */
function wechatFailureReason(reason: string): ConnectorConnectFailureReason {
  if (reason === 'qr_exhausted') return 'timeout'
  if (reason === 'auth') return 'auth_failed'
  return 'network_error'
}

function clearPendingConnect(key: string): void {
  const timer = pendingConnectTimers.get(key)
  if (timer) {
    clearTimeout(timer)
    pendingConnectTimers.delete(key)
  }
  pendingFeishuSessions.get(key)?.cancel()
  pendingFolderSessions.get(key)?.cancel()
  pendingDingtalkSessions.get(key)?.cancel()
  pendingWecomSessions.get(key)?.cancel()
}

function pushInstancesChanged(
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
  instances: ConnectionInstance[],
  lastConnectFailure?: { connectorId: ConnectorId; reason: ConnectorConnectFailureReason },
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

/**
 * POO-486 U4: structural mirror of the gateway's WeChat adapter event (the
 * concrete registry type is narrowed at the subscribe site above). Wide
 * enough to stay assignable in both directions without importing gateway
 * runtime code into the GUI handler.
 */
type WechatEventLike =
  | { type: 'qr'; qrcodeUrl: string; qrcode: string }
  | { type: 'qr_status'; status: string }
  | { type: 'connected'; credentials: { botToken: string; ilinkBotId?: string; ilinkUserId?: string; baseUrl?: string } }
  | { type: 'disconnected'; retriable: boolean; reason?: string }
  | { type: 'unavailable'; reason: string; message: string }
  | { type: 'error'; message: string }

/**
 * Translate gateway WeChat events onto the space-scoped instance rows. The
 * workspace→space mapping is filled by CONNECT('wechat'); events for other
 * workspaces (or workspaces this window never connected from) are ignored.
 */
function makeWechatEventSubscriber(server: RpcServer): (workspaceId: string, event: WechatEventLike) => void {
  return (workspaceId, event) => {
    const scope = wechatWorkspaceSpaces.get(workspaceId)
    if (!scope) return
    const { accountId, productSpaceId } = scope
    if (event.type === 'connected') {
      try {
        const instances = upsertConnectorInstance(accountId, productSpaceId, {
          connectorId: 'wechat',
          status: 'connected',
          connectedAt: new Date().toISOString(),
        })
        pushInstancesChanged(server, accountId, productSpaceId, instances)
      } catch {
        // The scope store vanished mid-connect (sandbox/tests) — the next
        // GET re-syncs the renderer to the real state.
      }
      writeDiagEvent({ event: 'connector_connect_finished', connector: 'wechat', ok: true })
      return
    }
    if (event.type === 'unavailable' || (event.type === 'disconnected' && !event.retriable)) {
      // Terminal: the QR kept expiring / the binding was rejected / the
      // long-poll gave up. The card goes back to 「未连接」 with the honest
      // reason family.
      const reason = event.type === 'unavailable'
        ? wechatFailureReason(event.reason)
        : 'auth_failed'
      try {
        const instances = removeConnectorInstance(accountId, productSpaceId, 'wechat')
        pushInstancesChanged(server, accountId, productSpaceId, instances, {
          connectorId: 'wechat',
          reason,
        })
      } catch {
        // Same store-vanished tolerance as above.
      }
      writeDiagEvent({
        event: 'connector_connect_finished',
        connector: 'wechat',
        ok: false,
        reason: event.type === 'unavailable' ? event.reason : (event.reason ?? 'auth'),
      })
      return
    }
    if (event.type === 'error') {
      // A worker-level error while the card is still 'connecting' means the
      // flow died before producing a verdict (e.g. the worker bundle exited
      // on startup) — never leave a stuck spinner. Errors AFTER a connect
      // are transient chatter; the runtime state owns those.
      try {
        const rows = readConnectorInstances(accountId, productSpaceId)
        const row = rows.find((r) => r.connectorId === 'wechat')
        if (row && row.status === 'connecting') {
          const instances = removeConnectorInstance(accountId, productSpaceId, 'wechat')
          pushInstancesChanged(server, accountId, productSpaceId, instances, {
            connectorId: 'wechat',
            reason: 'network_error',
          })
          writeDiagEvent({ event: 'connector_connect_finished', connector: 'wechat', ok: false, reason: event.message.slice(0, 120) })
        }
      } catch {
        // Same store-vanished tolerance as above.
      }
      return
    }
    // 'qr' / 'qr_status' / retriable 'disconnected' — the card stays on
    // 'connecting' while the flow continues; the UI dialog paints the QR
    // and status from the WECHAT_UI_EVENT broadcast.
  }
}

export function registerConnectorHandlers(server: RpcServer, deps: ConnectorHandlerDeps = {}): void {
  // POO-486 U4: the workspace messaging gateway owns the WeChat channel.
  // This subscription translates its workspace-scoped adapter events back
  // onto the space-scoped market cards: `connected` flips the card green,
  // a terminal failure returns it to 「未连接」 with the honest reason
  // family. A transient (`retriable`) disconnect keeps the row — the
  // worker is still fighting to recover. The concrete registry exposes
  // this beyond the RPC interface, hence the structural narrowing here.
  const registry = deps.messagingRegistry as
    | { subscribeWechatEvents?: (handler: WechatEventSubscriber) => () => void }
    | undefined
  registry?.subscribeWechatEvents?.(makeWechatEventSubscriber(server))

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
    // POO-486 U3: the WeCom connect FAILS CLOSED BEFORE the row flips — a
    // credential-less connect (or a failed save) must never leave a stuck
    // 'connecting' card. The modal's Test→Save gate hands the credentials
    // over on the connect call (即测即存); they are persisted first.
    if (connectorId === 'wecom') {
      if (options.wecomCredentials) {
        const credentials = parseWecomTestCredentials(options.wecomCredentials)
        if (!credentials) throw new Error('CONNECTORS_WECOM_CREDENTIALS_INVALID')
        try {
          await getCredentialManager().set({
            type: 'connector',
            accountId: triple.accountId,
            spaceId: triple.productSpaceId,
            connectorId: 'wecom',
          }, { value: JSON.stringify(credentials) })
        } catch (error) {
          throw new Error(error instanceof Error ? error.message : 'CONNECTORS_WECOM_CREDENTIALS_SAVE_FAILED')
        }
      }
      await requireWecomCredentials(triple.accountId, triple.productSpaceId)
    }
    // POO-486 U4: the WeChat channel runs in the workspace messaging
    // gateway — without it (headless/test hosts) the connect fails closed
    // BEFORE the row flips, exactly like the WeCom credential gate.
    if (connectorId === 'wechat' && !deps.messagingRegistry) {
      throw new Error('CONNECTORS_WECHAT_UNAVAILABLE')
    }
    const instances = upsertConnectorInstance(triple.accountId, triple.productSpaceId, {
      connectorId,
      status: 'connecting',
    })
    pushInstancesChanged(server, triple.accountId, triple.productSpaceId, instances)
    if (connectorId === 'wechat') {
      // POO-486 U4: the REAL ClawBot/iLink flow. The gateway spawns the
      // worker and drives the QR pairing; outcomes come back through the
      // subscribeWechatEvents translation above (rows) and the
      // WECHAT_UI_EVENT broadcast (the modal's QR + status lines).
      // Credentials are persisted gateway-side per workspace
      // (messaging_bearer::{workspaceId}::wechat) and a saved grant makes
      // the next connect resume WITHOUT a new scan.
      const registry = deps.messagingRegistry!
      wechatWorkspaceSpaces.set(triple.workspaceId, {
        accountId: triple.accountId,
        productSpaceId: triple.productSpaceId,
      })
      writeDiagEvent({ event: 'connector_connect_started', connector: 'wechat' })
      void registry.startWechatConnect(triple.workspaceId).catch((err) => {
        // The flow never started (worker missing, no gateway) — return the
        // card to「未连接」honestly instead of a stuck spinner.
        try {
          const rows = removeConnectorInstance(triple.accountId, triple.productSpaceId, 'wechat')
          pushInstancesChanged(server, triple.accountId, triple.productSpaceId, rows)
        } catch {
          // Same store-vanished tolerance as above.
        }
        writeDiagEvent({
          event: 'connector_connect_finished',
          connector: 'wechat',
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
        })
      })
    } else if (connectorId === 'feishu') {
      // POO-486 U2: the REAL device-code flow. The session whitelist lives in
      // the driver (one live session per instance); a second click on the
      // card while one is running fails closed.
      startFeishuConnect(server, deps, triple.accountId, triple.productSpaceId)
    } else if (connectorId === 'dingtalk') {
      // POO-486 U3: the REAL dws device-code flow (admin-approval aware).
      startDingtalkConnect(server, deps, triple.accountId, triple.productSpaceId)
    } else if (connectorId === 'wecom') {
      // POO-486 U3: the REAL robot long connection (credentials checked
      // above — the row only now flips to connecting).
      void startWecomConnect(server, triple.accountId, triple.productSpaceId)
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
    } else if (rawConnectorId === 'dingtalk') {
      // POO-486 U3: same scorched-earth discipline as Feishu — the session
      // cancels, the instance-isolated dws config home burns, the credential
      // key (none today; dws tokens live in the config home + OS keychain)
      // is cleared when present.
      getDingtalkConnectorDriver().removeInstanceHome(triple.accountId, triple.productSpaceId)
      try {
        await getCredentialManager().delete({
          type: 'connector',
          accountId: triple.accountId,
          spaceId: triple.productSpaceId,
          connectorId: 'dingtalk',
        })
      } catch {
        // A missing key must not fail the disconnect.
      }
    } else if (rawConnectorId === 'wecom') {
      // POO-486 U3: the long connection closes, the stored BotID/Secret
      // credential burns (无键时为 no-op)。
      getWecomConnectorDriver().cancelActiveSession(triple.accountId, triple.productSpaceId)
      try {
        await getCredentialManager().delete({
          type: 'connector',
          accountId: triple.accountId,
          spaceId: triple.productSpaceId,
          connectorId: 'wecom',
        })
      } catch {
        // A missing key must not fail the disconnect.
      }
    } else if (rawConnectorId === 'wechat') {
      // POO-486 U4: 断开 = 关 worker 长连接 + 卡回未连接。pairing grant 保留
      // （重新连接免扫码）；彻底清除走 Settings 的 forget（删 grant + 游标
      // 目录）。本通道的凭据行在 gateway 侧按 workspace 存
      // （messaging_bearer::{workspaceId}::wechat），不占 connector 凭据键。
      const registry = deps.messagingRegistry
      if (registry) {
        await registry.disconnectPlatform(triple.workspaceId, 'wechat').catch(() => {})
      }
      wechatWorkspaceSpaces.delete(triple.workspaceId)
    }
    // Folders (U1): 断开 = 清状态 only — the session cancels above, the row
    // (and with it folder-custom's stored path) drops below; the USER'S files
    // are never touched.
    const instances = removeConnectorInstance(triple.accountId, triple.productSpaceId, rawConnectorId)
    pushInstancesChanged(server, triple.accountId, triple.productSpaceId, instances)
  })

  // POO-486 U3: the WeCom modal's Test→Save gate (对齐 LarkConnectDialog).
  // One-shot subscribe handshake against the official long-connection
  // endpoint — NOTHING is stored and no session is registered on a bare
  // test. The trusted triple is derived per call like every other channel.
  server.handle(RPC_CHANNELS.connectors.TEST_WECOM, async (ctx, rawCredentials: unknown) => {
    const triple = await deriveTrustedScopeTriple(ctx.webContentsId, deps.windowManager)
    if (!triple) throw new Error('CONNECTORS_SCOPE_REQUIRED')
    const credentials = parseWecomTestCredentials(rawCredentials)
    if (!credentials) throw new Error('CONNECTORS_WECOM_CREDENTIALS_INVALID')
    const result = await getWecomConnectorDriver().verifyCredentials(credentials)
    return result.ok
      ? { success: true }
      : { success: false, ...(result.message ? { error: result.message } : {}), ...(result.reason ? { reason: result.reason } : {}) }
  })
}

/** The TEST_WECOM payload shape (strict: no fields, no connection). */
function parseWecomTestCredentials(raw: unknown): WecomCredentials | null {
  if (!raw || typeof raw !== 'object') return null
  return parseWecomCredentialValue(JSON.stringify(raw))
}

/** Fail the CONNECT before the row flips when no valid credential is saved. */
async function requireWecomCredentials(accountId: string, productSpaceId: string): Promise<void> {
  try {
    const stored = await getCredentialManager().get({
      type: 'connector',
      accountId,
      spaceId: productSpaceId,
      connectorId: 'wecom',
    })
    if (stored?.value && parseWecomCredentialValue(stored.value)) return
  } catch {
    // Fall through to the explicit failure below.
  }
  throw new Error('CONNECTORS_WECOM_CREDENTIALS_REQUIRED')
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

/**
 * POO-486 U3 — the DingTalk device-code connect flow (bundled dws CLI,
 * `auth login --device`). The card sits on 'connecting' while the driver
 * runs the device flow and polls `auth status`; outcomes drive the rows:
 * - connected → upsert 'connected' (卡片翻绿),
 * - user_cancelled / any failure → back to 未连接 (row removed); the reason
 *   family (user_cancelled / timeout / admin_pending / cli_error /
 *   spawn_failed) rides the CHANGED push's lastConnectFailure for the one
 *   renderer toast;
 * - 审批卡住态: when the org's CLI access still awaits the admin's approval,
 *   the row flips to 'connecting' + error 'admin_pending' (a stable machine
 *   marker, not free text) — the card shows the explicit「等待管理员确认」
 *   state line with forwardable copy text; approval then flips it green
 *   through the SAME polling, with no further user action in Polo.
 * Analytics (开始/完成/时长) ride the diag log — counts and codes only.
 */
function startDingtalkConnect(
  server: RpcServer,
  deps: ConnectorHandlerDeps,
  accountId: string,
  productSpaceId: string,
): void {
  const driver = getDingtalkConnectorDriver()
  const session = driver.startConnect(accountId, productSpaceId, {
    onVerificationUrl: (url) => {
      // The device-code page opens in the SYSTEM BROWSER through the
      // window-manager funnel (same classification as renderer opens).
      deps.windowManager?.openExternalUrl(url, 'connector-dingtalk')
    },
    onAdminPending: () => {
      // Mirror the stall into the row so the card can show the wait line.
      // The store-vanished tolerance matches every other upsert here.
      try {
        const instances = upsertConnectorInstance(accountId, productSpaceId, {
          connectorId: 'dingtalk',
          status: 'connecting',
          error: 'admin_pending',
        })
        pushInstancesChanged(server, accountId, productSpaceId, instances)
      } catch {
        // Same store-vanished tolerance as above.
      }
    },
  })
  pendingDingtalkSessions.set(`${accountId}::${productSpaceId}::dingtalk`, session)
  writeDiagEvent({ event: 'connector_connect_started', connector: 'dingtalk' })
  void session.done
    .then((outcome) => {
      if (outcome.outcome === 'connected') {
        try {
          const instances = upsertConnectorInstance(accountId, productSpaceId, {
            connectorId: 'dingtalk',
            status: 'connected',
            connectedAt: new Date().toISOString(),
          })
          pushInstancesChanged(server, accountId, productSpaceId, instances)
        } catch {
          // The scope store vanished mid-connect — the next GET re-syncs.
        }
        writeDiagEvent({ event: 'connector_connect_finished', connector: 'dingtalk', ok: true, durationMs: outcome.durationMs })
      } else {
        try {
          const instances = removeConnectorInstance(accountId, productSpaceId, 'dingtalk')
          pushInstancesChanged(server, accountId, productSpaceId, instances, {
            connectorId: 'dingtalk',
            reason: outcome.reason,
          })
        } catch {
          // Same store-vanished tolerance as above.
        }
        writeDiagEvent({
          event: 'connector_connect_finished',
          connector: 'dingtalk',
          ok: false,
          reason: outcome.reason,
          durationMs: outcome.durationMs,
        })
      }
    })
    .finally(() => {
      pendingDingtalkSessions.delete(`${accountId}::${productSpaceId}::dingtalk`)
    })
}

/**
 * POO-486 U3 — the WeCom robot long-connection flow. Reads the SAVED
 * credentials (the modal's Test→Save gate wrote them); a missing/invalid
 * credential fails closed with CONNECTORS_WECOM_CREDENTIALS_REQUIRED (the
 * row stays untouched). The session whitelist lives in the driver; the auth
 * verdict flips the row green and later drops (after the bounded reconnect)
 * return it to 未连接 with the network_error family.
 */
async function startWecomConnect(
  server: RpcServer,
  accountId: string,
  productSpaceId: string,
): Promise<void> {
  const driver = getWecomConnectorDriver()
  let credentials: WecomCredentials | null = null
  try {
    const stored = await getCredentialManager().get({
      type: 'connector',
      accountId,
      spaceId: productSpaceId,
      connectorId: 'wecom',
    })
    credentials = stored?.value ? parseWecomCredentialValue(stored.value) : null
  } catch {
    credentials = null
  }
  if (!credentials) throw new Error('CONNECTORS_WECOM_CREDENTIALS_REQUIRED')

  let session: WecomConnectSession
  try {
    session = driver.startConnect(accountId, productSpaceId, credentials, {
      onDisconnected: () => {
        // The bounded reconnect gave up (another client took the robot's
        // single connection slot, or the network died): back to 未连接.
        try {
          const instances = removeConnectorInstance(accountId, productSpaceId, 'wecom')
          pushInstancesChanged(server, accountId, productSpaceId, instances, {
            connectorId: 'wecom',
            reason: 'network_error',
          })
        } catch {
          // Same store-vanished tolerance as above.
        }
        writeDiagEvent({ event: 'connector_connect_finished', connector: 'wecom', ok: false, reason: 'network_error' })
      },
    })
  } catch (error) {
    if (error instanceof Error && error.message === 'CONNECT_SESSION_EXISTS') throw error
    throw new Error('CONNECTORS_WECOM_CONNECT_FAILED')
  }
  pendingWecomSessions.set(`${accountId}::${productSpaceId}::wecom`, session)
  writeDiagEvent({ event: 'connector_connect_started', connector: 'wecom' })
  void session.done
    .then((outcome) => {
      if (outcome.outcome === 'connected') {
        try {
          const instances = upsertConnectorInstance(accountId, productSpaceId, {
            connectorId: 'wecom',
            status: 'connected',
            connectedAt: new Date().toISOString(),
          })
          pushInstancesChanged(server, accountId, productSpaceId, instances)
        } catch {
          // The scope store vanished mid-connect — the next GET re-syncs.
        }
        writeDiagEvent({ event: 'connector_connect_finished', connector: 'wecom', ok: true, durationMs: outcome.durationMs })
        return
      }
      if (outcome.outcome === 'cancelled') {
        // The disconnect owns the row/push — nothing to add here.
        return
      }
      try {
        const instances = removeConnectorInstance(accountId, productSpaceId, 'wecom')
        pushInstancesChanged(server, accountId, productSpaceId, instances, {
          connectorId: 'wecom',
          reason: outcome.reason,
        })
      } catch {
        // Same store-vanished tolerance as above.
      }
      writeDiagEvent({
        event: 'connector_connect_finished',
        connector: 'wecom',
        ok: false,
        reason: outcome.reason,
        durationMs: outcome.durationMs,
      })
    })
    .finally(() => {
      pendingWecomSessions.delete(`${accountId}::${productSpaceId}::wecom`)
    })
}
