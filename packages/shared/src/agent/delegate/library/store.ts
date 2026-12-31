/**
 * POO-558 脑库（POO-554 线卡 C）— 两层文件存储
 *
 * 个人层 `~/.polo-ai/brain-library/personal/<sha256(scopeKey)>.json`，
 * scopeKey = createProductSpaceContextKey(accountId, productSpaceId) +
 * '::' + workspaceId；项目层
 * `{workspaceRoot}/project-sessions/{projectId}/brain-library.json`（路径
 * 守卫同 project-skills/projection.ts 的姿态：projectId 过模式校验后
 * resolve，必须仍在该工作区的 project-sessions 目录之下）。文件形状见
 * types.ts 的 SubAgentLibraryFile（v=1 投影形状：layer/scope 戳/revision/
 * agents/dismissed）。
 *
 * 读三态（卡 C 审查）：缺文件 = 不存在；JSON 解析失败（含顶层非对象）=
 * 损坏；v≠1 / layer 或 scope 戳不符 / 顶层容器形状无法解释 = 不可用。
 * listAgents 对三态一律读作 []（不抛不删不落盘）；写路径（saveDeposit /
 * deleteAgent）在锁内**直读磁盘**现值（绕过读缓存，先例
 * remembered-grants-store 的 transact）区别对待：不可用 → 抛错拒绝写入
 * （绝不静默覆盖版本不符/戳不符的文件）；损坏 → 按空档重建，原档在写前
 * 一刻（校验全过后）改名保全 `<原名>.corrupt-<ts>`（同
 * remembered-grants-store 先例）；行级坏行 / 坏墓碑降级跳过，不整档
 * 判死。
 *
 * 写 = withCrossProcessFileLockSync + atomicWriteFileSync(0o600)（同
 * connectors/storage.ts 与 config/storage.ts 的先例）；写侧严格（落盘名
 * ≤60、证据快照枚举/形状/样例上限校验，违者调用方 bug 抛错），读侧宽容。
 * 读结果视为**不可变**：缓存对象与 listAgents 返回值都不许调用方就地改
 * 写——listAgents 返回数组副本；写路径拷贝构造 next 后在新对象上改，落
 * 盘成功才换缓存，写失败删缓存键并原样抛出（磁盘没变，下一读直读磁盘，
 * 防止读视图出现盘上不存在的幻影条目 / 重试恒 duplicate-key）。个人层
 * 目录以 0o700 创建（connectors 先例）。写入时机只有两个：沉淀创建
 * （saveDeposit）、删除写墓碑（deleteAgent）；listAgents 只读，绝不落盘。
 *
 * scope fail-closed：本模块只做形状与戳校验；可信戳的推导（ accountId+
 * productSpaceId 都有才可信、有 projectId 写项目层否则个人层、离线只读
 * 不沉淀）与开关判断在卡 E 的主进程接线里。
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { CONFIG_DIR } from '../../../config/paths.ts';
import { createProductSpaceContextKey } from '../../../product-spaces/context-key.ts';
import type { AccountId, ProductSpaceId } from '../../../product-spaces/ids.ts';
import { projectSessionStoreRoot } from '../../../sessions/session-storage.ts';
import {
  atomicWriteFileSync,
  stripBom,
  withCrossProcessFileLockSync,
} from '../../../utils/files.ts';
import {
  DELEGATE_CAPABILITIES,
  DELEGATE_TIERS,
  type DelegateCapability,
  type DelegateTier,
} from '../contract.ts';
import { capabilityBuiltinTools } from '../toolset.ts';
import {
  evaluateDepositEligibility,
  hasTrustedLibraryScope,
  makeLibraryBucketKey,
  type DepositEvidenceDraft,
  type DepositIneligibilityReason,
} from './engine.ts';
import { buildSubAgentBrief, isPublishableSubAgentName, sanitizeDepositName } from './normalize.ts';
import {
  SUB_AGENT_DEPOSIT_ID_PREFIX,
  SUB_AGENT_EVIDENCE_SAMPLE_DELEGATE_IDS_MAX,
  SUB_AGENT_EVIDENCE_SAMPLE_TITLES_MAX,
  SUB_AGENT_NAME_MAX_CHARS,
  type SubAgentDefinition,
  type SubAgentEvidence,
  type SubAgentLibraryFile,
  type SubAgentScopeStamp,
  type SubAgentToolSelection,
} from './types.ts';

/** 落盘层（内置不落盘）。 */
export type BrainLibraryLayer = 'personal' | 'project';

/**
 * POO-608：capability → 工具清单的展开（显式 custom 清单，不存 'all' 标记
 * ——沉淀与旧档都是「按档位」的旧口径，展开后口径与新形状对齐且 fail-
 * closed：以后新增内建工具不会悄悄混进来）。
 */
function toolsSelectionFromCapability(capability: DelegateCapability): SubAgentToolSelection {
  return { mode: 'custom', names: [...capabilityBuiltinTools(capability)] };
}

/**
 * projectId 的落盘模式。与 protocol/project-skills.ts 的
 * PROJECT_SKILL_PROJECT_ID_PATTERN 同值——在本模块本地声明是为了不把 zod
 * schema 链（shared 对 zod 只有 peerDependency）拖进 agent 依赖图；漂移由
 * store 测试钉住（两常量相等断言）。
 */
export const BRAIN_LIBRARY_PROJECT_ID_PATTERN =
  /^prj_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * 配置目录按调用时解析（而不是模块加载时钉死 CONFIG_DIR），使测试可以用
 * POLO_AI_CONFIG_DIR 指到临时目录而不受模块加载顺序影响（同
 * device-identity.ts / default-project-entry.ts 的先例）。
 */
function resolveLibraryConfigDir(): string {
  return process.env.POLO_AI_CONFIG_DIR || CONFIG_DIR;
}

/** 个人层 scopeKey = ContextKey(accountId, productSpaceId) + '::' + workspaceId。 */
export function personalLibraryScopeKey(scope: {
  accountId: string;
  productSpaceId: string;
  workspaceId: string;
}): string {
  return `${createProductSpaceContextKey(scope.accountId as AccountId, scope.productSpaceId as ProductSpaceId)}::${scope.workspaceId}`;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** 个人层文件路径：`<configDir>/brain-library/personal/<sha256(scopeKey)>.json`。 */
export function personalLibraryFilePath(scope: {
  accountId: string;
  productSpaceId: string;
  workspaceId: string;
}): string {
  return join(resolveLibraryConfigDir(), 'brain-library', 'personal', `${sha256Hex(personalLibraryScopeKey(scope))}.json`);
}

/**
 * 项目层路径守卫（照抄 project-skills/projection.ts:107-119 的姿态）：
 * projectId 先过模式校验，再取 projectSessionStoreRoot（内部还有
 * sanitizeSessionId 兜底），resolve 后必须仍在该工作区的
 * project-sessions 目录之下且父目录恰好是它——否则视为路径逃逸，拒绝。
 */
export function projectLibraryStoreRoot(workspaceRootPath: string, projectId: string): string {
  if (typeof projectId !== 'string' || !BRAIN_LIBRARY_PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error(`Invalid projectId for brain library: ${String(projectId)}`);
  }
  const storeRoot = projectSessionStoreRoot(workspaceRootPath, projectId);
  const expectedParent = resolve(workspaceRootPath, 'project-sessions');
  const parentWithSep = expectedParent.endsWith(sep) ? expectedParent : `${expectedParent}${sep}`;
  const resolvedStore = resolve(storeRoot);
  if (!resolvedStore.startsWith(parentWithSep) || dirname(resolvedStore) !== expectedParent) {
    throw new Error(`Brain library store root escaped workspace project-sessions: ${projectId}`);
  }
  return storeRoot;
}

/** 项目层文件路径：`{workspaceRoot}/project-sessions/{projectId}/brain-library.json`。 */
export function projectLibraryFilePath(workspaceRootPath: string, projectId: string): string {
  return join(projectLibraryStoreRoot(workspaceRootPath, projectId), 'brain-library.json');
}

interface LibraryLocations {
  filePath: string;
  lockDir: string;
}

function resolveLibraryLocations(
  layer: BrainLibraryLayer,
  scope: SubAgentScopeStamp,
  workspaceRoot?: string,
): LibraryLocations {
  if (!hasTrustedLibraryScope(scope)) {
    throw new Error('Brain library requires trusted scope stamps (accountId + productSpaceId)');
  }
  if (typeof scope.workspaceId !== 'string' || !scope.workspaceId) {
    throw new Error('Brain library requires scope.workspaceId');
  }
  if (layer === 'personal') {
    const hash = sha256Hex(personalLibraryScopeKey(scope));
    const root = join(resolveLibraryConfigDir(), 'brain-library');
    return { filePath: join(root, 'personal', `${hash}.json`), lockDir: join(root, 'locks', `${hash}.lock`) };
  }
  if (typeof scope.projectId !== 'string' || !scope.projectId) {
    throw new Error('Project-layer brain library requires scope.projectId');
  }
  if (typeof workspaceRoot !== 'string' || !workspaceRoot) {
    throw new Error('Project-layer brain library requires workspaceRoot');
  }
  const storeRoot = projectLibraryStoreRoot(workspaceRoot, scope.projectId);
  return { filePath: join(storeRoot, 'brain-library.json'), lockDir: join(storeRoot, '.brain-library.lock') };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 读侧行级宽容：坏形状的证据字段剥掉，条目本身保留（证据不参与解析）。 */
function parseEvidenceRow(raw: unknown): SubAgentEvidence | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (raw.trigger !== 'batch' && raw.trigger !== 'repeat') return undefined;
  if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return undefined;
  if (typeof raw.completedCount !== 'number' || !Number.isFinite(raw.completedCount)) return undefined;
  if (typeof raw.windowDays !== 'number' || !Number.isFinite(raw.windowDays)) return undefined;
  if (!Array.isArray(raw.sampleTitles) || !raw.sampleTitles.every(t => typeof t === 'string')) return undefined;
  // 卡 C 审查（读侧枚举/形状校验）：可选字段同样校验形状——坏形状整条
  // 证据弃用（该条目行随之降级，证据不参与解析但也不能带坏形状入内存）。
  if (raw.sessionCount !== undefined
    && (typeof raw.sessionCount !== 'number' || !Number.isInteger(raw.sessionCount) || raw.sessionCount < 1)) {
    return undefined;
  }
  if (raw.batchTotal !== undefined
    && (typeof raw.batchTotal !== 'number' || !Number.isInteger(raw.batchTotal) || raw.batchTotal < 1)) {
    return undefined;
  }
  if (raw.sampleDelegateIds !== undefined
    && (!Array.isArray(raw.sampleDelegateIds)
      || !raw.sampleDelegateIds.every(id => typeof id === 'string' && id.length > 0))) {
    return undefined;
  }
  return raw as unknown as SubAgentEvidence;
}

/** 读侧行级宽容：坏形状的条目行整行丢弃（同 connectors 的读宽容纪律）。 */
function parseAgentRow(raw: unknown, layer: BrainLibraryLayer): SubAgentDefinition | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.id !== 'string' || !raw.id) return undefined;
  if (typeof raw.name !== 'string' || !raw.name) return undefined;
  // 卡 C 审查（读侧枚举校验）：capability/tier 做成员校验——坏枚举行降
  // 级跳过（写侧只写合法成员，这里防手改/旧档/外工具写入的档）。
  if (typeof raw.capability !== 'string' || !(DELEGATE_CAPABILITIES as readonly string[]).includes(raw.capability)) {
    return undefined;
  }
  if (typeof raw.tier !== 'string' || !(DELEGATE_TIERS as readonly string[]).includes(raw.tier)) {
    return undefined;
  }
  if (typeof raw.brief !== 'string' || !raw.brief) return undefined;
  if (raw.layer !== layer) return undefined;
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) return undefined;
  // POO-608：key 不再必填（旧档行可能无 key；无 key 行不可删——删除的墓碑
  // 机制以分桶键为前提，deleteAgent 对无 key 行返回 not-found）。
  const evidence = parseEvidenceRow(raw.evidence);
  const capability = raw.capability as DelegateCapability;
  return {
    id: raw.id,
    name: raw.name,
    capability,
    tier: raw.tier as DelegateTier,
    brief: raw.brief,
    // POO-608：v1 旧行读入即标 deposit（isSubAgentVisible 恒假——只读不改
    // 不显示不可引用；layer 保持 personal/project），tools 由 capability 展开
    // （显式 custom 清单），enabled 缺省（沉淀不参与启用位语义）。
    tools: toolsSelectionFromCapability(capability),
    source: 'deposit',
    layer,
    createdAt: raw.createdAt,
    ...(typeof raw.key === 'string' && raw.key ? { key: raw.key } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
  };
}

/**
 * 磁盘读三态（卡 C 审查）：missing = 缺文件；corrupt = JSON 解析失败
 * （含顶层非对象）；unusable = 可解析但 v≠1、layer/scope 戳不符或顶层
 * 容器形状无法解释。读侧三态都当不存在（listAgents 读作 []，不抛不删）；
 * 写侧区别对待：unusable 拒绝覆盖（文件不属于这里，绝不能重建），corrupt
 * 在写前一刻（校验全过后）改名保全再按空档重建。
 */
type LibraryDiskRead =
  | { state: 'missing' }
  | { state: 'corrupt' }
  | { state: 'unusable'; reason: string }
  | { state: 'ok'; file: SubAgentLibraryFile };

/**
 * 读侧整档校验：v≠1 / layer 或 scope 戳不符 / 顶层容器形状无法解释 →
 * unusable；行级坏条目 / 坏墓碑降级跳过该行，不再整档判死（墓碑只滤坏
 * 条目——墓碑丢了会让已删条目同键复活）。
 */
function parseLibraryFile(raw: unknown, layer: BrainLibraryLayer, scope: SubAgentScopeStamp): LibraryDiskRead {
  if (!isPlainObject(raw)) return { state: 'corrupt' }; // 顶层不是对象 = 内容无法解释
  if (raw.v !== 1) return { state: 'unusable', reason: `unsupported v=${JSON.stringify(raw.v) ?? 'unknown'}` };
  if (raw.layer !== layer) return { state: 'unusable', reason: 'layer stamp mismatch' };
  const fileScope = isPlainObject(raw.scope) ? raw.scope : null;
  if (!fileScope) return { state: 'unusable', reason: 'scope stamp missing' };
  if (fileScope.accountId !== scope.accountId) return { state: 'unusable', reason: 'scope stamp mismatch (accountId)' };
  if (fileScope.productSpaceId !== scope.productSpaceId) return { state: 'unusable', reason: 'scope stamp mismatch (productSpaceId)' };
  if (fileScope.workspaceId !== scope.workspaceId) return { state: 'unusable', reason: 'scope stamp mismatch (workspaceId)' };
  if (layer === 'project' && fileScope.projectId !== scope.projectId) return { state: 'unusable', reason: 'scope stamp mismatch (projectId)' };
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 0) {
    return { state: 'unusable', reason: 'revision invalid' };
  }
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) {
    return { state: 'unusable', reason: 'updatedAt invalid' };
  }
  if (!Array.isArray(raw.agents) || !Array.isArray(raw.dismissed)) {
    return { state: 'unusable', reason: 'agents/dismissed containers invalid' };
  }
  const agents: SubAgentDefinition[] = [];
  for (const row of raw.agents) {
    const agent = parseAgentRow(row, layer);
    if (agent) agents.push(agent);
  }
  const dismissed = raw.dismissed.filter((key): key is string => typeof key === 'string' && key.length > 0);
  return {
    state: 'ok',
    file: {
      v: 1,
      layer,
      scope: {
        accountId: scope.accountId,
        productSpaceId: scope.productSpaceId,
        workspaceId: scope.workspaceId,
        ...(layer === 'project' ? { projectId: scope.projectId } : {}),
      },
      revision: raw.revision,
      updatedAt: raw.updatedAt,
      agents,
      dismissed,
    },
  };
}

/**
 * 直读磁盘现值（绕过进程内读缓存）——锁内写路径专用，先例
 * remembered-grants-store 的 transact（锁内 readFresh）：裁决必须基于
 * 磁盘真相，不能基于可能被并发写绕过的缓存。
 */
function readLibraryFileFromDisk(filePath: string, layer: BrainLibraryLayer, scope: SubAgentScopeStamp): LibraryDiskRead {
  let content: string;
  try {
    statSync(filePath);
    content = readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { state: 'missing' };
    return { state: 'unusable', reason: 'unreadable (stat/read failed)' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(stripBom(content));
  } catch {
    return { state: 'corrupt' }; // JSON 解析失败（BOM 已剥）
  }
  return parseLibraryFile(raw, layer, scope);
}

/**
 * 读缓存：按（路径, scope 戳, mtimeMs, size）进程内缓存**校验通过**的读
 * 结果。缓存对象与数组视为不可变——调用方不得就地改写（listAgents 返回
 * 数组副本；写路径拷贝构造 next，落盘成功才换缓存，写失败删缓存键，防
 * 止写失败后读视图出现盘上不存在的幻影条目）。损坏 / 不可用的结果不缓
 * 存（每次重读——罕见路径，代价可忽略）；自身写入后用写入后的 stat 刷
 * 缓存，避免同毫秒同长度写入命中旧值。
 */
interface LibraryCacheEntry {
  mtimeMs: number;
  size: number;
  file: SubAgentLibraryFile;
}

const libraryFileCache = new Map<string, LibraryCacheEntry>();

function cacheKeyFor(filePath: string, scope: SubAgentScopeStamp): string {
  return `${filePath}\u0000${scope.accountId}\u0000${scope.productSpaceId}\u0000${scope.workspaceId}\u0000${scope.projectId ?? ''}`;
}

/** 读侧入口：三态都折叠为 null（当不存在，不抛不删）；只有 ok 进缓存。 */
function loadLibraryFile(filePath: string, layer: BrainLibraryLayer, scope: SubAgentScopeStamp): SubAgentLibraryFile | null {
  let stats;
  try {
    stats = statSync(filePath);
  } catch {
    libraryFileCache.delete(cacheKeyFor(filePath, scope));
    return null; // 缺文件 → 当不存在，不创建
  }
  const cacheKey = cacheKeyFor(filePath, scope);
  const cached = libraryFileCache.get(cacheKey);
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) return cached.file;
  const read = readLibraryFileFromDisk(filePath, layer, scope);
  if (read.state !== 'ok') {
    libraryFileCache.delete(cacheKey);
    return null; // 损坏 / 不可用 → 读侧一律当不存在（不抛不删）
  }
  libraryFileCache.set(cacheKey, { mtimeMs: stats.mtimeMs, size: stats.size, file: read.file });
  return read.file;
}

function emptyLibraryFile(layer: BrainLibraryLayer, scope: SubAgentScopeStamp): SubAgentLibraryFile {
  return {
    v: 1,
    layer,
    scope: {
      accountId: scope.accountId,
      productSpaceId: scope.productSpaceId,
      workspaceId: scope.workspaceId,
      ...(layer === 'project' ? { projectId: scope.projectId } : {}),
    },
    revision: 0,
    updatedAt: 0,
    agents: [],
    dismissed: [],
  };
}

/**
 * 损坏文件写前保全（先例 remembered-grants-store：corrupt 原件改名
 * `<原名>.corrupt-<ts>` 留档取证，再按空档重建）。改名失败不致命——
 * 下面的原子写仍会替换原文件。
 */
function preserveCorruptFileAside(filePath: string): void {
  try {
    renameSync(filePath, `${filePath}.corrupt-${Date.now()}`);
  } catch {
    // 改名失败不致命：原子写仍会替换原文件。
  }
}

/**
 * 原子写 + 写后刷新读缓存（锁由调用方持有）。父目录以 0o700 创建（个人
 * 层条目目录不应被同机其他用户枚举，connectors/storage.ts 先例）。只有
 * 写成功才换缓存；写失败（EACCES/ENOSPC/EBUSY…）删掉该缓存键并原样抛
 * 出——磁盘没变，下一读直读磁盘，决不能把没落盘的内存态当已写好。
 * 写成功后的 stat 只服务于缓存新鲜度（同毫秒同长度写入防旧值命中）：它
 * 失败不算写失败，只删缓存键（下一读直读磁盘取真相），不向上报错。
 */
function persistLibraryFile(filePath: string, scope: SubAgentScopeStamp, next: SubAgentLibraryFile): void {
  const cacheKey = cacheKeyFor(filePath, scope);
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    // POO-608 R4（审查）：v1 落盘剥离新形状键 tools/source——读侧
    // parseAgentRow 对 deposit 行已重新派生（source 标 deposit、tools 由
    // capability 展开），落盘多余；剥掉保证「读→写」往返字节稳定（内存里
    // 派生的键不因写回被钉进文件，v1 文件保持旧格式）。内存缓存仍存全形状
    // （与读侧派生结果一致），只剥序列化视图。
    const serialized = {
      ...next,
      agents: next.agents.map(({ tools: _tools, source: _source, ...row }) => row),
    };
    atomicWriteFileSync(filePath, `${JSON.stringify(serialized, null, 2)}\n`, 0o600);
  } catch (error) {
    libraryFileCache.delete(cacheKey);
    throw error;
  }
  // 原子写已成功：stat 失败（如目录权限收紧）只影响缓存可用性，不是写失败。
  try {
    const stats = statSync(filePath);
    libraryFileCache.set(cacheKey, { mtimeMs: stats.mtimeMs, size: stats.size, file: next });
  } catch {
    libraryFileCache.delete(cacheKey);
  }
}

/**
 * 某一层的沉淀条目列表（文件不存在 / 损坏 / 不可用 → 空数组；只读不落
 * 盘）。返回数组**副本**——缓存对象视为不可变，调用方不得就地改写返回
 * 值（就地 reverse/splice 不影响缓存与磁盘；元素按同一约定只读）。
 */
export function listAgents(
  layer: BrainLibraryLayer,
  scope: SubAgentScopeStamp,
  workspaceRoot?: string,
): SubAgentDefinition[] {
  const { filePath } = resolveLibraryLocations(layer, scope, workspaceRoot);
  const file = loadLibraryFile(filePath, layer, scope);
  return file ? [...file.agents] : [];
}

export type SaveDepositOutcome =
  | { status: 'created'; agent: SubAgentDefinition }
  | { status: 'skipped'; reason: DepositIneligibilityReason };

export interface SaveDepositInput {
  layer: BrainLibraryLayer;
  /** 会话不可变戳（卡 E 从主进程可信推导后传入）。 */
  scope: SubAgentScopeStamp;
  /** layer='project' 时必填：工作区根。 */
  workspaceRoot?: string;
  /** 自动命名 = 最近一次 completed 的原始标题（引擎候选的 name）。 */
  title: string;
  capability: DelegateCapability;
  tier: DelegateTier;
  /** 引擎归约的证据快照（at 由本次写入冻结）。 */
  evidence: DepositEvidenceDraft;
  /** POO-608：生效官方清单的名字（保留名判定扩到官方面，经
   * evaluateDepositEligibility 传给 isReservedSubAgentName；缺省只兜底两条）。
   * C4 接线后由调用方现查传入。 */
  officialNames?: readonly string[];
  /** 写入时刻（缺省取时钟；测试可注入）。 */
  now?: number;
}

/**
 * 写侧严格（先例 connectors/storage.ts：写的字段不对是调用方 bug，损坏
 * 的行绝不能进文件）：证据快照的枚举成员、数字形状与样例上限在这里卡
 * 住。读侧宽容见 parseEvidenceRow。
 */
function assertValidEvidenceDraft(evidence: DepositEvidenceDraft, name: string): void {
  const where = `Brain library deposit evidence for ${JSON.stringify(name)}`;
  if (evidence.trigger !== 'batch' && evidence.trigger !== 'repeat') {
    throw new Error(`${where}: trigger must be 'batch' | 'repeat'`);
  }
  if (typeof evidence.completedCount !== 'number' || !Number.isFinite(evidence.completedCount) || evidence.completedCount < 1) {
    throw new Error(`${where}: completedCount must be a finite number >= 1`);
  }
  if (typeof evidence.windowDays !== 'number' || !Number.isFinite(evidence.windowDays) || evidence.windowDays < 0) {
    throw new Error(`${where}: windowDays must be a finite number >= 0`);
  }
  if (evidence.sessionCount !== undefined
    && (typeof evidence.sessionCount !== 'number' || !Number.isInteger(evidence.sessionCount) || evidence.sessionCount < 1)) {
    throw new Error(`${where}: sessionCount must be a positive integer`);
  }
  if (evidence.batchTotal !== undefined
    && (typeof evidence.batchTotal !== 'number' || !Number.isInteger(evidence.batchTotal) || evidence.batchTotal < 1)) {
    throw new Error(`${where}: batchTotal must be a positive integer`);
  }
  if (!Array.isArray(evidence.sampleTitles) || !evidence.sampleTitles.every(t => typeof t === 'string' && t.length > 0)) {
    throw new Error(`${where}: sampleTitles must be an array of non-empty strings`);
  }
  if (evidence.sampleTitles.length > SUB_AGENT_EVIDENCE_SAMPLE_TITLES_MAX) {
    throw new Error(`${where}: sampleTitles exceeds ${SUB_AGENT_EVIDENCE_SAMPLE_TITLES_MAX}`);
  }
  if (evidence.sampleDelegateIds !== undefined
    && (!Array.isArray(evidence.sampleDelegateIds)
      || !evidence.sampleDelegateIds.every(id => typeof id === 'string' && id.length > 0)
      || evidence.sampleDelegateIds.length > SUB_AGENT_EVIDENCE_SAMPLE_DELEGATE_IDS_MAX)) {
    throw new Error(`${where}: sampleDelegateIds must be at most ${SUB_AGENT_EVIDENCE_SAMPLE_DELEGATE_IDS_MAX} non-empty strings`);
  }
}

/**
 * 沉淀创建（两个写入时机之一）。锁内**直读磁盘**现值（绕过读缓存）并重
 * 跑资格判定（墓碑 → 同键 → 保留名 → 同层重名），通过才追加条目并
 * revision+1。不可用档（v≠1/戳不符）→ 抛错拒绝（不静默覆盖）；损坏档
 * → 按空档重建，改名保全挪到全部校验通过后的写前一刻（D 复查收口：调
 * 用方 bug 抛错、数据态跳过的路径都不留磁盘副作用）。写不进去的情形返
 * 回 skipped（数据态，不是错误；清洗后为空、不可发布名、资格裁决不过）；
 * scope/路径非法或写侧校验不过（title 超 60、证据形状/上限/枚举违规）
 * 是调用方 bug，抛错。
 */
export function saveDeposit(input: SaveDepositInput): SaveDepositOutcome {
  const { filePath, lockDir } = resolveLibraryLocations(input.layer, input.scope, input.workspaceRoot);
  const now = input.now ?? Date.now();
  return withCrossProcessFileLockSync(lockDir, () => {
    const fresh = readLibraryFileFromDisk(filePath, input.layer, input.scope);
    if (fresh.state === 'unusable') {
      throw new Error(`Brain library file is unusable (${fresh.reason}); refusing to overwrite: ${filePath}`);
    }
    let base: SubAgentLibraryFile;
    if (fresh.state === 'ok') {
      base = fresh.file;
    } else {
      // 损坏/缺文件按空档重建；损坏档的改名保全在下方写前一刻做。
      base = emptyLibraryFile(input.layer, input.scope);
    }
    // 落盘名 = 清洗后的标题（空白折叠 + trim + 剥 \p{C}，幂等；卡 B 引用
    // 按 def.name === agentRef.trim() 精确匹配）；剥后为空 → 跳过沉淀。
    const name = sanitizeDepositName(input.title);
    if (!name) return { status: 'skipped' as const, reason: 'empty-name' };
    if (name.length > SUB_AGENT_NAME_MAX_CHARS) {
      throw new Error(`Brain library deposit title exceeds ${SUB_AGENT_NAME_MAX_CHARS} chars: ${JSON.stringify(name)}`);
    }
    // 不可发布名 → 数据态跳过（D 复查收口，判定单源 isPublishableSubAgentName，
    // 与 catalog 下发同一把尺子）：含保留序列（尖括号、「 — 」分隔符）或
    // 会被清洗改写的名字，沉淀了也进不了目录（catalog 按可发布名整条跳
    // 过），白占条目与墓碑空间。标题含尖括号是数据态，不是调用方 bug，
    // 不抛错。
    if (!isPublishableSubAgentName(name)) return { status: 'skipped' as const, reason: 'unpublishable-name' };
    assertValidEvidenceDraft(input.evidence, name);
    const key = makeLibraryBucketKey(name, input.capability, input.tier);
    if (!key) throw new Error(`Brain library deposit title is not bucketable: ${JSON.stringify(name)}`);
    const eligibility = evaluateDepositEligibility(
      { key, name, layer: input.layer },
      { agents: base.agents, dismissed: base.dismissed },
      { officialNames: input.officialNames },
    );
    if (!eligibility.eligible) return { status: 'skipped' as const, reason: eligibility.reason };
    const agent: SubAgentDefinition = {
      id: `${SUB_AGENT_DEPOSIT_ID_PREFIX}${randomBytes(5).toString('hex')}`,
      name,
      capability: input.capability,
      tier: input.tier,
      // POO-608：新形状必填的来源与工具清单（沉淀照旧走模板 brief、不带
      // description；工具面由 capability 展开成显式 custom 清单）。
      tools: toolsSelectionFromCapability(input.capability),
      brief: buildSubAgentBrief({ name, capability: input.capability, tier: input.tier }),
      source: 'deposit',
      layer: input.layer,
      createdAt: now,
      key,
      evidence: { ...input.evidence, at: now },
    };
    // 读结果视为不可变：拷贝构造 next 后在新对象上改，落盘成功才换缓存
    // ——写失败时磁盘与读视图都不留半成品（防幻影条目 / 重试恒
    // duplicate-key；createdAt 升序存放，now 随写入单调）。
    const next: SubAgentLibraryFile = {
      ...base,
      agents: [...base.agents, agent],
      dismissed: [...base.dismissed],
      revision: base.revision + 1,
      updatedAt: now,
    };
    // 损坏档写前改名保全（先例 remembered-grants-store）：放在全部校验
    // 与资格裁决之后、原子写之前——上面任何抛错/跳过路径都不碰磁盘。
    if (fresh.state === 'corrupt') preserveCorruptFileAside(filePath);
    persistLibraryFile(filePath, input.scope, next);
    return { status: 'created' as const, agent };
  });
}

export type DeleteAgentOutcome =
  | { status: 'deleted'; dismissedKey: string }
  | { status: 'not-found' };

export interface DeleteAgentInput {
  layer: BrainLibraryLayer;
  scope: SubAgentScopeStamp;
  workspaceRoot?: string;
  /** 要删除的沉淀条目 id（dep_<10位随机>）。 */
  id: string;
}

/**
 * 删除沉淀条目（两个写入时机之二）：条目移出 agents、其分桶键追加进
 * dismissed 墓碑（同键不再沉淀，Plan §2.2）。锁内直读磁盘：不可用档
 * （v≠1/戳不符）→ 抛错拒绝；损坏/缺文件 → 无从可删，not-found（数据
 * 态，不是错误；损坏档的保全与重建留给 saveDeposit 的写路径）。内置条
 * 目不落盘，天然不在本层（BUILTIN_UNDELETABLE 的判定在 RPC 层）。条目
 * 不存在 → not-found（数据态，不是错误）。
 */
export function deleteAgent(input: DeleteAgentInput): DeleteAgentOutcome {
  const { filePath, lockDir } = resolveLibraryLocations(input.layer, input.scope, input.workspaceRoot);
  return withCrossProcessFileLockSync(lockDir, () => {
    const fresh = readLibraryFileFromDisk(filePath, input.layer, input.scope);
    if (fresh.state === 'unusable') {
      throw new Error(`Brain library file is unusable (${fresh.reason}); refusing to overwrite: ${filePath}`);
    }
    if (fresh.state !== 'ok') return { status: 'not-found' as const };
    const index = fresh.file.agents.findIndex(agent => agent.id === input.id);
    if (index === -1) return { status: 'not-found' as const };
    const removed = fresh.file.agents[index]!;
    // POO-608：key 不再必填——无分桶键的行无从写墓碑，按 not-found 处理
    // （数据态；旧行带 key 的删除路径不变）。
    if (!removed.key) return { status: 'not-found' as const };
    // 读结果视为不可变：拷贝构造 next（条目移出 agents、分桶键进墓碑）。
    const next: SubAgentLibraryFile = {
      ...fresh.file,
      agents: fresh.file.agents.filter((_, i) => i !== index),
      dismissed: fresh.file.dismissed.includes(removed.key)
        ? [...fresh.file.dismissed]
        : [...fresh.file.dismissed, removed.key],
      revision: fresh.file.revision + 1,
      updatedAt: Date.now(),
    };
    persistLibraryFile(filePath, input.scope, next);
    return { status: 'deleted' as const, dismissedKey: removed.key };
  });
}
