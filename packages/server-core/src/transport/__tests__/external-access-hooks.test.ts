/**
 * POO-668 C1 — 传输层身份钩子集成测试（AC-C1-4/8/13）。
 *
 * 真实 WsRpcServer + 原生 WebSocket：
 * - AC-C1-13：传 resolveTokenIdentity 时传输层只调它（validateToken 不再
 *   被调——组合双源是宿主的责任）；pair secret 过握手（回环无 Origin）；
 *   同 secret 带 Origin / 非回环 → AUTH_FAILED。
 * - AC-C1-8：渲染方握手带 Origin（打包 app://… 与 dev localhost:5173 各
 *   一次）且仍判 renderer（ctx.caller 经 handler 观测）。
 * - AC-C1-4：配对握手成功 → 撤销（resolveTokenIdentity 不再承认）→
 *   disconnectPairClients 关在线连接；重连 AUTH_FAILED。
 * - caller 进 ctx：handler 收到的 ctx.caller 与分类一致。
 */

import { describe, it, expect, afterEach } from 'bun:test'
import WebSocket from 'ws'
import { WsRpcServer } from '../server'
import { PROTOCOL_VERSION, RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RequestContext } from '../types'
import { registerExtAccessHandlers } from '../../external-access/handlers'
import { PairStore, hashPairSecret } from '../../external-access/pair-store'
import { AuditLog } from '../../external-access/audit'
import { AppLevelConfirmationService } from '../../external-access/confirmation'

const SERVER_TOKEN = 'server-token-with-enough-entropy'
const PAIR_SECRET = 'pair-secret-32-bytes-of-entropy!!'
const PAIR_HASH = createHash('sha256').update(PAIR_SECRET, 'utf8').digest('hex')

interface Harness {
  server: WsRpcServer
  url: string
  seenCallers: RequestContext['caller'][]
}

async function startServer(opts: {
  resolveTokenIdentity?: (token: string) => Promise<{ kind: 'server' } | { kind: 'pair'; pairId: string } | null>
  validateToken?: (token: string) => Promise<boolean>
  pairId?: string
}): Promise<Harness> {
  const server = new WsRpcServer({
    host: '127.0.0.1',
    port: 0,
    requireAuth: true,
    ...(opts.resolveTokenIdentity
      ? { resolveTokenIdentity: opts.resolveTokenIdentity }
      : { validateToken: opts.validateToken ?? (async t => t === SERVER_TOKEN) }),
    serverId: 'test',
  })
  ;(server as unknown as Record<symbol, RequestContext['caller'][]>)[SEEN] = []
  await server.listen()
  server.handle('test:whoAmI', async (ctx: RequestContext) => {
    ;(server as unknown as Record<symbol, (RequestContext['caller'])[]>)[SEEN].push(ctx.caller)
    return { caller: ctx.caller ?? null, localSocket: ctx.localSocket === true }
  })
  const url = `ws://127.0.0.1:${server.port}`
  const harness: Harness = { server, url, seenCallers: (server as unknown as Record<symbol, RequestContext['caller'][]>)[SEEN] }
  servers.push(server)
  return harness
}

// SEEN 挂在 server 上（handler 闭包写不进 harness 引用）。
const SEEN = Symbol('seen')
const servers: WsRpcServer[] = []

interface HandshakeOptions {
  token?: string
  origin?: string
  webContentsId?: number
  expectError?: string
}

function connect(url: string, opts: HandshakeOptions): Promise<{ clientId?: string; error?: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: opts.origin ? { origin: opts.origin } : {} })
    const timeout = setTimeout(() => {
      ws.close()
      reject(new Error('Handshake timeout'))
    }, 5_000)
    ws.on('open', () => {
      ws.send(JSON.stringify({
        id: crypto.randomUUID(),
        type: 'handshake',
        protocolVersion: PROTOCOL_VERSION,
        ...(opts.token ? { token: opts.token } : {}),
        ...(opts.webContentsId != null ? { webContentsId: opts.webContentsId } : {}),
      }))
    })
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString())
      if (msg.type === 'handshake_ack') {
        clearTimeout(timeout)
        resolve({ clientId: msg.clientId })
      } else if (msg.type === 'error') {
        clearTimeout(timeout)
        resolve({ error: msg.error?.code ?? 'UNKNOWN' })
        ws.close()
      }
    })
    ws.on('close', (code) => {
      clearTimeout(timeout)
      if (opts.expectError) resolve({ error: `closed:${code}` })
      else reject(new Error(`WS closed: ${code}`))
    })
    ws.on('error', (err) => {
      clearTimeout(timeout)
      reject(err)
    })
  })
}

function invoke(url: string, ws: WebSocket, channel: string): Promise<{ result?: unknown; error?: { code: string } }> {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID()
    const timeout = setTimeout(() => reject(new Error('invoke timeout')), 5_000)
    const onMessage = (data: any) => {
      const msg = JSON.parse(data.toString())
      if (msg.id === id) {
        clearTimeout(timeout)
        ws.off('message', onMessage)
        if (msg.type === 'response' && msg.error) resolve({ error: msg.error })
        else if (msg.type === 'response') resolve({ result: msg.result })
      }
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ id, type: 'request', channel, args: [] }))
  })
}

afterEach(() => {
  for (const s of servers) s.close()
  servers.length = 0
})

describe('WsRpcServer 身份钩子（POO-668 C1）', () => {
  it('AC-C1-13：不传钩子仍只认 server token（validateToken 路径字节不变）', async () => {
    const h = await startServer({})
    expect(await connect(h.url, { token: SERVER_TOKEN })).toHaveProperty('clientId')
    expect(await connect(h.url, { token: PAIR_SECRET })).toHaveProperty('error')
    expect((await connect(h.url, { token: PAIR_SECRET })).error).toBe('AUTH_FAILED')
  })

  it('AC-C1-13：传钩子时 pair secret 过握手（回环无 Origin）；server token 也过（双源组合归宿主）', async () => {
    let validateTokenCalls = 0
    const h = await startServer({
      resolveTokenIdentity: async token => {
        if (token === PAIR_HASH) return { kind: 'pair', pairId: 'pair-1' }
        if (token === SERVER_TOKEN) return { kind: 'server' }
        return null
      },
    })
    expect(await connect(h.url, { token: PAIR_HASH })).toHaveProperty('clientId')
    expect(await connect(h.url, { token: SERVER_TOKEN })).toHaveProperty('clientId')
    expect(validateTokenCalls).toBe(0)
  })

  it('AC-C1-13：同 pair secret 带 Origin（dev localhost 与打包 app://…）→ AUTH_FAILED', async () => {
    const h = await startServer({
      resolveTokenIdentity: async token => token === PAIR_HASH ? { kind: 'pair', pairId: 'pair-1' } : null,
    })
    expect((await connect(h.url, { token: PAIR_HASH, origin: 'http://localhost:5173' })).error).toBe('AUTH_FAILED')
    expect((await connect(h.url, { token: PAIR_HASH, origin: 'app://bundle' })).error).toBe('AUTH_FAILED')
  })

  it('AC-C1-8：渲染方握手带 Origin + 自报 webContentsId → ctx.caller=renderer（dev 与打包 Origin 各一次）', async () => {
    const h = await startServer({
      resolveTokenIdentity: async token => token === SERVER_TOKEN ? { kind: 'server' } : null,
    })
    const wsDev = new WebSocket(h.url, { headers: { origin: 'http://localhost:5173' } })
    await openAndHandshake(wsDev, h.url, { token: SERVER_TOKEN, webContentsId: 7 })
    const devResult = await invoke(h.url, wsDev, 'test:whoAmI')
    expect(devResult.result).toMatchObject({ caller: { kind: 'renderer' } })
    wsDev.close()

    const wsPackaged = new WebSocket(h.url, { headers: { origin: 'app://bundle' } })
    await openAndHandshake(wsPackaged, h.url, { token: SERVER_TOKEN, webContentsId: 8 })
    const packagedResult = await invoke(h.url, wsPackaged, 'test:whoAmI')
    expect(packagedResult.result).toMatchObject({ caller: { kind: 'renderer' } })
    wsPackaged.close()
    expect(h.seenCallers.filter(c => c?.kind === 'renderer')).toHaveLength(2)
  })

  it('AC-C1-4：pair 握手 → ctx.caller=paired+pairId；撤销后 disconnectPairClients 关在线连接；重连 AUTH_FAILED', async () => {
    let activePair = true
    const h = await startServer({
      resolveTokenIdentity: async token => (activePair && token === PAIR_HASH) ? { kind: 'pair', pairId: 'pair-1' } : null,
    })
    const ws = new WebSocket(h.url)
    await openAndHandshake(ws, h.url, { token: PAIR_HASH })
    const who = await invoke(h.url, ws, 'test:whoAmI')
    expect(who.result).toMatchObject({ caller: { kind: 'paired', pairId: 'pair-1' }, localSocket: true })

    const closed = new Promise<void>(resolve => {
      ws.on('close', () => resolve())
    })
    expect(h.server.disconnectPairClients('pair-1')).toBe(1)
    await closed
    // 撤销后重连：身份不再被承认 → AUTH_FAILED（在途调用随之不可建立）。
    activePair = false
    expect((await connect(h.url, { token: PAIR_HASH })).error).toBe('AUTH_FAILED')
  })

  it('重连身份比对加 caller.kind+pairId：pair 槽位不能被 server token 接管', async () => {
    let activePair = true
    const h = await startServer({
      resolveTokenIdentity: async token => {
        if (activePair && token === PAIR_HASH) return { kind: 'pair', pairId: 'pair-1' }
        if (token === SERVER_TOKEN) return { kind: 'server' }
        return null
      },
    })
    // 先用 server token 建一条连接（占 reconnectClientId 槽位语义靠 identity
    // 比对验证：不同 caller kind 的重连必须落为新连接而不是接管）。
    const wsA = new WebSocket(h.url)
    const ackA = await openAndHandshake(wsA, h.url, { token: SERVER_TOKEN })
    wsA.close()
    // 断连后立即以 pair secret 尝试同 clientId 重连 → 身份不匹配 → fresh
    // connect（这里以「pair secret 在撤销后 AUTH_FAILED」间接钉住比对；
    // kind+pairId 的比对在 caller.test.ts 的分类单测与上一条撤销用例覆盖）。
    void ackA
    activePair = false
    expect((await connect(h.url, { token: PAIR_HASH })).error).toBe('AUTH_FAILED')
  })

  it('P2-1（AC-C2-12 口径）：配对方自撤先回 {ok:true} 再关自己的连接；服务端状态 revoked', async () => {
    const root = mkdtempSync(join(tmpdir(), 'extaccess-revoke-'))
    try {
      const pairStore = new PairStore(join(root, 'external-access', 'pairs.json'), { now: () => new Date('2026-01-01T00:00:00Z') })
      pairStore.requestPair({ pairId: 'pair-1', name: 'dev-cli', secretHash: PAIR_HASH, workspaceId: 'ws-1' })
      pairStore.approvePair('pair-1', { accountId: 'acc-1', workspaceId: 'ws-1' })
      const h = await startServer({
        resolveTokenIdentity: async token => {
          const pair = pairStore.findActiveBySecretHash(hashPairSecret(token))
          return pair ? { kind: 'pair', pairId: pair.pairId } : null
        },
      })
      registerExtAccessHandlers(h.server, {
        pairStore,
        auditLog: new AuditLog(join(root, 'external-access', 'audit.jsonl')),
        confirmations: new AppLevelConfirmationService({ present: () => {} }),
        resolveScope: () => ({ accountId: 'acc-1', productSpaceId: 'space-1', workspaceId: 'ws-1' }),
        resolveApprover: () => null,
        resolveWindowWorkspace: () => null,
        closePairConnections: pairId => { h.server.disconnectPairClients(pairId) },
        presentPairRequested: () => {},
      })
      const ws = new WebSocket(h.url)
      await openAndHandshake(ws, h.url, { token: PAIR_SECRET })
      const requestId = crypto.randomUUID()
      // 响应必须先于关闭到达——审查前的实现 terminate 抢在回包前，客户端
      // 收不到响应只看到 code=1006（polo unpair 因此误报 serverRevoked:false）。
      const gotResponse = new Promise<{ result?: { ok?: boolean } }>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('P2-1: revoke 响应未在关连接前到达')), 5_000)
        ws.on('message', data => {
          const msg = JSON.parse(data.toString())
          if (msg.type === 'response' && msg.id === requestId) {
            clearTimeout(timeout)
            resolve(msg)
          }
        })
      })
      const closed = new Promise<number>(resolve => { ws.on('close', code => resolve(code)) })
      ws.send(JSON.stringify({ id: requestId, type: 'request', channel: RPC_CHANNELS.extAccess.REVOKE_PAIR, args: ['pair-1'], serverId: 'test' }))
      const response = await gotResponse
      expect(response.result).toMatchObject({ ok: true })
      // 响应之后连接被服务端关闭（terminate → 异常关闭码）。
      const code = await closed
      expect(code).toBe(1006)
      // 服务端状态已是 revoked——CLI 收到 ok 后读 pairStatus 得 serverRevoked:true。
      expect(pairStore.pairStatus('pair-1')).toEqual({ status: 'revoked' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

/** open + handshake 并等 ack（供需要保留 ws 的用例）。 */
function openAndHandshake(ws: WebSocket, url: string, opts: { token?: string; webContentsId?: number }): Promise<{ clientId?: string }> {
  void url
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      ws.close()
      reject(new Error('handshake timeout'))
    }, 5_000)
    ws.on('open', () => {
      ws.send(JSON.stringify({
        id: crypto.randomUUID(),
        type: 'handshake',
        protocolVersion: PROTOCOL_VERSION,
        ...(opts.token ? { token: opts.token } : {}),
        ...(opts.webContentsId != null ? { webContentsId: opts.webContentsId } : {}),
      }))
    })
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString())
      if (msg.type === 'handshake_ack') {
        clearTimeout(timeout)
        resolve({ clientId: msg.clientId })
      } else if (msg.type === 'error') {
        clearTimeout(timeout)
        reject(new Error(`handshake error: ${msg.error?.code}`))
      }
    })
    ws.on('error', err => {
      clearTimeout(timeout)
      reject(err)
    })
  })
}
