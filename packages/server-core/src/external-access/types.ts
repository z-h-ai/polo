/**
 * 能力直通（POO-668 C1）— external-access 域内类型叶。
 *
 * 补丁 06 的 C1 接口段：调用方两态（chat / cli）、确认上下文两态
 * （desktop-turn / app-level）与执行器上下文。本模块是 LEAF：只依赖
 * @polo-ai/shared/protocol 的既有类型（InvocationSource）与
 * session-tools-core 的结果类型，永不反向 import registry / handlers
 * （模块环纪律，先例 capability-types.ts）。
 *
 * - CapabilityCaller：chat（会话工具出口，SessionManager 注入逐回合事实）
 *   与 cli（extAccess:invoke 直调出口，携带传输身份的配对事实）。
 * - CapabilityConfirmContext：桌面回合复用既有每会话 gate
 *   （assistantPublishConfirmations，SessionManager 注入 request 回调）；
 *   CLI 直调与配对 headless 回合走 app-level（external-access/confirmation.ts
 *   按 requestId 新建 gate——不用模块级单例，补丁 18 ⑮）。
 * - CapabilityInvokeResult 的规范类型在
 *   @polo-ai/session-tools-core/capability-types.ts（wire 镜像在
 *   protocol/types.ts，相等性由类型钉钉住）——这里只 re-export 别名。
 */

import type { CapabilityInvokeResult } from '@polo-ai/session-tools-core'

export type { CapabilityInvokeResult }

/** 一个高危确认卡要呈现给用户的最小事实（确认服务组装完整推送载荷）。 */
export interface CapabilityConfirmRequestCore {
  /** 会话工具名（桌面回合卡面 toolName）/能力 id（app-level 卡）。 */
  capabilityId: string
  /** i18n 键 capability.<id>.title（manifest.titleKey）。 */
  titleKey: string
  /** summarizeArgs 渲染的一行摘要 ≤200 字（服务端回退文案，不落原始入参）。 */
  summary: string
  /**
   * 复审 P2-7：结构化摘要键（`capability.<id>.summary.<leaf>`，七语齐）——
   * 随卡透传给渲染端按当前语言出文案；summary 保持服务端回退，旧端不受影响。
   */
  summaryKey?: string
  /** summaryKey 的插值参数（值仅 string|number）。 */
  summaryParams?: Record<string, string | number>
}

/** 高危确认的最终裁决（审计 outcome 与 confirmResolved 推送的并集口径）。 */
export type CapabilityConfirmOutcome = 'approved' | 'denied' | 'timeout' | 'unavailable'

/**
 * 调用方两态（补丁 06）。chat 侧的逐回合事实由 facade 从
 * managed.activeTurnSource / managed.activeTurnPairedCaller / getPlanMode
 * 现读——不做会话级缓存（补丁 13：配对事实逐回合，出队回灌）。
 */
export type CapabilityCaller =
  | {
      kind: 'chat'
      sessionId: string
      turnSource: import('@polo-ai/shared/protocol').InvocationSource
      pairedCaller: boolean
      /**
       * 二轮审查 P1-2：配对回合的配对身份（activeTurnPairId 经 facade 透传）
       * ——总闸据此对 chat && pairedCaller 走与 cli 直调同款的在途复核
       * （状态 + 总开关），审计行随之落 pairId。仅在 pairedCaller=true 时
       * 非空；缺失（盖章缺口）时总闸按 PAIR_REQUIRED fail closed。
       */
      pairId?: string
      planMode: boolean
    }
  | { kind: 'cli'; pairId: string; clientId: string }

/**
 * 高危确认上下文两态（补丁 18 表）。
 * - desktop-turn：SessionManager 注入 request 回调（既有每会话 gate +
 *   permission_request 管线，capability_confirm 分支拒 alwaysAllow/remember）。
 * - app-level：CLI 直调 / 配对 headless 回合——confirmation.ts 按 requestId
 *   新建 HostActionConfirmationGate；signal 是回合中止信号（headless 回合 =
 *   browserFastAbortController，CLI 直调 = 请求 ctx.signal + 断连）。
 *   callerClientId 只许 CLI 直调传（polo invoke 挂着连接等裁决，断连即
 *   unavailable，AC-C1-19）；配对回合必须省略——polo send 拿到 accepted
 *   即断连，绑了会被 cancelConfirmsForClient 立刻误判 unavailable（二轮
 *   审查 P1-2d），总闸对 chat caller 亦强制不绑。
 */
export type CapabilityConfirmContext =
  | {
      kind: 'desktop-turn'
      sessionId: string
      request: (req: CapabilityConfirmRequestCore) => Promise<boolean>
    }
  | { kind: 'app-level'; signal?: AbortSignal; callerClientId?: string }

/** 执行器拿到的可信事实：scope 由 invokeCapability 从运行时围栏算出。 */
export interface CapabilityExecutorContext {
  scope: { accountId: string; productSpaceId: string; workspaceId: string }
  projectId: string | null
  signal?: AbortSignal
  /**
   * 调用方来源（补丁 32 推送载荷的 `source`，POO-671 C4 交活带出的字段；
   * 本文件与 C4 分支的同名文件换基时按此形状会合）：由 invokeCapability
   * 从 CapabilityCaller 推导——cli → 'cli-direct'；chat + headless 配对
   * 回合 → 'cli-turn'（二轮审查 P1-2：按 turnSource 推导，确认上下文不再
   * 是来源事实）；其余 chat → 'chat'。可选以兼容既有构造点
   * （{scope, projectId, signal}）：总闸接线该字段前，执行器按
   * 'cli-direct' 兜底。
   */
  source?: import('@polo-ai/shared/protocol').CapabilitySource
}

/**
 * 一个能力的执行器：拿已过调用方门禁的入参（zod 校验归执行器自己——
 * 补丁 31 四修 4）与可信 scope，返回归一结果。业务失败走 ok:false，
 * 不抛（意外 rejection 由 registry 兜成 failed 审计 + ok:false）。
 */
export type CapabilityExecutor = (
  args: unknown,
  execCtx: CapabilityExecutorContext,
) => Promise<CapabilityInvokeResult>

/** invokeCapability 的入参（补丁 06 签名）。 */
export interface CapabilityInvokeInput {
  id: string
  args: unknown
  caller: CapabilityCaller
  confirm: CapabilityConfirmContext
  /**
   * 工作区声明（审查 P3-1 落地）：extAccess:invoke 把入参
   * `--workspace`（补丁 25 取值顺序 --workspace → pair 文件）原样带来，
   * host 消费——与执行 scope 的 workspaceId 不一致即拒
   * EXT_ACCESS_WORKSPACE_REQUIRED（首个生产点）；缺省不带 = 落在
   * scope 工作区（facade 出口不带，零影响）。不进执行器 args。
   */
  workspaceId?: string
}
