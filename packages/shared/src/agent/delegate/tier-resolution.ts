/**
 * POO-533 换脑底座 — 档位解析（Plan §3.3 的解析顺序，纯函数）
 *
 * 解析顺序（任何一步都不静默替换）：
 * 1. 显式点名了 `model`：必须在开放清单内。不在任何档的清单里 →
 *    `model_not_allowed`；在另一档的清单里 → `tier_mismatch`；没给
 *    `reason` → `reason_required`。
 * 2. 没点名：用该档的 `defaultModel`。
 * 3. 该档没配置：按 R1 升档。缺跑腿档 → 用把关档默认，`upgrade: true`；
 *    缺把关档 → `tier_unavailable`。
 * 4. 两档都没配：`delegate` 工具不注册。竞态下被调用 → `unavailable`。
 * 5. 解析出的型号若不支持工具调用 → `tier_mismatch` 并回可选项（BD-08）。
 */

import {
  DELEGATE_TIERS,
  type DelegateRejectCode,
  type DelegateTier,
} from './contract.ts';
import {
  hasAnyTierConfigured,
  isTierConfigured,
  type ResolvedDelegatePolicy,
} from '../../admin/delegate-policy.ts';

export interface DelegateResolutionOk {
  ok: true;
  tier: DelegateTier;
  modelId: string;
  /** R1 升档：缺跑腿档时把关档顶上。 */
  upgrade: boolean;
}

export interface DelegateResolutionReject {
  ok: false;
  code: DelegateRejectCode;
  message: string;
  options: { tiers: string[]; models: string[] };
}

export type DelegateResolution = DelegateResolutionOk | DelegateResolutionReject;

function reject(code: DelegateRejectCode, message: string, policy: ResolvedDelegatePolicy | undefined): DelegateResolutionReject {
  const configuredTiers = DELEGATE_TIERS.filter(t => isTierConfigured(policy, t));
  const models = new Set<string>();
  for (const tier of configuredTiers) {
    for (const model of policy?.tiers[tier]?.models ?? []) models.add(model);
  }
  return {
    ok: false,
    code,
    message,
    options: { tiers: configuredTiers, models: [...models] },
  };
}

/**
 * 解析出的型号是否支持工具调用。由调用方注入（型号能力表在主进程侧），
 * 本模块不内嵌任何型号知识。undefined = 能力未知，放行（能力未知不算
 * 「标签不符」——那条词表只对确定不支持的情况生效，BD-08）。
 */
export type SupportsToolCallsFn = (modelId: string) => boolean | undefined;

export interface ResolveDelegateModelInput {
  policy: ResolvedDelegatePolicy | undefined;
  /**
   * POO-556：DelegateToolInput.tier 自脑库起可选（agent 引用时由定义
   * 装配），但本解析器的入参契约不变——调用方保证 tier 已装配：无 agent
   * 的输入由 parseDelegateToolInput 保证必带 tier；带 agent 的输入由
   * 协调器（卡 B）先解析定义、把生效 tier 装配进来再调这里。
   */
  input: { tier: DelegateTier; model?: string; reason?: string };
  supportsToolCalls?: SupportsToolCallsFn;
}

export function resolveDelegateModel(input: ResolveDelegateModelInput): DelegateResolution {
  const { policy, input: toolInput, supportsToolCalls } = input;

  // 4. 两档都没配：delegate 工具本不该注册；竞态下被调用 → unavailable。
  if (!hasAnyTierConfigured(policy)) {
    return reject('unavailable', 'No delegate tier is configured for this space.', policy);
  }

  const requestedTier: DelegateTier = toolInput.tier;

  // 1. 显式点名了 model。
  if (toolInput.model !== undefined) {
    if (!toolInput.reason || !toolInput.reason.trim()) {
      return reject('reason_required', 'A reason is required when naming a model.', policy);
    }
    const named = toolInput.model;
    const inRequestedTier = policy?.tiers[requestedTier]?.models.includes(named) ?? false;
    if (!inRequestedTier) {
      const inOtherTier = DELEGATE_TIERS.some(
        t => t !== requestedTier && (policy?.tiers[t]?.models.includes(named) ?? false),
      );
      // 清单外 → model_not_allowed；另一档的清单里 → tier_mismatch。
      // 都不静默替换（BD-15/16），回可选项。
      return reject(
        inOtherTier ? 'tier_mismatch' : 'model_not_allowed',
        inOtherTier
          ? `The named model does not carry the requested tier tag.`
          : `The named model is not in the open list.`,
        policy,
      );
    }
    // 5. 点名命中但型号不支持工具调用 → tier_mismatch 并回可选项（BD-08）。
    if (supportsToolCalls && supportsToolCalls(named) === false) {
      return reject('tier_mismatch', 'The named model does not support tool calls.', policy);
    }
    return { ok: true, tier: requestedTier, modelId: named, upgrade: false };
  }

  // 2. 没点名：用该档的 defaultModel。
  if (isTierConfigured(policy, requestedTier)) {
    const tier = policy!.tiers[requestedTier]!;
    if (supportsToolCalls && supportsToolCalls(tier.defaultModel) === false) {
      return reject('tier_mismatch', 'The tier default model does not support tool calls.', policy);
    }
    return { ok: true, tier: requestedTier, modelId: tier.defaultModel, upgrade: false };
  }

  // 3. 该档没配置：按 R1 升档（可升不降）。缺跑腿档 → 把关档顶上；
  //    缺把关档 → tier_unavailable（复核、定规则、判断不换脑）。
  if (requestedTier === 'runner' && isTierConfigured(policy, 'gatekeeper')) {
    const tier = policy!.tiers.gatekeeper!;
    if (supportsToolCalls && supportsToolCalls(tier.defaultModel) === false) {
      return reject('tier_mismatch', 'The tier default model does not support tool calls.', policy);
    }
    return { ok: true, tier: 'gatekeeper', modelId: tier.defaultModel, upgrade: true };
  }

  return reject('tier_unavailable', `The requested tier is not configured and cannot be upgraded.`, policy);
}
