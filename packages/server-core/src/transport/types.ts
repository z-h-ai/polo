/**
 * Transport-layer interfaces for the WS-based RPC.
 */

import type { PushTarget } from '@polo-ai/shared/protocol'

/**
 * 能力直通（POO-668 C1，补丁 16/06）— 握手身份：bearer token 解析出的
 * 双源事实。`server` = 既有 server token；`pair` = 命中活跃配对 secret 哈希
 * 的 CLI 配对身份（只在回环无 Origin 的连接上被承认——传输层强制）。
 */
export type TokenIdentity = { kind: 'server' } | { kind: 'pair'; pairId: string }

/**
 * 五类调用方（补丁 16）：握手时由传输事实算出，随连接存续，
 * 每个请求盖进 RequestContext.caller。渲染方/浏览器类来自 Origin；
 * paired/legacy-cli 来自回环无 Origin + token 身份；其余一律 remote。
 */
export type CallerClass = 'renderer' | 'browser' | 'paired' | 'legacy-cli' | 'remote'

/** RequestContext.caller 的形状（pairId 只在 paired 上存在）。 */
export type RequestContextCaller = { kind: CallerClass; pairId?: string }

/**
 * 请求授权裁决（宿主注入的 authorizeRequest 返回；拒绝时 code 走
 * 策略码——EXT_ACCESS_* 家族在 KNOWN_ERROR_CODES 白名单内）。
 */
export type AuthorizeVerdict = { ok: true } | { ok: false; code: string; message: string }

export interface RequestContext {
  clientId: string
  workspaceId: string | null
  webContentsId: number | null
  /** Authenticated bearer on a loopback socket with no browser Origin. */
  localSocket?: boolean
  /** Aborted when the server-side handler deadline is reached. */
  signal?: AbortSignal
  /**
   * POO-668 C1（补丁 16/20）：握手时算出的调用方类别。可选——13 处生产 +
   * 46 处测试手搓 ctx 零改动；传输层对真实连接总是设置。缺省语义：
   * sessions:sendMessage 不钳制（今日行为），extAccess 通道 fail closed。
   */
  caller?: RequestContextCaller
}

export type HandlerFn = (ctx: RequestContext, ...args: any[]) => Promise<any> | any

export interface RpcServer {
  handle(channel: string, handler: HandlerFn): void
  push(channel: string, target: PushTarget, ...args: any[]): void
  invokeClient(clientId: string, channel: string, ...args: any[]): Promise<any>
  updateClientWorkspace?(clientId: string, workspaceId: string): void

  /** Whether a connected client advertised the given capability on handshake. */
  hasClientCapability(clientId: string, capability: string): boolean

  /** Connected clients (optionally narrowed by workspaceId) that advertised the capability. */
  findClientsWithCapability(capability: string, opts?: { workspaceId?: string }): string[]
}

export interface RpcClient {
  invoke(channel: string, ...args: any[]): Promise<any>
  on(channel: string, callback: (...args: any[]) => void): () => void
  handleCapability(channel: string, handler: (...args: any[]) => Promise<any> | any): void
}

export type EventSink = (channel: string, target: PushTarget, ...args: any[]) => void
