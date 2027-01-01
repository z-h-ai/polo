/**
 * 能力直通（POO-668 C1，补丁 16）— 五类调用方分类纯函数。
 *
 * 分类输入全部是传输层既有事实，零新增可自报身份：
 * - loopback / hasOrigin：连接的 socket 地址与 Origin 头（server.ts :340
 *   一带原本合成一个 loopbackWithoutOrigin 布尔——现在两个事实分开保留，
 *   分类表压在这条上，r2.1 轻审非阻塞项）；
 * - identity：resolveTokenIdentity / validateToken 解析的 token 身份；
 * - webContentsId：握手自报（渲染方类还要求 server 身份——cookie 会话
 *   不铸 renderer）。
 *
 * 规则（补丁 16 逐条）：
 * 1. 回环 + 有 Origin + server 身份 + 自报 webContentsId → renderer
 *    （打包 app://… 与 dev localhost:5173 两种 Origin 都落这里，AC-C1-8）；
 * 2. 有 Origin + 无 webContentsId → browser（WebUI）；
 * 3. 回环 + 无 Origin + pair 身份 → paired；
 * 4. 回环 + 无 Origin + server 身份 → legacy-cli（自报 webContentsId 也
 *    仍判 legacy-cli——CLI 冒充窗口 id 不升级，AC-C1-1）；
 * 5. 其余 → remote（含 cookie 认证且无 Origin）。
 */

import type { TokenIdentity, CallerClass, RequestContextCaller } from './types'

export interface CallerClassificationInput {
  identity: TokenIdentity | null
  loopback: boolean
  hasOrigin: boolean
  webContentsId: number | null
}

/** 单一分类点：传输层握手与重连比对共用（表见模块注释，逐格单测 AC-C1-1）。 */
export function classifyRpcCaller(input: CallerClassificationInput): RequestContextCaller {
  const { identity, loopback, hasOrigin, webContentsId } = input
  if (loopback && hasOrigin && identity?.kind === 'server' && webContentsId != null) {
    return { kind: 'renderer' }
  }
  if (hasOrigin && webContentsId == null) {
    return { kind: 'browser' }
  }
  if (loopback && !hasOrigin) {
    if (identity?.kind === 'pair') return { kind: 'paired', pairId: identity.pairId }
    if (identity?.kind === 'server') return { kind: 'legacy-cli' }
  }
  return { kind: 'remote' }
}

/** CallerClass → 日志/审计里的稳定标签。 */
export function callerClassLabel(kind: CallerClass): string {
  return kind
}
