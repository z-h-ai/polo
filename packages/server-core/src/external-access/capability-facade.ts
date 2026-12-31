/**
 * 能力直通（POO-668 C1）— 桌面回合的能力工具 facade 工厂。
 *
 * SessionManager 以 SessionManager.ts:11603 款式（getConnectorTools 同一
 * host 接线块）注入 SessionToolContext.getCapabilityTools；handler（C0 的
 * handlers/capabilities.ts）在 TOOL-CALL TIME 调 invoke——本工厂每次调用
 * 都现读回合事实并复核可见性（VISIBILITY only → 逐次复核，回合中途失去
 * 授权立即停止解析），然后进 invokeCapability 总闸（plan 确认链、审计、
 * 执行都在总闸里）。
 *
 * 高危确认：桌面回合复用既有每会话 gate（SessionManager 注入
 * presentConfirm 闭包——permission_request 管线 capability_confirm 分支，
 * 拒 alwaysAllow/remember/persistent，补丁 18 第一行）；配对 headless
 * 回合走应用级卡（二轮审查 P1-2 / AC-C1-18——确认服务按 requestId 新建
 * gate，中止信号取回合的 browserFastAbortController，不绑 callerClientId）。
 */

import type { CapabilityToolsFacade, CapabilityInvokeResult } from '@polo-ai/session-tools-core'
import type { InvocationSource } from '@polo-ai/shared/protocol'
import { invokeCapability } from './capability-registry'
import type { CapabilityConfirmRequestCore } from './types'
import { computeCapabilityToolsEligibility } from '../sessions/capability-eligibility'

export interface CapabilityTurnFacts {
  invocationSource: InvocationSource | undefined
  hidden: boolean | undefined
  isMini: boolean | undefined
  sessionProductSpaceId: string | null | undefined
  activeProductSpaceId: string | null | undefined
  pairedCaller: boolean
  /** 二轮审查 P1-2：当前代际的配对身份（activeTurnPairId；仅配对回合非空）。 */
  pairId: string | undefined
  planMode: boolean
}

export interface CapabilityFacadeInput {
  sessionId: string
  /** 现读回合事实（TOOL-CALL TIME；不缓存会话级状态——补丁 13）。 */
  resolveTurnFacts: () => CapabilityTurnFacts
  /** 桌面回合高危确认（SessionManager 注入：每会话 gate + capability_confirm）。 */
  presentConfirm: (req: CapabilityConfirmRequestCore) => Promise<boolean>
  /** 回合中止信号（headless 回合 = browserFastAbortController；app-level 确认的停止路径）。 */
  resolveTurnAbortSignal: () => AbortSignal | undefined
}

export function createCapabilityToolsFacade(input: CapabilityFacadeInput): CapabilityToolsFacade {
  return {
    async invoke({ capabilityId, args }: { capabilityId: string; args: unknown }): Promise<CapabilityInvokeResult> {
      // 逐次复核：VISIBILITY 旗标（agent.allowPoloCapabilities）只是预筛，
      // 这里的现读真值表才是每次调用的门。
      const facts = input.resolveTurnFacts()
      const eligible = computeCapabilityToolsEligibility({
        invocationSource: facts.invocationSource,
        hidden: facts.hidden,
        isMini: facts.isMini,
        sessionProductSpaceId: facts.sessionProductSpaceId,
        activeProductSpaceId: facts.activeProductSpaceId,
        pairedCaller: facts.pairedCaller,
      })
      if (!eligible) {
        return {
          ok: false,
          error: 'EXT_ACCESS_CAPABILITY_UNAVAILABLE',
          message: '本回合没有能力工具授权（仅绑定当前空间的桌面主会话回合，或配对后的 headless 回合可用）。',
        }
      }
      // 二轮审查 P1-2（AC-C1-18）：配对 headless 回合的高危确认走应用级卡
      // （polo send 无桌面回合可复用，桌面呈现守卫恒抛 confirm_unavailable
      // ——补丁 18 表里「配对 headless 回合 → app-level」的另一半落地）。
      // 中止信号取该回合的 browserFastAbortController；app-level 确认不绑
      // callerClientId（polo send 拿到 accepted 即断连，绑了会被
      // cancelConfirmsForClient 立刻误判 unavailable）。桌面回合维持既有
      // 每会话 gate（AC-L1-6/7 不变）。
      const pairedTurn = facts.invocationSource === 'headless' && facts.pairedCaller
      return invokeCapability({
        id: capabilityId,
        args,
        caller: {
          kind: 'chat',
          sessionId: input.sessionId,
          turnSource: facts.invocationSource ?? 'internal',
          pairedCaller: facts.pairedCaller,
          planMode: facts.planMode,
          ...(pairedTurn && facts.pairId ? { pairId: facts.pairId } : {}),
        },
        confirm: pairedTurn
          ? { kind: 'app-level', signal: input.resolveTurnAbortSignal?.() }
          : { kind: 'desktop-turn', sessionId: input.sessionId, request: input.presentConfirm },
      })
    },
  }
}
