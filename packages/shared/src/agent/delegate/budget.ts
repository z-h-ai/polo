/**
 * POO-533 换脑底座 — 花费闸（Plan §3.5，纯函数）
 *
 * 在主进程计量：每个脑子结束拿到用量，按「token × 单价」累加。这是闸门
 * 估算值，不是账单；对账以网关计费记录为准（RC-03）。
 *
 * 上限怎么表达：
 * - 相对上限：本轮脑子花费 ≤ K × max(主人本轮至今花费, 地板值)
 * - 绝对上限：min(工程默认， 运营 budget.perTurnAbsolute（若配了，且更低）)
 * - 地板值：本轮刚开始时主人花费很小，没有地板值相对上限会过早触发。
 * - 单价缺失的型号按清单内最高单价计（偏严），内部记录标 estimated。
 * - 整张单价表都没有时，退化为 token 数闸（相对与绝对各一个 token 阈值），
 *   花费闸不因配置缺失而失效。
 *
 * 触发后的行为（R2）：出场① 的批量加派拒绝（budget_exceeded）；出场② 的
 * 那一次核对保留（已有花费仍在限内时放行一次）；连它也超了才跳过
 * （preDeliverCheck: 'skipped_budget'）。
 */

import type { DelegateTier, DelegateUsage } from './contract.ts';
import type { DelegateModelPricing, ResolvedDelegatePolicy } from '../../admin/delegate-policy.ts';
import { DELEGATE_RUNTIME_DEFAULTS, type DelegateRuntimeParams } from './runtime-params.ts';

export type { DelegateUsage as DelegateTokenUsage };

/** 一次脑子调用的花费估算。 */
export interface DelegateCostEstimate {
  /** 积分。单价缺失时按清单内最高单价计（偏严）。 */
  cost: number;
  /** 单价是估算的（该型号不在单价表里）。 */
  estimated: boolean;
  totalTokens: number;
}

/** 花费闸要的判定输入。 */
export interface BudgetGateState {
  /** 本轮主人自己至今的花费（元）。 */
  mainSpendSoFar: number;
  /** 本轮脑子已结算的花费（元）。 */
  delegateSpendSoFar: number;
  /** 本轮脑子已结算的 token 总数（单价表缺失时的 token 闸用）。 */
  delegateTokensSoFar: number;
  /** 在途脑子数（每个按 perBrainReserveTokens 预估）。 */
  inFlightCount: number;
}

export interface BudgetGateDecisionInput {
  state: BudgetGateState;
  policy: ResolvedDelegatePolicy | undefined;
  params: DelegateRuntimeParams;
  /** 本次派发的档位（在途预估用该档单价）。缺省按 runner。 */
  tier?: DelegateTier;
  /** 本次派发是出场② 的核对（闸门触发时保留那一次，R2）。 */
  isPreDeliverCheck?: boolean;
}

export type BudgetGateDecision =
  | { allowed: true }
  | { allowed: false; reason: 'budget_exceeded'; message: string };

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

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

function pricingForTier(policy: ResolvedDelegatePolicy | undefined, tier: DelegateTier): DelegateModelPricing | undefined {
  const defaultModel = policy?.tiers[tier]?.defaultModel;
  const tierPricing = defaultModel ? getModelPricing(policy, defaultModel) : undefined;
  return tierPricing ?? getHighestPricing(policy);
}

/**
 * 地板值（token）——审查阻塞 3 的地板/预留关系修正：地板必须至少容下
 * maxConcurrent 个在途预留，回合初 maxConcurrent 个并发才能同时通过
 * （P9/P10）；运营配置比工程默认更低时取运营值。
 */
export function resolveFloorTokens(params: DelegateRuntimeParams): number {
  const concurrentFloor = params.maxConcurrent * params.perBrainReserveTokens;
  return Math.max(params.relativeBudgetFloorTokens, concurrentFloor);
}

/** 地板值换算成积分（相对上限分母的下限）。用最高单价（偏严）。 */
export function pricingFloorAsCost(policy: ResolvedDelegatePolicy | undefined, params: DelegateRuntimeParams): number {
  const pricing = getHighestPricing(policy);
  if (!pricing) return 0;
  return (resolveFloorTokens(params) * (pricing.input + pricing.output)) / 1_000_000;
}

/**
 * 绝对上限（钱，高 12）：min(工程默认, 运营 `budget.perTurnAbsolute`)。
 * 工程默认取「地板成本 × K」——与相对上限在回合初的量级一致；运营只能
 * 配得更低。
 */
export function resolveAbsoluteBudgetCap(policy: ResolvedDelegatePolicy | undefined, params: DelegateRuntimeParams): number {
  const floorCost = pricingFloorAsCost(policy, params);
  const engineeringDefault = floorCost * params.relativeBudgetK;
  const configured = policy?.budget?.perTurnAbsolute;
  if (isNum(configured) && configured > 0 && configured < engineeringDefault) {
    return configured;
  }
  return engineeringDefault;
}

/** 在途预估成本（积分）：在途数 × 单脑 token 预估 × 该档单价。 */
export function estimateInFlightCost(policy: ResolvedDelegatePolicy | undefined, tier: DelegateTier, params: DelegateRuntimeParams, inFlightCount: number): number {
  const pricing = pricingForTier(policy, tier);
  if (!pricing) return 0;
  return (inFlightCount * params.perBrainReserveTokens * (pricing.input + pricing.output)) / 1_000_000;
}

function judgeWithCaps(projected: number, relativeCap: number, absoluteCap: number, alreadyCommitted: number, isPreDeliverCheck: boolean): BudgetGateDecision {
  if (projected > absoluteCap) {
    if (isPreDeliverCheck && alreadyCommitted <= absoluteCap) {
      // 已有花费仍在限内：那一次核对保留（R2）。
      return { allowed: true };
    }
    return { allowed: false, reason: 'budget_exceeded', message: 'Per-turn delegate budget is exhausted.' };
  }
  if (projected > relativeCap) {
    if (isPreDeliverCheck && alreadyCommitted <= relativeCap) {
      return { allowed: true };
    }
    return { allowed: false, reason: 'budget_exceeded', message: 'Relative delegate budget for this turn is exhausted.' };
  }
  return { allowed: true };
}

/**
 * 花费闸判定。单价表存在 → 按钱；整张表缺失 → 退化为 token 数闸（相对与
 * 绝对各一个 token 阈值），花费闸不因配置缺失而失效。
 */
export function judgeBudgetGate(input: BudgetGateDecisionInput): BudgetGateDecision {
  const { state, policy, params, isPreDeliverCheck } = input;
  const tier = input.tier ?? 'runner';
  const pricing = policy?.pricing;
  const hasPricing = !!pricing && Object.keys(pricing).length > 0;
  const inFlightCostTokens = state.inFlightCount * params.perBrainReserveTokens;

  if (hasPricing) {
    const projected = state.delegateSpendSoFar + estimateInFlightCost(policy, tier, params, state.inFlightCount);
    // 阻塞 3：地板含 maxConcurrent × 预留——回合初满并发可同时通过；
    // 主人已有花费时跟随放大（K 倍）。
    const relativeCap = params.relativeBudgetK * Math.max(state.mainSpendSoFar, pricingFloorAsCost(policy, params));
    const absoluteCap = resolveAbsoluteBudgetCap(policy, params);
    return judgeWithCaps(projected, relativeCap, absoluteCap, state.delegateSpendSoFar, isPreDeliverCheck === true);
  }

  // token 数闸（相对与绝对各一个 token 阈值）；地板同钱模式的关系修正。
  const relativeTokenCap = params.relativeBudgetK * resolveFloorTokens(params);
  const projectedTokens = state.delegateTokensSoFar + inFlightCostTokens;
  return judgeWithCaps(projectedTokens, relativeTokenCap, params.absoluteBudgetTokens, state.delegateTokensSoFar, isPreDeliverCheck === true);
}
