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
 * 拒 alwaysAllow/remember/persistent，补丁 18 第一行）。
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
  planMode: boolean
}

export interface CapabilityFacadeInput {
  sessionId: string
  /** 现读回合事实（TOOL-CALL TIME；不缓存会话级状态——补丁 13）。 */
  resolveTurnFacts: () => CapabilityTurnFacts
  /** 桌面回合高危确认（SessionManager 注入：每会话 gate + capability_confirm）。 */
  presentConfirm: (req: CapabilityConfirmRequestCore) => Promise<boolean>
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
      return invokeCapability({
        id: capabilityId,
        args,
        caller: {
          kind: 'chat',
          sessionId: input.sessionId,
          turnSource: facts.invocationSource ?? 'internal',
          pairedCaller: facts.pairedCaller,
          planMode: facts.planMode,
        },
        confirm: { kind: 'desktop-turn', sessionId: input.sessionId, request: input.presentConfirm },
      })
    },
  }
}
