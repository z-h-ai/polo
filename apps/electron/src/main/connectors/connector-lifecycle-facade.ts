/**
 * 能力直通（POO-672 C5）— 飞书连接器生命周期执行器（域 C 薄层）。
 *
 * 补丁 33 的桥接：三个执行器不复制连接流程，只组三元组直调
 * handlers/connectors.ts 在 C5 第一提交抽出的 connectorGet /
 * connectorConnect / connectorDisconnect（渲染方 RPC 同款体）——
 * connectors:changed 照常发，行与凭据的每一条既有纪律（P1-5 先建会话
 * 后翻行、断开先通道停机再烧目录、统一尾删凭据）自动沿用。
 *
 * - connector.feishu.status：归一返回 data={state, instance?}。知情注明
 *   非纯读：GET 体首见已连接行会补写 connectedOnceAt（SETUP-12
 *   backfill），与渲染方 connectors:GET 行为一致。
 * - connector.feishu.connect：只保证「流程已启动、授权窗已打开」——
 *   绝不等扫码完成；完成态由 connector.feishu.status 轮询（manifest
 *   wait 探针，done:['connected']）。无窗口管理器的宿主 fail closed
 *   （EXT_ACCESS_CONFIRM_UNAVAILABLE），任何行/会话副作用都不发生。
 * - connector.feishu.disconnect：沿用 connectorDisconnect 的原拆除顺序。
 *
 * 高危确认（连接与断开一律弹卡，裁决 1）在 invokeCapability 总闸层做
 * （C1）：执行器只在确认批准后才被调，这里不重复落审计、不再确认。
 * 拒绝=总闸层短路，执行器不进——零副作用由此结构保证。
 */

import type { RpcServer } from '@polo-ai/server-core/transport'
import type { CapabilityExecutor, CapabilityExecutorContext } from '@polo-ai/server-core/external-access/types'
import type { CapabilityInvokeResult } from '@polo-ai/session-tools-core'
import {
  ConnectorFeishuConnectArgsSchema,
  ConnectorFeishuDisconnectArgsSchema,
  ConnectorFeishuStatusArgsSchema,
} from '@polo-ai/session-tools-core'
import { AccountIdSchema, ProductSpaceIdSchema } from '@polo-ai/shared/product-spaces'
import type { ConnectionInstance } from '@polo-ai/shared/connectors'
import {
  connectorConnect,
  connectorDisconnect,
  connectorGet,
  type ConnectorHandlerDeps,
} from '../handlers/connectors'
import type { TrustedScopeTriple } from '../handlers/tab-browser'

/** 三个能力在 manifest 与 C1 注册表里的 id（驼峰风格，C0 落地定案 1）。 */
export const CONNECTOR_FEISHU_STATUS_CAPABILITY_ID = 'connector.feishu.status'
export const CONNECTOR_FEISHU_CONNECT_CAPABILITY_ID = 'connector.feishu.connect'
export const CONNECTOR_FEISHU_DISCONNECT_CAPABILITY_ID = 'connector.feishu.disconnect'

/**
 * CapabilityExecutorContext.scope → 可信三元组（connectorGet /
 * connectorConnect / connectorDisconnect 的入参形状）。ids 是 branded
 * opaque id——执行器 scope 从注册表（invokeCapability 的运行时围栏）
 * 跨进连接器存储，过与 deriveTrustedScopeTriple 相同的 parse 边界，
 * 不向编译器撒谎。
 */
function tripleFromScope(scope: CapabilityExecutorContext['scope']): TrustedScopeTriple {
  return {
    accountId: AccountIdSchema.parse(scope.accountId),
    productSpaceId: ProductSpaceIdSchema.parse(scope.productSpaceId),
    workspaceId: scope.workspaceId,
  }
}

/** 共享 schema 过不入参 → validation_error，message 带字段路径（补丁 05）。 */
function validationError(capabilityId: string, error: { issues: Array<{ path: PropertyKey[]; message: string }> }): CapabilityInvokeResult {
  const detail = error.issues.map(issue => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`).join('; ')
  return { ok: false, error: 'validation_error', message: `${capabilityId} 入参不合法：${detail}` }
}

export interface ConnectorLifecycleExecutors {
  status: CapabilityExecutor
  connect: CapabilityExecutor
  disconnect: CapabilityExecutor
}

/**
 * 三个执行器（闭包持 deps+server，形状与 registerConnectorHandlers 的
 * 薄包装一致）。供 registerConnectorCapabilityExecutors 与定向测试用。
 */
export function createConnectorLifecycleExecutors(deps: ConnectorHandlerDeps, server: RpcServer): ConnectorLifecycleExecutors {
  const status: CapabilityExecutor = async (args, execCtx) => {
    const parsed = ConnectorFeishuStatusArgsSchema.safeParse(args)
    if (!parsed.success) return validationError(CONNECTOR_FEISHU_STATUS_CAPABILITY_ID, parsed.error)
    // 知情注明（非纯读）：connectorGet 是渲染方 connectors:GET 的同款体——
    // 首见「已连接」的消息通道行会补写 connectedOnceAt（SETUP-12
    // backfill，只写一次）。CLI/对话的 status 查询与渲染方打开市场页
    // 有同一副作用。
    const instances = await connectorGet(deps, tripleFromScope(execCtx.scope))
    const instance = instances.find(row => row.connectorId === 'feishu')
    const state = instance?.status === 'connecting'
      ? 'connecting'
      : instance?.status === 'connected' ? 'connected' : 'disconnected'
    return {
      ok: true,
      data: { state, ...(instance ? { instance } : {}) },
      message: state === 'connected'
        ? '飞书已连接。'
        : state === 'connecting'
          ? '飞书正在连接中：等待扫码授权；完成后状态翻为 connected（可用本工具轮询）。'
          : '飞书未连接。可用 connector.feishu.connect 发起连接。',
    }
  }

  const connect: CapabilityExecutor = async (args, execCtx) => {
    const parsed = ConnectorFeishuConnectArgsSchema.safeParse(args)
    if (!parsed.success) return validationError(CONNECTOR_FEISHU_CONNECT_CAPABILITY_ID, parsed.error)
    // 无窗口管理器 fail closed（补丁 33）：设备码两页没有地方呈现，
    // 连接流程不可能被用户完成——在翻行/起会话之前拒绝，零副作用，
    // 不吞错（码面=确认无法呈现的同一族）。
    if (!deps.windowManager) {
      return {
        ok: false,
        error: 'EXT_ACCESS_CONFIRM_UNAVAILABLE',
        message: '当前宿主没有窗口管理器，无法打开飞书扫码授权窗；本次连接未发起（零副作用）。',
      }
    }
    const instance = await connectorConnect(deps, server, tripleFromScope(execCtx.scope), 'feishu')
    // 只保证「流程已启动、授权窗已打开」：connectorConnect 返回时行已翻
    // connecting、会话已接线，但扫码完成与否未知——不等连接完成，完成态
    // 由 connector.feishu.status 轮询（cap --wait 同探针）。
    return {
      ok: true,
      data: { started: true, ...(instance ? { instance } : {}) },
      message: '已发起飞书连接：授权窗已打开，等待扫码。完成态用 connector.feishu.status 轮询。',
    }
  }

  const disconnect: CapabilityExecutor = async (args, execCtx) => {
    const parsed = ConnectorFeishuDisconnectArgsSchema.safeParse(args)
    if (!parsed.success) return validationError(CONNECTOR_FEISHU_DISCONNECT_CAPABILITY_ID, parsed.error)
    // connectorDisconnect 原体：通道停机（先于行/凭据）→ 烧实例目录 →
    // 统一尾删凭据 → 删行 + push。顺序与渲染方 DISCONNECT 完全一致。
    await connectorDisconnect(deps, server, tripleFromScope(execCtx.scope), 'feishu')
    return {
      ok: true,
      data: { disconnected: true },
      message: '已断开飞书连接：凭据已删除，实例行已移除。',
    }
  }

  return { status, connect, disconnect }
}

/** 注册表的最小形状（C1 capability-registry 的 register 函数）。 */
export interface CapabilityExecutorRegistry {
  registerCapabilityExecutor: (id: string, executor: CapabilityExecutor) => void
}

/**
 * 补丁 09 的注册入口：把三个执行器注册进 C1 的能力注册表。
 * deps+server 来自 registerAllRpcHandlers 的同一实参（main/
 * external-access/index.ts 装配），不新增第二个 deps 来源。
 */
export function registerConnectorCapabilityExecutors(deps: ConnectorHandlerDeps, server: RpcServer, registry: CapabilityExecutorRegistry): void {
  const executors = createConnectorLifecycleExecutors(deps, server)
  registry.registerCapabilityExecutor(CONNECTOR_FEISHU_STATUS_CAPABILITY_ID, executors.status)
  registry.registerCapabilityExecutor(CONNECTOR_FEISHU_CONNECT_CAPABILITY_ID, executors.connect)
  registry.registerCapabilityExecutor(CONNECTOR_FEISHU_DISCONNECT_CAPABILITY_ID, executors.disconnect)
}

/** status 的 data 形状（AC-C5-9 钉）：三态 + 可选实例行。 */
export type ConnectorFeishuStatusData = {
  state: 'disconnected' | 'connecting' | 'connected'
  instance?: ConnectionInstance
}
