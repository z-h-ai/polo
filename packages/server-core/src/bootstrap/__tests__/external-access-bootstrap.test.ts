/**
 * POO-668 C1 · AC-C1-13 — bootstrapServer 直测。
 *
 * - 不传 resolveTokenIdentity：validateToken 路径字节不变（只认 server
 *   token；其他 bearer 一律 AUTH_FAILED）。
 * - 传 resolveTokenIdentity：bootstrapServer 组合双源——server token 命中
 *   归 {kind:'server'}，否则委托注入钩子（pair secret → {kind:'pair'}）；
 *   注入钩子后 validateToken 不再被调（补丁 38 ⑫的宿主半——transport 层
 *   只调 resolveTokenIdentity，这里以「server token 与 pair secret 都能过」
 *   + 钩子调用计数钉住）。
 * - 同 pair secret 带 Origin → AUTH_FAILED（传输层强制，见
 *   transport/__tests__/external-access-hooks.test.ts 的完整矩阵）。
 */

import { describe, it, expect, afterEach } from 'bun:test'
import WebSocket from 'ws'
import { bootstrapServer, generateServerToken } from '../headless-start'
import { PROTOCOL_VERSION } from '@polo-ai/shared/protocol'
import { createHash } from 'node:crypto'

const SERVER_TOKEN = generateServerToken()
const PAIR_SECRET = 'pair-secret-with-32-bytes-of-entropy!!'
const PAIR_HASH = createHash('sha256').update(PAIR_SECRET, 'utf8').digest('hex')

const instances: Array<{ stop: () => Promise<void> }> = []

function minimalBootstrapOptions(resolveTokenIdentity?: (token: string) => Promise<{ kind: 'server' } | { kind: 'pair'; pairId: string } | null>) {
  return {
    serverToken: SERVER_TOKEN,
    rpcPort: 0,
    bootstrapSharedConfig: false,
    useServerLock: false,
    startModelRefresh: false,
    shutdownDrainMs: 0,
    // 双源组合只经 logger 打路径——其余 PlatformServices 成员本测试不触达，
    // 以最小假件 + cast 注入（createHeadlessPlatform 会拉真实资产根，不需要）。
    platformFactory: (() => ({
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    })) as never,
    createSessionManager: () => ({}),
    createHandlerDeps: () => ({}),
    registerAllRpcHandlers: () => {},
    initializeSessionManager: async () => {},
    setSessionEventSink: () => {},
    initModelRefreshService: () => ({ startAll() {}, stopAll() {} }),
    ...(resolveTokenIdentity ? { resolveTokenIdentity } : {}),
  }
}

function handshake(url: string, token: string, origin?: string): Promise<{ ack?: boolean; error?: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: origin ? { origin } : {} })
    const timeout = setTimeout(() => {
      ws.close()
      reject(new Error('Handshake timeout'))
    }, 5_000)
    ws.on('open', () => {
      ws.send(JSON.stringify({ id: crypto.randomUUID(), type: 'handshake', protocolVersion: PROTOCOL_VERSION, token }))
    })
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString())
      clearTimeout(timeout)
      if (msg.type === 'handshake_ack') resolve({ ack: true })
      else if (msg.type === 'error') resolve({ error: msg.error?.code ?? 'UNKNOWN' })
      ws.close()
    })
    ws.on('close', (code) => {
      clearTimeout(timeout)
      resolve({ error: `closed:${code}` })
    })
    ws.on('error', err => {
      clearTimeout(timeout)
      reject(err)
    })
  })
}

afterEach(async () => {
  for (const instance of instances.splice(0)) {
    try { await instance.stop() } catch { /* test teardown */ }
  }
})

describe('bootstrapServer 双源 token（AC-C1-13）', () => {
  it('不传钩子：validateToken 仍只认 server token', async () => {
    const instance = await bootstrapServer(minimalBootstrapOptions())
    instances.push(instance)
    const url = `ws://127.0.0.1:${instance.port}`
    expect(await handshake(url, SERVER_TOKEN)).toHaveProperty('ack')
    expect((await handshake(url, PAIR_HASH)).error).toBe('AUTH_FAILED')
    expect((await handshake(url, 'wrong-token-with-entropy!!')).error).toBe('AUTH_FAILED')
  })

  it('传钩子：server token 与 pair secret 都过握手（双源组合；validateToken 不再单独存在）', async () => {
    let hookCalls = 0
    const instance = await bootstrapServer(minimalBootstrapOptions(async token => {
      hookCalls++
      if (token === PAIR_HASH) return { kind: 'pair', pairId: 'pair-1' }
      return null
    }))
    instances.push(instance)
    const url = `ws://127.0.0.1:${instance.port}`
    // server token 命中——bootstrapServer 的组合分支先答，不进注入钩子。
    expect(await handshake(url, SERVER_TOKEN)).toHaveProperty('ack')
    expect(hookCalls).toBe(0)
    // pair secret 过握手（注入钩子承认）。
    expect(await handshake(url, PAIR_HASH)).toHaveProperty('ack')
    expect(hookCalls).toBe(1)
    // 未知 token 两源都不认。
    expect((await handshake(url, 'neither-source!!')).error).toBe('AUTH_FAILED')
    // 同 pair secret 带 Origin → AUTH_FAILED（传输强制）。
    expect((await handshake(url, PAIR_HASH, 'http://localhost:5173')).error).toBe('AUTH_FAILED')
  })
})
