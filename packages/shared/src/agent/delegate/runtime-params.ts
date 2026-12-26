/**
 * POO-533 换脑底座 — 参数表 `DELEGATE_RUNTIME`
 *
 * 形态仿 `packages/pi-agent-server/src/turn-runtime/params.ts` 的
 * `TURN_RUNTIME` / `resolveTurnRuntimeParams()`。全部默认值是工程定
 * （BD-11：每个限额有默认值与出处，集中在这一张表并带注释），上线后按
 * 真实用量调。
 *
 * 临时覆盖：`POLO_DELEGATE_RUNTIME_PARAMS`（JSON，按键逐个校验类型）。
 * 与 `POLO_TURN_RUNTIME_PARAMS` 同样的限制：CLI 的 worker 只继承白名单
 * 环境变量（runtime-env.ts），覆盖在那里不生效。
 *
 * 时限大小关系的自检（Plan §3.6）：shared 不能反向依赖 worker 的参数文件，
 * 所以这里只对默认值做静态断言 `preDeliverCheckRunMs < 300_000`；运行期的
 * 取小由主进程做（唯一同时知道两边实际值的地方）。
 */

export const DELEGATE_RUNTIME_DEFAULTS = {
  /** 够分量门槛（一批）。Spec 建议 3 份起。 */
  batchThreshold: 3,
  /** 够分量门槛（成果）：本回合新建或修改的文件达到此字节数；或调用过 generate_app。 */
  substantialOutputMinBytes: 4096,
  /** 并发数。依据是服务端在途上限（409 POLO_IN_FLIGHT_LIMIT）。 */
  maxConcurrent: 4,
  /** 单个脑子最长时长（出场① 与通用）。smoke-1 实证：600s 对「跑腿档＋
   *  max 思考＋工具循环」不够（4 个先遣全 partial/run_timeout）——上调到
   *  1200s（BD-11：数值工程定，按真实用量再调）。 */
  maxRunMs: 1_200_000,
  /** 单个核对脑子最长时长（出场②）。必须小于 worker 等核验的 300 秒期限。 */
  preDeliverCheckRunMs: 240_000,
  /** 排队等待上限。smoke-1 实证：180s < 单槽实际占用时长（241–600s），
   *  批量 12 并发时后 8 个必然 queue_timeout——联动 maxRunMs（≥ 单槽
   *  占用的保守下限），保证排队者等到槽位而不是整批缺料。 */
  queueWaitMs: 1_200_000,
  /** 交回长度上限，超出截断并标记。 */
  resultMaxChars: 12_000,
  /** 相对上限倍数：本轮脑子花费 ≤ K × max(主人本轮至今花费, 地板值)。 */
  relativeBudgetK: 3,
  /** 相对上限基数的地板值（按主型号计 token）。 */
  relativeBudgetFloorTokens: 20_000,
  /** 单价表缺失时的绝对上限（token）。 */
  absoluteBudgetTokens: 1_500_000,
  /** 单个脑子的在途预估（token）。终审后 smoke-final 实证校正：gatekeeper
   *  档 max 思考规则卡脑子实际烧 80,541 total（38,095 输出）——34k 偏小
   *  2.4 倍，按 81k 校准（覆盖实测值，BD-11：真机数据出处）。 */
  perBrainReserveTokens: 81_000,
  /** 复核轮数（Q5 定案）。 */
  verifyRounds: 2,
  /** 一批的上限（BD-12）。 */
  maxItemsPerBatch: 500,
} as const;

export type DelegateRuntimeParams = {
  [K in keyof typeof DELEGATE_RUNTIME_DEFAULTS]: number;
};

export const DELEGATE_RUNTIME_ENV = 'POLO_DELEGATE_RUNTIME_PARAMS';

/** worker 等核验的默认期限（turn-runtime params 的 planVerifyTimeoutMs 同值）。 */
export const PRE_DELIVER_VERIFY_TIMEOUT_DEFAULT_MS = 300_000;

/**
 * 开发期静态自检（只对默认值）：核对脑子的时限必须小于 worker 等核验的
 * 默认期限，留 60 秒给材料组装与答复。参数表加载即断言。
 */
function assertDefaultSizeRelations(params: DelegateRuntimeParams): void {
  if (params.preDeliverCheckRunMs >= PRE_DELIVER_VERIFY_TIMEOUT_DEFAULT_MS) {
    throw new Error(
      `DELEGATE_RUNTIME default preDeliverCheckRunMs (${params.preDeliverCheckRunMs}) must be < worker preDeliverVerifyTimeoutMs (${PRE_DELIVER_VERIFY_TIMEOUT_DEFAULT_MS})`,
    );
  }
  if (params.maxRunMs <= params.preDeliverCheckRunMs) {
    throw new Error(
      `DELEGATE_RUNTIME default maxRunMs (${params.maxRunMs}) must be > preDeliverCheckRunMs (${params.preDeliverCheckRunMs})`,
    );
  }
  if (params.queueWaitMs > params.maxRunMs) {
    throw new Error(
      `DELEGATE_RUNTIME default queueWaitMs (${params.queueWaitMs}) must be <= maxRunMs (${params.maxRunMs})——排队者至少要能等到一个槽位的完整占用`,
    );
  }
}

const PARAM_KEYS = Object.keys(DELEGATE_RUNTIME_DEFAULTS) as Array<keyof DelegateRuntimeParams>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 键是否是已知参数且值为正数（BD-11：覆盖解析按类型校验）。 */
function parseOverrides(raw: unknown): Partial<DelegateRuntimeParams> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(PARAM_KEYS as string[]).includes(key)) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue;
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? (out as Partial<DelegateRuntimeParams>) : undefined;
}

let cachedResolved: DelegateRuntimeParams | null = null;

/**
 * 解析生效参数：默认值 + 环境覆盖。非法 JSON、未知键与非正数一律忽略并
 * 回落默认值。结果进程内缓存（与 resolveTurnRuntimeParams 同形）。
 */
export function resolveDelegateRuntimeParams(env: Record<string, string | undefined> = process.env as Record<string, string | undefined>): DelegateRuntimeParams {
  if (cachedResolved) return cachedResolved;
  const resolved: DelegateRuntimeParams = { ...DELEGATE_RUNTIME_DEFAULTS };
  const rawOverride = env[DELEGATE_RUNTIME_ENV];
  if (typeof rawOverride === 'string' && rawOverride.trim()) {
    try {
      const overrides = parseOverrides(JSON.parse(rawOverride));
      if (overrides) Object.assign(resolved, overrides);
    } catch {
      // 非法 JSON 一律忽略并回落默认值。
    }
  }
  // 自检只对默认值成立；环境覆盖用于测试/校准压小时不拦（大小关系在
  // 运行期由主进程取小兜底，Plan §3.6）。
  assertDefaultSizeRelations({ ...DELEGATE_RUNTIME_DEFAULTS });
  cachedResolved = resolved;
  return resolved;
}

/** 测试专用：清掉进程内缓存。 */
export function resetDelegateRuntimeParamsCacheForTests(): void {
  cachedResolved = null;
}
