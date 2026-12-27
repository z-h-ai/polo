/**
 * POO-533 换脑底座 — 客户端侧 `delegatePolicy` 类型与宽松解析
 *
 * 做法 同 `parseThinkingPolicy`（thinking-levels.ts）：字段缺失、格式错、
 * 版本不对一律当「没配置」，不换脑。绝不抛错 —— 下发的策略是运营数据，
 * 解析失败只能降级为"没有该能力"，不能打断会话。
 *
 * 两个形状：
 * - `DelegatePolicy`：calling 配置 payload 里的形状（tagCondition 字段，
 *   Plan §3.3 第一个代码块）。
 * - `ResolvedDelegatePolicy`：`/api/llm-connections` 响应里的求值形状
 *   （models 清单 + defaultModel + pricing，Plan §3.3 第二个代码块）。
 *   客户端消费的是这一种；tagCondition 形状只出现在配置编辑侧（polo-admin），
 *   客户端宽松解析时接受它但不使用。
 */

export const DELEGATE_TIERS = ['gatekeeper', 'runner'] as const;
export type DelegatePolicyTier = (typeof DELEGATE_TIERS)[number];

/** `/api/llm-connections` 下发的一个档位（求值后的形状）。 */
export interface ResolvedDelegateTier {
  /** 运营在该档命中型号里选的一个；不在交集内时该档按未配置处理。 */
  defaultModel: string;
  /** 下发时求值出的型号列表（已与 openModels 取交集，M6）。 */
  models: string[];
}

/** 型号单价表：积分 / 百万 token（单位口径按 Plan r6 统一为积分）。 */
export interface DelegateModelPricing {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** 客户端消费的下发形状。 */
export interface ResolvedDelegatePolicy {
  version: 1;
  tiers: {
    gatekeeper?: ResolvedDelegateTier;
    runner?: ResolvedDelegateTier;
  };
  pricing?: Record<string, DelegateModelPricing>;
  /** 每轮脑子花费的绝对上限（钱）；只能比工程默认更低。 */
  budget?: { perTurnAbsolute: number };
  /**
   * POO-556 脑库（POO-554）：沉淀开关（运营不配即关，产品裁决 1）。
   * 宽松解析：只有 `brainLibrary.deposit === true` 才视为开；形状非法
   * 当缺失处理，不拖垮整个策略（与 pricing/budget 的「非法→整体
   * undefined」不同——开关只是附加能力，解析失败只能降级为关）。
   */
  brainLibrary?: { deposit: boolean };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePricing(raw: unknown): Record<string, DelegateModelPricing> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, DelegateModelPricing> = {};
  for (const [modelId, entry] of Object.entries(raw)) {
    if (!isPlainObject(entry)) return undefined;
    const input = entry.input;
    const output = entry.output;
    if (typeof input !== 'number' || !Number.isFinite(input) || input < 0) return undefined;
    if (typeof output !== 'number' || !Number.isFinite(output) || output < 0) return undefined;
    const item: DelegateModelPricing = { input, output };
    if (entry.cacheRead !== undefined) {
      if (typeof entry.cacheRead !== 'number' || !Number.isFinite(entry.cacheRead) || entry.cacheRead < 0) return undefined;
      item.cacheRead = entry.cacheRead;
    }
    if (entry.cacheWrite !== undefined) {
      if (typeof entry.cacheWrite !== 'number' || !Number.isFinite(entry.cacheWrite) || entry.cacheWrite < 0) return undefined;
      item.cacheWrite = entry.cacheWrite;
    }
    out[modelId] = item;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseTier(raw: unknown): ResolvedDelegateTier | undefined {
  if (!isPlainObject(raw)) return undefined;
  const defaultModel = raw.defaultModel;
  if (typeof defaultModel !== 'string' || !defaultModel.trim()) return undefined;
  const models = raw.models;
  if (!Array.isArray(models)) return undefined;
  const normalized: string[] = [];
  for (const model of models) {
    if (typeof model !== 'string' || !model.trim()) return undefined;
    normalized.push(model);
  }
  // 空清单的档在更上层按「未配置」处理；这里原样保留。
  return { defaultModel, models: normalized };
}

function parseBudget(raw: unknown): ResolvedDelegatePolicy['budget'] | undefined {
  if (!isPlainObject(raw)) return undefined;
  const perTurnAbsolute = raw.perTurnAbsolute;
  if (typeof perTurnAbsolute !== 'number' || !Number.isFinite(perTurnAbsolute) || perTurnAbsolute <= 0) return undefined;
  return { perTurnAbsolute };
}

/**
 * 宽松解析 `/api/llm-connections` 响应里的 `delegatePolicy`。任何不合法
 * （不是对象、version !== 1、tiers 不是对象、某档形状不合法、pricing/
 * budget 形状不合法）都返回 undefined —— 当「没配置」，不换脑。
 *
 * 兼容：某档形如 `{ tagCondition, defaultModel }`（calling payload 形状）
 * 时按未配置档处理（客户端拿不到求值清单，没有可解析的 models）。
 *
 * POO-556 脑库：`brainLibrary` 是宽松旁路——只有 `deposit === true` 才
 * 保留开关（语义：沉淀开闸、沉淀条目可引用可进目录）；false / 缺键 /
 * 非对象 / 类型错 / 多余键一律只取 `deposit`、其余丢弃，整体当关处理，
 * 绝不拖垮策略其余部分（内置子智能体不受本开关约束，产品裁决 1）。
 */
export function parseDelegatePolicy(raw: unknown): ResolvedDelegatePolicy | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (raw.version !== 1) return undefined;
  const tiersRaw = raw.tiers;
  if (!isPlainObject(tiersRaw)) return undefined;
  const tiers: ResolvedDelegatePolicy['tiers'] = {};
  for (const tierKey of DELEGATE_TIERS) {
    const tierRaw = tiersRaw[tierKey];
    if (tierRaw === undefined || tierRaw === null) continue;
    const parsed = parseTier(tierRaw);
    if (!parsed) return undefined;
    if (parsed.models.length === 0) continue; // 交集为空的档视为未配置（R1/Q13）
    tiers[tierKey] = parsed;
  }
  const hasAnyTier = tiers.gatekeeper !== undefined || tiers.runner !== undefined;
  if (!hasAnyTier) return undefined;
  let pricing: Record<string, DelegateModelPricing> | undefined;
  if (raw.pricing !== undefined) {
    pricing = parsePricing(raw.pricing);
    if (!pricing) return undefined;
  }
  let budget: ResolvedDelegatePolicy['budget'] | undefined;
  if (raw.budget !== undefined) {
    budget = parseBudget(raw.budget);
    if (!budget) return undefined;
  }
  // POO-556 脑库：只有 deposit === true 才带开关；其余（false / 缺键 /
  // 非对象 / 类型错）一律当「未配置」= 关，不拖垮策略其余部分。
  let brainLibrary: ResolvedDelegatePolicy['brainLibrary'] | undefined;
  const brainLibraryRaw = raw.brainLibrary;
  if (isPlainObject(brainLibraryRaw) && brainLibraryRaw.deposit === true) {
    brainLibrary = { deposit: true };
  }
  return {
    version: 1,
    tiers,
    ...(pricing ? { pricing } : {}),
    ...(budget ? { budget } : {}),
    ...(brainLibrary ? { brainLibrary } : {}),
  };
}

/**
 * 该档是否已配置（models 非空）。两档都没配 → `delegate` 工具不注册（Q13）。
 */
export function isTierConfigured(policy: ResolvedDelegatePolicy | undefined, tier: DelegatePolicyTier): boolean {
  const t = policy?.tiers[tier];
  return !!t && t.models.length > 0;
}

/** 至少一档已配置（工具注册的必要条件）。 */
export function hasAnyTierConfigured(policy: ResolvedDelegatePolicy | undefined): boolean {
  return isTierConfigured(policy, 'gatekeeper') || isTierConfigured(policy, 'runner');
}

// ============================================================
// 个人空间自带连接的映射（不经网关；Plan §3.3）
// ============================================================

export interface PersonalConnectionDelegateInput {
  modelSelectionMode?: string;
  /** `userDefined3Tier` 数组（最好 / 均衡 / 最快 的假设顺序，未核实）。 */
  models?: Array<string | { id: string }>;
  /** `automaticallySyncedFromProvider` 的连接默认型号。 */
  defaultModel?: string;
  /** `getMiniModel()` 的结果（跑腿档）。 */
  miniModel?: string;
}

/**
 * 个人连接 → 求值档位。`userDefined3Tier`：把关档=数组第 1 个、跑腿档=
 * 数组第 3 个；`automaticallySyncedFromProvider`：把关档=defaultModel、
 * 跑腿档=miniModel。两档开放清单都是连接的全部 models。缺档与没标注按
 * R1 / Q13 处理（返回里直接缺那个档）。
 */
export function mapPersonalConnectionToDelegatePolicy(input: PersonalConnectionDelegateInput): ResolvedDelegatePolicy | undefined {
  const allModels = (input.models ?? [])
    .map(m => (typeof m === 'string' ? m : m?.id))
    .filter((m): m is string => typeof m === 'string' && !!m.trim());
  if (allModels.length === 0) return undefined;
  const tiers: ResolvedDelegatePolicy['tiers'] = {};
  if (input.modelSelectionMode === 'userDefined3Tier') {
    const best = allModels[0];
    const fastest = allModels.length >= 3 ? allModels[2] : undefined;
    if (best) tiers.gatekeeper = { defaultModel: best, models: allModels };
    if (fastest) tiers.runner = { defaultModel: fastest, models: allModels };
  } else if (input.modelSelectionMode === 'automaticallySyncedFromProvider') {
    if (input.defaultModel && input.defaultModel.trim()) {
      tiers.gatekeeper = { defaultModel: input.defaultModel, models: allModels };
    }
    if (input.miniModel && input.miniModel.trim()) {
      tiers.runner = { defaultModel: input.miniModel, models: allModels };
    }
  } else {
    // 没标注 → 按没配置处理（Q13）。
    return undefined;
  }
  if (!tiers.gatekeeper && !tiers.runner) return undefined;
  return { version: 1, tiers };
}
