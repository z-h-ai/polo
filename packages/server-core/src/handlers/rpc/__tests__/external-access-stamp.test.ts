/**
 * POO-668 C1 — sessions:sendMessage 盖章（补丁 13/02a）与 r2.1 修正 1
 * 计划命令动作级自查。
 *
 * AC-C1-7：legacy-cli/paired 自报 invocationSource:'desktop' 一律被盖为
 * 'headless'（pairedCaller 分账 true/false）；客户端自带 pairedCaller 一律
 * 丢弃；renderer/browser/remote/caller 缺失不钳制（WebUI 形态不受影响）。
 * AC-C1-11/12：sessions:command 的 planResume / resolvePlanModeRequest 仅
 * 渲染类可触发——legacy-cli/paired 拒 EXT_ACCESS_CHANNEL_NOT_ALLOWED 且不
 * 产生回合；renderer 照旧（回归钉）。
 */

import { beforeEach, afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer, RequestContext } from '@polo-ai/server-core/transport'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount, setRuntimeOfflineReadOnly } from '../../../runtime/product-space-executions'
import { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } from '../trusted-product-space-account'

const TEST_ACCOUNT_ID = 'account-a'
const TEST_SPACE_ID = 'space-personal'

const { SessionManager } = await import('@polo-ai/server-core/sessions')
const { createManagedSession } = await import('../../../sessions/SessionManager.ts')
const { getSessionFilePath, writeSessionJsonl } = await import('@polo-ai/shared/sessions')
type StoredSession = import('@polo-ai/shared/sessions').StoredSession
const { registerSessionsHandlers } = await import('../sessions.ts')
import type { SendMessageOptions } from '@polo-ai/shared/protocol'

describe('sessions handlers — POO-668 盖章与计划命令自查', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof import('@polo-ai/server-core/sessions').SessionManager>
  let handlers: Map<string, (ctx: RequestContext, ...args: unknown[]) => unknown>

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'rpc-extaccess-'))
    sm = new SessionManager()
    setSyncTrustedProductSpaceAccountId(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpaceAccount(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpace(TEST_SPACE_ID)
    setTrustedProductSpaceAccountProvider(async () => TEST_ACCOUNT_ID)
    setRuntimeOfflineReadOnly(false)
    sm.setEventSink(((() => {}) as never))
    handlers = new Map()
    const server = {
      handle(channel: string, handler: (ctx: RequestContext, ...args: unknown[]) => unknown) {
        handlers.set(channel, handler as never)
      },
      push() {},
      async invokeClient() { return undefined },
      hasClientCapability() { return false },
      findClientsWithCapability() { return [] },
    } as unknown as RpcServer
    registerSessionsHandlers(server, {
      sessionManager: sm,
      platform: { logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } },
    } as never)
  })

  afterEach(() => {
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    const queue = (sm as unknown as { sessionStorage: { persistenceQueue: { cancel: (id: string) => void } } }).sessionStorage.persistenceQueue
    try { queue.cancel('extaccess-stamp') } catch { /* ignore */ }
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function seedSession(sessionId: string) {
    const filePath = getSessionFilePath(tmpRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      name: 'stamp session',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [] as unknown as StoredSession['messages'],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as StoredSession
    writeSessionJsonl(filePath, stored)
    const managed = createManagedSession(
      { id: sessionId, name: stored.name, createdAt: stored.createdAt },
      { id: 'ws_test', name: 'WS', rootPath: tmpRoot, createdAt: Date.now() } as never,
      { productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    return managed
  }

  /** 捕获 handler 传给 sm.sendMessage 的 sendOptions（截胡真正的发送）。 */
  function captureSendOptions(): SendMessageOptions[] {
    const captured: SendMessageOptions[] = []
    ;(sm as unknown as { sendMessage: unknown }).sendMessage = async (
      _sessionId: string,
      _message: string,
      _a: unknown,
      _s: unknown,
      options: SendMessageOptions,
      _existing: unknown,
      _retry: unknown,
      onAck?: (messageId: string) => void,
    ) => {
      captured.push(options)
      // handler 契约：onAck 触发后 RPC 正常结算。
      onAck?.('captured-msg-id')
      return undefined
    }
    return captured
  }

  const SEND_CTX_BASE = { clientId: 'rpc-client', workspaceId: 'ws_test' }

  it('AC-C1-7：legacy-cli 自报 desktop 被钳为 headless+pairedCaller:false', async () => {
    seedSession('stamp-legacy')
    const captured = captureSendOptions()
    await handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)!(
      { ...SEND_CTX_BASE, caller: { kind: 'legacy-cli' } } as RequestContext,
      'stamp-legacy',
      'hello',
      undefined,
      undefined,
      { invocationSource: 'desktop' },
    )
    expect(captured[0]).toMatchObject({ invocationSource: 'headless', pairedCaller: false })
  })

  it('AC-C1-7：paired 自报 desktop 被钳为 headless+pairedCaller:true；客户端自带 pairedCaller 丢弃', async () => {
    seedSession('stamp-paired')
    const captured = captureSendOptions()
    await handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)!(
      { ...SEND_CTX_BASE, caller: { kind: 'paired', pairId: 'pair-1' } } as RequestContext,
      'stamp-paired',
      'hello',
      undefined,
      undefined,
      // 客户端伪造：自报 desktop + pairedCaller:false——一律被服务端盖章覆盖。
      { invocationSource: 'desktop', pairedCaller: false as unknown as undefined } as SendMessageOptions,
    )
    expect(captured[0]).toMatchObject({ invocationSource: 'headless', pairedCaller: true })
  })

  it('P1-2a：paired 盖章带 pairedPairId=ctx.caller.pairId；线上自带 pairedPairId 一律剥离', async () => {
    seedSession('stamp-pairid')
    const captured = captureSendOptions()
    await handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)!(
      { ...SEND_CTX_BASE, caller: { kind: 'paired', pairId: 'pair-1' } } as RequestContext,
      'stamp-pairid',
      'hello',
      undefined,
      undefined,
      // 客户端伪造 pairedPairId：与 pairedCaller 同一纪律，线上值一律丢弃，
      // 服务端从 ctx.caller.pairId 盖章（总闸逐次复核的事实来源）。
      { pairedPairId: 'forged-pair' } as SendMessageOptions,
    )
    expect(captured[0]).toMatchObject({ invocationSource: 'headless', pairedCaller: true, pairedPairId: 'pair-1' })
    // renderer 自带 pairedPairId 同样剥离（host-consumed，不钳制形态不变）。
    seedSession('stamp-pairid-renderer')
    await handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)!(
      { ...SEND_CTX_BASE, caller: { kind: 'renderer' } } as RequestContext,
      'stamp-pairid-renderer', 'hello', undefined, undefined,
      { invocationSource: 'desktop', pairedPairId: 'forged-pair' } as SendMessageOptions,
    )
    expect(captured[1]).toMatchObject({ invocationSource: 'desktop' })
    expect(captured[1]!.pairedPairId).toBeUndefined()
    // legacy-cli：不盖配对身份（无 pair 可言）。
    seedSession('stamp-pairid-legacy')
    await handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)!(
      { ...SEND_CTX_BASE, caller: { kind: 'legacy-cli' } } as RequestContext,
      'stamp-pairid-legacy', 'hello', undefined, undefined,
    )
    expect(captured[2]!.pairedPairId).toBeUndefined()
  })

  it('renderer/remote/caller 缺失：不钳制（自报 desktop 保持 desktop；WebUI 形态不变）', async () => {
    seedSession('stamp-renderer')
    const captured = captureSendOptions()
    await handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)!(
      { ...SEND_CTX_BASE, caller: { kind: 'renderer' } } as RequestContext,
      'stamp-renderer', 'hello', undefined, undefined,
      { invocationSource: 'desktop', pairedCaller: true as unknown as undefined } as SendMessageOptions,
    )
    // renderer：不钳制；客户端自带 pairedCaller 被剥离（host-consumed）。
    expect(captured[0]).toMatchObject({ invocationSource: 'desktop' })
    expect(captured[0]!.pairedCaller).toBeUndefined()

    seedSession('stamp-remote')
    await handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)!(
      { ...SEND_CTX_BASE, caller: { kind: 'remote' } } as RequestContext,
      'stamp-remote', 'hello', undefined, undefined,
      { invocationSource: 'desktop' },
    )
    expect(captured[1]).toMatchObject({ invocationSource: 'desktop' })

    seedSession('stamp-nocaller')
    await handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)!(
      { ...SEND_CTX_BASE } as RequestContext,
      'stamp-nocaller', 'hello', undefined, undefined,
      { invocationSource: 'desktop' },
    )
    expect(captured[2]).toMatchObject({ invocationSource: 'desktop' })
    // 无 options 的今日行为（polo send 不传 options）→ 缺省 internal 不被盖。
    seedSession('stamp-noopts')
    await handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)!(
      { ...SEND_CTX_BASE, caller: { kind: 'legacy-cli' } } as RequestContext,
      'stamp-noopts', 'hello',
    )
    expect(captured[3]).toMatchObject({ invocationSource: 'headless', pairedCaller: false })
  })

  // ---- r2.1 修正 1：计划命令动作级自查（AC-C1-11/12） ------------------------

  it('AC-C1-11：legacy-cli 经 sessions:command 触发 planResume → 拒 CHANNEL_NOT_ALLOWED，不产生回合', async () => {
    seedSession('cmd-legacy')
    let planResumeCalls = 0
    ;(sm as unknown as { planResume: unknown }).planResume = async () => { planResumeCalls++; return { ok: true } }
    const command = handlers.get(RPC_CHANNELS.sessions.COMMAND)!
    await expect(command(
      { ...SEND_CTX_BASE, caller: { kind: 'legacy-cli' } } as RequestContext,
      'cmd-legacy',
      { type: 'planResume' },
    )).rejects.toMatchObject({ code: 'EXT_ACCESS_CHANNEL_NOT_ALLOWED' })
    expect(planResumeCalls).toBe(0)
    // resolvePlanModeRequest 同样拒。
    await expect(command(
      { ...SEND_CTX_BASE, caller: { kind: 'legacy-cli' } } as RequestContext,
      'cmd-legacy',
      { type: 'resolvePlanModeRequest', requestId: 'pr-1', action: 'enter' },
    )).rejects.toMatchObject({ code: 'EXT_ACCESS_CHANNEL_NOT_ALLOWED' })
  })

  it('AC-C1-11：paired 同样拒（配对 CLI 不可触发计划续跑与计划模式裁决）', async () => {
    seedSession('cmd-paired')
    let calls = 0
    ;(sm as unknown as { planResume: unknown }).planResume = async () => { calls++; return { ok: true } }
    ;(sm as unknown as { resolvePlanModeRequest: unknown }).resolvePlanModeRequest = async () => { calls++ }
    const command = handlers.get(RPC_CHANNELS.sessions.COMMAND)!
    await expect(command(
      { ...SEND_CTX_BASE, caller: { kind: 'paired', pairId: 'pair-1' } } as RequestContext,
      'cmd-paired',
      { type: 'planResume' },
    )).rejects.toMatchObject({ code: 'EXT_ACCESS_CHANNEL_NOT_ALLOWED' })
    await expect(command(
      { ...SEND_CTX_BASE, caller: { kind: 'paired', pairId: 'pair-1' } } as RequestContext,
      'cmd-paired',
      { type: 'resolvePlanModeRequest', requestId: 'pr-1', action: 'execute' },
    )).rejects.toMatchObject({ code: 'EXT_ACCESS_CHANNEL_NOT_ALLOWED' })
    expect(calls).toBe(0)
  })

  it('AC-C1-12：renderer 触发 planResume/resolvePlanModeRequest 照旧放行（回归钉）', async () => {
    seedSession('cmd-renderer')
    const calls: string[] = []
    ;(sm as unknown as { planResume: unknown }).planResume = async () => { calls.push('planResume'); return { ok: true } }
    ;(sm as unknown as { resolvePlanModeRequest: unknown }).resolvePlanModeRequest = async () => { calls.push('resolvePlanModeRequest') }
    const command = handlers.get(RPC_CHANNELS.sessions.COMMAND)!
    await command(
      { ...SEND_CTX_BASE, caller: { kind: 'renderer' } } as RequestContext,
      'cmd-renderer',
      { type: 'planResume' },
    )
    await command(
      { ...SEND_CTX_BASE, caller: { kind: 'renderer' } } as RequestContext,
      'cmd-renderer',
      { type: 'resolvePlanModeRequest', requestId: 'pr-1', action: 'enter' },
    )
    // caller 缺失（老客户端/合成 ctx）→ 今日行为放行。
    await command(
      { ...SEND_CTX_BASE } as RequestContext,
      'cmd-renderer',
      { type: 'planResume' },
    )
    expect(calls).toEqual(['planResume', 'resolvePlanModeRequest', 'planResume'])
    // CLI 的其余命令不受收窄影响（边界 (c)：只收窄这两个动作）。
    ;(sm as unknown as { flagSession: unknown }).flagSession = async () => {}
    await command(
      { ...SEND_CTX_BASE, caller: { kind: 'legacy-cli' } } as RequestContext,
      'cmd-renderer',
      { type: 'flag' },
    )
  })
})
