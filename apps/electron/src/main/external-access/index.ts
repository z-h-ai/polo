/**
 * 能力直通（POO-668 C1）— Electron 主进程 external-access 装配。
 *
 * 组合：配对存储（CONFIG_DIR/external-access/pairs.json）+ 审计
 * （audit.jsonl）+ 应用级确认服务（呈现器注入）+ 调用方策略表 +
 * resolveTokenIdentity（配对 secret 半源——server token 半源由
 * bootstrapServer 组合）。main/index.ts 经 installExternalAccess() 拿到
 * 三个 bootstrapServer 钩子与 attachToServer（注册十通道 handler +
 * configureCapabilityGate）。
 *
 * C5 追加点：registerConnectorCapabilityExecutors(deps, registry) 在本文件
 * attachToServer 里追加一行（补丁 09；deps 取 registerAllRpcHandlers 的
 * 同一 HandlerDeps，不新增第二个 deps 来源）。
 */

import { CONFIG_DIR } from '@polo-ai/shared/config'
import { getActiveWorkspace } from '@polo-ai/shared/config/storage'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol/channels'
import { getRuntimeActiveProductSpaceScope } from '@polo-ai/server-core/runtime/product-space-executions'
import { createLogger } from '@polo-ai/shared/utils'
import type { EventSink, TokenIdentity, AuthorizeVerdict, RequestContextCaller, RequestContext } from '@polo-ai/server-core/transport/types'
import type { WsRpcServer } from '@polo-ai/server-core/transport/server'
import type { HandlerDeps } from '@polo-ai/server-core/handlers'
import { PairStore, getPairStorePath, hashPairSecret } from '@polo-ai/server-core/external-access/pair-store'
import { AuditLog, getAuditLogPath } from '@polo-ai/server-core/external-access/audit'
import { AppLevelConfirmationService } from '@polo-ai/server-core/external-access/confirmation'
import { registerExtAccessHandlers } from '@polo-ai/server-core/external-access/handlers'
import { configureCapabilityGate } from '@polo-ai/server-core/external-access/registry'
import { createCallerPolicyAuthorizer } from './policy'
import { createExtAccessPresenter } from './presenter'
import { registeredCapabilityExecutorIds, registerCapabilityExecutor } from '@polo-ai/server-core/external-access/registry'
import { CONNECTOR_FEISHU_STATUS_CAPABILITY_ID, registerConnectorCapabilityExecutors } from '../connectors/connector-lifecycle-facade'
import type { ConnectorHandlerDeps } from '../handlers/connectors'

const extAccessLog = createLogger('external-access')

export interface ExternalAccessInstallInput {
  /** 桌面主窗口管理器（teardown 窗口可为 null——管理通道即 fail closed）。 */
  windowManager: {
    getWorkspaceForWindow(webContentsId: number): string | null
  } | null
  /** 运行时围栏的账号+空间（product-space-executions 的桌面读取路径）。 */
  getRuntimeScope: () => { accountId: string; productSpaceId: string } | null
  /** 零可见窗口拉主窗口（等待渲染方连上 RPC，宿主实现有界）。 */
  ensureMainWindow: () => Promise<void>
  hasVisibleWindow: () => boolean
}

export interface ExternalAccessInstall {
  /** bootstrapServer options.resolveTokenIdentity（配对半源）。 */
  resolveTokenIdentity: (token: string) => Promise<TokenIdentity | null>
  /** bootstrapServer options.authorizeRequest（补丁 19 策略表）。 */
  authorizeRequest: (caller: RequestContextCaller, channel: string) => AuthorizeVerdict
  /** bootstrapServer options.onClientDisconnected（断连 → cancelConfirmsForClient）。 */
  onClientDisconnected: (clientId: string) => void
  /** bootstrap 后调用：注册 extAccess 十通道 + configureCapabilityGate。 */
  attachToServer: (server: WsRpcServer, deps: HandlerDeps, sessionManager: {
    capabilityChatProjectId(sessionId: string): string | null
  }) => void
  /** 测试检查口（生成路径/存储注入用）。 */
  __paths: { pairStorePath: string; auditLogPath: string }
}

export function installExternalAccess(input: ExternalAccessInstallInput, paths?: { configDir?: string }): ExternalAccessInstall {
  const configDir = paths?.configDir ?? CONFIG_DIR
  const pairStorePath = getPairStorePath(configDir)
  const auditLogPath = getAuditLogPath(configDir)
  const pairStore = new PairStore(pairStorePath)
  const auditLog = new AuditLog(auditLogPath)
  const authorizer = createCallerPolicyAuthorizer()

  // 事件出口在 attachToServer 时接上（bootstrapServer 之后才有 server）。
  let sink: EventSink | null = null
  const withSink = (fn: (s: EventSink) => void): void => {
    if (!sink) {
      extAccessLog.warn('external-access event before server attach — dropped')
      return
    }
    fn(sink)
  }

  const presenter = createExtAccessPresenter({
    hasVisibleWindow: input.hasVisibleWindow,
    ensureMainWindow: input.ensureMainWindow,
    withSink: fn => withSink(fn),
  })

  const confirmations = new AppLevelConfirmationService({
    present: presentation => presenter.presentConfirm(presentation),
    // confirmResolved 推 all（裁决 5：多窗口覆盖层自关，首个回应生效）。
    onSettled: settlement => {
      withSink(s => {
        s(RPC_CHANNELS.extAccess.CONFIRM_RESOLVED, { to: 'all' }, {
          requestId: settlement.requestId,
          outcome: settlement.outcome,
        })
      })
    },
  })

  const resolveScope = (): { accountId: string; productSpaceId: string; workspaceId: string } | null => {
    const scope = input.getRuntimeScope()
    if (!scope) return null
    const workspaceId = getActiveWorkspace()?.id
    return workspaceId ? { ...scope, workspaceId } : null
  }

  return {
    resolveTokenIdentity: async token => {
      const pair = pairStore.findActiveBySecretHash(hashPairSecret(token))
      return pair ? { kind: 'pair', pairId: pair.pairId } : null
    },
    authorizeRequest: authorizer,
    onClientDisconnected: clientId => {
      // 补丁 18：请求方断连 → 挂起确认立即 confirm_unavailable（不执行、
      // 不等 120s；AC-C1-19）。
      confirmations.cancelConfirmsForClient(clientId)
    },
    attachToServer: (server, deps, sessionManager) => {
      sink = server.push.bind(server)
      registerExtAccessHandlers(server, {
        pairStore,
        auditLog,
        confirmations,
        resolveScope,
        resolveApprover: (ctx: RequestContext) => {
          const scope = input.getRuntimeScope()
          const workspaceId = ctx.webContentsId != null
            ? input.windowManager?.getWorkspaceForWindow(ctx.webContentsId) ?? null
            : null
          return scope && workspaceId ? { accountId: scope.accountId, workspaceId } : null
        },
        resolveWindowWorkspace: webContentsId =>
          input.windowManager?.getWorkspaceForWindow(webContentsId) ?? null,
        closePairConnections: pairId => {
          const closed = server.disconnectPairClients(pairId)
          extAccessLog.info('pair revoked — closed online connections', { pairId, closed })
        },
        presentPairRequested: event => presenter.presentPairRequested(event),
      })
      // 总闸宿主事实（chat 出口 facade + cli 出口配对复核共用）。
      configureCapabilityGate({
        pairStore,
        audit: auditLog,
        confirmations,
        resolveScope,
        resolveChatProjectId: sessionId => sessionManager.capabilityChatProjectId(sessionId),
      })
      void deps
      // C5 appends here: 连接器生命周期执行器经 registerMainCapabilityExecutors（registerAllRpcHandlers 直调，AC-C5-8）
      extAccessLog.info('external-access service attached', {
        pairStorePath,
        auditPath: auditLogPath,
      })
    },
    __paths: { pairStorePath, auditLogPath },
  }
}

/**
 * 能力直通（POO-672 C5）— 连接器生命周期执行器装配。
 * 由 registerAllRpcHandlers(server, deps, serverCtx) 直调（deps 是同一个对象，
 * 不新增第二个 deps 来源，AC-C5-8）。幂等：测试里 registerAllRpcHandlers 可能被
 * 同进程多次调用，而注册表把重复注册当装配冲突抛错；执行器是进程级单例
 * （闭包绑第一次装配的 deps/server），已注册即跳过——生产每进程恰装配一次。
 */
export function registerMainCapabilityExecutors(server: import('@polo-ai/server-core/transport').RpcServer, deps: ConnectorHandlerDeps): void {
  if (registeredCapabilityExecutorIds().includes(CONNECTOR_FEISHU_STATUS_CAPABILITY_ID)) return
  registerConnectorCapabilityExecutors(deps, server, { registerCapabilityExecutor })
}
