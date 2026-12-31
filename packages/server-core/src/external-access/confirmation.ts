/**
 * 能力直通（POO-668 C1）— 应用级高危确认服务（骨架提交）。
 *
 * 补丁 18 表的三种确认上下文里，「CLI 直调」与「配对 headless 回合」没有
 * 桌面回合可复用：每次确认新建一个 HostActionConfirmationGate，按
 * requestId 索引（不是模块级单例 gate——单例绑不了逐回合中止信号，
 * 补丁 38 ⑮）。呈现由宿主注入（Electron：零可见窗口先拉主窗口再推
 * confirmRequested）；回应只有渲染方（extAccess:confirmRespond）。
 *
 * - assertCurrent = 配对活跃且 scope 与请求时一致（宿主注入谓词；批准时
 *   复核，撤销/切号即拒）。
 * - 中止信号 = 该回合的 browserFastAbortController（headless 回合）或请求
 *   ctx.signal（CLI 直调）；宿主还经 cancelConfirmsForClient 在请求方断连
 *   时立即结算 confirm_unavailable。
 * - 超时 120s 记拒绝（gate 自带）。
 *
 * 骨架提交：本文件先落类型与服务形状（pending 索引 + 回应入口）；完整
 * 结算/审计联动在本卡后续提交落。
 */

import { randomUUID } from 'node:crypto'
import { HostActionConfirmationGate } from '@polo-ai/shared/agent/assistant-host-tools'

/** 应用级确认卡的完整呈现载荷（protocol/types.ts CapabilityConfirmRequest
 *  的服务端侧形状——推送时由宿主组装）。 */
export interface AppLevelConfirmPresentation {
  requestId: string
  capabilityId: string
  titleKey: string
  summary: string
  source: 'cli-direct' | 'cli-turn'
  pairId: string
  pairName?: string
  sessionId?: string
  workspaceId: string
  createdAt: string
  expiresAt: string
}

/** 一次确认结算的裁决（审计 outcome 与 confirmResolved 推送的口径）。 */
export interface AppLevelConfirmSettlement {
  requestId: string
  outcome: 'approved' | 'denied' | 'timeout' | 'unavailable'
}

interface PendingConfirm {
  gate: HostActionConfirmationGate
  pairId: string
  workspaceId: string
  callerClientId?: string
  /**
   * 宿主侧强制结算的裁决覆写：断连（cancelConfirmsForClient）把本会
   * settle(false) 标成 unavailable——gate 只有一个 false 结算口，裁决
   * 归因在这里分账（AC-C1-19：断连 = confirm_unavailable，不是 denied）。
   */
  forcedOutcome?: 'unavailable'
  onSettled?: (settlement: AppLevelConfirmSettlement) => void
}

/**
 * 应用级确认服务：按 requestId 索引的 pending 表 + 宿主入口
 * （resolveConfirm / cancelConfirmsForClient / cancelConfirmsForPair /
 * cancelAll）。骨架版不做审计与推送联动——settlement 回调留给宿主/审计接线。
 */
export class AppLevelConfirmationService {
  private readonly pending = new Map<string, PendingConfirm>()

  /**
   * 发起一次应用级确认：新建 gate（每确认一个，不用单例）、登记 pending、
   * 交给宿主呈现器。present 抛错 = 呈现不可用 → promise reject
   * （code EXT_ACCESS_CONFIRM_UNAVAILABLE）。
   */
  request(input: {
    capabilityId: string
    titleKey: string
    summary: string
    source: 'cli-direct' | 'cli-turn'
    pairId: string
    pairName?: string
    workspaceId: string
    sessionId?: string
    callerClientId?: string
    /** assertCurrent：配对活跃且 scope 与请求时一致（批准时复核）。 */
    assertCurrent: () => void
    /** 中止信号：回合 browserFastAbortController 或请求 ctx.signal。 */
    signal?: AbortSignal
    /** 呈现器（Electron 注入；抛错=呈现失败）。 */
    present: (presentation: AppLevelConfirmPresentation) => void
    timeoutMs?: number
    onSettled?: (settlement: AppLevelConfirmSettlement) => void
  }): { promise: Promise<boolean>; requestId: string } {
    const requestId = randomUUID()
    const createdAt = new Date()
    const timeoutMs = input.timeoutMs ?? 120_000
    const presentation: AppLevelConfirmPresentation = {
      requestId,
      capabilityId: input.capabilityId,
      titleKey: input.titleKey,
      summary: input.summary,
      source: input.source,
      pairId: input.pairId,
      pairName: input.pairName,
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + timeoutMs).toISOString(),
    }
    const gate = new HostActionConfirmationGate({
      assertCurrent: input.assertCurrent,
      signal: () => input.signal,
      timeoutMs,
    })
    const entry: PendingConfirm = {
      gate,
      pairId: input.pairId,
      workspaceId: input.workspaceId,
      callerClientId: input.callerClientId,
      onSettled: input.onSettled,
    }
    this.pending.set(requestId, entry)
    // The gate's request shape is the publish-confirm pair {requestId,
    // description, detail} — the app-level card passes its summary in both
    // slots (titleKey resolves per locale on the renderer side).
    const gateRequest = {
      requestId,
      description: `${input.capabilityId}: ${input.summary}`,
      detail: input.summary,
    }
    const promise = gate
      .request(gateRequest, () => input.present(presentation))
      .then(approved => {
        this.pending.delete(requestId)
        const forced = entry.forcedOutcome
        entry.onSettled?.({
          requestId,
          outcome: approved ? 'approved' : (forced ?? 'denied'),
        })
        return approved
      })
      .catch(() => {
        this.pending.delete(requestId)
        entry.onSettled?.({ requestId, outcome: 'unavailable' })
        const err = new Error('CONFIRM_UNAVAILABLE')
        ;(err as { code?: string }).code = 'EXT_ACCESS_CONFIRM_UNAVAILABLE'
        throw err
      })
    return { promise, requestId }
  }

  /** 渲染方回应（extAccess:confirmRespond）。已结算/未知 id → accepted:false。 */
  resolveConfirm(requestId: string, allow: boolean): boolean {
    const entry = this.pending.get(requestId)
    if (!entry) return false
    return entry.gate.resolve(requestId, allow)
  }

  /**
   * 请求方断连：该 client 的全部挂起确认立即 confirm_unavailable
   * （补丁 18：断连即 unavailable，不执行、不等 120s）。
   */
  cancelConfirmsForClient(clientId: string): void {
    for (const [requestId, entry] of [...this.pending.entries()]) {
      if (entry.callerClientId !== clientId) continue
      entry.forcedOutcome = 'unavailable'
      entry.gate.cancel()
      this.pending.delete(requestId)
    }
  }

  /** 撤销配对：该 pair 的全部挂起确认立即拒（补丁 17）。 */
  cancelConfirmsForPair(pairId: string): void {
    for (const [requestId, entry] of [...this.pending.entries()]) {
      if (entry.pairId !== pairId) continue
      entry.gate.cancel()
      this.pending.delete(requestId)
    }
  }

  /** 全清（关停/测试）。 */
  cancelAll(): void {
    for (const [requestId, entry] of [...this.pending.entries()]) {
      entry.gate.cancel()
      this.pending.delete(requestId)
    }
  }
}
