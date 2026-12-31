/**
 * POO-668 C1 — 应用级确认服务单测（AC-C1-18/19 的结算分账半）。
 *
 * 结算单源分账：approved / denied / timeout / unavailable 四路互斥；
 * 中止信号=denied（回合停止，不等 120s）；断连=unavailable；撤销=拒；
 * 超时=timeout（服务层独有计时器）；呈现失败=unavailable；首个回应生效。
 */

import { describe, expect, it } from 'bun:test'
import { AppLevelConfirmationService, ConfirmUnavailableError } from '../confirmation'
import type { AppLevelConfirmSettlement } from '../confirmation'
import type { AppLevelConfirmPresentation } from '../confirmation'

function makeService(overrides: Partial<{ present: (p: AppLevelConfirmPresentation) => void }> = {}) {
  const settlements: AppLevelConfirmSettlement[] = []
  const pushes: AppLevelConfirmPresentation[] = []
  const service = new AppLevelConfirmationService({
    present: presentation => {
      pushes.push(presentation)
      overrides.present?.(presentation)
    },
    onSettled: settlement => { settlements.push(settlement) },
    defaultTimeoutMs: 120_000,
  })
  return { service, settlements, pushes }
}

const baseInput = {
  capabilityId: 'connector.feishu.connect',
  titleKey: 'capability.connector.feishu.connect.title',
  summary: '发起飞书连接（授权窗扫码）',
  source: 'cli-direct' as const,
  pairId: 'pair-abc',
  workspaceId: 'ws-1',
  assertCurrent: () => {},
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) {
    await new Promise(r => setTimeout(r, 5))
  }
}

describe('AppLevelConfirmationService — AC-C1-18/19', () => {
  it('批准：present 同步可见（requestId/payload），resolveConfirm(true) → approved', async () => {
    const { service, settlements, pushes } = makeService()
    const { promise, requestId } = service.request(baseInput)
    expect(pushes).toHaveLength(1)
    expect(pushes[0]!.requestId).toBe(requestId)
    expect(pushes[0]!.expiresAt > pushes[0]!.createdAt).toBe(true)
    expect(service.resolveConfirm(requestId, true)).toBe(true)
    const settlement = await promise
    expect(settlement).toEqual({ requestId, outcome: 'approved', approved: true })
    expect(settlements).toHaveLength(1)
    // 首个回应生效：重复回应 accepted:false。
    expect(service.resolveConfirm(requestId, false)).toBe(false)
  })

  it('拒绝：resolveConfirm(false) → denied（AC-C1-18 审计 confirm_denied 分账）', async () => {
    const { service, settlements } = makeService()
    const { promise, requestId } = service.request(baseInput)
    expect(service.resolveConfirm(requestId, false)).toBe(true)
    const settlement = await promise
    expect(settlement.outcome).toBe('denied')
    expect(settlements[0]!.outcome).toBe('denied')
  })

  it('中止信号（回合停止）：立即 denied，不等 120s（AC-C1-18）', async () => {
    const { service, settlements } = makeService()
    const controller = new AbortController()
    const { promise } = service.request({ ...baseInput, signal: controller.signal })
    controller.abort()
    const started = Date.now()
    const settlement = await promise
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(settlement.outcome).toBe('denied')
    expect(settlements[0]!.outcome).toBe('denied')
  })

  it('请求方断连：cancelConfirmsForClient → unavailable（reject；AC-C1-19）', async () => {
    const { service, settlements } = makeService()
    const { promise, requestId } = service.request({ ...baseInput, callerClientId: 'client-1' })
    service.request({ ...baseInput, callerClientId: 'client-2', pairId: 'pair-other' })
    service.cancelConfirmsForClient('client-1')
    // unavailable 的结算协议是 reject（registry 捕获后映射 EXT_ACCESS_CONFIRM_UNAVAILABLE）。
    try {
      await promise
      throw new Error('should have rejected')
    } catch (error) {
      expect(error).toBeInstanceOf(ConfirmUnavailableError)
    }
    await waitFor(() => settlements.length >= 1)
    expect(settlements.map(s => s.outcome)).toEqual(['unavailable'])
    // client-2 的不受影响；已结算 id 不再接受回应。
    expect(service.resolveConfirm(requestId, true)).toBe(false)
  })

  it('撤销配对：cancelConfirmsForPair → denied（补丁 17 拒挂起确认）', async () => {
    const { service, settlements } = makeService()
    const { promise } = service.request(baseInput)
    service.cancelConfirmsForPair('pair-abc')
    const settlement = await promise
    expect(settlement.outcome).toBe('denied')
    expect(settlements[0]!.outcome).toBe('denied')
  })

  it('超时：独立计时器先于 gate → timeout（AC-C1-5 三路径之一）', async () => {
    const { service, settlements } = makeService()
    const { promise } = service.request({ ...baseInput, timeoutMs: 40 })
    const settlement = await promise
    expect(settlement.outcome).toBe('timeout')
    expect(settlements[0]!.outcome).toBe('timeout')
  })

  it('呈现失败（present 抛错）→ promise reject ConfirmUnavailableError', async () => {
    const { service, settlements } = makeService({
      present: () => { throw new Error('no window manager') },
    })
    const { promise } = service.request(baseInput)
    try {
      await promise
      throw new Error('should have rejected')
    } catch (error) {
      expect(error).toBeInstanceOf(ConfirmUnavailableError)
    }
    await waitFor(() => settlements.length > 0)
    expect(settlements[0]!.outcome).toBe('unavailable')
  })

  it('未知/已结算 id：resolveConfirm → accepted:false；cancelAll 全清（reject 协议）', async () => {
    const { service, settlements } = makeService()
    expect(service.resolveConfirm('nope', true)).toBe(false)
    const { promise, requestId } = service.request(baseInput)
    service.cancelAll()
    try {
      await promise
      throw new Error('should have rejected')
    } catch (error) {
      expect(error).toBeInstanceOf(ConfirmUnavailableError)
    }
    await waitFor(() => settlements.length > 0)
    expect(settlements[0]!.outcome).toBe('unavailable')
    expect(service.resolveConfirm(requestId, true)).toBe(false)
  })
})
