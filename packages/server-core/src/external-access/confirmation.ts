/**
 * 能力直通（POO-668 C1）— 应用级高危确认服务。
 *
 * 补丁 18 表的三种确认上下文里，「CLI 直调」与「配对 headless 回合」没有
 * 桌面回合可复用：每次确认新建一个 HostActionConfirmationGate，按
 * requestId 索引（不是模块级单例 gate——单例绑不了逐回合中止信号，
 * 补丁 38 ⑮）。呈现由宿主注入（Electron：零可见窗口先拉主窗口再推
 * confirmRequested）；回应只有渲染方（extAccess:confirmRespond）。
 *
 * - assertCurrent = 配对活跃且 scope 与请求时一致（宿主注入谓词；批准时
 *   复核，撤销/切号即拒）。
 * - 中止信号 = 该回合的 browserFastAbortController（headless 回合，停止
 *   即拒 → confirm_denied，AC-C1-18）或请求 ctx.signal + 断连
 *   （cancelConfirmsForClient → confirm_unavailable，AC-C1-19）。
 * - 超时 120s 记拒绝 → confirm_timeout：时限归本服务独有（gate 拿加长
 *   兜底时限，本服务自己的计时器先到点，结算分账才不歧义）。
 *
 * 结算协议：promise resolve {outcome, approved}（approved=true 仅
 * outcome:'approved'），reject 仅呈现失败（present 抛错）→ unavailable。
 * 审计与推送联动由调用方（capability-registry / 服务装配）做——本层只
 * 分账，不重复落审计行。
 */

import { randomUUID } from 'node:crypto'
import { HostActionConfirmationGate } from '@polo-ai/shared/agent/assistant-host-tools'
import type { CapabilityConfirmOutcome } from './types'

/** 应用级确认卡的完整呈现载荷（protocol/types.ts CapabilityConfirmRequest
 *  的服务端侧形状——推送时由宿主组装；summaryKey/summaryParams 为复审
 *  P2-7 的结构化摘要透传，渲染端按当前语言出文案）。 */
export interface AppLevelConfirmPresentation {
  requestId: string
  capabilityId: string
  titleKey: string
  summary: string
  summaryKey?: string
  summaryParams?: Record<string, string | number>
  source: 'cli-direct' | 'cli-turn'
  pairId: string
  pairName?: string
  sessionId?: string
  workspaceId: string
  createdAt: string
  expiresAt: string
}

/** 一次确认的最终结算（单源；审计行由总闸按 outcome 落）。 */
export interface AppLevelConfirmSettlement {
  requestId: string
  outcome: CapabilityConfirmOutcome
  approved: boolean
}

/** 展示失败（present 抛错）与强制结算（断连）的 reject 载荷。 */
export class ConfirmUnavailableError extends Error {
  constructor(requestId: string) {
    super('CONFIRM_UNAVAILABLE')
    this.name = 'ConfirmUnavailableError'
    ;(this as { requestId?: string }).requestId = requestId
  }
}

interface PendingConfirm {
  gate: HostActionConfirmationGate
  pairId: string
  workspaceId: string
  callerClientId?: string
  presentation: AppLevelConfirmPresentation
  /** 强制结算的裁决覆写（超时计时器/断连/撤销先把分账写在这里）。 */
  forcedOutcome?: Exclude<CapabilityConfirmOutcome, 'approved'>
  /** 超时计时器（本服务独有时限）。 */
  timeoutTimer?: ReturnType<typeof setTimeout>
  settle: (settlement: AppLevelConfirmSettlement) => void
}

/** 确认服务构造参数：呈现与推送由宿主注入（Electron main 装配）。 */
export interface AppLevelConfirmationOptions {
  /**
   * 呈现器。抛错 = 呈现不可用 → 立即 reject unavailable（拉不起窗口、
   * 无窗口管理器 fail closed，AC-C5 连接链同款）。
   */
  present: (presentation: AppLevelConfirmPresentation) => void
  /** 结算旁路（宿主推 confirmResolved；不是审计——审计归总闸）。 */
  onSettled?: (settlement: AppLevelConfirmSettlement, presentation: AppLevelConfirmPresentation) => void
  /** 默认时限；补丁 18 = 120s 记拒绝。 */
  defaultTimeoutMs?: number
}

export class AppLevelConfirmationService {
  private readonly pending = new Map<string, PendingConfirm>()

  constructor(private readonly options: AppLevelConfirmationOptions) {}

  /**
   * 发起一次应用级确认。返回 settlement promise——resolve 载荷区分
   * approved / denied / timeout（单源分账），reject 仅呈现失败。
   */
  request(input: {
    capabilityId: string
    titleKey: string
    summary: string
    summaryKey?: string
    summaryParams?: Record<string, string | number>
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
    timeoutMs?: number
  }): { promise: Promise<AppLevelConfirmSettlement>; requestId: string } {
    const requestId = randomUUID()
    const createdAt = new Date()
    const timeoutMs = input.timeoutMs ?? this.options.defaultTimeoutMs ?? 120_000
    const presentation: AppLevelConfirmPresentation = {
      requestId,
      capabilityId: input.capabilityId,
      titleKey: input.titleKey,
      summary: input.summary,
      ...(input.summaryKey ? { summaryKey: input.summaryKey } : {}),
      ...(input.summaryParams ? { summaryParams: input.summaryParams } : {}),
      source: input.source,
      pairId: input.pairId,
      pairName: input.pairName,
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + timeoutMs).toISOString(),
    }

    const settle = (settlement: AppLevelConfirmSettlement): void => {
      if (!this.pending.delete(requestId)) return
      if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer)
      this.options.onSettled?.(settlement, presentation)
      entry.settle(settlement)
    }

    // The gate's own shape is the publish-confirm pair {requestId,
    // description, detail}; the app-level card passes the summary in both
    // slots (titleKey resolves per locale on the renderer side).
    const gate = new HostActionConfirmationGate({
      assertCurrent: input.assertCurrent,
      signal: () => input.signal,
      // 兜底时限：本服务自己的计时器先到点做分账，gate 的到点结算
      // 只作为「计时器失效」时的最后防线。
      timeoutMs: timeoutMs + 60_000,
    })

    const entry: PendingConfirm = {
      gate,
      pairId: input.pairId,
      workspaceId: input.workspaceId,
      callerClientId: input.callerClientId,
      presentation,
      settle: () => {},
    }
    // 登记先于 present：present 是同步调用，同步 resolveConfirm 要查得到。
    this.pending.set(requestId, entry)

    const promise = new Promise<AppLevelConfirmSettlement>((resolve, reject) => {
      entry.settle = settlement => {
        if (settlement.approved || settlement.outcome === 'denied' || settlement.outcome === 'timeout') {
          resolve(settlement)
        } else {
          reject(new ConfirmUnavailableError(requestId))
        }
      }

      entry.timeoutTimer = setTimeout(() => {
        // 时限归本服务：到点先写分账再结算（AC-C1-5 超时路径）。
        settle({ requestId, outcome: 'timeout', approved: false })
        entry.gate.cancel()
      }, timeoutMs)

      let gatePromise: Promise<boolean>
      try {
        gatePromise = gate.request(
          { requestId, description: `${input.capabilityId}: ${input.summary}`, detail: input.summary },
          () => this.options.present(presentation),
        )
      } catch {
        // 同步呈现失败 = 呈现不可用（拉不起窗口/无呈现器）。
        settle({ requestId, outcome: 'unavailable', approved: false })
        return
      }
      gatePromise.then(approved => {
        settle({ requestId, outcome: approved ? 'approved' : (entry.forcedOutcome ?? 'denied'), approved })
      }, () => {
        settle({ requestId, outcome: 'unavailable', approved: false })
      })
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
   * （补丁 18：断连即 unavailable，不执行、不等 120s）。gate.cancel 的
   * 结算微任务里按 forcedOutcome 分账（settle 幂等去重）。
   */
  cancelConfirmsForClient(clientId: string): void {
    for (const [, entry] of [...this.pending.entries()]) {
      if (entry.callerClientId !== clientId) continue
      entry.forcedOutcome = 'unavailable'
      entry.gate.cancel()
    }
  }

  /** 撤销配对：该 pair 的全部挂起确认立即拒（补丁 17「拒挂起确认」）。 */
  cancelConfirmsForPair(pairId: string): void {
    for (const [, entry] of [...this.pending.entries()]) {
      if (entry.pairId !== pairId) continue
      entry.forcedOutcome = 'denied'
      entry.gate.cancel()
    }
  }

  /** 全清（关停/测试）：一律按 unavailable 结算（进程在退出，没有执行者）。 */
  cancelAll(): void {
    for (const [, entry] of [...this.pending.entries()]) {
      entry.forcedOutcome = 'unavailable'
      entry.gate.cancel()
    }
  }
}
