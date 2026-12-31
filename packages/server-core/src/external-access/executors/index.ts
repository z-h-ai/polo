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
 * 骨架提交：函数体为空——C1 后续提交把聚合器调用接进 registerCoreRpcHandlers
 * 时，未注册任何执行器的 invokeCapability 一律 CAPABILITY_UNAVAILABLE
 * （fail closed），所以空实现是安全的零行为。POO-671 C4 追加两行注册：
 * 域A 十个项目执行器与域B 四个资料库执行器在此装配。
 */

import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../../handlers/handler-deps'
import { registerProjectCapabilityExecutors } from './project'
import { registerLibraryCapabilityExecutors } from './library'

export function registerServerCoreCapabilityExecutors(
  deps: HandlerDeps,
  server: RpcServer,
): void {
  registerProjectCapabilityExecutors(deps, server)
  registerLibraryCapabilityExecutors(deps, server)
}
