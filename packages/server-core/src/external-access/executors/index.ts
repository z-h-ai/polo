/**
 * 能力直通（POO-668 C1）— server-core 侧执行器聚合器（骨架提交）。
 *
 * 补丁 09：registerProjectCapabilityExecutors(deps, server)（C4 域A 十个
 * 项目执行器）与 registerLibraryCapabilityExecutors(deps, server)（C4 域B
 * 四个资料库执行器）在 registerCoreRpcHandlers 的调用链里经本聚合器各
 * 追加一行；handlers/rpc/index.ts 的一行调用由 C1 落在
 * registerProjectMembersHandlers(server) 之后。C5 的连接器执行器走
 * main/external-access/index.ts 追加一行，不经本聚合器。
 *
 * 未装配执行器的 invokeCapability 一律 CAPABILITY_UNAVAILABLE（fail
 * closed）。POO-671 C4 追加两行注册：域A 十个项目执行器与域B 四个资料库
 * 执行器在此装配；二次装配（同进程多次 registerAllRpcHandlers）按
 * 「已注册即跳过」幂等。
 */

import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../../handlers/handler-deps'
import { registeredCapabilityExecutorIds } from '../capability-registry'
import { registerProjectCapabilityExecutors } from './project'
import { registerLibraryCapabilityExecutors } from './library'

export function registerServerCoreCapabilityExecutors(
  deps: HandlerDeps,
  server: RpcServer,
): void {
  // 幂等出口（POO-672 C5 registerMainCapabilityExecutors 同款）：测试里
  // registerAllRpcHandlers 可能同进程多次调用，而注册表把重复注册当装配
  // 冲突抛错；执行器是进程级单例（闭包绑第一次装配的 deps/server），已
  // 注册即跳过——生产每进程恰装配一次。域 A/B 各看首 id 独立判断，部分
  // 注册态也能补齐。
  const registered = registeredCapabilityExecutorIds()
  if (!registered.includes('project.list')) {
    registerProjectCapabilityExecutors(deps, server)
  }
  if (!registered.includes('library.search')) {
    registerLibraryCapabilityExecutors(deps, server)
  }
}
