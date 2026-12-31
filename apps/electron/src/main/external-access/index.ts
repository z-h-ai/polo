/**
 * 能力直通（POO-672 C5）— Electron main 侧能力执行器装配点。
 *
 * 补丁 09：域 C（连接器）执行器不经 server-core 的
 * registerServerCoreCapabilityExecutors 聚合器，走本文件追加一行，
 * 由 registerAllRpcHandlers(server, deps, serverCtx)（main/handlers/
 * index.ts）调用——deps 是 registerAllRpcHandlers 收到的同一个对象，
 * 不新增第二个 deps 来源（AC-C5-8）。registry 是 C1 首提交骨架的
 * server-core/external-access/capability-registry（同一注册表，
 * invokeCapability 与两个出口都查它）。
 *
 * 幂等：registerAllRpcHandlers 在测试里可能被同进程多次调用
 * （registration.test.ts 两个用例各一次），而 C1 注册表把重复注册当
 * 装配冲突抛错。执行器是进程级单例（闭包绑第一次装配的 deps/server，
 * 与连接器 driver 单例同一纪律），已注册即跳过——生产装配每进程恰一次。
 */

import { registeredCapabilityExecutorIds, registerCapabilityExecutor } from '@polo-ai/server-core/external-access/capability-registry'
import type { RpcServer } from '@polo-ai/server-core/transport'
import { CONNECTOR_FEISHU_STATUS_CAPABILITY_ID, registerConnectorCapabilityExecutors } from '../connectors/connector-lifecycle-facade'
import type { HandlerDeps } from '../handlers/handler-deps'

export function registerMainCapabilityExecutors(server: RpcServer, deps: HandlerDeps): void {
  if (registeredCapabilityExecutorIds().includes(CONNECTOR_FEISHU_STATUS_CAPABILITY_ID)) return
  registerConnectorCapabilityExecutors(deps, server, { registerCapabilityExecutor })
}
