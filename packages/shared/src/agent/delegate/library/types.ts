/**
 * POO-556 脑库（POO-554 脑库线卡 A）— 子智能体定义与存储文件形状类型
 *
 * 本模块只做类型面：定义形状（Plan §3.2 的 SubAgentDefinition）、证据
 * 快照、两层（项目层 / 个人层）存储文件的磁盘形状。内置与沉淀共用同一
 * 定义形状（layer 区分来源）；协调器装配在卡 B、存储 IO 与沉淀引擎在
 * 卡 C 落地（目录下发在卡 D）。
 *
 * 命名与上限常量也在这里（单源）：name 上限引用契约层的 agent 名上限、
 * brief ≤600、沉淀 id 前缀 dep_、证据样例标题 ≤3。
 */

import { DELEGATE_AGENT_NAME_MAX_CHARS, type DelegateCapability, type DelegateTier } from '../contract.ts';
import { SUB_AGENT_TOOL_NAMES, type BrainToolKind } from '../toolset.ts';

// POO-608：工具名单一来源在 toolset.ts（由三个既有数组拼出）；渲染层只能走
// package.json exports（`./agent/delegate/library/*`），所以这里再导出名单与
// 类型——library/types 与 library/normalize 保持纯函数零 I/O。
export { SUB_AGENT_TOOL_NAMES };
export type { BrainToolKind };

/** 子智能体来源层：内置（代码常量）/ 项目层 / 个人层 / 用户自建（POO-608）。 */
export type SubAgentLayer = 'builtin' | 'project' | 'personal' | 'user';

/**
 * POO-608：条目来源（与 layer 正交）。`builtin`＝代码兜底；`delivered`＝
 * 后台下发的官方条目（C4）；`user`＝用户自建（C3 设备级文件）；`deposit`
 * ＝旧沉淀（v1 按账号分文件的旧行，只读不迁移）。可见性只看 source
 * （{@link ../normalize.ts:isSubAgentVisible}）。
 */
export type SubAgentSource = 'builtin' | 'delivered' | 'user' | 'deposit';

/**
 * POO-608：定义上的工具面形状——显式二选一。「全部」存标记不展开（以后
 * 新增内建工具时 `all` 条目自动获得；数据源工具照旧恒有，不在此列）；
 * `custom` 带 1–7 个内建名、去重、按 {@link SUB_AGENT_TOOL_NAMES} 规范序。
 * 用户保存一律按 `custom` 显式清单存（七项全勾也不折算成 `all`——用户没选
 * 过「全部」，折算会让以后新增的内建工具被悄悄加进来）；运营侧官方条目
 * 仍可用 `mode:'all'`。
 */
export type SubAgentToolSelection =
  | { mode: 'all' }
  | { mode: 'custom'; names: readonly BrainToolKind[] };

/**
 * name（条目名）的字符上限——引用 contract 的 agent 名上限（同一个 60，
 * 卡 A 审查：两个 60 常量必须一个引用另一个，防漂移；title 上限同为 60
 * 但语义独立，不并）。
 */
export const SUB_AGENT_NAME_MAX_CHARS = DELEGATE_AGENT_NAME_MAX_CHARS;
/** brief 的字符上限（Plan §3.2）。POO-608：保留给**沉淀模板** brief（沉淀不存自由文本）。 */
export const SUB_AGENT_BRIEF_MAX_CHARS = 600;
/**
 * POO-608：用户自建条目的「做法说明」（brief 自由文本）码点上限。ZCode 六个
 * 定义文件各 1.6–3.4K 字符，合并后上限约 6.8K，取 8000 码点。
 */
export const SUB_AGENT_BRIEF_FREE_MAX_CHARS = 8000;
/** POO-608：「一句话说明」（description）码点上限（清洗与截断单源在 normalize.ts）。 */
export const SUB_AGENT_DESCRIPTION_MAX_CHARS = 120;
/** POO-608：后台官方清单的条数上限（A1 schema 同值）。 */
export const SUB_AGENT_LIST_MAX_ENTRIES = 20;
/** POO-608：用户自建条目 id 前缀（usr_ + randomBytes(5).toString('hex')，与 dep_ 同一生成方式）。 */
export const SUB_AGENT_USER_ID_PREFIX = 'usr_';
/** 沉淀条目 id 前缀：dep_<10位随机>（内置用 builtin:scout / builtin:general）。 */
export const SUB_AGENT_DEPOSIT_ID_PREFIX = 'dep_';
/** 证据快照冻结的样例标题上限（≤3）。 */
export const SUB_AGENT_EVIDENCE_SAMPLE_TITLES_MAX = 3;
/** 证据快照冻结的样例 delegateId 上限（≤5）。 */
export const SUB_AGENT_EVIDENCE_SAMPLE_DELEGATE_IDS_MAX = 5;

/**
 * 证据快照（Plan §2.2/§3.2：冻结触发器 / 时刻 / 计数 / 窗口 / ≤3 样例
 * 标题 / ≤5 样例 delegateId）——管理面「为什么沉淀了它」的数据源；沉淀
 * 后不再变化。卡 C 引擎归约出快照内容（at 除外），saveDeposit 冻结 at。
 */
export interface SubAgentEvidence {
  /** 命中的触发器：同回合同键批次 / 跨会话窗口累计。 */
  trigger: 'batch' | 'repeat';
  /** 快照冻结时刻（epoch ms）——沉淀条目创建的写入时刻。 */
  at: number;
  /** 窗口内（或本回合）计入的 completed 件数。 */
  completedCount: number;
  /** repeat 触发器：窗口内贡献 completed 的会话数。batch 触发时缺省。 */
  sessionCount?: number;
  /** 观察窗口（天）。batch 触发时为 0（同回合）。 */
  windowDays: number;
  /** batch 触发器：触发回合同桶 completed 总数。repeat 触发时缺省。 */
  batchTotal?: number;
  /** 最近的样例标题（自动命名的候选池），≤3 条，最近在前。 */
  sampleTitles: string[];
  /** 参与证据的最近 delegateId，≤5 条，最近在前。 */
  sampleDelegateIds?: string[];
}

/** 一个子智能体定义（内置 / 官方下发 / 用户自建 / 旧沉淀共用形状）。 */
export interface SubAgentDefinition {
  /** 内置：builtin:scout / builtin:general；沉淀：dep_<10位随机>；自建：usr_<10位随机>；官方：ag-<10位hex>。 */
  id: string;
  /** 条目名（引用时精确匹配），1-60 字符。 */
  name: string;
  /** 装配的工具面档位（Plan §2.3：引用时由定义装配）。POO-608：改为由
   * tools 清单派生的派生值（deriveDelegateCapabilityFromTools），显式传参
   * 与派生值不符照旧拒；沉淀与旧行照旧携带（日志与兜底用）。 */
  capability: DelegateCapability;
  /** 模型档位（只存档名；具体型号调用时由 resolveDelegateModel(policy) 解析）。 */
  tier: DelegateTier;
  /** 脑子系统提示词末尾追加的固定模板 brief（≤600；沉淀不存自由文本）。
   * POO-608：用户自建条目的做法说明（≤8000 码点）也走本字段。 */
  brief: string;
  /** POO-608：一句话说明（≤120 码点；清洗四步单源 cleanSubAgentDescription）。
   * 内置两条与用户自建必有；旧沉淀行缺省（不进目录不进工具描述）。 */
  description?: string;
  /** POO-608：工具面（显式二选一；运行面按清单装配在 C2）。 */
  tools: SubAgentToolSelection;
  /** POO-608：来源（可见性只看 source，见 isSubAgentVisible）。 */
  source: SubAgentSource;
  /** POO-608：启用位（只对 user 有意义——停用不进目录不可引用；官方停用
   * 不下发；内置恒 true；沉淀恒 true）。缺省＝启用。 */
  enabled?: boolean;
  layer: SubAgentLayer;
  /** 创建时间（epoch ms）；内置恒 0——内置恒排前，不参与时间排序。 */
  createdAt: number;
  /** 沉淀条目的分桶键（normalizeTitleKey(name)+capability+tier）；内置缺省。
   * POO-608：不再必填（读侧旧行容忍缺 key；C3 起自建条目不落分桶键）。 */
  key?: string;
  /** 沉淀证据快照；内置缺省。 */
  evidence?: SubAgentEvidence;
}

/**
 * 存储文件的 scope 戳（Plan §2.1/§3：按投影形状设计，写时取会话不可变
 * 戳，读时戳不符当不存在）。个人层与项目层都带账号+空间；workspaceId
 * 两层都有；projectId 只有项目层带。
 */
export interface SubAgentScopeStamp {
  accountId: string;
  productSpaceId: string;
  workspaceId: string;
  projectId?: string;
}

/**
 * 脑库存储文件的磁盘形状（Plan §3）：个人层
 * ~/.polo-ai/brain-library/personal/<sha256(scopeKey)>.json；项目层
 * {workspaceRoot}/project-sessions/{projectId}/brain-library.json。
 * 写=文件锁+原子写；读按（路径,mtime,size）缓存；损坏 / 版本不符 /
 * 戳不符当不存在，不抛不删（卡 C 落地）。
 */
export interface SubAgentLibraryFile {
  v: 1;
  /** 本文件归属层（内置不落盘）。 */
  layer: Exclude<SubAgentLayer, 'builtin'>;
  scope: SubAgentScopeStamp;
  /** 乐观并发戳；每次写入 +1。 */
  revision: number;
  updatedAt: number;
  /** 沉淀条目（createdAt 升序存放；下发时降序投影）。 */
  agents: SubAgentDefinition[];
  /**
   * 墓碑：被删除条目的分桶键列表——同键不再沉淀（Plan §2.2）。
   * 开关关闭时条目不可引用不进目录，但文件与墓碑不删（产品裁决 4）。
   */
  dismissed: string[];
}
