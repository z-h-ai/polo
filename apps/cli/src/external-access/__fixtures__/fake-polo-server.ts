/**
 * POO-669 C2 测试夹具 — 假 WsRpcServer（仓内 client.test.ts 的 mock 款式）。
 *
 * C1（POO-668）并行开发：这里自建最小 extAccess 行为面（配对状态机 +
 * invoke + revokePair + capabilities），不依赖 C1 真实现。通道清单 ⊆
 * C0 契约（packages/shared/src/protocol/channels.ts）。放在 __fixtures__
 * 下：check-capability-manifest 的 CLI 通道字面量扫描跳过本目录。
 *
 * 调用方分类（补丁 16 同款语义）：
 * - token === serverToken → legacy-cli
 * - token === pairSecret（且未 revoked）→ paired
 * - 其余 → 握手 AUTH_FAILED
 */

import {
  serializeEnvelope,
  deserializeEnvelope,
} from '@polo-ai/server-core/transport'
import { createHash } from 'node:crypto'
import type { MessageEnvelope, CapabilityListEntry, CapabilityInvokeResult } from '@polo-ai/shared/protocol'
import { version as cliVersion } from '../../../package.json'

export type FakePairMode =
  | 'approve-immediately'
  | 'approve-after'
  | 'deny'
  | 'never'
  | 'rate-limited'
  | 'disabled'

export interface FakePoloOptions {
  serverToken: string
  serverVersion?: string
  /** 已注册的配对 secret（原文；夹具按 sha256 比对，与真实服务端一致）。 */
  pairSecret?: string
  pairId?: string
  pairMode?: FakePairMode
  approveAfterMs?: number
  /** 批准时回填的 workspaceId（pairResolved/pairStatus 载荷）。 */
  approvalWorkspaceId?: string
  capabilities?: CapabilityListEntry[]
  /** capabilityId → invoke 结果；未登记的 id → ok:false CAPABILITY_UNKNOWN。 */
  invokeResults?: Record<string, CapabilityInvokeResult>
  /** connector.feishu.status 探针的逐次状态序列（--wait 用）。 */
  statusStates?: string[]
  /** 全部握手拒绝（AUTH_FAILED）。 */
  rejectHandshake?: boolean
  /** 旧版本 Polo：extAccess 通道族回 CHANNEL_NOT_FOUND。 */
  legacyExtAccessMissing?: boolean
  /** 握手 ack 不带 serverVersion（审查 P3：显式 --url 对无版本服务端配对）。 */
  omitServerVersion?: boolean
}

export interface FakePoloRecords {
  handshakes: Array<{ token: string | undefined; workspaceId: string | undefined; callerClass: 'paired' | 'legacy-cli' | 'rejected' }>
  requests: Array<{ channel: string; callerClass: 'paired' | 'legacy-cli' | 'rejected'; args: unknown[] }>
  pairRequests: Array<Record<string, unknown>>
  revokePairIds: string[]
}

export interface FakePoloServer {
  url: string
  records: FakePoloRecords
  /** 当前配对状态（测试断言用）。 */
  pairingState: () => 'none' | 'pending' | 'approved' | 'denied' | 'revoked'
  /** 服务端主动撤销（AC-C2-5：撤销后在线握手 AUTH_FAILED）。 */
  markRevoked: () => void
  /** 服务端掉线（审查 P2-2：轮询循环感知断连）。 */
  closeConnections: () => void
  pushPairResolved: (event: { pairId: string; status: 'approved' | 'denied' | 'expired'; workspaceId?: string }) => void
  close: () => void
}

export function createFakePoloServer(options: FakePoloOptions): FakePoloServer {
  // 未显式给版本时按与 CLI 兼容的版本应答（discovery 语义：握手做主版本
  // 兼容检查，缺版本会被 CLI 以 SERVER_VERSION_UNVERIFIED 拒绝）。
  const serverVersion = options.serverVersion ?? cliVersion
  const clients = new Set<any>()
  const records: FakePoloRecords = {
    handshakes: [],
    requests: [],
    pairRequests: [],
    revokePairIds: [],
  }

  let pairing: 'none' | 'pending' | 'approved' | 'denied' | 'revoked' = 'none'
  let pendingPairId: string | undefined
  let pendingWorkspaceId: string | undefined
  let statusCursor = 0

  const secretHash = options.pairSecret
    ? createHash('sha256').update(options.pairSecret, 'utf8').digest('hex')
    : undefined

  const server = Bun.serve({
    port: 0,
    fetch(req, bws) {
      if (bws.upgrade(req)) return undefined
      return new Response('Not found', { status: 404 })
    },
    websocket: {
      message(ws, message) {
        const raw = typeof message === 'string' ? message : new TextDecoder().decode(message)
        const envelope = deserializeEnvelope(raw)

        if (envelope.type === 'handshake') {
          const callerClass: FakePoloRecords['handshakes'][number]['callerClass']
            = options.rejectHandshake
              ? 'rejected'
              : envelope.token === options.pairSecret && pairing !== 'revoked'
                ? 'paired'
                : envelope.token === options.serverToken
                  ? 'legacy-cli'
                  : 'rejected'
          records.handshakes.push({ token: envelope.token, workspaceId: envelope.workspaceId, callerClass })

          if (callerClass === 'rejected') {
            const error: MessageEnvelope = {
              id: crypto.randomUUID(),
              type: 'error',
              error: { code: 'AUTH_FAILED', message: 'Invalid token' },
            }
            ws.send(serializeEnvelope(error))
            ws.close()
            return
          }
          const ack: MessageEnvelope = {
            id: crypto.randomUUID(),
            type: 'handshake_ack',
            clientId: `fake-${callerClass}-${records.handshakes.length}`,
            protocolVersion: '1.0',
            ...(options.omitServerVersion ? {} : { serverVersion }),
          }
          ws.send(serializeEnvelope(ack))
          return
        }

        if (envelope.type !== 'request') return
        const handshake = records.handshakes[records.handshakes.length - 1]
        const callerClass = handshake?.callerClass ?? 'rejected'
        records.requests.push({ channel: envelope.channel ?? '', callerClass, args: envelope.args ?? [] })

        const reply = (payload: Omit<MessageEnvelope, 'id'>) => {
          ws.send(serializeEnvelope({ ...payload, id: envelope.id } as MessageEnvelope))
        }
        const replyError = (code: string, errMessage: string) => {
          reply({
            type: 'response',
            channel: envelope.channel,
            // 夹具同时模拟传输层码（AUTH_FAILED/CHANNEL_NOT_FOUND）与
            // 策略码（EXT_ACCESS_*）；信封形状一致，此处收宽为 string。
            error: { code, message: errMessage } as MessageEnvelope['error'],
          })
        }

        if (options.legacyExtAccessMissing && (envelope.channel ?? '').startsWith('extAccess:')) {
          replyError('CHANNEL_NOT_FOUND', `Unknown channel: ${envelope.channel}`)
          return
        }

        switch (envelope.channel) {
          case 'extAccess:pairRequest': {
            const request = (envelope.args?.[0] ?? {}) as Record<string, unknown>
            records.pairRequests.push(request)
            if (options.pairMode === 'rate-limited') {
              replyError('EXT_ACCESS_RATE_LIMITED', 'Too many pending pairing requests')
              return
            }
            if (options.pairMode === 'disabled') {
              replyError('EXT_ACCESS_DISABLED', 'External access is disabled')
              return
            }
            pendingPairId = String(request.pairId ?? '')
            pendingWorkspaceId = typeof request.workspaceId === 'string' ? request.workspaceId : ''
            pairing = 'pending'
            reply({
              type: 'response',
              channel: envelope.channel,
              result: { ok: true, status: 'pending', expiresAt: new Date(Date.now() + 300_000).toISOString() },
            })

            const settle = (status: 'approved' | 'denied') => {
              pairing = status
              pushToAll({
                id: crypto.randomUUID(),
                type: 'event',
                channel: 'extAccess:pairResolved',
                args: [{
                  pairId: pendingPairId,
                  status,
                  workspaceId: options.approvalWorkspaceId ?? pendingWorkspaceId,
                }],
              })
            }
            if (options.pairMode === 'approve-immediately') {
              queueMicrotask(() => settle('approved'))
            } else if (options.pairMode === 'approve-after') {
              setTimeout(() => settle('approved'), options.approveAfterMs ?? 300)
            } else if (options.pairMode === 'deny') {
              setTimeout(() => settle('denied'), options.approveAfterMs ?? 100)
            }
            return
          }

          case 'extAccess:pairStatus': {
            const request = (envelope.args?.[0] ?? {}) as { pairId?: string }
            const status = pairing === 'revoked'
              ? 'revoked'
              : pairing === 'none' && request.pairId !== pendingPairId
                ? 'pending'
                : pairing === 'none'
                  ? 'pending'
                  : pairing
            reply({
              type: 'response',
              channel: envelope.channel,
              result: {
                status,
                ...(status === 'approved' ? { workspaceId: options.approvalWorkspaceId ?? pendingWorkspaceId } : {}),
              },
            })
            return
          }

          case 'extAccess:capabilities': {
            reply({
              type: 'response',
              channel: envelope.channel,
              result: { capabilities: options.capabilities ?? [] },
            })
            return
          }

          case 'extAccess:invoke': {
            if (callerClass !== 'paired') {
              replyError('EXT_ACCESS_PAIR_REQUIRED', 'Pair this terminal with `polo pair` before invoking capabilities')
              return
            }
            const request = (envelope.args?.[0] ?? {}) as { capabilityId?: string }
            const capabilityId = String(request.capabilityId ?? '')
            if (capabilityId === 'connector.feishu.status' && options.statusStates?.length) {
              const state = options.statusStates[Math.min(statusCursor, options.statusStates.length - 1)]
              statusCursor += 1
              reply({
                type: 'response',
                channel: envelope.channel,
                result: { ok: true, data: { state }, message: `state=${state}` },
              })
              return
            }
            const configured = options.invokeResults?.[capabilityId]
            reply({
              type: 'response',
              channel: envelope.channel,
              result: configured ?? {
                ok: false,
                error: 'EXT_ACCESS_CAPABILITY_UNKNOWN',
                message: `Unknown capability: ${capabilityId}`,
              },
            })
            return
          }

          case 'extAccess:revokePair': {
            const pairId = String(envelope.args?.[0] ?? '')
            records.revokePairIds.push(pairId)
            if (callerClass !== 'paired' || pairId !== options.pairId) {
              replyError('EXT_ACCESS_RENDERER_REQUIRED', 'Only the owning pair or the renderer may revoke')
              return
            }
            pairing = 'revoked'
            reply({
              type: 'response',
              channel: envelope.channel,
              result: { ok: true },
            })
            return
          }

          case 'system:versions': {
            // 既有命令冒烟用（discovery token 的 legacy-cli 通道，冻结清单内）。
            reply({
              type: 'response',
              channel: envelope.channel,
              result: { node: 'fake-node', server: serverVersion },
            })
            return
          }

          default:
            replyError('CHANNEL_NOT_FOUND', `Unknown channel: ${envelope.channel}`)
        }
      },
      open(ws) {
        clients.add(ws)
      },
      close(ws) {
        clients.delete(ws)
      },
    },
  })

  function pushToAll(envelope: MessageEnvelope): void {
    const data = serializeEnvelope(envelope)
    for (const ws of clients) ws.send(data)
  }

  const port = server.port!
  return {
    url: `ws://127.0.0.1:${port}`,
    records,
    pairingState: () => pairing,
    markRevoked: () => {
      pairing = 'revoked'
    },
    closeConnections: () => {
      for (const ws of clients) ws.close()
    },
    pushPairResolved: (event) => {
      pushToAll({
        id: crypto.randomUUID(),
        type: 'event',
        channel: 'extAccess:pairResolved',
        args: [event],
      })
    },
    close: () => server.stop(true),
  }
}
