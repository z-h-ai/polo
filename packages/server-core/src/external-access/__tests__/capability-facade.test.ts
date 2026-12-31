/**
 * POO-668 C1 — 能力工具 facade 分流单测（二轮审查 P1-2b，AC-C1-18）。
 *
 * - 桌面回合 → desktop-turn 确认（presentConfirm 注入的每会话 gate）。
 * - 配对 headless 回合 → app-level 卡（signal=回合中止信号；caller 携带
 *   pairId；presentConfirm 一次也不用——审查前这里恒抛 confirm_
 *   unavailable，AC-C1-18 的缺失半边）。
 * - 总开关关闭/配对身份缺失在 facade 路径同样被总闸拦下（P1-2c 收口）。
 */

import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCapabilityToolsFacade } from '../capability-facade'
import type { CapabilityTurnFacts } from '../capability-facade'
import { registerCapabilityExecutor, unregisterCapabilityExecutor, registeredCapabilityExecutorIds, configureCapabilityGate, resetCapabilityGate } from '../capability-registry'
import { PairStore, hashPairSecret } from '../pair-store'
import { AppLevelConfirmationService } from '../confirmation'

function facts(overrides: Partial<CapabilityTurnFacts> = {}): CapabilityTurnFacts {
  return {
    invocationSource: 'desktop',
    hidden: false,
    isMini: false,
    sessionProductSpaceId: 'space-1',
    activeProductSpaceId: 'space-1',
    pairedCaller: false,
    pairId: undefined,
    planMode: false,
    ...overrides,
  }
}

describe('capability tools facade — P1-2b 分流（AC-C1-18）', () => {
  let root: string
  let pairStore: PairStore

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'extaccess-facade-'))
    pairStore = new PairStore(join(root, 'external-access', 'pairs.json'), { now: () => new Date('2026-01-01T00:00:00Z') })
    configureCapabilityGate({
      pairStore,
      resolveScope: () => ({ accountId: 'acc-1', productSpaceId: 'space-1', workspaceId: 'ws-1' }),
      resolveChatProjectId: () => 'proj-1',
    })
  })

  afterEach(() => {
    for (const id of registeredCapabilityExecutorIds()) {
      unregisterCapabilityExecutor(id)
    }
    resetCapabilityGate()
    rmSync(root, { recursive: true, force: true })
  })

  function seedApprovedPair(): void {
    pairStore.requestPair({ pairId: 'pair-1', name: 'dev-cli', secretHash: hashPairSecret('s1'), workspaceId: 'ws-1' })
    pairStore.approvePair('pair-1', { accountId: 'acc-1', workspaceId: 'ws-1' })
  }

  it('桌面回合：高危确认走 presentConfirm（每会话 gate），不走应用级卡', async () => {
    let presentCalls = 0
    let appCards = 0
    configureCapabilityGate({
      confirmations: new AppLevelConfirmationService({ present: () => { appCards++ } }),
    })
    registerCapabilityExecutor('connector.feishu.connect', async () => ({ ok: true, data: null, message: 'ok' }))
    const facade = createCapabilityToolsFacade({
      sessionId: 'sess-1',
      resolveTurnFacts: () => facts(),
      resolveTurnAbortSignal: () => new AbortController().signal,
      presentConfirm: async () => { presentCalls++; return true },
    })
    const result = await facade.invoke({ capabilityId: 'connector.feishu.connect', args: {} })
    expect(result.ok).toBe(true)
    expect(presentCalls).toBe(1)
    expect(appCards).toBe(0)
  })

  it('配对 headless 回合：高危确认走应用级卡（pairId 上卡、回合中止信号传给执行器、presentConfirm 零调用）', async () => {
    seedApprovedPair()
    const presentations: Array<import('../confirmation').AppLevelConfirmPresentation> = []
    const confirmations = new AppLevelConfirmationService({ present: p => { presentations.push(p) } })
    configureCapabilityGate({ confirmations })
    const turnAbort = new AbortController()
    const seenSignals: Array<AbortSignal | undefined> = []
    registerCapabilityExecutor('connector.feishu.connect', async (_args, execCtx) => {
      seenSignals.push(execCtx.signal)
      return { ok: true, data: null, message: 'ok' }
    })
    let presentCalls = 0
    const facade = createCapabilityToolsFacade({
      sessionId: 'sess-1',
      resolveTurnFacts: () => facts({ invocationSource: 'headless', pairedCaller: true, pairId: 'pair-1' }),
      resolveTurnAbortSignal: () => turnAbort.signal,
      presentConfirm: async () => { presentCalls++; return true },
    })
    const pending = facade.invoke({ capabilityId: 'connector.feishu.connect', args: {} })
    await new Promise(r => setTimeout(r, 10))
    // 桌面回合确认一次也没用（审查前该路径恒抛 unavailable）。
    expect(presentCalls).toBe(0)
    expect(presentations).toHaveLength(1)
    expect(presentations[0]).toMatchObject({ source: 'cli-turn', pairId: 'pair-1', sessionId: 'sess-1' })
    expect(confirmations.resolveConfirm(presentations[0]!.requestId, true)).toBe(true)
    const result = await pending
    expect(result.ok).toBe(true)
    // 回合中止信号 = browserFastAbortController 的信号（这里由注入替身代表）。
    expect(seenSignals[0]).toBe(turnAbort.signal)
  })

  it('配对 headless 回合 + 总开关关闭：facade 路径同样被总闸拒 EXT_ACCESS_DISABLED（P1-2c）', async () => {
    seedApprovedPair()
    pairStore.setEnabled(false)
    registerCapabilityExecutor('project.list', async () => ({ ok: true, data: null, message: 'ok' }))
    const facade = createCapabilityToolsFacade({
      sessionId: 'sess-1',
      resolveTurnFacts: () => facts({ invocationSource: 'headless', pairedCaller: true, pairId: 'pair-1' }),
      resolveTurnAbortSignal: () => undefined,
      presentConfirm: async () => true,
    })
    const result = await facade.invoke({ capabilityId: 'project.list', args: {} })
    expect(result).toMatchObject({ ok: false, error: 'EXT_ACCESS_DISABLED' })
  })
})
