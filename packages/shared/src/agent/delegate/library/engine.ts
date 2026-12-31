/**
 * POO-558 脑库（POO-554 线卡 C）— 沉淀引擎：证据归约与触发判定
 *
 * 纯函数、零 I/O（Plan §2.2/§3.2）。SessionManager 的 appendLog 钩子（卡 E
 * 已接线）把每次 delegate 运行的那条终态记录投影成
 * {@link DelegateRunObservation} 喂进来；引擎按分桶键
 * （normalizeTitleKey(title)+capability+tier，与内置名的名字归一保留键是
 * 两个空间，勿混用）累计证据，
 * 命中触发器时产出 {@link BrainLibraryDepositCandidate}——是否真正落盘
 * 由 store.saveDeposit 决定（去重 / 墓碑 / 保留键 / 同层重名的最终裁决
 * 在锁内重查，{@link evaluateDepositEligibility} 只是同一判定的纯函数
 * 视图，供调用方预判与测试）。
 *
 * 不计数（调用方先过滤，引擎喂入前用同一批纯函数复核）：kind 非
 * delegate、status 非 completed、correction 修正行、带 agent 具名引用的
 * run、无可信 scope（accountId+productSpaceId 缺一）的 run。
 *
 * 内存保护（Plan §8「证据内存无界」）：观察窗口外的条目即弃（整桶出窗
 * 即删桶）；桶数有工程上限（{@link LIBRARY_MAX_TRACKED_KEYS}），超限按
 * 最久未更新淘汰——这是内存保护上限，**不是**产品上限（沉淀条目本身
 * 不设数值硬上限，见 POO-553 裁定）。
 *
 * 给卡 E 接线者（状态归属与重建须知，卡 C 审查 P2-d）：
 * - 引擎状态按**写入目标**各持一份：状态键 = 层（personal/project）+
 *   (accountId, productSpaceId, workspaceId[, projectId])。项目会话与非
 *   项目会话不得共用一份状态——项目会话的证据写项目层、非项目会话写个
 *   人层，混用一份会把证据喂错层。
 * - {@link observeDelegateRun} 对 delegateId **不幂等**（同一 id 喂两次
 *   会计两次）。实时接线直接喂即可；若后续从 delegate-log.jsonl 重建历
 *   史状态，每个 delegateId 只喂一次，且跳过 correction 修正行。
 * - 30 天观察窗口只在内存里：卡 E 已裁决不做日志重建——跨重启（或服务端
 *   闲置淘汰）后窗口从头累计——触发变慢，不会误触发。
 */

import {
  DELEGATE_CAPABILITIES,
  DELEGATE_TIERS,
  type DelegateCapability,
  type DelegateTier,
} from '../contract.ts';
import { DELEGATE_RUNTIME_DEFAULTS } from '../runtime-params.ts';
import { BUILTIN_SUB_AGENT_NAMES } from './builtin-agents.ts';
import { isReservedSubAgentName, normalizeTitleKey, sanitizeDepositName } from './normalize.ts';
import {
  SUB_AGENT_EVIDENCE_SAMPLE_DELEGATE_IDS_MAX,
  SUB_AGENT_EVIDENCE_SAMPLE_TITLES_MAX,
  type SubAgentEvidence,
  type SubAgentLayer,
} from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

/** 桶数内存保护上限（非产品上限，见文件头注释）。 */
export const LIBRARY_MAX_TRACKED_KEYS = 500;

/** 引擎触发参数（缺省取参数表；卡 E 从 resolveDelegateRuntimeParams() 传入，测试可覆盖）。 */
export interface LibraryEngineParams {
  /** 触发器一（batch）：同回合同键 completed 门槛（默认 5）。 */
  batchMinCompleted: number;
  /** 触发器二（repeat）：窗口内最少会话数（默认 3）。 */
  repeatMinSessions: number;
  /** 触发器二（repeat）：窗口内累计 completed 门槛（默认 6）。 */
  repeatMinCompleted: number;
  /** 观察窗口（天，默认 30）。 */
  windowDays: number;
  /** 桶数内存保护上限（默认 500）。 */
  maxTrackedKeys: number;
}

/** 引擎内一个分桶的累计状态（条目按喂入（完成）序存放；startedAt 不保证升序——乱序喂入，出窗判定不做升序假设）。 */
interface LibraryBucketState {
  key: string;
  /** 最近一次 completed 的标题（落盘清洗后；自动命名 = 它）。 */
  name: string;
  capability: DelegateCapability;
  tier: DelegateTier;
  /** 最近一次更新的观察时刻（淘汰与出窗判定的依据）。 */
  lastUpdatedAt: number;
  entries: Array<{
    delegateId: string;
    title: string;
    sessionId?: string;
    turnId?: string;
    startedAt: number;
  }>;
}

/**
 * 引擎状态：协调器按**写入目标**各持一份——状态键 = 层 +
 * (accountId, productSpaceId, workspaceId[, projectId])，项目会话与非项
 * 目会话不得共用一份；delegateId 喂入不幂等、30 天窗口跨重启是否重建由
 * 卡 E 决定（详见文件头「给卡 E 接线者」）。就地更新（单线程顺序喂入）。
 * buckets 暴露为只读视图仅供测试与诊断，消费方不得改写。
 */
export interface BrainLibraryEngineState {
  params: LibraryEngineParams;
  readonly buckets: ReadonlyMap<string, LibraryBucketState>;
}

/** 缺省参数：默认值单源取参数表（DELEGATE_RUNTIME_DEFAULTS 的 library* 键）。 */
export function defaultLibraryEngineParams(): LibraryEngineParams {
  return {
    batchMinCompleted: DELEGATE_RUNTIME_DEFAULTS.libraryBatchMinCompleted,
    repeatMinSessions: DELEGATE_RUNTIME_DEFAULTS.libraryRepeatMinSessions,
    repeatMinCompleted: DELEGATE_RUNTIME_DEFAULTS.libraryRepeatMinCompleted,
    windowDays: DELEGATE_RUNTIME_DEFAULTS.libraryWindowDays,
    maxTrackedKeys: LIBRARY_MAX_TRACKED_KEYS,
  };
}

/** 建空状态。overrides 只覆盖给出的键（测试收紧门槛用）。 */
export function createBrainLibraryEngineState(overrides?: Partial<LibraryEngineParams>): BrainLibraryEngineState {
  return { params: { ...defaultLibraryEngineParams(), ...overrides }, buckets: new Map() };
}

/** 会话不可变戳（Plan §3：写入取会话不可变戳，accountId+productSpaceId 都有才可信）。 */
export interface DelegateRunScopeStamps {
  accountId?: string | null;
  productSpaceId?: string | null;
  workspaceId?: string | null;
  projectId?: string | null;
}

/**
 * 可信 scope 判定（fail-closed）：accountId 与 productSpaceId 都是非空
 * 字符串才可信；workspaceId 由调用方按层要求（写入两层都必须有）。
 */
export function hasTrustedLibraryScope(stamps: DelegateRunScopeStamps | null | undefined): boolean {
  return typeof stamps?.accountId === 'string' && stamps.accountId.length > 0
    && typeof stamps?.productSpaceId === 'string' && stamps.productSpaceId.length > 0;
}

/** 一条 delegate 运行观察（调用方从 DelegateLogEntry 投影；字段保持宽类型）。 */
export interface DelegateRunObservation {
  delegateId: string;
  kind: string;
  status: string;
  /** 迟到用量的关联修正行（同 delegateId 的追加行）——不计数。 */
  correction?: boolean;
  /** 具名引用的子智能体（原值）——带 agent 的 run 不计数。 */
  agent?: string;
  title?: string;
  capability?: string;
  tier?: string;
  turnId?: string;
  sessionId?: string;
  /** 运行开始时刻（epoch ms）——引擎用它做窗口与排序，不取时钟。 */
  startedAt: number;
}

/**
 * 是否计入沉淀证据（纯判定）。调用方喂入前应先按可信 scope 过滤
 * （{@link hasTrustedLibraryScope}——scope 决定喂给哪个引擎状态，引擎
 * 自己无从得知）；这里把记录侧的可计数判定集中为一处。
 */
export function isCountableDelegateRun(run: DelegateRunObservation): boolean {
  if (run.kind !== 'delegate') return false;
  if (run.status !== 'completed') return false;
  if (run.correction) return false;
  if (typeof run.agent === 'string' && run.agent.length > 0) return false;
  if (typeof run.delegateId !== 'string' || !run.delegateId) return false;
  if (typeof run.title !== 'string' || !run.title.trim()) return false;
  if (normalizeTitleKey(run.title) === '') return false; // 全数字/全标点标题不可分桶
  if (!(DELEGATE_CAPABILITIES as readonly string[]).includes(run.capability ?? '')) return false;
  if (!(DELEGATE_TIERS as readonly string[]).includes(run.tier ?? '')) return false;
  return true;
}

/**
 * 分桶键 = normalizeTitleKey(title) + '|' + capability + '|' + tier。
 * 归一后为空的标题不可分桶，返回 null（调用方跳过）。注意：本键与内置名
 * 的名字归一保留键是两个空间，勿混用。
 */
export function makeLibraryBucketKey(
  title: string,
  capability: DelegateCapability,
  tier: DelegateTier,
): string | null {
  const normalized = normalizeTitleKey(title);
  if (!normalized) return null;
  return `${normalized}|${capability}|${tier}`;
}

/** 证据快照去掉 at 的中间形状（at 由 saveDeposit 在写入时冻结）。 */
export type DepositEvidenceDraft = Omit<SubAgentEvidence, 'at'>;

/** 命中触发器时产出的沉淀候选（尚未落盘；落盘裁决在 store）。 */
export interface BrainLibraryDepositCandidate {
  key: string;
  /** 自动命名 = 最近一次 completed 的原始标题。 */
  name: string;
  capability: DelegateCapability;
  tier: DelegateTier;
  trigger: 'batch' | 'repeat';
  evidence: DepositEvidenceDraft;
}

/** 取最近的若干条（最近在前）。 */
function sampleRecent<T>(entries: readonly T[], max: number): T[] {
  return entries.slice(-max).reverse();
}

function sampleTitles(entries: LibraryBucketState['entries'], max = SUB_AGENT_EVIDENCE_SAMPLE_TITLES_MAX): string[] {
  return sampleRecent(entries, max).map(entry => entry.title);
}

function sampleDelegateIds(entries: LibraryBucketState['entries'], max = SUB_AGENT_EVIDENCE_SAMPLE_DELEGATE_IDS_MAX): string[] {
  return sampleRecent(entries, max).map(entry => entry.delegateId);
}

/**
 * 窗口外条目出窗、整桶出窗即删桶。条目按完成序入桶、startedAt 不保证升
 * 序（乱序喂入）——不能拿桶首做「整桶在窗内」的短路，直接全量 filter。
 */
function pruneState(state: BrainLibraryEngineState, windowStart: number): void {
  const buckets = state.buckets as Map<string, LibraryBucketState>;
  for (const [key, bucket] of buckets) {
    const kept = bucket.entries.filter(entry => entry.startedAt >= windowStart);
    if (kept.length === 0) {
      buckets.delete(key);
      continue;
    }
    bucket.entries = kept;
  }
}

/** 超桶数保护上限按最久未更新淘汰（内存保护，非产品上限）。 */
function enforceBucketCap(state: BrainLibraryEngineState): void {
  const buckets = state.buckets as Map<string, LibraryBucketState>;
  const max = state.params.maxTrackedKeys;
  if (buckets.size <= max) return;
  const byOldest = [...buckets.values()].sort((a, b) => a.lastUpdatedAt - b.lastUpdatedAt);
  for (const bucket of byOldest) {
    if (buckets.size <= max) break;
    buckets.delete(bucket.key);
  }
}

/**
 * 喂入一条运行观察，返回命中的沉淀候选（未命中返回 null）。观察时刻取
 * run.startedAt（引擎无时钟，纯函数语义）；state 就地更新。同一触发器
 * 门槛被继续超越时会再次产出候选（如 batch 第 6 件），真正的同键去重由
 * store.saveDeposit 在锁内裁决——引擎不持有落盘结果的状态。
 *
 * 注意（卡 C 审查 P2-d）：本函数对 delegateId **不幂等**——同一
 * delegateId 喂两次会计入两次；从 delegate-log.jsonl 重建时每个 id 只喂
 * 一次且跳过 correction 行（详见文件头「给卡 E 接线者」）。
 */
export function observeDelegateRun(
  state: BrainLibraryEngineState,
  run: DelegateRunObservation,
): BrainLibraryDepositCandidate | null {
  // 防御性复核：调用方应已过滤，这里用同一判定兜底（便宜且保证引擎自洽）。
  if (!isCountableDelegateRun(run)) return null;
  const capability = run.capability as DelegateCapability;
  const tier = run.tier as DelegateTier;
  const key = makeLibraryBucketKey(run.title!, capability, tier)!;
  const observationAt = run.startedAt;
  pruneState(state, observationAt - state.params.windowDays * DAY_MS);

  const buckets = state.buckets as Map<string, LibraryBucketState>;
  let bucket = buckets.get(key);
  const depositName = sanitizeDepositName(run.title!); // 候选名与落盘名同源（trim + 剥 \p{C}，卡 C 审查 P2-c）
  if (!bucket) {
    bucket = { key, name: depositName, capability, tier, lastUpdatedAt: observationAt, entries: [] };
    buckets.set(key, bucket);
  }
  bucket.name = depositName; // 最近一次 completed 的清洗后标题（自动命名）
  bucket.lastUpdatedAt = observationAt;
  bucket.entries.push({
    delegateId: run.delegateId,
    title: run.title!,
    sessionId: run.sessionId,
    turnId: run.turnId,
    startedAt: observationAt,
  });
  enforceBucketCap(state);

  // 触发器一（batch）：同一 turnId 内同桶 completed ≥ batchMinCompleted。
  // 同回合信号更强，先判；turnId 缺失的记录不参与批次归约。
  if (run.turnId) {
    const turnEntries = bucket.entries.filter(entry => entry.turnId === run.turnId);
    if (turnEntries.length >= state.params.batchMinCompleted) {
      return {
        key,
        name: bucket.name,
        capability,
        tier,
        trigger: 'batch',
        evidence: {
          trigger: 'batch',
          completedCount: turnEntries.length,
          windowDays: 0,
          batchTotal: turnEntries.length,
          sampleTitles: sampleTitles(turnEntries),
          sampleDelegateIds: sampleDelegateIds(turnEntries),
        },
      };
    }
  }

  // 触发器二（repeat）：窗口内不同 sessionId ≥ repeatMinSessions 且累计
  // completed ≥ repeatMinCompleted。
  const sessionIds = new Set(bucket.entries.map(entry => entry.sessionId).filter(id => typeof id === 'string' && id.length > 0));
  if (
    bucket.entries.length >= state.params.repeatMinCompleted
    && sessionIds.size >= state.params.repeatMinSessions
  ) {
    return {
      key,
      name: bucket.name,
      capability,
      tier,
      trigger: 'repeat',
      evidence: {
        trigger: 'repeat',
        completedCount: bucket.entries.length,
        sessionCount: sessionIds.size,
        windowDays: state.params.windowDays,
        sampleTitles: sampleTitles(bucket.entries),
        sampleDelegateIds: sampleDelegateIds(bucket.entries),
      },
    };
  }
  return null;
}

/** 沉淀资格裁决的输入：同层文件里的现存条目视图 + 墓碑列表。 */
export interface LibraryEntriesView {
  agents: ReadonlyArray<{ key?: string; name: string; layer: SubAgentLayer }>;
  /** 墓碑键列表（被删除条目的分桶键）。 */
  dismissed: readonly string[];
}

export type DepositIneligibilityReason =
  | 'dismissed'      // 删除写墓碑，同键不再沉淀
  | 'duplicate-key'  // 同键已有条目，不出新
  | 'reserved-name'  // 名字撞内置保留名（按名字归一键判定）
  | 'duplicate-name' // 同层已有同名条目，跳过
  | 'empty-name'     // 落盘名清洗后为空（trim/剥 \p{C} 后无剩），不沉淀（store 在锁内直接跳过，不进 evaluateDepositEligibility）
  | 'unpublishable-name'; // 落盘名不可发布（isPublishableSubAgentName：含保留序列/清洗改写/超长），不沉淀（store 在锁内直接跳过，不进 evaluateDepositEligibility；沉淀了也进不了目录）

export type DepositEligibility =
  | { eligible: true }
  | { eligible: false; reason: DepositIneligibilityReason };

/**
 * 沉淀资格的纯判定（去重 / 墓碑 / 保留键 / 同层重名）。store.saveDeposit
 * 在锁内用文件现值重跑同一判定作为最终裁决；这里集中规则供调用方预判
 * 与测试。判定顺序即优先级：墓碑最强（删过的永不复活），其次同键去重、
 * 保留名、同层重名。
 *
 * POO-608：保留名的比对面经 `options.officialNames` 传入（生效官方清单，
 * C4 接线后由调用方现查；缺省回落兜底两条——BUILTIN_SUB_AGENT_NAMES 经
 * fallbackNames 传入，R3 解环后比较单源在 normalize.ts）。
 */
export function evaluateDepositEligibility(
  candidate: { key: string; name: string; layer: 'personal' | 'project' },
  library: LibraryEntriesView,
  options?: { officialNames?: readonly string[] },
): DepositEligibility {
  if (library.dismissed.includes(candidate.key)) return { eligible: false, reason: 'dismissed' };
  if (library.agents.some(agent => agent.key === candidate.key)) return { eligible: false, reason: 'duplicate-key' };
  if (isReservedSubAgentName(candidate.name, options?.officialNames, BUILTIN_SUB_AGENT_NAMES)) return { eligible: false, reason: 'reserved-name' };
  if (library.agents.some(agent => agent.layer === candidate.layer && agent.name === candidate.name)) {
    return { eligible: false, reason: 'duplicate-name' };
  }
  return { eligible: true };
}
