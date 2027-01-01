/**
 * POO-260 U-C3 — 记忆入口矩阵纯函数（D12）。
 *
 * **不复用** `computeProjectContextEligibility`：后者对 messaging fail
 * closed，而记忆矩阵要求 messaging 合格（D12 明令禁止接过去）。全部 AND：
 *
 * `运营开` 且 `该空间用户开关开`（服务端权威；`pm_disabled` 时同样不合格）
 * 且 `accountId 存在` 且 `sessionProductSpaceId === activeProductSpaceId`
 * （同 SessionManager.ts 空间围栏先例）且回合来源读 `activeTurnSource`
 * ∈ {desktop, messaging} 且 `!hidden` 且 `!isMini` 且 非自动任务运行来源。
 *
 * 输入对象全量注入——真值表测试不需要任何运行时（SessionManager 状态）。
 * 未登录（accountId 空）→ 不合格；`activeTurnSource` 缺省语义是
 * `'internal'`（sendMessage 未显式带源时），故 undefined 同样不合格。
 * 用户开关未知（缓存无行）不是这里的裁决对象：调用方从服务端裁决
 * （capabilities/settings/pm_disabled）拿布尔值注入——缓存绝不覆盖服务端。
 */

import type { InvocationSource } from '@polo-ai/shared/protocol';

export interface MemoryEligibilityInput {
  /** 运营开（`adminPersonalMemory`，parsePersonalMemory 输出；未配置即 false）。 */
  operationsEnabled: boolean
  /**
   * 该空间用户开关（服务端权威裁决后的布尔；pm_disabled → false）。P2 审查：
   * 缓存无行＝unknown → **如实传 undefined**（skip 行写 switch:unknown），
   * `computeMemoryEligibility` 的 `!userSwitchEnabled` 语义不变（undefined
   * 同样不合格），绝不把未知折写成「关」。
   */
  userSwitchEnabled: boolean | undefined
  /** 当前账号 id；未登录为 null/undefined → 不合格（MEM-41：未登录窗口走旧通道）。 */
  accountId: string | null | undefined
  /** 会话绑定的空间。 */
  sessionProductSpaceId: string | null | undefined
  /** 运行时围栏当前已提交的空间。 */
  activeProductSpaceId: string | null | undefined
  /** 本轮来源（SessionManager 的 activeTurnSource，回合起点绑定）。 */
  activeTurnSource: InvocationSource | undefined
  hidden: boolean | undefined
  isMini: boolean | undefined
  /** 自动任务运行来源（POO-504 C2 同义；automationRun 会话 desktop 起源但不合格）。 */
  automationRun?: boolean
}

/** desktop 与 messaging 合格；automation/headless/internal 一律不合格。 */
export function isMemoryEligibleTurnSource(
  source: InvocationSource | undefined,
): source is 'desktop' | 'messaging' {
  return source === 'desktop' || source === 'messaging';
}

export function computeMemoryEligibility(input: MemoryEligibilityInput): boolean {
  if (!input.operationsEnabled) return false;
  if (!input.userSwitchEnabled) return false;
  if (!input.accountId) return false;
  if (!input.sessionProductSpaceId || input.sessionProductSpaceId !== input.activeProductSpaceId) return false;
  if (!isMemoryEligibleTurnSource(input.activeTurnSource)) return false;
  if (input.hidden === true) return false;
  if (input.isMini === true) return false;
  if (input.automationRun === true) return false;
  return true;
}

/**
 * 不合格原因（skip 行 outcome；P-D3-4 断言 `source:internal` 字面量）。
 * 与 computeMemoryEligibility 同一门序；合格返回 'eligible'。
 * `switch:unknown`：缓存无行（尚未有过服务端裁决）——保守按不合格，
 * 绝不用「未知」伪造开（缓存绝不覆盖服务端裁决）。
 */
export function memoryEligibilityReason(input: MemoryEligibilityInput): string {
  if (!input.operationsEnabled) return 'operations:off';
  if (input.userSwitchEnabled !== true) return input.userSwitchEnabled === false ? 'switch:off' : 'switch:unknown';
  if (!input.accountId) return 'signed-out';
  if (!input.sessionProductSpaceId || input.sessionProductSpaceId !== input.activeProductSpaceId) return 'space-fence';
  if (!isMemoryEligibleTurnSource(input.activeTurnSource)) return `source:${input.activeTurnSource ?? 'internal'}`;
  if (input.hidden === true) return 'hidden';
  if (input.isMini === true) return 'mini';
  if (input.automationRun === true) return 'automation-run';
  return 'eligible';
}
