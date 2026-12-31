/**
 * POO-668 C1 — invokeCapability 总闸单测。
 *
 * 覆盖：清单与出口校验（UNKNOWN/UNAVAILABLE/未装配）、cli 配对在途复核
 * （disabled/revoked/pending/missing）、计划模式拒写与只读放行
 * （AC-C1-9/10）、desktop-turn 高危确认三路（approved/denied/unavailable）、
 * app-level 三路（approved/denied/timeout/unavailable——AC-C1-5）、
 * 可信 scope 缺失（SCOPE_REQUIRED）、执行器抛错兜底、审计 outcome 单行。
 */

import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { invokeCapability, registerCapabilityExecutor, unregisterCapabilityExecutor, registeredCapabilityExecutorIds, configureCapabilityGate, resetCapabilityGate, READ_ONLY_CAPABILITY_IDS } from '../capability-registry'
import type { CapabilityCaller, CapabilityConfirmContext, CapabilityInvokeInput } from '../types'
import { PairStore } from '../pair-store'
import { hashPairSecret } from '../pair-store'
import { AuditLog } from '../audit'
import { AppLevelConfirmationService } from '../confirmation'
import type { AuditLine } from '@polo-ai/shared/protocol'

function chatCaller(overrides: Partial<Extract<CapabilityCaller, { kind: 'chat' }>> = {}): CapabilityCaller {
  return { kind: 'chat', sessionId: 'sess-1', turnSource: 'desktop', pairedCaller: false, planMode: false, ...overrides }
}

function cliCaller(pairId = 'pair-1'): CapabilityCaller {
  return { kind: 'cli', pairId, clientId: 'client-1' }
}

const desktopConfirm = (fn: (req: { capabilityId: string; titleKey: string; summary: string }) => Promise<boolean>): CapabilityConfirmContext => ({
  kind: 'desktop-turn',
  sessionId: 'sess-1',
  request: fn,
})
const appConfirm = (signal?: AbortSignal): CapabilityConfirmContext => ({
  kind: 'app-level',
  signal,
  callerClientId: 'client-1',
})

describe('invokeCapability 总闸', () => {
  let root: string
  let pairStore: PairStore
  let audit: AuditLog
  const auditLines: AuditLine[] = []
  // 审计落盘替身：直接观测 append 返回行。
  let auditAppendSpy: AuditLog

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'extaccess-registry-'))
    pairStore = new PairStore(join(root, 'external-access', 'pairs.json'), { now: () => new Date('2026-01-01T00:00:00Z') })
    auditAppendSpy = new AuditLog(join(root, 'external-access', 'audit.jsonl'))
    const realAppend = auditAppendSpy.append.bind(auditAppendSpy)
    auditAppendSpy.append = (input: Parameters<AuditLog['append']>[0]) => {
      const line = realAppend(input)
      if (line) auditLines.push(line)
      return line
    }
    audit = auditAppendSpy
    auditLines.length = 0
    configureCapabilityGate({
      pairStore,
      audit,
      resolveScope: () => ({ accountId: 'acc-1', productSpaceId: 'space-1', workspaceId: 'ws-1' }),
      resolveChatProjectId: () => 'proj-1',
    })
  })

  afterEach(() => {
    // 注册表是模块级的：逐个卸载，测试间不互相污染。
    for (const id of registeredCapabilityExecutorIds()) {
      unregisterCapabilityExecutor(id)
    }
    resetCapabilityGate()
    rmSync(root, { recursive: true, force: true })
  })

  function registerEcho(id: string): void {
    registerCapabilityExecutor(id, async args => ({ ok: true, data: args, message: 'done' }))
  }

  function seedApprovedPair(pairId = 'pair-1'): void {
    pairStore.requestPair({ pairId, name: 'dev-cli', secretHash: hashPairSecret(`secret-${pairId}`), workspaceId: 'ws-1' })
    pairStore.approvePair(pairId, { accountId: 'acc-1', workspaceId: 'ws-1' })
  }

  const invoke = (input: Partial<CapabilityInvokeInput>): ReturnType<typeof invokeCapability> =>
    invokeCapability({
      id: 'project.list',
      args: {},
      caller: chatCaller(),
      confirm: desktopConfirm(async () => true),
      ...input,
    } as CapabilityInvokeInput)

  // ---- 清单与出口 -----------------------------------------------------------

  it('未登记 id → CAPABILITY_UNKNOWN + 审计 denied', async () => {
    const result = await invoke({ id: 'nope.nope' })
    expect(result).toMatchObject({ ok: false, error: 'EXT_ACCESS_CAPABILITY_UNKNOWN' })
    expect(auditLines[0]).toMatchObject({ outcome: 'denied', errorCode: 'EXT_ACCESS_CAPABILITY_UNKNOWN', source: 'chat' })
  })

  it('not_exposed / 执行器未装配 → CAPABILITY_UNAVAILABLE', async () => {
    const blocked = await invoke({ id: 'project.delete' })
    expect(blocked).toMatchObject({ ok: false, error: 'EXT_ACCESS_CAPABILITY_UNAVAILABLE' })
    const unregistered = await invoke({ id: 'project.list' })
    expect(unregistered).toMatchObject({ ok: false, error: 'EXT_ACCESS_CAPABILITY_UNAVAILABLE' })
  })

  // ---- cli 配对在途复核 -----------------------------------------------------

  it('cli：撤销后放行前/执行前复核 → PAIR_REVOKED（AC-C1-4 在途被拒）', async () => {
    seedApprovedPair()
    registerEcho('project.list')
    const okResult = await invoke({ caller: cliCaller(), confirm: appConfirm() })
    expect(okResult.ok).toBe(true)
    pairStore.revokePair('pair-1')
    const revoked = await invoke({ caller: cliCaller(), confirm: appConfirm() })
    expect(revoked).toMatchObject({ ok: false, error: 'EXT_ACCESS_PAIR_REVOKED' })
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'denied', errorCode: 'EXT_ACCESS_PAIR_REVOKED', pairId: 'pair-1' })
  })

  it('cli：pending / 不存在 → PAIR_REQUIRED；总开关关 → DISABLED', async () => {
    registerEcho('project.list')
    pairStore.requestPair({ pairId: 'pair-p', name: 'n', secretHash: hashPairSecret('s'), workspaceId: 'ws-1' })
    // registry 层把 pending 并入 PAIR_REQUIRED（PAIR_PENDING 由 invoke handler
    // 在放行前细分——补丁 36 的 pairStatus 才回 pending 态）。
    const pending = await invoke({ id: 'project.list', caller: cliCaller('pair-p'), confirm: appConfirm() })
    expect(pending).toMatchObject({ ok: false, error: 'EXT_ACCESS_PAIR_REQUIRED' })
    const missing = await invoke({ id: 'project.list', caller: cliCaller('pair-x'), confirm: appConfirm() })
    expect(missing).toMatchObject({ ok: false, error: 'EXT_ACCESS_PAIR_REQUIRED' })
    pairStore.setEnabled(false)
    seedApprovedPair()
    const disabled = await invoke({ id: 'project.list', caller: cliCaller(), confirm: appConfirm() })
    expect(disabled).toMatchObject({ ok: false, error: 'EXT_ACCESS_DISABLED' })
  })

  // ---- 计划模式（AC-C1-9/10）-----------------------------------------------

  it('计划模式：写工具被拒（无卡——不触确认回调）；只读工具可用（AC-C1-10）', async () => {
    let confirmCalls = 0
    registerEcho('project.create')
    const writeDenied = await invoke({
      id: 'project.create',
      caller: chatCaller({ planMode: true }),
      confirm: desktopConfirm(async () => { confirmCalls++; return true }),
    })
    expect(writeDenied).toMatchObject({ ok: false, error: 'plan_mode_read_only' })
    expect(writeDenied.message).toContain('只读')
    // 确认从未被触发（先拒写后确认）。
    expect(confirmCalls).toBe(0)
    registerEcho('project.list')
    const readOk = await invoke({ caller: chatCaller({ planMode: true }) })
    expect(readOk.ok).toBe(true)
    expect(READ_ONLY_CAPABILITY_IDS.has('project.list')).toBe(true)
  })

  it('AC-C1-9 附加：计划模式下两个高危连接器工具被拒且不弹卡（mode-manager :2287 放行集的纵深兜底）', async () => {
    // 纵深核查（reviewer 点名）：mode-manager.ts:2287 的计划覆盖层允许集按
    // 各工具自身 safeMode 分类，connector.feishu.connect/disconnect 是
    // safeMode:'allow'（确认归专属高危卡，不吃计划层的通用 block）——
    // 因此这两个工具会穿过计划层到派发处。第二道门就是这里的计划模式
    // 拒写：两工具都不在 READ_ONLY 表 → 确认回调（弹卡）从未触发即拒。
    let confirmCalls = 0
    registerEcho('connector.feishu.connect')
    registerEcho('connector.feishu.disconnect')
    for (const id of ['connector.feishu.connect', 'connector.feishu.disconnect']) {
      const refused = await invoke({
        id,
        caller: chatCaller({ planMode: true }),
        confirm: desktopConfirm(async () => { confirmCalls++; return true }),
      })
      expect(refused).toMatchObject({ ok: false, error: 'plan_mode_read_only' })
      expect(auditLines.at(-1)).toMatchObject({ outcome: 'denied', errorCode: 'plan_mode_read_only', capability: id })
    }
    // 「不弹卡」：确认回调零次（拒写先于高危确认）。
    expect(confirmCalls).toBe(0)
    // 对照：同一调用方退出计划模式后照常走确认卡。
    const allowed = await invoke({
      id: 'connector.feishu.connect',
      caller: chatCaller({ planMode: false }),
      confirm: desktopConfirm(async () => { confirmCalls++; return true }),
    })
    expect(allowed.ok).toBe(true)
    expect(confirmCalls).toBe(1)
  })

  it('非计划模式 high 工具照常走确认（AC-C1-9 allow-all 弹卡）', async () => {
    registerEcho('connector.feishu.connect')
    let confirmCalls = 0
    const result = await invoke({
      id: 'connector.feishu.connect',
      confirm: desktopConfirm(async () => { confirmCalls++; return true }),
    })
    expect(result.ok).toBe(true)
    expect(confirmCalls).toBe(1)
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'confirm_approved', capability: 'connector.feishu.connect', source: 'chat' })
  })

  // ---- desktop-turn 确认（AC-C1-9）----------------------------------------

  it('desktop-turn：拒绝与不可用两路（denied / confirm_unavailable）', async () => {
    registerEcho('connector.feishu.connect')
    const denied = await invoke({
      id: 'connector.feishu.connect',
      confirm: desktopConfirm(async () => false),
    })
    expect(denied).toMatchObject({ ok: false, error: 'EXT_ACCESS_CONFIRM_DENIED' })
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'confirm_denied' })
    const unavailable = await invoke({
      id: 'connector.feishu.connect',
      confirm: desktopConfirm(async () => { throw new Error('no interactive turn') }),
    })
    expect(unavailable).toMatchObject({ ok: false, error: 'EXT_ACCESS_CONFIRM_UNAVAILABLE' })
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'confirm_unavailable' })
  })

  it('desktop-turn：request 载荷带能力 id/标题键/摘要（卡面素材）', async () => {
    registerEcho('connector.feishu.connect')
    let captured: import('../types').CapabilityConfirmRequestCore | null = null
    await invoke({
      id: 'connector.feishu.connect',
      confirm: desktopConfirm(async req => {
        captured = req
        return true
      }),
    })
    expect(captured!.capabilityId).toBe('connector.feishu.connect')
    expect(captured!.titleKey).toBe('capability.connector.feishu.connect.title')
    // 复审 P2-7：结构化摘要键+参数随卡透传；summary 为服务端回退文案。
    expect(captured!.summaryKey).toBe('capability.connector.feishu.connect.summary.default')
    expect(captured!.summary!.length).toBeGreaterThan(0)
    expect(captured!.summary!.length).toBeLessThanOrEqual(200)
  })

  // ---- app-level 确认（AC-C1-5 三路径）------------------------------------

  it('app-level 完整批准流：present → resolveConfirm(true) → 执行 → confirm_approved', async () => {
    seedApprovedPair()
    const pendingIds: string[] = []
    const confirmations = new AppLevelConfirmationService({
      present: presentation => { pendingIds.push(presentation.requestId) },
    })
    configureCapabilityGate({ confirmations })
    registerEcho('connector.feishu.connect')
    const pending = invoke({ id: 'connector.feishu.connect', caller: cliCaller(), confirm: appConfirm() })
    await new Promise(r => setTimeout(r, 10))
    expect(pendingIds).toHaveLength(1)
    expect(confirmations.resolveConfirm(pendingIds[0]!, true)).toBe(true)
    const result = await pending
    expect(result.ok).toBe(true)
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'confirm_approved', source: 'cli-direct', pairId: 'pair-1' })
  })

  it('app-level 拒绝流：present → resolveConfirm(false) → confirm_denied', async () => {
    seedApprovedPair()
    const pendingIds: string[] = []
    const confirmations = new AppLevelConfirmationService({
      present: presentation => { pendingIds.push(presentation.requestId) },
    })
    configureCapabilityGate({ confirmations })
    registerEcho('connector.feishu.connect')
    const pending = invoke({ id: 'connector.feishu.connect', caller: cliCaller(), confirm: appConfirm() })
    await new Promise(r => setTimeout(r, 10))
    confirmations.resolveConfirm(pendingIds[0]!, false)
    const result = await pending
    expect(result).toMatchObject({ ok: false, error: 'EXT_ACCESS_CONFIRM_DENIED' })
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'confirm_denied' })
  })

  it('app-level 断连：cancelConfirmsForClient → confirm_unavailable 不执行（AC-C1-19）', async () => {
    seedApprovedPair()
    const confirmations = new AppLevelConfirmationService({ present: () => {} })
    configureCapabilityGate({ confirmations })
    registerEcho('connector.feishu.connect')
    const pending = invoke({ id: 'connector.feishu.connect', caller: cliCaller(), confirm: appConfirm() })
    await new Promise(r => setTimeout(r, 10))
    confirmations.cancelConfirmsForClient('client-1')
    const result = await pending
    expect(result).toMatchObject({ ok: false, error: 'EXT_ACCESS_CONFIRM_UNAVAILABLE' })
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'confirm_unavailable' })
  })

  it('app-level 超时：confirm_timeout 审计 + 结果码（AC-C1-5 三路径闭合）', async () => {
    seedApprovedPair()
    // 呈现器不回应——服务层独有计时器按短时限结算 timeout。
    const confirmations = new AppLevelConfirmationService({ present: () => {}, defaultTimeoutMs: 60 })
    configureCapabilityGate({ confirmations })
    registerEcho('connector.feishu.connect')
    const result = await invoke({ id: 'connector.feishu.connect', caller: cliCaller(), confirm: appConfirm() })
    expect(result).toMatchObject({ ok: false, error: 'EXT_ACCESS_CONFIRM_TIMEOUT' })
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'confirm_timeout', errorCode: 'EXT_ACCESS_CONFIRM_TIMEOUT' })
  })

  it('app-level 呈现器缺失（未装配 confirmations）→ confirm_unavailable', async () => {
    seedApprovedPair()
    configureCapabilityGate({ confirmations: undefined })
    registerEcho('connector.feishu.connect')
    const result = await invoke({ id: 'connector.feishu.connect', caller: cliCaller(), confirm: appConfirm() })
    expect(result).toMatchObject({ ok: false, error: 'EXT_ACCESS_CONFIRM_UNAVAILABLE' })
  })

  // ---- scope 与执行 ---------------------------------------------------------

  it('可信 scope 缺失 → SCOPE_REQUIRED（denied 审计）', async () => {
    registerEcho('project.list')
    configureCapabilityGate({ resolveScope: () => null })
    const result = await invoke({})
    expect(result).toMatchObject({ ok: false, error: 'EXT_ACCESS_SCOPE_REQUIRED' })
  })

  it('审查 P3-1：workspaceId 声明与执行 scope 一致 → 放行（host-consumed，不混入执行器 args）', async () => {
    let seenArgs: unknown
    registerCapabilityExecutor('project.list', async args => {
      seenArgs = args
      return { ok: true, data: null, message: 'ok' }
    })
    seedApprovedPair()
    const result = await invoke({ caller: cliCaller(), confirm: appConfirm(), workspaceId: 'ws-1' })
    expect(result.ok).toBe(true)
    // 入参原样透传：workspaceId 是 host 消费的对账字段，不进能力入参。
    expect(seenArgs).toEqual({})
  })

  it('审查 P3-1：workspaceId 声明与执行 scope 不一致 → WORKSPACE_REQUIRED（denied 审计，执行器零调用）', async () => {
    let executorCalls = 0
    registerCapabilityExecutor('project.list', async () => {
      executorCalls += 1
      return { ok: true, data: null, message: 'ok' }
    })
    seedApprovedPair()
    const result = await invoke({ caller: cliCaller(), confirm: appConfirm(), workspaceId: 'ws-other' })
    expect(result).toMatchObject({ ok: false, error: 'EXT_ACCESS_WORKSPACE_REQUIRED' })
    expect(executorCalls).toBe(0)
    expect(auditLines.at(-1)).toMatchObject({
      outcome: 'denied',
      errorCode: 'EXT_ACCESS_WORKSPACE_REQUIRED',
      source: 'cli-direct',
      pairId: 'pair-1',
    })
  })

  it('执行器拿到可信 scope 与会话项目绑定；抛错兜成 ok:false（failed 审计）', async () => {
    registerCapabilityExecutor('project.list', async (_args, execCtx) => {
      expect(execCtx.scope).toEqual({ accountId: 'acc-1', productSpaceId: 'space-1', workspaceId: 'ws-1' })
      expect(execCtx.projectId).toBe('proj-1')
      return { ok: true, data: null, message: 'ok' }
    })
    const okResult = await invoke({})
    expect(okResult.ok).toBe(true)
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'allowed', source: 'chat' })

    registerCapabilityExecutor('project.archive', async () => { throw new Error('boom') })
    const failed = await invoke({ id: 'project.archive' })
    expect(failed).toMatchObject({ ok: false, error: 'EXT_ACCESS_CAPABILITY_UNAVAILABLE' })
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'failed' })
  })

  it('standard 业务失败 → ok:false 透传 + failed 审计（AC-C1-5 审计含失败）', async () => {
    registerCapabilityExecutor('project.list', async () => ({ ok: false, error: 'pm_forbidden', message: '非管理员' }))
    const result = await invoke({})
    expect(result).toMatchObject({ ok: false, error: 'pm_forbidden', message: '非管理员' })
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'failed', errorCode: 'pm_forbidden', capability: 'project.list' })
  })

  it('execCtx.source 三态（补丁 32/POO-671 C4）：cli 直调 cli-direct、chat 桌面回合 chat、chat+app-level cli-turn', async () => {
    const seen: Array<string | undefined> = []
    registerCapabilityExecutor('project.list', async (_args, execCtx) => {
      seen.push(execCtx.source)
      return { ok: true, data: null, message: 'ok' }
    })
    seedApprovedPair()
    // cli 直调 → cli-direct。
    await invoke({ caller: cliCaller(), confirm: appConfirm() })
    // chat + desktop-turn → chat。
    await invoke({ caller: chatCaller() })
    // chat + app-level（配对 headless 回合的确认形态）→ cli-turn。
    // （project.list 是 standard：无确认步，执行器直接跑；high 风险走
    // app-level 时 chat caller 无 pairId 会 fail-closed——归 facade 待决。）
    await invoke({ caller: chatCaller(), confirm: appConfirm() })
    expect(seen).toEqual(['cli-direct', 'chat', 'cli-turn'])
    // 审计行与 execCtx.source 同源：三行各带自己的 source。
    expect(auditLines.filter(l => l.capability === 'project.list').map(l => l.source)).toEqual([
      'cli-direct', 'chat', 'cli-turn',
    ])
  })

  it('重复注册抛错；清单外 id 拒注册（装配期暴露拼错）', () => {
    registerEcho('project.list')
    expect(() => registerEcho('project.list')).toThrow(/already registered/)
    expect(() => registerCapabilityExecutor('nope.nope', async () => ({ ok: true, data: null, message: '' }))).toThrow(/not in manifest/)
    unregisterCapabilityExecutor('project.list')
    expect(invokeCapability({ id: 'project.list', args: {}, caller: chatCaller(), confirm: desktopConfirm(async () => true) })).toBeInstanceOf(Promise)
  })
})
