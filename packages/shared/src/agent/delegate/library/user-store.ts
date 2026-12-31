/**
 * POO-610（C3）— 用户自建子智能体的设备级文件存储
 * （`~/.polo-ai/user-sub-agents.json`）。
 *
 * 为什么是设备级单文件（POO-583 Q21＝A，用户原话「跟着这台电脑走……换电脑
 * 就没了」）：自建条目跨账号、跨空间、跨项目可用，登出窗口照读——与登录
 * 态无关，不按账号分文件、不做登出清理（与 admin-official-sub-agents.json
 * 同口径）。旧的按账号分文件（brain-library/personal/*.json、项目层
 * brain-library.json）一律**不读显示、不写、不迁**（r1 决定表第 7 条）。
 *
 * 文件形状（③契约 G）：`{ v: 2, kind: 'user-sub-agents', revision, updatedAt,
 * agents: [{ id, name, description, tier, tools, brief, enabled, createdAt,
 * updatedAt }] }`。不存 `capability`、`layer`、`source`——读入时派生
 * （capability 由 tools 清单派生；source 恒 'user'、layer 恒 'user'），避免
 * 存两份真相。
 *
 * 防误写四道（r1 决定表第 9 条；与沉淀档「损坏即重建」**刻意不同**——自建
 * 条目是用户手写数据，按空档重建会丢数据）：
 * a) 存量文件 `v≠2` 或 `kind` 不符或损坏（JSON 解析失败/顶层非对象/容器形状
 *    无法解释）一律**拒写、不重建**，状态经 {@link UserSubAgentStoreState}
 *    报给界面（C5a 的 storeState 出参）；文件里有**解析不过的坏行**（手改档
 *    /外工具写入）时写操作同样按 `store_unusable` 拒、字节不动——否则下一
 *    次成功写回会把坏行从盘上静默删掉（C3 审查 R4；读侧 list 保持宽容丢行）；
 * b) 跨进程文件锁（withCrossProcessFileLockSync，先例 store.ts 的两层库），
 *    锁内**直读磁盘**现值（绕过读缓存）；锁获取失败（超时等）包成
 *    `write_failed` 的 {@link UserSubAgentStoreError}（C3 审查 R7——message
 *    固定机器词，锁目录路径不过 reason 面）；
 * c) 变更请求带 `expectedRevision`，与磁盘现值不等 → 拒（revision conflict，
 *    界面刷新后重试）；首次写入（无文件）要求 0；
 * d) 原子写（atomicWriteFileSync），权限 0o600；目录 0o700（connectors 先例
 *    ——用户数据目录不应被同机其他用户枚举）。
 *
 * 写侧校验（两把尺，都过才落盘）：
 * 1. {@link validateSubAgentDraft}（C1 同一把尺）——字段级失败走结果里的
 *    `issues[]`（含撞官方名 `reserved_name`、与其它自建重名 `duplicate_name`）；
 * 2. 读侧同款 {@link parseUserAgentRow} 对将落盘的行**往返一次**（C3 审查
 *    R3）——草稿尺不覆盖的 tier 词表与 tools 重复名在这里挡下（issues 词表
 *    `tier_unknown` / `tools_unknown`），不过不落盘；重启后读侧能原样解释
 *    每一行，不会出现「保存成功、重启后条目消失」。
 * description 落盘**清洗后的值**（cleanSubAgentDescription，C3 审查 R2——
 * 与官方解析器同尺：存的就是发的；首尾空格/NBSP/换行/U+202E 不进盘，目录
 * 行不可伪造），读侧同样过清洗、不可清洗的行判不可解析。
 * 错误只留系统类（revision conflict / 档不可用 / 找不到 / 写盘与锁失败），
 * 经 {@link UserSubAgentStoreError}（带 machine reason）抛出，由 C5a 的 RPC
 * handler 映射到 SUB_AGENTS_* 码族（③契约 D）。读侧宽容（坏行降级丢弃、同
 * 名手改行按文件序取首行——C3 审查 R8，与协调器同名取首个命中同优先级）；
 * list 永不抛。
 *
 * 读缓存：按（路径, mtimeMs, size）进程内缓存校验通过的读结果（同
 * official-sub-agents-cache / store 的口径）——活读：会话进行中新增/停用
 * 自建条目，下一次解析即按新状态；写成功后按写入后的 stat 刷缓存，且缓存
 * 存**重解析后的文件**（C3 审查 R3：不是未重解析的内存对象，归一以盘上真
 * 相为准；同毫秒同长度写入防旧值命中）。损坏/不可用的结果不缓存（每次重
 * 读）；list 返回深副本（数组与元素都不共享缓存对象）。
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CONFIG_DIR } from '../../../config/paths.ts';
import { atomicWriteFileSync, stripBom, withCrossProcessFileLockSync } from '../../../utils/files.ts';
import { DELEGATE_TIERS, type DelegateTier } from '../contract.ts';
import { SUB_AGENT_TOOL_NAME_SET, SUB_AGENT_TOOL_NAMES, type BrainToolKind } from '../toolset.ts';
import { cleanSubAgentDescription, deriveDelegateCapabilityFromTools, validateSubAgentDraft, type SubAgentDraftIssue } from './normalize.ts';
import {
  SUB_AGENT_USER_ID_PREFIX,
  type SubAgentDefinition,
  type SubAgentToolSelection,
} from './types.ts';

/** 存储文件名（`<configDir>/user-sub-agents.json`；configDir 按**调用时**的 POLO_AI_CONFIG_DIR 解析）。 */
const USER_SUB_AGENTS_FILE_NAME = 'user-sub-agents.json';
/** 跨进程锁目录（与文件同目录下的 locks 子目录，先例 brain-library/locks）。 */
const USER_SUB_AGENTS_LOCK_DIR_NAME = join('locks', 'user-sub-agents.lock');
/** 磁盘 schema 版本。 */
const USER_STORE_SCHEMA_VERSION = 2 as const;
/** 磁盘 kind 戳（v 之外再钉一个语义戳——别的模块误占此路径时拒写）。 */
const USER_STORE_KIND = 'user-sub-agents';

/**
 * 存储三态（报给界面；③契约 D 的 storeState）：
 * - `ok`：文件缺失（首写前）或形状合法；
 * - `corrupt`：JSON 解析失败 / 顶层非对象（文件内容无法解释）；
 * - `unusable`：`v≠2` / `kind` 不符 / revision 等容器字段非法（文件不属于
 *   本模块的 schema）。
 * 三态里只有 `ok` 允许写；corrupt/unusable 一律拒写、不重建（字节不变）。
 */
export type UserSubAgentStoreState = 'ok' | 'corrupt' | 'unusable';

/** 系统类失败（C5a 映射到错误码；字段级校验失败不走这里，走 issues[]）。 */
export type UserSubAgentStoreFailureReason =
  | 'revision_conflict'
  | 'store_unusable'
  | 'not_found'
  | 'write_failed';

/**
 * 系统类失败的受控抛错：message 是固定机器词＋磁盘原因（不含条目内容；
 * 诊断侧照 brain-library-service 先例过 machineWordDiagSummary，本类自身
 * 不内嵌路径——reason 就是全部机器信息，路径细节留给本机日志）。锁获取
 * 失败（withCrossProcessFileLockSync 超时的普通 Error，message 内嵌锁目录
 * 路径）由 {@link withUserStoreWriteLock} 包成本类（C3 审查 R7：reason 用
 * `write_failed`，message 固定机器词——C5a 的 reason 映射才完整）。
 */
export class UserSubAgentStoreError extends Error {
  readonly reason: UserSubAgentStoreFailureReason;

  constructor(reason: UserSubAgentStoreFailureReason, detail?: string) {
    super(detail ? `user sub-agents store ${reason}: ${detail}` : `user sub-agents store ${reason}`);
    this.name = 'UserSubAgentStoreError';
    this.reason = reason;
  }
}

/** 磁盘上的一条自建条目（③契约 G：九字段，无 capability/layer/source）。 */
interface UserSubAgentDiskRow {
  id: string;
  name: string;
  description: string;
  tier: DelegateTier;
  tools: SubAgentToolSelection;
  brief: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 磁盘文件形状（③契约 G）。 */
interface UserSubAgentsFile {
  v: typeof USER_STORE_SCHEMA_VERSION;
  kind: typeof USER_STORE_KIND;
  revision: number;
  updatedAt: number;
  agents: UserSubAgentDiskRow[];
}

/** 配置目录按调用时解析（store.ts 同款先例——POLO_AI_CONFIG_DIR 可重定向，不受模块加载顺序影响）。 */
function resolveUserStoreConfigDir(): string {
  return process.env.POLO_AI_CONFIG_DIR || CONFIG_DIR;
}

/** 存储文件路径（测试缝与读写共用；`POLO_AI_CONFIG_DIR` 重定向生效）。 */
export function getUserSubAgentsStorePath(): string {
  return join(resolveUserStoreConfigDir(), USER_SUB_AGENTS_FILE_NAME);
}

function userStoreLockPath(): string {
  return join(resolveUserStoreConfigDir(), USER_SUB_AGENTS_LOCK_DIR_NAME);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** tools 的读侧形状校验（同 official-sub-agents.parseSubAgentTools 的最小口径：all 或 1–7 个已知内建名）。 */
function parseUserAgentTools(raw: unknown): SubAgentToolSelection | null {
  if (!isPlainObject(raw)) return null;
  if (raw.mode === 'all') return { mode: 'all' };
  if (raw.mode !== 'custom' || !Array.isArray(raw.names) || raw.names.length === 0) return null;
  const seen = new Set<BrainToolKind>();
  for (const name of raw.names) {
    if (typeof name !== 'string' || !SUB_AGENT_TOOL_NAME_SET.has(name as BrainToolKind) || seen.has(name as BrainToolKind)) return null;
    seen.add(name as BrainToolKind);
  }
  // 规范序归一（子集过滤保序）——落盘顺序漂移不改变生效清单。
  return { mode: 'custom', names: SUB_AGENT_TOOL_NAMES.filter(kind => seen.has(kind)) };
}

/**
 * 读侧行级宽容（store.ts parseAgentRow 同纪律）：坏形状行整行丢弃，不整档
 * 判死。id 只认 `usr_` 前缀（本模块生成的命名空间；手改的外来 id 行丢弃——
 * 与 dep_/ag-/builtin: 三个命名空间互不相交是决定表第 1 条的前提）。
 */
function parseUserAgentRow(raw: unknown): UserSubAgentDiskRow | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id.startsWith(SUB_AGENT_USER_ID_PREFIX)) return null;
  if (typeof raw.name !== 'string' || !raw.name) return null;
  // R2（审查）：读侧与官方解析器同尺——description 过 cleanSubAgentDescription
  // （本模块写侧落盘的就是清洗值，这里幂等再洗一遍不变；手改档的脏形——首
  // 尾空格/NBSP/换行/U+202E——清掉后进内存，不可清洗的（空/含 < >）整行判
  // 不可解析，坏行拒写规则接管）。
  if (typeof raw.description !== 'string') return null;
  const description = cleanSubAgentDescription(raw.description);
  if (!description.ok) return null;
  if (typeof raw.tier !== 'string' || !(DELEGATE_TIERS as readonly string[]).includes(raw.tier)) return null;
  const tools = parseUserAgentTools(raw.tools);
  if (!tools) return null;
  if (typeof raw.brief !== 'string' || !raw.brief) return null;
  if (raw.enabled !== true && raw.enabled !== false) return null;
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt) || raw.createdAt < 0) return null;
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt) || raw.updatedAt < 0) return null;
  return {
    id: raw.id,
    name: raw.name,
    description: description.value,
    tier: raw.tier as DelegateTier,
    tools,
    brief: raw.brief,
    enabled: raw.enabled,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

/** 磁盘读三态（store.ts 同款口径，但损坏**不重建**——用户手写数据）。 */
type UserStoreDiskRead =
  | { state: 'missing' }
  | { state: 'corrupt' }
  | { state: 'unusable'; reason: string }
  | { state: 'ok'; file: UserSubAgentsFile; /** 解析不过的行数（R4：>0 时写侧拒写、字节不动；读侧 list 照常宽容丢行）。 */ unparseableRowCount: number };

/**
 * 整档校验：v≠2 / kind 不符 / 容器字段非法 → unusable；坏行降级跳过但**计
 * 数**（R4 审查——锁内写路径发现解析不过的行即拒写，不静默写回删除）；
 * 同名行按**文件序取首行**（R8 审查——写侧挡重名，只有手改触发；同名去重
 * 不算坏行，不进拒写计数）。
 */
function parseUserStoreFile(raw: unknown): UserStoreDiskRead {
  if (!isPlainObject(raw)) return { state: 'corrupt' };
  if (raw.v !== USER_STORE_SCHEMA_VERSION) {
    return { state: 'unusable', reason: `unsupported v=${JSON.stringify(raw.v) ?? 'unknown'}` };
  }
  if (raw.kind !== USER_STORE_KIND) return { state: 'unusable', reason: 'kind stamp mismatch' };
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 0) {
    return { state: 'unusable', reason: 'revision invalid' };
  }
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) {
    return { state: 'unusable', reason: 'updatedAt invalid' };
  }
  if (!Array.isArray(raw.agents)) return { state: 'unusable', reason: 'agents container invalid' };
  const agents: UserSubAgentDiskRow[] = [];
  const seenNames = new Set<string>();
  let passedRowCount = 0;
  for (const row of raw.agents) {
    const agent = parseUserAgentRow(row);
    if (!agent) continue;
    passedRowCount += 1;
    // R8（审查）：同名手改行按文件序取首行（与协调器同名取首个命中的优先
    // 级一致）；重复行是**良构行**——不算坏行、不触发拒写，只有首行生效。
    if (seenNames.has(agent.name)) continue;
    seenNames.add(agent.name);
    agents.push(agent);
  }
  return {
    state: 'ok',
    file: {
      v: USER_STORE_SCHEMA_VERSION,
      kind: USER_STORE_KIND,
      revision: raw.revision,
      updatedAt: raw.updatedAt,
      agents,
    },
    unparseableRowCount: raw.agents.length - passedRowCount,
  };
}

/**
 * 直读磁盘现值（绕过读缓存）——锁内写路径专用（store.ts readLibraryFileFromDisk
 * 同姿态：裁决必须基于磁盘真相）。
 */
function readUserStoreFromDisk(filePath: string): UserStoreDiskRead {
  let content: string;
  try {
    statSync(filePath);
    content = readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { state: 'missing' };
    return { state: 'corrupt' }; // 不可读（权限等）＝内容无法解释，拒写不重建
  }
  let raw: unknown;
  try {
    raw = JSON.parse(stripBom(content));
  } catch {
    return { state: 'corrupt' }; // JSON 解析失败（BOM 已剥）
  }
  return parseUserStoreFile(raw);
}

/**
 * 写路径的锁包装（R7 审查）：withCrossProcessFileLockSync 锁获取失败（超
 * 时）抛普通 Error，message 内嵌锁目录路径——包成 `write_failed` 的
 * {@link UserSubAgentStoreError}（message 固定机器词，路径细节留本机日志，
 * C5a 的 reason 映射才完整）；operation 内抛出的受控错误原样穿透。
 */
function withUserStoreWriteLock<T>(operation: () => T): T {
  try {
    return withCrossProcessFileLockSync(userStoreLockPath(), operation);
  } catch (error) {
    if (error instanceof UserSubAgentStoreError) throw error;
    if (error instanceof Error && error.message.startsWith('Timed out waiting for file transaction lock')) {
      throw new UserSubAgentStoreError('write_failed', 'lock acquisition timed out');
    }
    throw error;
  }
}

/** 读缓存：按（路径, mtimeMs, size）缓存校验通过的读结果（official-sub-agents-cache 同口径）。 */
interface UserStoreSnapshot {
  path: string;
  mtimeMs: number;
  size: number;
  read: Extract<UserStoreDiskRead, { state: 'ok' }> | { state: 'missing' };
}

let snapshot: UserStoreSnapshot | null = null;

/** 测试缝：只清进程内快照（盘上文件不动），下读强制穿透到盘。 */
export function resetUserSubAgentStoreForTests(): void {
  snapshot = null;
}

function statUserStore(filePath: string): { mtimeMs: number; size: number } | null {
  try {
    const stats = statSync(filePath);
    return { mtimeMs: stats.mtimeMs, size: stats.size };
  } catch {
    return null;
  }
}

/**
 * 读磁盘（带进程内新鲜度缓存）：ok/missing 进缓存，corrupt/unusable 不缓存
 * （罕见路径每次重读——写侧靠它拒写，缓存坏态反而会让拒写失效）。
 */
function readUserStoreCached(filePath: string): UserStoreDiskRead {
  const stats = statUserStore(filePath);
  if (!stats) {
    snapshot = snapshot && snapshot.path === filePath ? { ...snapshot, read: { state: 'missing' } } : { path: filePath, mtimeMs: 0, size: 0, read: { state: 'missing' } };
    return { state: 'missing' };
  }
  if (snapshot && snapshot.path === filePath && snapshot.mtimeMs === stats.mtimeMs && snapshot.size === stats.size) {
    return snapshot.read;
  }
  const read = readUserStoreFromDisk(filePath);
  if (read.state === 'ok') snapshot = { path: filePath, mtimeMs: stats.mtimeMs, size: stats.size, read };
  else snapshot = null;
  return read;
}

/** 磁盘行 → 定义形状（派生三键：source/layer 恒 user，capability 由 tools 派生）。 */
function toDefinition(row: UserSubAgentDiskRow): SubAgentDefinition {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    tier: row.tier,
    tools: row.tools,
    brief: row.brief,
    capability: deriveDelegateCapabilityFromTools(row.tools),
    source: 'user',
    enabled: row.enabled,
    layer: 'user',
    createdAt: row.createdAt,
  };
}

/** 深副本（数组与元素、tools 嵌套都不共享缓存对象——list 返回值调用方可就地改写）。 */
function cloneDefinition(def: SubAgentDefinition): SubAgentDefinition {
  return def.tools.mode === 'all'
    ? { ...def, tools: { mode: 'all' } }
    : { ...def, tools: { mode: 'custom', names: [...def.tools.names] } };
}

/** 自建条目列表的读出参（③契约 D 的 user/revision/storeState 三件的存储层来源）。 */
export interface UserSubAgentStoreRead {
  /** 全部自建条目（含停用；可见性过滤归调用方——目录/解析只用启用的）。 */
  agents: SubAgentDefinition[];
  /** 乐观并发戳（写侧 expectedRevision 的比对基准）。 */
  revision: number;
  /** 存储三态（corrupt/unusable 时 agents 恒空、界面报状态不重建）。 */
  storeState: UserSubAgentStoreState;
}

/**
 * R4（审查）的锁内拒写闸：文件整体形状合法（state 'ok'）但**有解析不过的
 * 行**时，一切写操作按 `store_unusable` 拒、字节不动——否则下一次成功写回
 * 会把坏行从盘上静默删掉（违背「损坏拒写、不自动重建」）。读侧 list 保持
 * 宽容（丢行照常返回好条目）；修好（删掉/改对坏行）后自动恢复可写。
 */
function assertNoUnparseableRows(fresh: UserStoreDiskRead): void {
  if (fresh.state === 'ok' && fresh.unparseableRowCount > 0) {
    throw new UserSubAgentStoreError('store_unusable', `${fresh.unparseableRowCount} unparseable row(s)`);
  }
}

/**
 * 读全部自建条目（list 侧永不抛）：缺文件 → 空列表 ok 态；损坏/不可用 →
 * 空列表加对应状态（**不重建、不删档**——数据留给用户修复，字节不变）。
 * 返回深副本——缓存对象视为不可变。
 */
export function listUserSubAgents(): UserSubAgentStoreRead {
  const filePath = getUserSubAgentsStorePath();
  const read = readUserStoreCached(filePath);
  if (read.state === 'ok') {
    return {
      agents: read.file.agents.map(row => cloneDefinition(toDefinition(row))),
      revision: read.file.revision,
      storeState: 'ok',
    };
  }
  if (read.state === 'missing') return { agents: [], revision: 0, storeState: 'ok' };
  return { agents: [], revision: 0, storeState: read.state };
}

export interface SaveUserSubAgentInput {
  /** 缺省＝新建（生成 `usr_` + 10 位 hex）；带值＝改写既有条目（找不到按 not_found 拒）。 */
  id?: string;
  name: string;
  description: string;
  tier: DelegateTier;
  tools: SubAgentToolSelection;
  brief: string;
  enabled: boolean;
  /** 乐观并发戳：与磁盘现值 revision 不等 → revision_conflict（首次写入要求 0）。 */
  expectedRevision: number;
  /**
   * 生效官方清单的名字（保留名比对面，C4 的 `officialSubAgentNameKeys()`——
   * 下发清单生效时是官方名；缺省由 validateSubAgentDraft 兜底内置两条，
   * fail-closed）。
   */
  officialNames?: readonly string[];
  /** 写入时刻（缺省取时钟；测试可注入）。 */
  now?: number;
}

/** 字段级失败走结果（issues[] 带回当前 revision，界面刷新后重填）；系统类失败抛 UserSubAgentStoreError。 */
export type SaveUserSubAgentOutcome =
  | { ok: true; agent: SubAgentDefinition; revision: number }
  | { ok: false; issues: SubAgentDraftIssue[]; revision: number };

/**
 * 新建或改写一条自建条目（两个变更时机之一；停用走
 * {@link setUserSubAgentEnabled}、删除走 {@link deleteUserSubAgent}）。锁内
 * 直读磁盘：corrupt/unusable → 拒写（UserSubAgentStoreError，字节不变）；
 * 文件有解析不过的坏行 → 同拒（R4，字节不变）；revision 不等 →
 * revision_conflict；草稿校验（validateSubAgentDraft，撞官方名/自建重名走
 * issues）不过 → ok:false；落盘前再把**将落盘的行**过读侧同款往返（R3，
 * tier 词表与 tools 重复名在这里挡下）；全过才落盘（新建生成 id，createdAt
 * 重置；改写保留 id/createdAt，updatedAt 刷新）。description 落盘**清洗后
 * 的值**（R2——存的就是发的，与官方解析器同尺）。
 */
export function saveUserSubAgent(input: SaveUserSubAgentInput): SaveUserSubAgentOutcome {
  const filePath = getUserSubAgentsStorePath();
  const now = input.now ?? Date.now();
  return withUserStoreWriteLock(() => {
    const fresh = readUserStoreFromDisk(filePath);
    if (fresh.state === 'corrupt') throw new UserSubAgentStoreError('store_unusable', 'file corrupt; refusing to overwrite');
    if (fresh.state === 'unusable') throw new UserSubAgentStoreError('store_unusable', fresh.reason);
    assertNoUnparseableRows(fresh);
    const base: UserSubAgentsFile = fresh.state === 'ok'
      ? fresh.file
      : { v: USER_STORE_SCHEMA_VERSION, kind: USER_STORE_KIND, revision: 0, updatedAt: 0, agents: [] };
    if (input.expectedRevision !== base.revision) {
      throw new UserSubAgentStoreError('revision_conflict', `expected ${input.expectedRevision}, on disk ${base.revision}`);
    }
    // 草稿校验（C1 同一把尺）：字段级失败连同当前 revision 返回（不带锁、
    // 不落盘——数据态，不是错误）。
    const issues = validateSubAgentDraft(
      { name: input.name, description: input.description, brief: input.brief, tools: input.tools },
      {
        ...(input.officialNames !== undefined ? { officialNames: input.officialNames } : {}),
        takenNames: base.agents.filter(row => row.id !== input.id).map(row => row.name),
      },
    );
    if (issues.length > 0) return { ok: false as const, issues, revision: base.revision };
    // R2（审查）：落盘写清洗后的值。校验过了 ⇒ 清洗必过（validateSubAgentDraft
    // 对 description 跑同一把尺，不 ok 必已返回 description issue）；防御分
    // 支保留（直落 issues，不落盘）。
    const cleanedDescription = cleanSubAgentDescription(input.description);
    if (!cleanedDescription.ok) {
      return {
        ok: false as const,
        issues: [{ field: 'description' as const, reason: cleanedDescription.reason }],
        revision: base.revision,
      };
    }
    const existingIndex = input.id === undefined ? -1 : base.agents.findIndex(row => row.id === input.id);
    if (input.id !== undefined && existingIndex === -1) {
      throw new UserSubAgentStoreError('not_found', `no user sub-agent with id ${JSON.stringify(input.id)}`);
    }
    const row: UserSubAgentDiskRow = existingIndex === -1
      ? {
        id: `${SUB_AGENT_USER_ID_PREFIX}${randomBytes(5).toString('hex')}`,
        name: input.name,
        description: cleanedDescription.value,
        tier: input.tier,
        tools: input.tools,
        brief: input.brief,
        enabled: input.enabled,
        createdAt: now,
        updatedAt: now,
      }
      : {
        ...base.agents[existingIndex]!,
        name: input.name,
        description: cleanedDescription.value,
        tier: input.tier,
        tools: input.tools,
        brief: input.brief,
        enabled: input.enabled,
        updatedAt: now,
      };
    // R3（审查）：落盘前往返——读侧同款 parseUserAgentRow 必须能原样解释将
    // 落盘的行（重启后条目不消失）。草稿尺不覆盖的两类在这里挡下：tier 不
    // 在词表（`tier_unknown`）、tools 清单重复名（`tools_unknown`——空/未
    // 知名已由草稿尺记 `tools_empty`，语义不同）；两类独立判定，一处不合
    // 规不掩盖另一处。往返不过按 issues 拒、不落盘。
    if (typeof input.enabled !== 'boolean') {
      // 调用方类型违约（TS 已拦，运行时再守一道）：不进 issues 词表，直接
      // 抛错——定位精确（复查 (b) 最小修法）。
      throw new TypeError('user-sub-agent enabled must be a boolean');
    }
    if (parseUserAgentRow(row) === null) {
      const roundTripIssues: SubAgentDraftIssue[] = [];
      if (!(DELEGATE_TIERS as readonly string[]).includes(row.tier)) {
        roundTripIssues.push({ field: 'tier', reason: 'tier_unknown' });
      }
      if (parseUserAgentTools(row.tools) === null) {
        roundTripIssues.push({ field: 'tools', reason: 'tools_unknown' });
      }
      return {
        ok: false as const,
        // 两个显式判据都不命中仍往返不过时兜底记 tools_unknown，绝不把解
        // 释不了的行写上盘（enabled 已在上方显式判过，此兜底实际可达面仅
        // 其余字段——复查 (b) 最小修法后注释如实）。
        issues: roundTripIssues.length > 0 ? roundTripIssues : [{ field: 'tools', reason: 'tools_unknown' }],
        revision: base.revision,
      };
    }
    const agents = existingIndex === -1 ? [...base.agents, row] : base.agents.map((r, i) => (i === existingIndex ? row : r));
    persistUserStoreFile(filePath, { ...base, agents, revision: base.revision + 1, updatedAt: now });
    return { ok: true as const, agent: cloneDefinition(toDefinition(row)), revision: base.revision + 1 };
  });
}

export interface SetUserSubAgentEnabledInput {
  id: string;
  enabled: boolean;
  expectedRevision: number;
  /** 写入时刻（缺省取时钟；测试可注入——与 save 同形）。 */
  now?: number;
}

/** set-enabled 的出参（同 save 的成功形状；字段无变化也照常落盘 revision+1）。 */
export type SetUserSubAgentEnabledOutcome = { ok: true; agent: SubAgentDefinition; revision: number };

/**
 * 启用/停用一条自建条目（不跑草稿校验——名字等字段不动，不存在新校验面；
 * 停用条目 isSubAgentVisible 为假：不进目录、按名引用让位他人）。锁内直读
 * 磁盘；找不到 → not_found；revision 不等 → revision_conflict。
 */
export function setUserSubAgentEnabled(input: SetUserSubAgentEnabledInput): SetUserSubAgentEnabledOutcome {
  const filePath = getUserSubAgentsStorePath();
  const now = input.now ?? Date.now();
  return withUserStoreWriteLock(() => {
    const fresh = readUserStoreFromDisk(filePath);
    if (fresh.state === 'corrupt') throw new UserSubAgentStoreError('store_unusable', 'file corrupt; refusing to overwrite');
    if (fresh.state === 'unusable') throw new UserSubAgentStoreError('store_unusable', fresh.reason);
    assertNoUnparseableRows(fresh);
    if (fresh.state !== 'ok') throw new UserSubAgentStoreError('not_found', 'store file is missing');
    if (input.expectedRevision !== fresh.file.revision) {
      throw new UserSubAgentStoreError('revision_conflict', `expected ${input.expectedRevision}, on disk ${fresh.file.revision}`);
    }
    const index = fresh.file.agents.findIndex(row => row.id === input.id);
    if (index === -1) throw new UserSubAgentStoreError('not_found', `no user sub-agent with id ${JSON.stringify(input.id)}`);
    const row: UserSubAgentDiskRow = { ...fresh.file.agents[index]!, enabled: input.enabled, updatedAt: now };
    const agents = fresh.file.agents.map((r, i) => (i === index ? row : r));
    persistUserStoreFile(filePath, { ...fresh.file, agents, revision: fresh.file.revision + 1, updatedAt: now });
    return { ok: true as const, agent: cloneDefinition(toDefinition(row)), revision: fresh.file.revision + 1 };
  });
}

export interface DeleteUserSubAgentInput {
  id: string;
  expectedRevision: number;
}

/** 删除的出参（③契约 D：`{ revision }`）。 */
export type DeleteUserSubAgentOutcome = { revision: number };

/**
 * 删除一条自建条目（硬删——自建条目没有墓碑机制：分桶键/墓碑是沉淀线的
 * 去重语义，用户手删不需要）。锁内直读磁盘；找不到 → not_found；revision
 * 不等 → revision_conflict。
 */
export function deleteUserSubAgent(input: DeleteUserSubAgentInput): DeleteUserSubAgentOutcome {
  const filePath = getUserSubAgentsStorePath();
  const now = Date.now();
  return withUserStoreWriteLock(() => {
    const fresh = readUserStoreFromDisk(filePath);
    if (fresh.state === 'corrupt') throw new UserSubAgentStoreError('store_unusable', 'file corrupt; refusing to overwrite');
    if (fresh.state === 'unusable') throw new UserSubAgentStoreError('store_unusable', fresh.reason);
    assertNoUnparseableRows(fresh);
    if (fresh.state !== 'ok') throw new UserSubAgentStoreError('not_found', 'store file is missing');
    if (input.expectedRevision !== fresh.file.revision) {
      throw new UserSubAgentStoreError('revision_conflict', `expected ${input.expectedRevision}, on disk ${fresh.file.revision}`);
    }
    const index = fresh.file.agents.findIndex(row => row.id === input.id);
    if (index === -1) throw new UserSubAgentStoreError('not_found', `no user sub-agent with id ${JSON.stringify(input.id)}`);
    const agents = fresh.file.agents.filter((_, i) => i !== index);
    persistUserStoreFile(filePath, { ...fresh.file, agents, revision: fresh.file.revision + 1, updatedAt: now });
    return { revision: fresh.file.revision + 1 };
  });
}

/**
 * 原子写 + 写后刷新读缓存（锁由调用方持有；store.ts persistLibraryFile 同
 * 姿态）：目录 0o700、文件 0o600；写失败原样抛（包一层 write_failed——磁
 * 盘没变，下一读直读磁盘）；写成功后的缓存存**重解析后的文件**（R3 审查：
 * 读侧同款 parseUserStoreFile 过一遍再进缓存，归一后的值以盘上真相为准，
 * 不是未重解析的内存对象 next）并按写入后的 stat 判新鲜（同毫秒同长度写
 * 入防旧值命中）；stat 失败只清缓存（下一读直读磁盘），不算写失败；重解
 * 析不过（理论不可达——写前已对每行往返）同样只清缓存，绝不缓存坏态。
 */
function persistUserStoreFile(filePath: string, next: UserSubAgentsFile): void {
  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, serialized, 0o600);
  } catch (error) {
    snapshot = null;
    throw new UserSubAgentStoreError('write_failed', error instanceof Error ? error.message : String(error));
  }
  try {
    const stats = statSync(filePath);
    const reread = parseUserStoreFile(JSON.parse(stripBom(serialized)));
    snapshot = reread.state === 'ok'
      ? { path: filePath, mtimeMs: stats.mtimeMs, size: stats.size, read: reread }
      : null;
  } catch {
    snapshot = null;
  }
}
