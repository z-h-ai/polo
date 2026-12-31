/**
 * 能力直通（POO-668 C1）— 执行器注册表与执行总闸 choke point。
 *
 * 方案结论（plan「方案结论」）：两个出口（会话工具 facade 与
 * extAccess:invoke）都只指向 invokeCapability，不直接执行能力。总闸链：
 * 调用方与空间校验 → 计划模式拒写 → 高危确认 → 执行 → 审计。
 *
 * 执行器分两处注册：
 * - server-core（域 A/B：项目、资料库）→ registerCapabilityExecutor，
 *   由 executors/index.ts 的聚合器（C4 追加两行）在 registerCoreRpcHandlers
 *   里装配；
 * - Electron main（域 C：连接器）→ 同一注册表，由 main/external-access
 *   装配点注册（C5）。
 *
 * 宿主事实经 configureCapabilityGate 注入（配对存储、审计、应用级确认
 * 服务、运行时围栏 scope）——模块级配置，先例 SessionManager 的
 * setProjectContextFacadeDeps（duck-typed 注入，独立 server 不注入即
 * cli 出口 fail closed）。测试可注入假件。
 */

import { CAPABILITY_BY_ID } from '@polo-ai/shared/capabilities'
import type { CapabilityExecutor, CapabilityInvokeInput, CapabilityConfirmRequestCore } from './types'
import type { CapabilityInvokeResult } from './types'
import type { PairStore } from './pair-store'
import { renderCapabilitySummary } from './audit'
import type { AuditLog, AuditAppendInput } from './audit'
import type { AppLevelConfirmationService } from './confirmation'

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const executors = new Map<string, CapabilityExecutor>()

/**
 * 注册一个能力的执行器。重复注册同 id 直接抛错（装配期冲突=配置错误，
 * 不允许静默覆盖——执行器是唯一可审计入口，换绑必须显式先 unregister）。
 */
export function registerCapabilityExecutor(id: string, executor: CapabilityExecutor): void {
  if (executors.has(id)) {
    throw new Error(`capability executor already registered: ${id}`)
  }
  if (!CAPABILITY_BY_ID.has(id)) {
    // 注册表只收清单内的能力 id——拼错的能力名在装配期就暴露，而不是
    // 第一次调用时才 CAPABILITY_UNKNOWN。
    throw new Error(`capability id not in manifest: ${id}`)
  }
  executors.set(id, executor)
}

/** 测试与卸载用（生产装配不调用）。 */
export function unregisterCapabilityExecutor(id: string): void {
  executors.delete(id)
}

/** 当前已注册的执行器 id（诊断用）。 */
export function registeredCapabilityExecutorIds(): string[] {
  return [...executors.keys()]
}

// ---------------------------------------------------------------------------
// Read-only table（计划模式拒写的对表——manifest 不携带 safeMode，
// 第一批读能力在此枚举；新增读能力时随 manifest 一行同改。）
// ---------------------------------------------------------------------------

/** 只读能力集合（计划模式放行；其余一律拒写）。 */
export const READ_ONLY_CAPABILITY_IDS: ReadonlySet<string> = new Set([
  'project.list',
  'project.memberList',
  'project.colleagueSearch',
  'connector.feishu.status',
  'library.search',
  'library.read',
  'library.list',
])

// ---------------------------------------------------------------------------
// Gate deps（宿主注入；缺省 = cli 出口 fail closed，chat 出口降级仍可审）
// ---------------------------------------------------------------------------

export interface CapabilityGateDeps {
  /** 配对存储（cli caller 在途复核 + app-level assertCurrent）。 */
  pairStore?: PairStore
  /** 审计（两出口都落；缺省不落——仅测试内联调用）。 */
  audit?: AuditLog
  /** 应用级确认服务（Electron 注入呈现器；缺省 = confirm_unavailable）。 */
  confirmations?: AppLevelConfirmationService
  /** 运行时围栏 scope（invokeCapability 从可信账号与活动空间算出）。 */
  resolveScope?: () => { accountId: string; productSpaceId: string; workspaceId: string } | null
  /** chat caller 的会话项目绑定（CapabilityExecutorContext.projectId）。 */
  resolveChatProjectId?: (sessionId: string) => string | null
}

const gateDeps: CapabilityGateDeps = {}

/** 宿主装配点（Electron main 调一次；独立 server 不调 → cli 出口 fail closed）。 */
export function configureCapabilityGate(deps: CapabilityGateDeps): void {
  Object.assign(gateDeps, deps)
}

/** 测试复位。 */
export function resetCapabilityGate(): void {
  for (const key of Object.keys(gateDeps) as (keyof CapabilityGateDeps)[]) {
    delete gateDeps[key]
  }
}

// ---------------------------------------------------------------------------
// invokeCapability — the ONE choke point
// ---------------------------------------------------------------------------

/** 失败侧的窄化形状（审计读 error 码时不再收窄联合）。 */
type CapabilityFailure = { ok: false; error: string; message: string; data?: unknown }

const failResult = (error: string, message: string, data?: unknown): CapabilityFailure =>
  ({ ok: false, error, message, ...(data !== undefined ? { data } : {}) })

/**
 * 执行总闸（补丁 06 签名）：调用方与空间校验 → 计划模式拒写 → 高危确认
 * → 执行 → 审计。两个出口（facade / extAccess:invoke）的调用面到此为止。
 */
export async function invokeCapability(input: CapabilityInvokeInput): Promise<CapabilityInvokeResult> {
  const startedAt = Date.now()

  // 调用方来源单源推导（补丁 32 推送载荷与审计行共用；POO-671 C4 契约）：
  // cli 直调 → 'cli-direct'；chat + headless 配对回合 → 'cli-turn'；其余
  // chat → 'chat'。二轮审查 P1-2：按回合事实（turnSource）推导而非确认
  // 上下文——审计行与推送 source 随回合本身正确，确认形态不再双写事实。
  const executorSource: import('@polo-ai/shared/protocol').CapabilitySource =
    input.caller.kind === 'cli'
      ? 'cli-direct'
      : input.caller.turnSource === 'headless' && input.caller.pairedCaller
        ? 'cli-turn'
        : 'chat'

  // 配对回合的审计行带 pairId/pairName（chat 出口原本只有 sessionId）。
  const callerPairName = (pairId: string): string | undefined =>
    gateDeps.pairStore?.findPair(pairId)?.name

  const auditRow = (
    outcome: AuditAppendInput['outcome'],
    extra?: { errorCode?: string },
  ): void => {
    gateDeps.audit?.append({
      source: executorSource,
      capability: input.id,
      args: input.args,
      outcome,
      ...(input.caller.kind === 'chat' ? { sessionId: input.caller.sessionId } : {}),
      ...(input.caller.pairId
        ? {
            pairId: input.caller.pairId,
            ...(callerPairName(input.caller.pairId) ? { pairName: callerPairName(input.caller.pairId)! } : {}),
          }
        : {}),
      ...(extra?.errorCode ? { errorCode: extra.errorCode } : {}),
      durationMs: Date.now() - startedAt,
    })
  }

  // ---- 1. 清单与出口校验 -----------------------------------------------------
  const definition = CAPABILITY_BY_ID.get(input.id)
  if (!definition) {
    const refusal = failResult('EXT_ACCESS_CAPABILITY_UNKNOWN', `未登记的能力：${input.id}（可用清单见 cap list）`)
    auditRow('denied', { errorCode: refusal.error })
    return refusal
  }
  if (definition.status !== 'exposed') {
    const refusal = failResult('EXT_ACCESS_CAPABILITY_UNAVAILABLE', `能力 ${input.id} 未开放（${definition.blockedReason ?? 'not exposed'}）`)
    auditRow('denied', { errorCode: refusal.error })
    return refusal
  }
  const executor = executors.get(input.id)
  if (!executor) {
    const refusal = failResult('EXT_ACCESS_CAPABILITY_UNAVAILABLE', `能力 ${input.id} 的执行器未装配`)
    auditRow('denied', { errorCode: refusal.error })
    return refusal
  }

  // ---- 2. 调用方校验（配对在途复核）-----------------------------------------
  // cli 直调与 chat 配对回合（headless，二轮审查 P1-2）走同一套在途复核：
  // 总开关 + 配对状态。回合启动时放行过一次，这里执行前再复核——总开关
  // 关闭/撤销后，在途回合的后续能力调用一律被拒（补丁 30「关=暂停全部配
  // 对」对配对回合同样成立）。
  let pairId: string | null = null
  const verifyActivePair = (checkedPairId: string): CapabilityFailure | null => {
    const pair = gateDeps.pairStore?.findPair(checkedPairId)
    if (!gateDeps.pairStore || !gateDeps.pairStore.isEnabled()) {
      return failResult('EXT_ACCESS_DISABLED', '外部访问总开关已关闭，配对调用暂停')
    }
    if (!pair || pair.status === 'pending') {
      return failResult('EXT_ACCESS_PAIR_REQUIRED', '配对不存在或仍在待确认（先运行 polo pair）')
    }
    if (pair.status === 'revoked') {
      return failResult('EXT_ACCESS_PAIR_REVOKED', '该配对已被撤销（在 Polo 设置 › 外部访问 可查看）')
    }
    if (pair.status === 'expired' || pair.status === 'denied') {
      return failResult('EXT_ACCESS_PAIR_EXPIRED', '该配对已过期或被拒，请重新 polo pair')
    }
    return null
  }
  if (input.caller.kind === 'cli') {
    pairId = input.caller.pairId
    const refusal = verifyActivePair(pairId)
    if (refusal) {
      auditRow('denied', { errorCode: refusal.error })
      return refusal
    }
  } else if (input.caller.pairedCaller) {
    // chat 配对回合：配对身份由盖章链携带（SendMessageOptions.pairedPairId
    // → activeTurnPairId → facade）；缺失即盖章缺口，fail closed。
    if (!input.caller.pairId) {
      const refusal = failResult('EXT_ACCESS_PAIR_REQUIRED', '配对回合的配对身份缺失，能力调用被拒绝')
      auditRow('denied', { errorCode: refusal.error })
      return refusal
    }
    pairId = input.caller.pairId
    const refusal = verifyActivePair(pairId)
    if (refusal) {
      auditRow('denied', { errorCode: refusal.error })
      return refusal
    }
  }

  // ---- 3. 计划模式拒写（chat only；facade 之前已拒一次，这里是总闸兜底）----
  if (input.caller.kind === 'chat' && input.caller.planMode && !READ_ONLY_CAPABILITY_IDS.has(input.id)) {
    const refusal = failResult(
      'plan_mode_read_only',
      `计划模式下能力工具只读：${input.id} 是写操作，已被拒绝。请先退出计划模式，或改用只读能力（${[...READ_ONLY_CAPABILITY_IDS].join(', ')}）。`,
    )
    auditRow('denied', { errorCode: refusal.error })
    return refusal
  }

  // ---- 4. 可信 scope（执行器上下文）-----------------------------------------
  const scope = gateDeps.resolveScope?.() ?? null
  if (!scope || !scope.accountId || !scope.productSpaceId) {
    const refusal = failResult('EXT_ACCESS_SCOPE_REQUIRED', '可信账号/活动空间事实缺失，能力调用被拒绝（先登录并进入空间）')
    auditRow('denied', { errorCode: refusal.error })
    return refusal
  }
  // 工作区声明复核（审查 P3-1）：CLI 入参 --workspace 与执行 scope 的工作区
  // 不一致即拒——EXT_ACCESS_WORKSPACE_REQUIRED 由此落地（此前全仓无生产点，
  // 该字段只校验不使用）。缺省不带 = 用 scope 工作区（facade 出口不带，
  // 零影响）；不进执行器 args，执行器恒落 scope 工作区。
  if (input.workspaceId !== undefined && input.workspaceId !== scope.workspaceId) {
    const refusal = failResult(
      'EXT_ACCESS_WORKSPACE_REQUIRED',
      `请求的工作区与当前活动工作区不一致（请求 ${input.workspaceId}，活动 ${scope.workspaceId}），能力调用被拒绝（先切换到目标工作区，或去掉 --workspace）`,
    )
    auditRow('denied', { errorCode: refusal.error })
    return refusal
  }
  const projectId = input.caller.kind === 'chat'
    ? (gateDeps.resolveChatProjectId?.(input.caller.sessionId) ?? null)
    : null

  // ---- 5. 高危确认 -----------------------------------------------------------
  if (definition.risk === 'high') {
    // 复审 P2-7：summarizeArgs 返回结构化 {summaryKey, params}——摘要键与
    // 插值参数随卡透传（渲染端按当前语言出文案），summary 保持服务端渲染
    // 的回退文案（i18n.t，≤200 字钳平，永不落原始入参）。
    const structuredSummary = definition.summarizeArgs(input.args)
    const confirmCore: CapabilityConfirmRequestCore = {
      capabilityId: input.id,
      titleKey: definition.titleKey,
      summary: renderCapabilitySummary(structuredSummary),
      summaryKey: structuredSummary.summaryKey,
      ...(structuredSummary.params ? { summaryParams: structuredSummary.params } : {}),
    }
    if (input.confirm.kind === 'desktop-turn') {
      let approved: boolean
      try {
        approved = await input.confirm.request(confirmCore)
      } catch {
        // 呈现不可用（宿主抛 PublishConfirmationUnavailableError 同款）。
        auditRow('confirm_unavailable', { errorCode: 'EXT_ACCESS_CONFIRM_UNAVAILABLE' })
        return failResult('EXT_ACCESS_CONFIRM_UNAVAILABLE', '高危确认无法呈现（没有可用确认界面），操作未执行')
      }
      if (!approved) {
        auditRow('confirm_denied', { errorCode: 'EXT_ACCESS_CONFIRM_DENIED' })
        return failResult('EXT_ACCESS_CONFIRM_DENIED', '高危操作被用户拒绝，未执行')
      }
    } else {
      // app-level：CLI 直调 / 配对 headless 回合（补丁 18）。
      const service = gateDeps.confirmations
      const pairRow = pairId ? gateDeps.pairStore?.findPair(pairId) : null
      if (!service || !pairId || !pairRow) {
        auditRow('confirm_unavailable', { errorCode: 'EXT_ACCESS_CONFIRM_UNAVAILABLE' })
        return failResult('EXT_ACCESS_CONFIRM_UNAVAILABLE', '高危确认服务未装配，操作未执行')
      }
      const workspaceId = scope.workspaceId || pairRow.approvedByWorkspaceId || ''
      let settlement: Awaited<ReturnType<AppLevelConfirmationService['request']>['promise']>
      try {
        const { promise } = service.request({
          capabilityId: input.id,
          titleKey: definition.titleKey,
          summary: confirmCore.summary,
          ...(confirmCore.summaryKey ? { summaryKey: confirmCore.summaryKey } : {}),
          ...(confirmCore.summaryParams ? { summaryParams: confirmCore.summaryParams } : {}),
          source: input.caller.kind === 'chat' ? 'cli-turn' : 'cli-direct',
          pairId,
          pairName: pairRow.name,
          sessionId: input.caller.kind === 'chat' ? input.caller.sessionId : undefined,
          workspaceId,
          // P1-2d：callerClientId 只许 CLI 直调绑定（polo invoke 挂着连接
          // 等裁决，断连即 unavailable，AC-C1-19）。配对回合（chat 出口）
          // 不绑——polo send 拿到 accepted 即断连，绑了会被
          // cancelConfirmsForClient 立刻误判 unavailable。
          callerClientId: input.caller.kind === 'cli' ? input.confirm.callerClientId : undefined,
          signal: input.confirm.signal,
          // assertCurrent：配对活跃 + scope 与请求时一致（批准时复核）。
          assertCurrent: () => {
            const current = gateDeps.pairStore?.findPair(pairId!)
            if (!gateDeps.pairStore?.isEnabled()) throw new Error('pair disabled')
            if (!current || current.status !== 'approved') throw new Error('pair no longer active')
            const currentScope = gateDeps.resolveScope?.() ?? null
            if (!currentScope || currentScope.accountId !== scope.accountId || currentScope.productSpaceId !== scope.productSpaceId) {
              throw new Error('scope changed during confirm wait')
            }
          },
        })
        settlement = await promise
      } catch {
        // 呈现失败 / 请求方断连（ConfirmUnavailableError）。
        auditRow('confirm_unavailable', { errorCode: 'EXT_ACCESS_CONFIRM_UNAVAILABLE' })
        return failResult('EXT_ACCESS_CONFIRM_UNAVAILABLE', '高危确认无法呈现或请求方已断开，操作未执行')
      }
      if (!settlement.approved) {
        if (settlement.outcome === 'timeout') {
          auditRow('confirm_timeout', { errorCode: 'EXT_ACCESS_CONFIRM_TIMEOUT' })
          return failResult('EXT_ACCESS_CONFIRM_TIMEOUT', '高危确认等待超时（120 秒无回应按拒绝处理），操作未执行')
        }
        auditRow('confirm_denied', { errorCode: 'EXT_ACCESS_CONFIRM_DENIED' })
        return failResult('EXT_ACCESS_CONFIRM_DENIED', '高危操作被用户拒绝，未执行')
      }
    }
  }

  // ---- 6. 执行 ---------------------------------------------------------------
  let result: CapabilityInvokeResult
  try {
    result = await executor(input.args, {
      scope,
      projectId,
      signal: input.confirm.kind === 'app-level' ? input.confirm.signal : undefined,
      source: executorSource,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    auditRow('failed', { errorCode: 'EXECUTOR_ERROR' })
    return failResult('EXT_ACCESS_CAPABILITY_UNAVAILABLE', `能力 ${input.id} 执行失败：${message}`)
  }

  // ---- 7. 审计 ---------------------------------------------------------------
  if (definition.risk === 'high') {
    auditRow(result.ok ? 'confirm_approved' : 'failed', result.ok ? undefined : { errorCode: result.error })
  } else {
    auditRow(result.ok ? 'allowed' : 'failed', result.ok ? undefined : { errorCode: result.error })
  }
  return result
}

export type { CapabilityFailure }
export { failResult }
