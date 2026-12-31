/**
 * 能力直通（POO-668 C1）— 零可见窗口呈现器。
 *
 * pairRequested 与 confirmRequested 走同一呈现器（补丁 30/AC-C3-12）：
 * 桌面零可见窗口时先拉起主窗口（宿主注入 ensureMainWindow——内部等待
 * 渲染方连上 RPC，有界），再推送事件；渲染方覆盖层/设置页回应走
 * extAccess:confirmRespond / extAccess:pairRespond（仅渲染方）。
 *
 * present 是同步入口（HostActionConfirmationGate.present 的形状）——
 * 拉窗口是异步的，这里 fire-and-forget：确认在 gate 里挂起（120s 时限），
 * 推送延迟到窗口就绪或有界超时（推送不到=无人回应=超时拒绝，安全侧）。
 * 事件出口由装配层注入（withSink——bootstrapServer 之后才有 server）。
 */

import { RPC_CHANNELS } from '@polo-ai/shared/protocol/channels'
import type { PairRequestedEvent, CapabilityConfirmRequest } from '@polo-ai/shared/protocol'
import type { EventSink } from '@polo-ai/server-core/transport'
import type { AppLevelConfirmPresentation } from '@polo-ai/server-core/external-access/confirmation'
import { createLogger } from '@polo-ai/shared/utils'

const presenterLog = createLogger('external-access-presenter')

export interface ExtAccessPresenterInput {
  /** 桌面当前是否有可见窗口（主窗口级，不含 aux/隐藏）。 */
  hasVisibleWindow: () => boolean
  /**
   * 拉起主窗口并等它的渲染方连上 RPC（宿主实现：零窗口时
   * recreateMainWindowFromSavedState + 轮询 clientMap，有界）。无窗口
   * 管理器（极端 teardown 窗口）也要 resolve——推送照发。
   */
  ensureMainWindow: () => Promise<void>
  /**
   * 事件出口（装配层持有 sink；bootstrapServer attach 之前为 null →
   * 事件丢弃并留 warn——服务未接线时不该有确认在飞）。
   */
  withSink: (fn: (sink: EventSink) => void) => void
}

export function createExtAccessPresenter(input: ExtAccessPresenterInput) {
  const present = (push: (sink: EventSink) => void): void => {
    if (input.hasVisibleWindow()) {
      input.withSink(push)
      return
    }
    // 零可见窗口：先拉主窗口再推（有界等待渲染方连接；ensureMainWindow
    // 失败也照推——推送不达=无人回应=超时拒绝，安全侧）。
    void input.ensureMainWindow()
      .catch(error => {
        presenterLog.warn('ensureMainWindow failed — pushing anyway:', error instanceof Error ? error.message : String(error))
      })
      .then(() => input.withSink(push))
  }

  return {
    /** 宿主确认呈现（AppLevelConfirmationService present 注入点）。 */
    presentConfirm(presentation: AppLevelConfirmPresentation): void {
      const wire: CapabilityConfirmRequest = presentation
      present(s => { s(RPC_CHANNELS.extAccess.CONFIRM_REQUESTED, { to: 'all' }, wire) })
    },
    /** 配对请求呈现（pairRequest handler 的 presentPairRequested 注入点）。 */
    presentPairRequested(event: PairRequestedEvent): void {
      present(s => { s(RPC_CHANNELS.extAccess.PAIR_REQUESTED, { to: 'all' }, event) })
    },
  }
}

export type ExtAccessPresenter = ReturnType<typeof createExtAccessPresenter>
