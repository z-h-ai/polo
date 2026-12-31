/**
 * POO-560 脑库（POO-554 线卡 E）— 主进程接线：活的读 resolver、结算观察
 * 喂引擎、沉淀写与每回合目录
 *
 * POO-610（C3 来源解耦）改版后的面貌：可见性只看 `source`（isSubAgentVisible
 * ——客户端不再读 `brainLibrary.deposit`）；resolver 与目录函数不再要
 * scope 与开关；具名引用面 = 生效官方在前（C4 的 listEffectiveOfficialSub
 * Agents，含内置兜底）＋未被遮蔽的启用自建在后（user-store 设备级文件）；
 * 沉淀条目退出解析与目录（一期整个关掉自动攒——旧 v1 文件只读不迁移不显
 * 示）。本模块现在承担三块：
 *
 * - resolver（给协调器的 listLibraryAgents，{@link createBrainLibraryAgents
 *   Resolver} 无参）：**活的读**——闭包内每次调用现查官方清单（缓存文件按
 *   (路径,mtime,size) 判新鲜）与自建文件（user-store 读缓存），不捕快照：
 *   清单同步或自建增删停后，下一次 dispatch 即按新状态解析，协调器不重建
 *   （清单与自建都不写 adminDelegatePolicy，静态守卫钉住）。同名遮蔽：官
 *   方在前自建在后取首个命中，同名自建在解析面整条剔除（列表面 C5a 标
 *   shadowed:true）。返回值由协调器做逐条形状校验（注入依赖不信任）。
 * - 每回合目录（{@link buildSubAgentCatalogForTurn({ readOnlyNote })}）：
 *   只装启用的自建条目（formatSubAgentCatalog 自过滤），readOnlyNote 由
 *   调用方用 isDelegateReadOnlyGate 换算传入（与派发处同源）。整体
 *   try/catch，意外降级 undefined，绝不打断回合 prep。
 * - 结算观察 → 沉淀引擎（POO-608 一期关停后**没有生产调用方**：Session
 *   Manager 已不再喂引擎；导出保留供旧 RPC 与测试，R1 退役时一并删）。
 *   引擎状态按**写入目标**各持一份（状态键 = 层 + (accountId, product
 *   SpaceId, workspaceId[, projectId])）；observeDelegateRun 对 delegateId
 *   不幂等：进程内 Set 记已喂 id，每 id 只喂一次。沉淀写（writeDeposit
 *   Candidate）先预判省锁、saveDeposit 锁内重判；保留名比对面**动态**
 *   （officialSubAgentNameKeys，C4 移交①）；失败只落一条 diag（固定机器
 *   词，脱路径），绝不抛进回合。
 */

import { machineWordDiagSummary, pathlessDiagSummary, writeDiagEvent } from '@polo-ai/shared/diagnostics';
import type { DelegateLogEntry } from '@polo-ai/shared/agent/delegate/log';
import { resolveDelegateRuntimeParams } from '@polo-ai/shared/agent/delegate/runtime-params';
import {
  evaluateDepositEligibility,
  createBrainLibraryEngineState,
  isCountableDelegateRun,
  observeDelegateRun,
  type BrainLibraryDepositCandidate,
  type BrainLibraryEngineState,
  type DelegateRunObservation,
  type LibraryEngineParams,
} from '@polo-ai/shared/agent/delegate/library/engine';
import { listEffectiveOfficialSubAgents, officialSubAgentNameKeys } from '@polo-ai/shared/agent/delegate/library/official';
import { isPublishableSubAgentName, isSubAgentVisible } from '@polo-ai/shared/agent/delegate/library/normalize';
import { listUserSubAgents } from '@polo-ai/shared/agent/delegate/library/user-store';
import { formatSubAgentCatalog } from '@polo-ai/shared/agent/delegate/library/catalog';
import {
  BRAIN_LIBRARY_PROJECT_ID_PATTERN,
  listAgents,
  saveDeposit,
  type BrainLibraryLayer,
} from '@polo-ai/shared/agent/delegate/library/store';
import type { SubAgentDefinition, SubAgentScopeStamp } from '@polo-ai/shared/agent/delegate/library/types';
import { isRuntimeOfflineReadOnly } from '../runtime/product-space-executions';

// ============================================================
// 可信 scope 推导（fail-closed）
// ============================================================

/** 会话侧的 scope 戳来源（ManagedSession 的不可变绑定 + 工作区 id/root）。 */
export interface BrainLibrarySessionScopeInput {
  accountId?: string | null;
  productSpaceId?: string | null;
  projectId?: string | null;
  /** managed.workspace.id。 */
  workspaceId?: string | null;
  /** managed.workspace.rootPath（项目层读写必需；个人层不用）。 */
  workspaceRoot?: string | null;
}

/** 推导出的可信 scope：写入目标层 + 该层的戳（个人层戳不带 projectId）。 */
export interface TrustedBrainLibraryScope {
  layer: BrainLibraryLayer;
  scope: SubAgentScopeStamp;
}

/**
 * 从会话不可变戳推导可信 scope（fail-closed）：accountId 与 productSpaceId
 * 都是非空字符串才可信（缺一 → null，调用方退化为只有内置）；workspaceId
 * 必须非空（两层读写都要）；有非空 projectId → 项目层（戳带 projectId），
 * 否则个人层（戳不带 projectId——两层戳口径不同）。E 审查收口（P2-1）：
 * projectId 还要过 {@link BRAIN_LIBRARY_PROJECT_ID_PATTERN} 形状校验——
 * 非法形状（会话戳被污染/旧数据）的项目会话视为**无项目层**（回落个人
 * 层），不带 projectId 进 store：store 的路径守卫对非法 id 抛错，那会把
 * 结算路径的每个沉淀候选都打成 save_failed diag、把回合 prep 打断，全是
 * 调用方数据态不该有的噪声。
 */
export function deriveTrustedBrainLibraryScope(input: BrainLibrarySessionScopeInput): TrustedBrainLibraryScope | null {
  if (typeof input.accountId !== 'string' || !input.accountId) return null;
  if (typeof input.productSpaceId !== 'string' || !input.productSpaceId) return null;
  if (typeof input.workspaceId !== 'string' || !input.workspaceId) return null;
  if (typeof input.projectId === 'string' && input.projectId && BRAIN_LIBRARY_PROJECT_ID_PATTERN.test(input.projectId)) {
    return {
      layer: 'project',
      scope: {
        accountId: input.accountId,
        productSpaceId: input.productSpaceId,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
      },
    };
  }
  return {
    layer: 'personal',
    scope: {
      accountId: input.accountId,
      productSpaceId: input.productSpaceId,
      workspaceId: input.workspaceId,
    },
  };
}

// ============================================================
// 引擎状态（按写入目标各持一份）
// ============================================================

/**
 * 引擎状态注册表：键 = 层 + (accountId, productSpaceId, workspaceId[,
 * projectId])。跨会话共享（触发器二的「窗口内 ≥3 会话」要靠同键不同会话
 * 的喂入累计），项目会话与非项目会话不共用一份（引擎文件头「给卡 E 接线
 * 者」）。进程内保存，不做 jsonl 重建。E 审查收口（P3）：闲置淘汰——长
 * 生命周期主进程里每个访问过的 (账号, 空间, 工作区[, 项目]) 组合都会留一
 * 份状态，按最后活跃时间超 {@link ENGINE_STATE_IDLE_EVICT_MS} 淘汰（内存
 * 保护：再也不会被访问的组合不留状态；淘汰线大于 30 天观察窗——窗口内
 * 的证据永不因淘汰丢失，弃掉的只是窗口内已全部出窗的陈旧累计）。
 */
const engineStates = new Map<string, BrainLibraryEngineState>();
const engineStateLastActiveAt = new Map<string, number>();
/**
 * 引擎状态闲置淘汰线：31 天无喂入即弃（F 审查收口 P2-5：行为修复，不是
 * 内存微调——旧值 24h 会掐灭「隔天用一次」用户的 repeat 触发器：每次喂
 * 入间隔 ~24h，状态刚攒下跨会话累计就在下次喂入前被淘汰清零，30 天观察
 * 窗内「≥3 会话」永远凑不齐；淘汰线必须**大于**观察窗）。31 天闲置意味
 * 着窗口内证据已全部出窗，弃掉不丢任何还能命中触发器的累计——内存保护
 * 且不丢窗口内证据。
 */
const ENGINE_STATE_IDLE_EVICT_MS = 31 * 24 * 60 * 60 * 1000;

function libraryStateKey(trusted: TrustedBrainLibraryScope): string {
  return [
    trusted.layer,
    trusted.scope.accountId,
    trusted.scope.productSpaceId,
    trusted.scope.workspaceId,
    trusted.scope.projectId ?? '',
  ].join('\u0000');
}

/** 淘汰超时未活跃的引擎状态（每次取状态时顺手扫一遍；键数量 = 已见组合数，量小）。 */
function evictIdleEngineStates(now: number): void {
  for (const [key, lastActiveAt] of engineStateLastActiveAt) {
    if (now - lastActiveAt >= ENGINE_STATE_IDLE_EVICT_MS) {
      engineStates.delete(key);
      engineStateLastActiveAt.delete(key);
    }
  }
}

/**
 * 取（或建）该写入目标的引擎状态。参数取生效值（resolveDelegateRuntimeParams
 * 的解析结果，含环境覆盖；引擎缺省工厂只读参数表默认，不吃覆盖）；测试可
 * 用 overrides 收紧门槛（只在状态首次创建时生效——键已存在则沿用现状态）。
 */
function engineStateFor(
  trusted: TrustedBrainLibraryScope,
  overrides?: Partial<LibraryEngineParams>,
): BrainLibraryEngineState {
  const key = libraryStateKey(trusted);
  const now = Date.now();
  evictIdleEngineStates(now);
  let state = engineStates.get(key);
  if (!state) {
    const params = resolveDelegateRuntimeParams();
    state = createBrainLibraryEngineState({
      batchMinCompleted: params.libraryBatchMinCompleted,
      repeatMinSessions: params.libraryRepeatMinSessions,
      repeatMinCompleted: params.libraryRepeatMinCompleted,
      windowDays: params.libraryWindowDays,
      ...overrides,
    });
    engineStates.set(key, state);
  }
  engineStateLastActiveAt.set(key, now);
  return state;
}

/**
 * 已喂过引擎的 delegateId（observeDelegateRun 对 id 不幂等，每 id 只喂一
 * 次；迟到 correction 关联行同 id，天然被挡）。进程内 Set：不做日志重建，
 * 跨重启从零开始（v1 已知边界，见文件头）。id 由协调器生成（时间戳+随机）
 * 或出场② 编排指定，同进程内不重复。
 */
const observedDelegateIds = new Set<string>();

// ============================================================
// resolver（协调器 listLibraryAgents 注入）
// ============================================================

/**
 * 本会话的脑库 resolver（POO-610 C3 起**无参**、生效官方在前）：协调器把
 * 返回清单当权威面（同名取首个命中），本函数保证顺序语义——
 *
 * 1. `listEffectiveOfficialSubAgents()`（C4，活的读：下发清单生效时是下发
 *    条目、未配置/回落时是内置两条，条目 layer 恒 'builtin'）在前；
 * 2. 启用的自建条目（设备级 user-store，listUserSubAgents 读缓存）在后，
 *    名字与官方条目**同名**的（Exact-name 遮蔽——协调器按原名精确匹配取
 *    首个命中，同名自建永远轮不到）经 {@link excludeOfficialShadowed} 整条
 *    剔除（C5a 的列表面给它们标 `shadowed:true`，解析面直接不给；每回合
 *    目录共用同一个过滤，R1）；停用的不进（isSubAgentVisible 同尺）。
 *
 * 活读：官方清单与自建文件都按调用时现查（两者都有进程内 stat 缓存，不
 * 做无缓存 I/O）——会话进行中清单同步或自建增删停，下一次 dispatch 即按
 * 新状态解析；协调器不重建（清单不经 setAdminDelegatePolicy，静态守卫钉
 * 住）。沉淀条目（source 'deposit'）不再出现——一期整个关掉自动攒（旧
 * v1 行只读不显示不可引用）。
 */
export function createBrainLibraryAgentsResolver(): () => readonly SubAgentDefinition[] {
  return () => {
    const official = listEffectiveOfficialSubAgents();
    const unshadowedUsers = excludeOfficialShadowed(listUserSubAgents().agents.filter(def => isSubAgentVisible(def)));
    return [...official, ...unshadowedUsers];
  };
}

// ============================================================
// 每回合目录（ChatOptions.subAgentCatalog）
// ============================================================

/**
 * 官方同名遮蔽的共用过滤（C3 审查 R1：resolver 与每回合目录**同一把尺**，
 * 两处不得漂移）：剔除名字与生效官方清单条目相同的定义。Exact-name 遮蔽
 * 的语义在解析面本就成立（协调器按名取首个命中，官方在前永远轮不到同名
 * 自建）；目录若把同名自建行印出来，模型会按自建行选人、派发却拿到官方
 * 定义——所以目录侧同样整条剔除。每次调用现查（official.ts 活读缓存，
 * 下发清单变化下一回合即生效）。
 */
function excludeOfficialShadowed(agents: readonly SubAgentDefinition[]): SubAgentDefinition[] {
  const officialNames = new Set(listEffectiveOfficialSubAgents().map(def => def.name));
  return agents.filter(def => !officialNames.has(def.name));
}

/**
 * 本回合的 <sub_agents> 目录块（base-agent 拼在消息尾部；POO-610 C3 改
 * 版）：只装**启用的自建条目**（formatSubAgentCatalog 自过滤官方/沉淀/停
 * 用——官方条目不进目录，由 C6 的 delegate 工具描述承载），且与 resolver
 * 共用同一把官方同名遮蔽过滤（{@link excludeOfficialShadowed}——下发官方
 * 同名条目后目录不再印自建行，R1），内部读 user-store。`readOnlyNote`
 * （计划/询问模式的只读小尾块）必须由调用方用 isDelegateReadOnlyGate 换
 * 算传入（SessionManager 的输入与派发处同源：agent.getPermissionMode() +
 * getPlanMode(managed.id)）。字节预算显式传
 * resolveDelegateRuntimeParams().libraryCatalogMaxBytes（生效值含环境覆
 * 盖；formatSubAgentCatalog 的缺省值是参数表默认，不吃覆盖）。无自建条
 * 目且非只读 → undefined（零字节，回合消息与从前完全相同）；只读时即便
 * 零条目也给信封＋只读行。整体 try/catch——目录是展示性附加面，任何意外
 * （存储损坏、盘错误）都只降级为 undefined，绝不打断回合 prep。
 */
export function buildSubAgentCatalogForTurn(input: {
  /** 计划/询问模式为 true：条目行之后追加只读说明行（零条目时信封内只有这一行）。 */
  readOnlyNote?: boolean;
} = {}): string | undefined {
  try {
    const users = excludeOfficialShadowed(listUserSubAgents().agents);
    const maxBytes = resolveDelegateRuntimeParams().libraryCatalogMaxBytes;
    return formatSubAgentCatalog(users, maxBytes, { readOnlyNote: input.readOnlyNote === true }) || undefined;
  } catch {
    return undefined; // 展示面降级：不抛进回合 prep
  }
}

// ============================================================
// 结算观察 → 引擎 → 沉淀写
// ============================================================

/** DelegateLogEntry → 引擎观察的投影（tier 取解析后的 tierResolved）。 */
function toRunObservation(entry: DelegateLogEntry): DelegateRunObservation {
  return {
    delegateId: entry.delegateId,
    kind: entry.kind,
    status: entry.status,
    ...(entry.correction !== undefined ? { correction: entry.correction } : {}),
    ...(entry.agent !== undefined ? { agent: entry.agent } : {}),
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    ...(entry.capability !== undefined ? { capability: entry.capability } : {}),
    tier: entry.tierResolved,
    ...(entry.turnId !== undefined ? { turnId: entry.turnId } : {}),
    ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
    startedAt: entry.startedAt,
  };
}

/**
 * 一条 diag 落脑库写失败（只有抛错才落；三态静默）。字段走
 * diag-log 的 EVENT_FIELDS 白名单（brain_library_write：count = 受影响
 * 条目数，errorSummary = 机器可读原因）。E 审查收口（P2-2）：errorSummary
 * 过 {@link pathlessDiagSummary}（先例 handlers/rpc/files.ts 的
 * attachment_store_failed）——store 的抛错消息带完整文件路径（个人层是
 * 哈希名，项目层路径含**用户自取的工作区/文件夹名**），反馈包不得携带；
 * 含路径分隔符的 message 整体省略，只留 errno/syscall 机器词。F 审查收口
 * （P3）：save_failed 再进一步——**message 一概不透传**（store 写侧校验
 * 消息内嵌条目名——任务标题派生物，如 "deposit evidence for "<标题>""，
 * 无分隔符的 message 会被 pathless 原样放过），固定机器词
 * {@link machineWordDiagSummary} + errno/syscall。
 */
function writeBrainLibraryDiag(
  outcome: 'save_failed' | 'observe_failed',
  error: unknown,
  count = 1,
): void {
  try {
    const errorSummary = outcome === 'save_failed'
      ? machineWordDiagSummary('save_failed', error)
      : pathlessDiagSummary(error instanceof Error ? error.message : String(error), error);
    writeDiagEvent({ event: 'brain_library_write', outcome, count, errorSummary });
  } catch {
    // diag 绝不反噬调用方（同 SessionManager 的 emitDiagEvent 姿态）。
  }
}

/**
 * 沉淀写（主线程省锁）：listAgents + evaluateDepositEligibility 先判——
 * 常见数据态（同键去重 / 同层重名 / 内置保留名 / 不可发布名）不进锁；
 * 墓碑列表只有 saveDeposit 锁内现值可见，预判放行的墓碑命中由锁内重判跳
 * 过（多一次锁读，正确性不受影响）。E 审查收口（P3）：不可发布名预判
 * （isPublishableSubAgentName，与 catalog 下发同一把尺）——saveDeposit 锁
 * 内也会以 unpublishable-name 跳过，预判省掉这次锁读。整段 try/catch：抛
 * 错只写 diag（条数/原因），绝不抛进回合；saveDeposit 返回 skipped 是数
 * 据态（含锁内墓碑/重判），静默。
 */
function writeDepositCandidate(
  candidate: BrainLibraryDepositCandidate,
  trusted: TrustedBrainLibraryScope,
  workspaceRoot: string | undefined,
): void {
  try {
    // POO-610（C4 审查移交①，写侧保留名动态化）：保留名比对面改为**动态**
    // ——生效官方清单的名字（下发清单生效时是官方名；未配置/回落时
    // officialSubAgentNameKeys 返回内置两条名，与旧口径逐字节一致）。预判
    // 与锁内重判共用一次现查，保证两道判定同一时刻的同一份名单。引擎
    // （evaluateDepositEligibility/saveDeposit）本卡不改签名——二期复用；
    // 传参由本调用方补齐。
    const officialNames = officialSubAgentNameKeys();
    const existing = listAgents(trusted.layer, trusted.scope, workspaceRoot);
    const eligibility = evaluateDepositEligibility(
      { key: candidate.key, name: candidate.name, layer: trusted.layer },
      { agents: existing, dismissed: [] },
      { officialNames },
    );
    if (!eligibility.eligible) return; // 数据态：静默
    if (!isPublishableSubAgentName(candidate.name)) return; // 数据态：锁内也会跳，预判省锁
    const outcome = saveDeposit({
      layer: trusted.layer,
      scope: trusted.scope,
      ...(trusted.layer === 'project' ? { workspaceRoot } : {}),
      title: candidate.name,
      capability: candidate.capability,
      tier: candidate.tier,
      evidence: candidate.evidence,
      officialNames,
    });
    if (outcome.status === 'skipped') return; // 锁内重判不过：数据态，静默
  } catch (error) {
    writeBrainLibraryDiag('save_failed', error);
  }
}

export interface ObserveDelegateSettlementInput extends BrainLibrarySessionScopeInput {
  /** appendLog 钩子落盘的那条终态记录（含迟到 correction 关联行）。 */
  entry: DelegateLogEntry;
  /** 生效开关（现查；关 → 三态静默之一，不喂不写不 diag）。 */
  depositEnabled: () => boolean;
  /**
   * 引擎参数覆盖（测试收紧触发门槛用；只在该写入目标的状态**首次创建**
   * 时生效——同键状态已存在则沿用）。生产不传：取生效参数。
   */
  engineParamsOverrides?: Partial<LibraryEngineParams>;
}

/**
 * 结算观察入口（SessionManager appendLog 钩子调用）：开关关 / 无可信
 * scope 静默返回；不计数行（kind/status/correction/带 agent——引擎也会
 * 拒，这里先挡）不进 Set 不喂引擎；已喂过的 delegateId 直接返回
 * （observeDelegateRun 对 id 不幂等）。E 审查收口（P3）：Set 只记**可计
 * 数**行——failed/cancelled 等行本来就计不进证据，记进 Set 只会让集合随
 * 进程寿命无界增长（内存保护）；迟到 correction 关联行不可计数，天然被
 * 挡在 Set 之前。引擎产出候选后离线只读静默（不写盘）、否则走沉淀写
 * （try/catch + diag）。绝不抛错——本函数在回合的结算路径上；观察者自身
 * 的意外落一条 observe_failed diag（先例 turn_runtime_hook_failed：毒化
 * 的观察者是值得留痕的 bug，但绝不反噬被观察的路径）。
 */
export function observeDelegateSettlement(input: ObserveDelegateSettlementInput): void {
  try {
    if (!input.depositEnabled()) return; // 开关关：静默（不喂不写不 diag）
    const trusted = deriveTrustedBrainLibraryScope(input);
    if (!trusted) return; // 无可信 scope：静默
    const observation = toRunObservation(input.entry);
    if (!isCountableDelegateRun(observation)) return; // 不计数行：不进 Set 不喂引擎
    if (observedDelegateIds.has(observation.delegateId)) return; // 每 id 只喂一次
    observedDelegateIds.add(observation.delegateId);
    const state = engineStateFor(trusted, input.engineParamsOverrides);
    const candidate = observeDelegateRun(state, observation);
    if (!candidate) return;
    if (isRuntimeOfflineReadOnly()) return; // 离线只读：静默（窗口内证据留在内存，不落盘）
    writeDepositCandidate(candidate, trusted, input.workspaceRoot ?? undefined);
  } catch (error) {
    // 兜底（引擎纯函数不抛，能到这里的是投影/注册表的意外）：结算路径绝
    // 不能被脑库打断——吞掉异常，只留一条 observe_failed diag 供事后排查。
    writeBrainLibraryDiag('observe_failed', error);
  }
}

// ============================================================
// 测试辅助
// ============================================================

/**
 * 测试专用：清空引擎状态注册表与已喂 id 集合（沙箱间互不串味；生产进程
 * 不调用）。生效参数缓存的清理由 runtime-params 自己的测试钩子负责。
 */
export function resetBrainLibraryServiceForTests(): void {
  engineStates.clear();
  engineStateLastActiveAt.clear();
  observedDelegateIds.clear();
}
