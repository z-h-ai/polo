/**
 * POO-560 脑库（POO-554 线卡 E）— 主进程接线：可信 scope 推导、活的读
 * resolver、结算观察喂引擎、沉淀写与每回合目录
 *
 * 卡 B 的协调器已把具名引用解析留了 {@link DelegateCoordinatorDeps.listLibraryAgents}
 * 注入缝（缺省恒空数组＝只有内置可引用），卡 C 的存储（store.ts 两层文件）
 * 与沉淀引擎（engine.ts 纯函数）和卡 D 的目录格式化（catalog.ts）都已
 * 在位；本模块把它们接到主进程的会话真值上：
 *
 * - 可信 scope（Plan §3 fail-closed）：从 ManagedSession 的**不可变戳**
 *   推导——accountId 与 productSpaceId 都是非空字符串才可信（缺一返回
 *   null，读写全部退化为只有内置）；有 projectId 是项目会话 → 写读项目
 *   层（scope 带 projectId），否则个人层（scope 不带 projectId——两层
 *   戳口径不同，个人层戳无 projectId）；workspaceId 取 managed.workspace.id。
 * - resolver（给协调器的 listLibraryAgents）：**活的读**——协调器按会话
 *   缓存，闭包内每次调用现读两层库文件（store 读有 (路径,mtime,size) 进
 *   程内缓存，不做无缓存 I/O），不捕快照：沉淀落盘后无需重建协调器即可
 *   引用。开关门控归 resolver（`brainLibrary.deposit !== true` → 空数
 *   组）；resolver 自过滤（scope 戳不符/墓碑/坏形状由 store 读侧当不存在，
 *   内置保留名在本层再滤一道）并按名去重；返回顺序 = 项目层在前、个人层
 *   在后（协调器取首个命中——项目层遮个人层，与目录块同名去重同优先级）。
 * - 结算观察：SessionManager 的 appendLog 钩子（每个 delegate 出口恰好
 *   一次落盘的那条终态记录）喂 {@link observeDelegateRun}。字段投影：
 *   kind/status/correction/agent（原值）/title/capability（钉档后生效
 *   值——已知口径：受限模式沉淀出的定义都是只读）/sessionId/startedAt
 *   直接取；tier 用 tierResolved（解析后的生效档，不是请求档）。引擎状态
 *   按**写入目标**各持一份（引擎文件头「给卡 E 接线者」）：状态键 = 层 +
 *   (accountId, productSpaceId, workspaceId[, projectId])——项目会话与
 *   非项目会话不共用（混用会把证据喂错层）。observeDelegateRun 对
 *   delegateId 不幂等：进程内 Set 记已喂 id，每 id 只喂一次（迟到的
 *   correction 关联行同 id，天然被 Set 挡住）。v1 已知边界：不做
 *   delegate-log.jsonl 历史重建，跨重启的 30 天窗口从零累计——触发变慢，
 *   不会误触发（引擎文件头同口径）。
 * - 沉淀写（Plan §2.2：写入时机只有沉淀创建）：引擎产出候选后先在主线程
 *   预判（listAgents + evaluateDepositEligibility，省锁——常见的数据态
 *   去重/墓碑/重名不进锁），过了才 saveDeposit（store 在锁内用磁盘现值
 *   重跑同一判定作最终裁决；墓碑列表只有锁内现值可见，预判放行的墓碑命
 *   中由 saveDeposit 跳过，正确性不受影响）。saveDeposit/deleteAgent 调
 *   用整段 try/catch：失败只写一条 diag（条数与原因，机器字段），绝不抛
 *   进回合。离线只读（isRuntimeOfflineReadOnly）不写盘。已知形态备案
 *   （换账号，与 handlers/brain-library.ts 管理面同口径）：同工作区同项
 *   目的库文件戳含 accountId——第二个账号**写侧**（saveDeposit 锁内直读
 *   磁盘）见戳不符档抛错 → save_failed diag + 条目不落；**读侧**当不存
 *   在（resolver/目录空）。这是 store「绝不静默覆盖戳不符文件」铁律的
 *   数据面，不是故障；条目归还前账号即可恢复可见。
 * - 三态静默：开关关 / 无可信 scope / 离线只读都**不写 diag**（数据态，
 *   不是故障）；只有写入抛错与观察者自身的意外才落 diag。
 * - 三态静默：开关关 / 无可信 scope / 离线只读都**不写 diag**（数据态，
 *   不是故障）；只有写入抛错与观察者自身的意外才落 diag。
 * - 每回合目录（Plan §3）：开关开 + scope 可信 + 沉淀列表非空时，
 *   ChatOptions.subAgentCatalog = formatSubAgentCatalog(条目,
 *   resolveDelegateRuntimeParams().libraryCatalogMaxBytes)——第二参**显
 *   式传**：函数缺省值取参数表默认（不吃环境覆盖），生效值（含
 *   POLO_DELEGATE_RUNTIME_PARAMS 覆盖）必须由调用方传入。空列表/关/不可
 *   信 → undefined（零字节，回合消息与从前完全相同）。
 *
 * 管理面 RPC（brainLibrary:list / :delete）卡 F 已落地：错误码映射与窗口
 * scope 推导在 apps/electron/src/main/handlers/brain-library.ts（复用本模
 * 块的 {@link listBrainLibraryEntriesForManagement} 读与
 * {@link deleteLibraryAgent} 受控删除包装）；后续项（渲染端库管理界面、
 * 错误码的用户文案）在卡 G。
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
import { isReservedSubAgentName } from '@polo-ai/shared/agent/delegate/library/builtin-agents';
import { isPublishableSubAgentName } from '@polo-ai/shared/agent/delegate/library/normalize';
import { formatSubAgentCatalog } from '@polo-ai/shared/agent/delegate/library/catalog';
import {
  BRAIN_LIBRARY_PROJECT_ID_PATTERN,
  deleteAgent,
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
// 两层读取与去重（resolver 与每回合目录共用）
// ============================================================

/**
 * 读本会话可信 scope 可见的沉淀条目：项目层在前、个人层在后；同名只保留
 * 首个（项目层遮个人层——协调器取首个命中，目录块同名去重同优先级）；内
 * 置保留名整条滤掉（沉淀引擎已拒绝保留名，这里防手改/外工具写入的档）。
 * store 读侧已把 scope 戳不符/墓碑条目/坏形状行当不存在（读三态一律空），
 * 这里不再重复。每次调用现读（store 有按 (路径,mtime,size) 的进程内缓存，
 * 不做无缓存 I/O）。
 */
function listReferenceableAgents(trusted: TrustedBrainLibraryScope, workspaceRoot: string | undefined): SubAgentDefinition[] {
  const agents: SubAgentDefinition[] = [];
  if (trusted.layer === 'project' && workspaceRoot) {
    agents.push(...listAgents('project', trusted.scope, workspaceRoot));
  }
  // 个人层读用剥掉 projectId 的戳（两层戳口径不同：个人层文件的项目归属
  // 字段不存在，store 读侧只校验 accountId/productSpaceId/workspaceId；
  // 显式剥除让「项目会话读个人层」与「非项目会话读个人层」走同一把尺）。
  agents.push(...listAgents('personal', {
    accountId: trusted.scope.accountId,
    productSpaceId: trusted.scope.productSpaceId,
    workspaceId: trusted.scope.workspaceId,
  }));
  const seenNames = new Set<string>();
  return agents.filter((def) => {
    if (isReservedSubAgentName(def.name)) return false;
    if (seenNames.has(def.name)) return false;
    seenNames.add(def.name);
    return true;
  });
}

// ============================================================
// resolver（协调器 listLibraryAgents 注入）
// ============================================================

/**
 * 造本会话的脑库 resolver（协调器按会话缓存，闭包活的读）：开关关（
 * `brainLibrary.deposit !== true`）或无可信 scope → 空数组（条目不可引
 * 用、不进目录；内置不受约束，协调器先查内置）。同步签名——store 读有
 * 缓存，不做无缓存 I/O。返回值由协调器做逐条形状校验（注入依赖不信任），
 * 这里只保证「库文件里合法的条目、过滤后按序返回」。
 */
export function createBrainLibraryAgentsResolver(input: BrainLibrarySessionScopeInput & {
  /** 生效开关（每调用现查；SessionManager 传 getAdminDelegatePolicy 的读取闭包）。 */
  depositEnabled: () => boolean;
}): () => readonly SubAgentDefinition[] {
  return () => {
    if (!input.depositEnabled()) return [];
    const trusted = deriveTrustedBrainLibraryScope(input);
    if (!trusted) return [];
    return listReferenceableAgents(trusted, input.workspaceRoot ?? undefined);
  };
}

// ============================================================
// 每回合目录（ChatOptions.subAgentCatalog）
// ============================================================

/**
 * 本回合的 <sub_agents> 目录块（base-agent 拼在消息尾部）：开关开 + scope
 * 可信 + 沉淀列表非空才返回（其余 undefined——零字节，回合消息与从前完全
 * 相同）。字节预算显式传 resolveDelegateRuntimeParams().libraryCatalogMaxBytes
 * （生效值含环境覆盖；formatSubAgentCatalog 的缺省值是参数表默认，不吃覆盖）。
 * E 审查收口（P2-1）：整体 try/catch——目录是展示性附加面，任何意外（坏
 * 输入形状、盘错误）都只降级为 undefined（字节与无库时相同），绝不打断
 * 回合 prep。
 */
export function buildSubAgentCatalogForTurn(input: BrainLibrarySessionScopeInput & {
  depositEnabled: () => boolean;
}): string | undefined {
  try {
    if (!input.depositEnabled()) return undefined;
    const trusted = deriveTrustedBrainLibraryScope(input);
    if (!trusted) return undefined;
    const agents = listReferenceableAgents(trusted, input.workspaceRoot ?? undefined);
    if (agents.length === 0) return undefined;
    const maxBytes = resolveDelegateRuntimeParams().libraryCatalogMaxBytes;
    return formatSubAgentCatalog(agents, maxBytes) || undefined;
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
  outcome: 'save_failed' | 'delete_failed' | 'observe_failed',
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
    const existing = listAgents(trusted.layer, trusted.scope, workspaceRoot);
    const eligibility = evaluateDepositEligibility(
      { key: candidate.key, name: candidate.name, layer: trusted.layer },
      { agents: existing, dismissed: [] },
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
// 管理面读（卡 F 的 brain-library:list）
// ============================================================

/**
 * 管理面的两层可见条目读（卡 F）：可见性与 resolver / 每回合目录**同一把
 * 尺**——reserved-name 过滤、项目层在前/个人层在后、跨层同名只留首个（项
 * 目层遮个人层）；在此之上补管理面的**层内顺序**：createdAt 降序（新在前）
 * 、同刻 id 升序兜底（稳定确定序——createdAt 同毫秒的沉淀不依赖文件行序）。
 * 调用方（RPC handler）拿到后按 layer 拆分出参；拆分不破坏「同名遮蔽」的
 * 可见性语义（被遮蔽的个人层条目本就不可引用，管理面也不展示）。F 审查
 * 收口（P2-1）：排序在本函数实现（文档三处 service:431 / handlers/
 * brain-library.ts / shared/brain-library-types.ts 同口径），resolver 与
 * 目录不改序（协调器取首个命中的遮蔽语义与层内序无关）。
 */
export function listBrainLibraryEntriesForManagement(
  trusted: TrustedBrainLibraryScope,
  workspaceRoot: string | undefined,
): SubAgentDefinition[] {
  const entries = listReferenceableAgents(trusted, workspaceRoot);
  // listReferenceableAgents 返回新数组（filter），就地排序不影响缓存。
  return entries.sort((a, b) => {
    if (a.layer !== b.layer) return a.layer === 'project' ? -1 : 1; // 项目层前、个人层后
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt; // 层内 createdAt 降序
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; // 同刻兜底：id 升序
  });
}

// ============================================================
// deleteAgent 的整段 try/catch 包装（管理面 RPC 在卡 F 复用）
// ============================================================

export type DeleteLibraryAgentOutcome =
  | { status: 'deleted' }
  | { status: 'not-found' }
  | { status: 'failed' };

/**
 * 删除沉淀条目（写墓碑）的受控包装：store.deleteAgent 整段 try/catch——
 * 不可用档抛错 → diag（delete_failed）+ failed；数据态（缺文件/损坏/
 * 条目不存在）→ not-found；成功 → deleted。scope/层/工作区根由调用方给
 * 出（卡 F 用 deriveTrustedBrainLibraryScope 推导并把 null 映射成
 * BRAIN_LIBRARY_SCOPE_REQUIRED；本模块不做错误码映射）。开关不门控删除
 * （产品裁决 4：开关关后管理面可查可删、文件不删）。
 */
export function deleteLibraryAgent(input: {
  layer: BrainLibraryLayer;
  scope: SubAgentScopeStamp;
  workspaceRoot?: string;
  id: string;
}): DeleteLibraryAgentOutcome {
  try {
    const outcome = deleteAgent({ layer: input.layer, scope: input.scope, workspaceRoot: input.workspaceRoot, id: input.id });
    return outcome.status === 'deleted' ? { status: 'deleted' } : { status: 'not-found' };
  } catch (error) {
    writeBrainLibraryDiag('delete_failed', error);
    return { status: 'failed' };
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
