/**
 * 能力直通（POO-668 C1）— 每回合能力工具可见性纯函数。
 *
 * plan「门控与风险级」定案公式（VISIBILITY only，facade 逐次复核）：
 * ```
 * (!sessionProductSpaceId || sessionProductSpaceId!==activeProductSpaceId) ? false
 * : invocationSource==='headless' ? pairedCaller===true
 * : invocationSource!=='desktop' ? false
 * : !hidden && !isMini
 * ```
 *
 * 刻意不复用 computeRequestUserInputEligibility（它带 edit-popover 例外，
 * 能力门不借 POO-504 豁免）；messaging / automation / internal 一律假；
 * headless 只有配对回合真（pairedCaller 来自 SendMessageOptions 盖章 →
 * managed.activeTurnPairedCaller，补丁 13）。
 *
 * 独立叶子文件：SessionManager（每回合旗标）与 capability-facade（逐次
 * 复核）共用一份，避免互相 import 成环。
 */

import type { InvocationSource } from '@polo-ai/shared/protocol'

export interface CapabilityToolsEligibilityParams {
  invocationSource: InvocationSource | undefined
  hidden: boolean | undefined
  isMini: boolean | undefined
  /** 会话绑定的 Product Space（null/undefined = 未绑定 → fail closed）。 */
  sessionProductSpaceId: string | null | undefined
  /** 运行时围栏的活动空间。 */
  activeProductSpaceId: string | null | undefined
  /** 本回合是否配对 CLI 发起（activeTurnPairedCaller === true）。 */
  pairedCaller: boolean
}

export function computeCapabilityToolsEligibility(params: CapabilityToolsEligibilityParams): boolean {
  if (!params.sessionProductSpaceId || params.sessionProductSpaceId !== params.activeProductSpaceId) return false
  if (params.invocationSource === 'headless') return params.pairedCaller === true
  if (params.invocationSource !== 'desktop') return false
  return !params.hidden && !params.isMini
}
