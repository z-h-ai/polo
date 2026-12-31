/**
 * 能力直通（POO-668 C1，补丁 19）— 调用方策略表（authorizeRequest）。
 *
 * 只在 Electron 主进程装配（bootstrapServer 不装——单测/一次性 server 不受
 * 影响，plan「最易做错」④）。逐格表（补丁 19 全表，含内部三通道放行行）：
 *
 * | 通道类 | renderer/browser | paired | legacy-cli | remote |
 * |---|---|---|---|---|
 * | 冻结清单（34 条）、cliManaged.* | 允许 | 允许 | 允许 | 允许 |
 * | 主进程内部三通道 | 允许 | 允许 | 允许 | 允许 |
 * | extAccess 预授权三通道 | 允许 | 允许 | 允许（仅回环） | 拒 |
 * | extAccess:invoke | 拒 | 允许 | PAIR_REQUIRED | 拒 |
 * | extAccess:revokePair | 允许（任意） | 仅自身 | RENDERER_REQUIRED | 拒 |
 * | extAccess 其余管理通道 | 允许 | RENDERER_REQUIRED | RENDERER_REQUIRED | 拒 |
 * | 其余全部（含 pm:*、pc:*、connectors:* 原始通道） | 允许 | 拒（须走 cap） | PAIR_REQUIRED | 允许 |
 *
 * 「仅回环」由分类构造保证（legacy-cli 只在回环无 Origin 时产生——传输层
 * classifyRpcCaller）；「仅自身 pairId」「仅渲染方窗口解析」的加硬在
 * handler 自查层（authorizeRequest 只有 caller+channel 两个事实）。
 * 内部三通道放行：不造可自报的特权身份——这三条今天就对任何 discovery
 * token 持有者开放，相对基线零放宽（补丁 19）。新增主进程内部回连客户端
 * 须同步登记通道，否则 fail-closed PAIR_REQUIRED（症状看 warn 日志）。
 */

import { CLI_FROZEN_CHANNEL_SET } from '@polo-ai/shared/protocol/cli-frozen-channels'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol/channels'
import type { AuthorizeVerdict, RequestContextCaller } from '@polo-ai/server-core/transport/types'
import {
  EXT_ACCESS_PREAUTHORIZED_CHANNELS,
  EXT_ACCESS_INVOKE_CHANNEL,
  EXT_ACCESS_RENDERER_CHANNELS,
} from '@polo-ai/server-core/external-access/handlers'

/** 主进程内部回连三通道（补丁 19 放行行；与内部客户端字面量保持同步）。 */
export const MAIN_PROCESS_INTERNAL_CHANNELS: ReadonlySet<string> = new Set([
  RPC_CHANNELS.admin.VALIDATE,
  RPC_CHANNELS.onboarding.GET_AUTH_STATE,
  RPC_CHANNELS.sessions.BROWSER_CONTROL,
])

const ok: AuthorizeVerdict = { ok: true }
const deny = (code: string, message: string): AuthorizeVerdict => ({ ok: false, code, message })

export function createCallerPolicyAuthorizer(): (caller: RequestContextCaller, channel: string) => AuthorizeVerdict {
  return (caller, channel) => {
    // 行 1：冻结清单 + cliManaged.* —— 全类放行（既有 CLI 命令零变化，r1 定案①）。
    if (CLI_FROZEN_CHANNEL_SET.has(channel) || channel.startsWith('cliManaged.')) return ok
    // 行 2：主进程内部三通道 —— 全类放行（零放宽）。
    if (MAIN_PROCESS_INTERNAL_CHANNELS.has(channel)) return ok

    // extAccess 家族（行 3–6）。
    if (EXT_ACCESS_PREAUTHORIZED_CHANNELS.has(channel)) {
      if (caller.kind === 'remote') return deny('EXT_ACCESS_CHANNEL_NOT_ALLOWED', '外部访问预授权通道不接受远程连接')
      return ok // renderer/browser/paired/legacy-cli（legacy-cli 仅回环=分类构造）
    }
    if (channel === EXT_ACCESS_INVOKE_CHANNEL) {
      if (caller.kind === 'paired') return ok
      if (caller.kind === 'legacy-cli') return deny('EXT_ACCESS_PAIR_REQUIRED', '先运行 polo pair 配对后再经 polo cap 调用')
      return deny('EXT_ACCESS_CHANNEL_NOT_ALLOWED', '能力调用只接受配对方（extAccess:invoke）')
    }
    if (channel === RPC_CHANNELS.extAccess.REVOKE_PAIR) {
      if (caller.kind === 'renderer') return ok
      if (caller.kind === 'paired') return ok // 仅自身——handler 复核 pairId === ctx.caller.pairId
      if (caller.kind === 'legacy-cli') return deny('EXT_ACCESS_RENDERER_REQUIRED', '撤销仅渲染方或配对方本人可调用')
      return deny('EXT_ACCESS_CHANNEL_NOT_ALLOWED', '外部访问通道不接受远程连接')
    }
    if (EXT_ACCESS_RENDERER_CHANNELS.has(channel)) {
      if (caller.kind === 'renderer') return ok
      if (caller.kind === 'paired' || caller.kind === 'legacy-cli') {
        return deny('EXT_ACCESS_RENDERER_REQUIRED', '外部访问管理通道仅渲染方可调用')
      }
      return deny('EXT_ACCESS_CHANNEL_NOT_ALLOWED', '外部访问通道不接受远程连接')
    }

    // 行 7：其余全部 —— 配对方拒（外部写操作全部走唯一可审计入口），CLI 收窄。
    if (caller.kind === 'paired') {
      return deny('EXT_ACCESS_CHANNEL_NOT_ALLOWED', '配对方经原始通道调用被拒（外部操作一律走 polo cap）')
    }
    if (caller.kind === 'legacy-cli') {
      return deny('EXT_ACCESS_PAIR_REQUIRED', '未配对 CLI 的原始通道调用已收窄（先 polo pair，再走 polo cap）')
    }
    return ok // renderer/browser/remote 保持今日行为
  }
}
