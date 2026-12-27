/**
 * POO-533 换脑底座 — 用量计价纯函数
 *
 * POO-553（2026-12-26 用户裁定）撤销了一轮花费闸（judgeBudgetGate 及其
 * 相对/绝对/token 上限、地板值与在途预留）——本文件不再做任何「放行/
 * 拒绝」判定。保留的只有计价纯函数：主进程结算脑子时按「token × 单价」
 * 估算花费，落 delegate-log.jsonl（内部记录保留，RC-03 对账以网关计费
 * 记录为准）。这是估算值，不是账单。
 *
 * 单价缺失的型号按清单内最高单价计（偏严），内部记录标 estimated。
 */

import type { DelegateUsage } from './contract.ts';
import type { DelegateModelPricing, ResolvedDelegatePolicy } from '../../admin/delegate-policy.ts';

export type { DelegateUsage as DelegateTokenUsage };

/** 一次脑子调用的花费估算。 */
export interface DelegateCostEstimate {
  /** 积分。单价缺失时按清单内最高单价计（偏严）。 */
  cost: number;
  /** 单价是估算的（该型号不在单价表里）。 */
  estimated: boolean;
  totalTokens: number;
}

/** 单个模型的单价：缺失时返回 undefined（由调用方取最高价兜底）。 */
export function getModelPricing(policy: ResolvedDelegatePolicy | undefined, modelId: string): DelegateModelPricing | undefined {
  return policy?.pricing?.[modelId];
}

/** 清单内最高单价（偏严兜底）。没有任何单价时返回 undefined。 */
export function getHighestPricing(policy: ResolvedDelegatePolicy | undefined): DelegateModelPricing | undefined {
  const pricing = policy?.pricing;
  if (!pricing) return undefined;
  let highest: DelegateModelPricing | undefined;
  for (const entry of Object.values(pricing)) {
    if (!highest || entry.input + entry.output > highest.input + highest.output) highest = entry;
  }
  return highest;
}

/** 按四类 token 计一次调用的花费（单价：元 / 百万 token）。 */
export function estimateCost(usage: DelegateUsage, pricing: DelegateModelPricing | undefined): DelegateCostEstimate {
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const totalTokens = input + output + cacheRead + cacheWrite;
  if (!pricing) {
    return { cost: 0, estimated: true, totalTokens };
  }
  const cost =
    (input * pricing.input + output * pricing.output
      + cacheRead * (pricing.cacheRead ?? pricing.input)
      + cacheWrite * (pricing.cacheWrite ?? pricing.input)) / 1_000_000;
  return { cost, estimated: false, totalTokens };
}
