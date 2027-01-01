/**
 * POO-668 C1 — extAccess handler 自查单测（补丁 21 / AC-C1-15 / AC-C1-20）。
 *
 * - caller 缺失 → invoke PAIR_REQUIRED、管理通道 RENDERER_REQUIRED、
 *   预授权通道 CHANNEL_NOT_ALLOWED；
 * - remote → CHANNEL_NOT_ALLOWED；
 * - 渲染方专属通道窗口解析加硬：不存在 webContentsId → RENDERER_REQUIRED，
 *   真实窗口 → ok（AC-C1-20）；
 * - revokePair：renderer 任意、paired 仅自身、legacy-cli 拒（补丁 17）；
 * - invoke：legacy-cli PAIR_REQUIRED、renderer/browser CHANNEL_NOT_ALLOWED。
 *
 * 注册纪律（独立 server 不注册 = CHANNEL_NOT_FOUND）在装配层成立——本文件
 * 只测「已注册时」的纵深防御自查。
 */

import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer, RequestContext } from '../../transport/types'
import { registerExtAccessHandlers, EXT_ACCESS_RENDERER_CHANNELS } from '../handlers'
import type { ExtAccessHandlersDeps } from '../handlers'
import { PairStore } from '../pair-store'
import { hashPairSecret } from '../pair-store'
import { AuditLog } from '../audit'
import { AppLevelConfirmationService } from '../confirmation'

type Handler = (ctx: RequestContext, ...args: unknown[]) => Promise<unknown> | unknown

function makeCtx(overrides: Partial<RequestContext>): RequestContext {
  return {
    clientId: 'client-1',
    workspaceId: null,
    webContentsId: null,
    localSocket: true,
    ...overrides,
  }
}

function codeOf(error: unknown): string {
  return (error as { code?: string })?.code ?? ''
}

describe('extAccess handlers — 补丁 21 自查 / AC-C1-15 / AC-C1-20', () => {
  let root: string
  let pairStore: PairStore
  let handlers: Map<string, Handler>
  let pushes: Array<{ channel: string; target: unknown; args: unknown[] }>
  let deps: ExtAccessHandlersDeps

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'extaccess-handlers-'))
    pairStore = new PairStore(join(root, 'external-access', 'pairs.json'), { now: () => new Date('2026-01-01T00:00:00Z') })
    handlers = new Map()
    pushes = []
    const server = {
      handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) },
      push: (channel: string, target: unknown, ...args: unknown[]) => { pushes.push({ channel, target, args }) },
    } as unknown as RpcServer
    deps = {
      pairStore,
      auditLog: new AuditLog(join(root, 'external-access', 'audit.jsonl')),
      confirmations: new AppLevelConfirmationService({ present: () => {} }),
      resolveScope: () => ({ accountId: 'acc-1', productSpaceId: 'space-1', workspaceId: 'ws-1' }),
      resolveApprover: ctx => ctx.webContentsId != null ? { accountId: 'acc-1', workspaceId: 'ws-window' } : null,
      resolveWindowWorkspace: webContentsId => webContentsId === 42 ? 'ws-window' : null,
      closePairConnections: () => {},
      presentPairRequested: () => {},
    }
    registerExtAccessHandlers(server, deps)
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const CH = RPC_CHANNELS.extAccess

  // ---- AC-C1-15：caller 缺失与 remote ---------------------------------------

  it('caller 缺失：invoke → PAIR_REQUIRED；管理通道 → RENDERER_REQUIRED；预授权 → CHANNEL_NOT_ALLOWED', async () => {
    const ctx = makeCtx({})
    await expect(handlers.get(CH.INVOKE)!(ctx, { capabilityId: 'project.list', args: {} })).rejects.toMatchObject({ code: 'EXT_ACCESS_PAIR_REQUIRED' })
    await expect(handlers.get(CH.LIST_PAIRS)!(ctx)).rejects.toMatchObject({ code: 'EXT_ACCESS_RENDERER_REQUIRED' })
    await expect(handlers.get(CH.CAPABILITIES)!(ctx)).rejects.toMatchObject({ code: 'EXT_ACCESS_CHANNEL_NOT_ALLOWED' })
  })

  it('remote → CHANNEL_NOT_ALLOWED（含 invoke 与管理通道）', async () => {
    const ctx = makeCtx({ caller: { kind: 'remote' }, localSocket: false })
    await expect(handlers.get(CH.INVOKE)!(ctx, { capabilityId: 'project.list', args: {} })).rejects.toMatchObject({ code: 'EXT_ACCESS_CHANNEL_NOT_ALLOWED' })
    await expect(handlers.get(CH.LIST_PAIRS)!(ctx)).rejects.toMatchObject({ code: 'EXT_ACCESS_CHANNEL_NOT_ALLOWED' })
    await expect(handlers.get(CH.PAIR_REQUEST)!(ctx, {})).rejects.toMatchObject({ code: 'EXT_ACCESS_CHANNEL_NOT_ALLOWED' })
  })

  // ---- AC-C1-20：窗口解析加硬 ------------------------------------------------

  it('渲染方专属通道：不存在 webContentsId → RENDERER_REQUIRED；真实窗口 → ok（AC-C1-20）', async () => {
    const ghost = makeCtx({ caller: { kind: 'renderer' }, webContentsId: 999 })
    await expect(handlers.get(CH.LIST_PAIRS)!(ghost)).rejects.toMatchObject({ code: 'EXT_ACCESS_RENDERER_REQUIRED' })
    const real = makeCtx({ caller: { kind: 'renderer' }, webContentsId: 42 })
    const result = await handlers.get(CH.LIST_PAIRS)!(real)
    expect(result).toMatchObject({ enabled: true, pairs: [] })
    // webContentsId 缺失的渲染方同样拒（窗口事实是加硬的一半）。
    const noWindow = makeCtx({ caller: { kind: 'renderer' } })
    await expect(handlers.get(CH.LIST_PAIRS)!(noWindow)).rejects.toMatchObject({ code: 'EXT_ACCESS_RENDERER_REQUIRED' })
  })

  // ---- invoke 类别门（策略表的 handler 侧镜像） -------------------------------

  it('invoke：legacy-cli → PAIR_REQUIRED；renderer/browser → CHANNEL_NOT_ALLOWED；未配对 pending → PAIR_PENDING', async () => {
    const legacy = makeCtx({ caller: { kind: 'legacy-cli' } })
    await expect(handlers.get(CH.INVOKE)!(legacy, { capabilityId: 'project.list', args: {} })).rejects.toMatchObject({ code: 'EXT_ACCESS_PAIR_REQUIRED' })
    const renderer = makeCtx({ caller: { kind: 'renderer' }, webContentsId: 42 })
    await expect(handlers.get(CH.INVOKE)!(renderer, { capabilityId: 'project.list', args: {} })).rejects.toMatchObject({ code: 'EXT_ACCESS_CHANNEL_NOT_ALLOWED' })
    const browser = makeCtx({ caller: { kind: 'browser' } })
    await expect(handlers.get(CH.INVOKE)!(browser, { capabilityId: 'project.list', args: {} })).rejects.toMatchObject({ code: 'EXT_ACCESS_CHANNEL_NOT_ALLOWED' })
    // pending 配对（invoke 在配对批准前）→ PAIR_PENDING。
    pairStore.requestPair({ pairId: 'pair-p', name: 'n', secretHash: hashPairSecret('s'), workspaceId: 'ws-1' })
    const pendingCtx = makeCtx({ caller: { kind: 'paired', pairId: 'pair-p' } })
    await expect(handlers.get(CH.INVOKE)!(pendingCtx, { capabilityId: 'project.list', args: {} })).rejects.toMatchObject({ code: 'EXT_ACCESS_PAIR_PENDING' })
  })

  // ---- revokePair（补丁 17：renderer 任意 / paired 仅自身） ------------------

  it('revokePair：renderer 任意撤；paired 撤他人 → RENDERER_REQUIRED；撤自己 → ok+关连接+changed 推送', async () => {
    pairStore.requestPair({ pairId: 'pair-a', name: 'a', secretHash: hashPairSecret('sa'), workspaceId: 'ws-1' })
    pairStore.approvePair('pair-a', { accountId: 'acc-1', workspaceId: 'ws-1' })
    pairStore.requestPair({ pairId: 'pair-b', name: 'b', secretHash: hashPairSecret('sb'), workspaceId: 'ws-1' })
    pairStore.approvePair('pair-b', { accountId: 'acc-1', workspaceId: 'ws-1' })
    const closedPairs: string[] = []
    deps.closePairConnections = pairId => { closedPairs.push(pairId) }
    const renderer = makeCtx({ caller: { kind: 'renderer' }, webContentsId: 42 })
    expect(await handlers.get(CH.REVOKE_PAIR)!(renderer, 'pair-a')).toMatchObject({ ok: true })
    expect(closedPairs).toEqual(['pair-a'])
    expect(pairStore.pairStatus('pair-a')).toEqual({ status: 'revoked' })
    // changed 推送（撤销后）。
    expect(pushes.some(p => p.channel === CH.CHANGED)).toBe(true)
    // 配对方只能撤自己。
    const pairedOther = makeCtx({ caller: { kind: 'paired', pairId: 'pair-b' } })
    await expect(handlers.get(CH.REVOKE_PAIR)!(pairedOther, 'pair-a')).rejects.toMatchObject({ code: 'EXT_ACCESS_RENDERER_REQUIRED' })
    const pairedSelf = makeCtx({ caller: { kind: 'paired', pairId: 'pair-b' } })
    expect(await handlers.get(CH.REVOKE_PAIR)!(pairedSelf, 'pair-b')).toMatchObject({ ok: true })
    // legacy-cli 不可撤。
    const legacy = makeCtx({ caller: { kind: 'legacy-cli' } })
    await expect(handlers.get(CH.REVOKE_PAIR)!(legacy, 'pair-b')).rejects.toMatchObject({ code: 'EXT_ACCESS_RENDERER_REQUIRED' })
  })

  // ---- pairRespond / setEnabled / confirmRespond / auditTail ----------------

  it('pairRespond：渲染方批准 → pairResolved+changed 推送；批准人身份缺失 → SCOPE_REQUIRED', async () => {
    pairStore.requestPair({ pairId: 'pair-r', name: 'n', secretHash: hashPairSecret('s'), workspaceId: 'ws-1' })
    const renderer = makeCtx({ caller: { kind: 'renderer' }, webContentsId: 42 })
    expect(await handlers.get(CH.PAIR_RESPOND)!(renderer, 'pair-r', true)).toMatchObject({ ok: true })
    expect(pairStore.pairStatus('pair-r')).toMatchObject({ status: 'approved', workspaceId: 'ws-window' })
    expect(pushes.some(p => p.channel === CH.PAIR_RESOLVED)).toBe(true)
    expect(pushes.filter(p => p.channel === CH.CHANGED).length).toBeGreaterThan(0)
    const noApprover = makeCtx({ caller: { kind: 'renderer' }, webContentsId: null })
    pairStore.requestPair({ pairId: 'pair-s', name: 'n', secretHash: hashPairSecret('s2'), workspaceId: 'ws-1' })
    await expect(handlers.get(CH.PAIR_RESPOND)!(noApprover, 'pair-s', true)).rejects.toMatchObject({ code: 'EXT_ACCESS_RENDERER_REQUIRED' })
  })

  it('setEnabled / confirmRespond / auditTail：渲染方专属（配对方 RENDERER_REQUIRED）', async () => {
    const renderer = makeCtx({ caller: { kind: 'renderer' }, webContentsId: 42 })
    expect(await handlers.get(CH.SET_ENABLED)!(renderer, false)).toMatchObject({ ok: true, enabled: false })
    expect(await handlers.get(CH.SET_ENABLED)!(renderer, true)).toMatchObject({ ok: true, enabled: true })
    expect(await handlers.get(CH.CONFIRM_RESPOND)!(renderer, 'no-such-id', true)).toMatchObject({ ok: true, accepted: false })
    // 二轮 P1-2e：关总开关落一行 pair.disabled 审计（上面的 false 切换）。
    const tail = await handlers.get(CH.AUDIT_TAIL)!(renderer, 5) as { lines: Array<{ capability: string }> }
    expect(tail.lines.map(l => l.capability)).toEqual(['pair.disabled'])
    const paired = makeCtx({ caller: { kind: 'paired', pairId: 'pair-x' } })
    await expect(handlers.get(CH.SET_ENABLED)!(paired, true)).rejects.toMatchObject({ code: 'EXT_ACCESS_RENDERER_REQUIRED' })
    await expect(handlers.get(CH.CONFIRM_RESPOND)!(paired, 'x', true)).rejects.toMatchObject({ code: 'EXT_ACCESS_RENDERER_REQUIRED' })
    await expect(handlers.get(CH.AUDIT_TAIL)!(paired)).rejects.toMatchObject({ code: 'EXT_ACCESS_RENDERER_REQUIRED' })
  })

  it('setEnabled(false)：关全部 approved 配对连接 + cancelAll 挂起确认 + pair.disabled 审计（P1-2e：关=暂停全部配对）', async () => {
    pairStore.requestPair({ pairId: 'pair-on', name: 'on', secretHash: hashPairSecret('son'), workspaceId: 'ws-1' })
    pairStore.approvePair('pair-on', { accountId: 'acc-1', workspaceId: 'ws-1' })
    pairStore.requestPair({ pairId: 'pair-pend', name: 'pend', secretHash: hashPairSecret('sp'), workspaceId: 'ws-1' })
    const closedPairs: string[] = []
    deps.closePairConnections = pairId => { closedPairs.push(pairId) }
    // 两个挂起确认（present 直推、无人回应），observe cancelAll 的结算。
    const first = deps.confirmations.request({
      capabilityId: 'connector.feishu.connect', titleKey: 't', summary: 's',
      source: 'cli-direct', pairId: 'pair-on', workspaceId: 'ws-1',
      assertCurrent: () => {},
    })
    const second = deps.confirmations.request({
      capabilityId: 'connector.feishu.connect', titleKey: 't', summary: 's',
      source: 'cli-direct', pairId: 'pair-pend', workspaceId: 'ws-1',
      assertCurrent: () => {},
    })
    const rejectionOf = (promise: Promise<unknown>): Promise<string> =>
      promise.then(
        () => 'resolved',
        error => (error as Error).name,
      )
    const firstRace = rejectionOf(first.promise)
    const secondRace = rejectionOf(second.promise)
    const renderer = makeCtx({ caller: { kind: 'renderer' }, webContentsId: 42 })
    expect(await handlers.get(CH.SET_ENABLED)!(renderer, false)).toMatchObject({ ok: true, enabled: false })
    // 只关 approved 配对的连接；changed 推送照常。
    expect(closedPairs).toEqual(['pair-on'])
    expect(pushes.some(p => p.channel === CH.CHANGED)).toBe(true)
    // 挂起确认全部按 unavailable 结算（cancelAll → ConfirmUnavailableError）。
    expect(await firstRace).toBe('ConfirmUnavailableError')
    expect(await secondRace).toBe('ConfirmUnavailableError')
    // 审计：恰一行 pair.disabled。
    expect(deps.auditLog.tail(10).filter(l => l.capability === 'pair.disabled')).toHaveLength(1)
    // 重复关闭（已是关态）不再重复审计/关连接。
    closedPairs.length = 0
    await handlers.get(CH.SET_ENABLED)!(renderer, false)
    expect(closedPairs).toEqual([])
    expect(deps.auditLog.tail(10).filter(l => l.capability === 'pair.disabled')).toHaveLength(1)
  })

  it('auditTail 响应回填 filePath=审计文件真实绝对路径（复审 P2-4；渲染端不猜路径）', async () => {
    const renderer = makeCtx({ caller: { kind: 'renderer' }, webContentsId: 42 })
    const result = await handlers.get(CH.AUDIT_TAIL)!(renderer, 5) as { lines: unknown[]; filePath?: string }
    // filePath 是服务端解析的绝对路径（CONFIG_DIR 派生；测试根是 tmpdir 绝对路径）。
    expect(result.filePath).toBe(deps.auditLog.filePath)
    expect(result.filePath!.startsWith(tmpdir())).toBe(true)
    // 落一行审计后再 tail：行与路径同源。
    deps.auditLog.append({ source: 'cli-direct', capability: 'project.list', args: {}, outcome: 'allowed', durationMs: 1 })
    const after = await handlers.get(CH.AUDIT_TAIL)!(renderer) as { lines: unknown[]; filePath?: string }
    expect(after.lines).toHaveLength(1)
    expect(after.filePath).toBe(result.filePath)
  })

  it('pairRequest：成功推 presentPairRequested+changed；RATE_LIMITED 与 DISABLED 错误码（AC-C1-21 handler 侧）', async () => {
    const presented: Array<Record<string, unknown>> = []
    deps.presentPairRequested = event => { presented.push(event as unknown as Record<string, unknown>) }
    const legacy = makeCtx({ caller: { kind: 'legacy-cli' } })
    for (let i = 1; i <= 3; i++) {
      const result = await handlers.get(CH.PAIR_REQUEST)!(legacy, {
        pairId: `pair-req-${i}`,
        name: `cli-${i}`,
        pid: 100 + i,
        cliVersion: '1.0.0',
        secretHash: hashPairSecret(`secret-${i}`),
        workspaceId: 'ws-1',
      })
      expect(result).toMatchObject({ ok: true, status: 'pending' })
    }
    expect(presented).toHaveLength(3)
    await expect(handlers.get(CH.PAIR_REQUEST)!(legacy, {
      pairId: 'pair-req-4',
      name: 'cli-4',
      pid: 104,
      cliVersion: '1.0.0',
      secretHash: hashPairSecret('secret-4'),
      workspaceId: 'ws-1',
    })).rejects.toMatchObject({ code: 'EXT_ACCESS_RATE_LIMITED' })
    // 总开关关闭 → DISABLED。
    pairStore.setEnabled(false)
    await expect(handlers.get(CH.PAIR_REQUEST)!(legacy, {
      pairId: 'pair-req-5',
      name: 'cli-5',
      pid: 105,
      cliVersion: '1.0.0',
      secretHash: hashPairSecret('secret-5'),
      workspaceId: 'ws-1',
    })).rejects.toMatchObject({ code: 'EXT_ACCESS_DISABLED' })
  })

  it('capabilities 返回 manifest 全量（chat=有会话工具；supportsWait=有探针）', async () => {
    const legacy = makeCtx({ caller: { kind: 'legacy-cli' } })
    const { capabilities } = await handlers.get(CH.CAPABILITIES)!(legacy) as { capabilities: Array<{ id: string; chat: boolean; cli: boolean; supportsWait: boolean; status: string }> }
    const connect = capabilities.find(c => c.id === 'connector.feishu.connect')!
    expect(connect).toMatchObject({ risk: 'high', chat: true, cli: true, supportsWait: true, status: 'exposed' })
    const libSearch = capabilities.find(c => c.id === 'library.search')!
    expect(libSearch).toMatchObject({ chat: false, cli: true, supportsWait: false })
    const placeholder = capabilities.find(c => c.id === 'project.delete')!
    expect(placeholder.status).toBe('not_exposed')
  })

  it('渲染方专属通道集合与通道契约一致（listPairs/setEnabled/confirmRespond/auditTail/pairRespond/revokePair）', () => {
    expect([...EXT_ACCESS_RENDERER_CHANNELS].sort()).toEqual([
      CH.AUDIT_TAIL, CH.CONFIRM_RESPOND, CH.LIST_PAIRS, CH.PAIR_RESPOND, CH.REVOKE_PAIR, CH.SET_ENABLED,
    ].sort())
  })
})
