/**
 * POO-533 换脑底座 — 可见性判定（fail-closed，Plan §3.2）
 *
 * `allowDelegate` 默认 false；会话层每回合置位，条件是：至少一档已配置，
 * 且不是隐藏会话，且不是 mini 会话。回合来源不设限（出场①② 要在各入口
 * 一致，无头回合也换脑；命令行通道不带会话工具，天然不注册）。
 *
 * 配置没下发时工具不注册——分支合并后、卡 2 未联调前必须行为与现状一致。
 * 形态仿 `computeRequestUserInputEligibility`（SessionManager.ts）。
 */

import { hasAnyTierConfigured, type ResolvedDelegatePolicy } from '../../admin/delegate-policy.ts';
import { TURN_RUNTIME_FLAGS } from '../../turn-runtime-flags.ts';

export interface ComputeAllowDelegateInput {
  /** 求值后的下发策略（未配置 / 解析失败 = undefined）。 */
  policy: ResolvedDelegatePolicy | undefined;
  /** 隐藏会话（后台附属 UI）不换脑。 */
  hidden: boolean | undefined;
  /** mini 预设会话不换脑。 */
  isMini: boolean | undefined;
  /** 回合来源。undefined 按「非桌面」的 fail-closed 姿态处理之外仍允许——
   * 本旗标回合来源不设限（出场①② 各入口一致），只受 hidden/mini 约束。 */
  invocationSource?: string;
}

/**
 * 每回合置位判定。回滚开关 `TURN_RUNTIME_FLAGS.delegate` 为 false 时一律
 * false（不注册工具，行为与现状逐字节一致）。
 */
export function computeAllowDelegateEligibility(input: ComputeAllowDelegateInput): boolean {
  if (!TURN_RUNTIME_FLAGS.delegate) return false;
  if (!hasAnyTierConfigured(input.policy)) return false;
  if (input.hidden === true) return false;
  if (input.isMini === true) return false;
  return true;
}
