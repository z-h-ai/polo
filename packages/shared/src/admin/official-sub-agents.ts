/**
 * POO-611 — 官方子智能体清单（后台下发字段 `officialSubAgents`）的宽松解析。
 *
 * 字段由管理端经 `/api/llm-connections` 下发（与 delegatePolicy、
 * compactionAutomation 并列的顶层可选字段），是运营数据——解析只能降级，
 * 绝不能打断连接同步。与既有「一处非法、整体作废」的 strict 解析不同，
 * 本模块按拍板口径（POO-583 §5.6 / 决定表第 2 条）做**宽松逐条校验**：
 * 一条写坏只丢一条，全部非法才回落兜底并留诊断——运营一条做法说明写坏，
 * 不能让全量用户失去换脑。
 *
 * 口径（逐条对应测试）：
 * - 字段缺失 / 非对象 / `version===1` 但 `agents` 非数组 → 未配置，
 *   返回 undefined，**不落诊断**（缓存照常写空数组，生效清单回落兜底）；
 * - `version !== 1`（含缺 version 的对象）→ `unsupported_version`，
 *   清单作空、回落兜底、落一条 `sub_agents_sync` 诊断；
 * - 每条独立校验（id 正则 / 名字可发布 / 说明清洗后非空 / tier 枚举 /
 *   tools 形状 / brief 长度），坏条丢弃；`enabled:false` 的条目直接丢弃
 *   （后台保证不下发，双保险）；id 清单内唯一、名字归一键清单内唯一、
 *   保留下发顺序（顺序即展示顺序）；条数按 {@link SUB_AGENT_LIST_MAX_ENTRIES}
 *   封顶（A1 schema 同值，超出按丢弃计）；
 * - 非空清单但合法条目为零 → `fallback_all_invalid`（count=收到的条数）；
 *   有丢有留 → `dropped_invalid`（count=丢弃条数，含 enabled:false 与超限）；
 *   全部合法 → `ok`（不落诊断）。
 *
 * 校验尺全部单源引 C1（POO-608）的纯函数（`isPublishableSubAgentName` /
 * `cleanSubAgentDescription` / `SUB_AGENT_TOOL_NAMES` /
 * `SUB_AGENT_LIST_MAX_ENTRIES`），不另起一套尺；说明清洗的跨仓契约向量
 * 直接引 {@link SUB_AGENT_CONTRACT_VECTORS}（本模块不复制向量内容，
 * 以别名再导出同一钉值供消费方断言）。
 */

import {
  DELEGATE_TIERS,
  type DelegateTier,
} from '../agent/delegate/contract.ts';
import {
  SUB_AGENT_BRIEF_FREE_MAX_CHARS,
  SUB_AGENT_LIST_MAX_ENTRIES,
  type SubAgentToolSelection,
} from '../agent/delegate/library/types.ts';
import { SUB_AGENT_TOOL_NAMES, SUB_AGENT_TOOL_NAME_SET, type BrainToolKind } from '../agent/delegate/toolset.ts';
import {
  cleanSubAgentDescription,
  isPublishableSubAgentName,
  normalizeTitleKey,
} from '../agent/delegate/library/normalize.ts';
import { SUB_AGENT_CONTRACT_VECTORS_SHA256 } from '../agent/delegate/library/contract-vectors.ts';

/**
 * 钉值：与 C1（`library/contract-vectors.ts`）、polo-admin A1 同一把尺的
 * 同一个 sha256（16 条清洗契约向量）。别名再导出——admin 面的消费方与
 * 测试从这里断言，向量本体不复制。
 */
export const ADMIN_SUB_AGENT_CONTRACT_VECTORS_SHA256 = SUB_AGENT_CONTRACT_VECTORS_SHA256;

/** 官方条目 id 的形状（决定表第 1 条）：小写字母/数字开头，1–40 位。 */
const OFFICIAL_SUB_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/**
 * 线上形状的一条官方条目（POO-611 ③契约 A）：后台只下发这六个字段——
 * `enabled` 是后台存储层字段，下发路径剥掉（后台「停用」＝不下发）；
 * 客户端遇到 `enabled:false` 也丢弃（双保险）。数组顺序即展示顺序。
 */
export interface OfficialSubAgentEntry {
  /** `ag-` 前缀类 id（`^[a-z0-9][a-z0-9_-]{0,39}$`），清单内唯一。 */
  id: string;
  /** 条目名（1–60 码元、可发布、清单内归一键唯一）。 */
  name: string;
  /** 一句话说明（清洗后的值，1–120 码点——存的就是发的，清洗幂等）。 */
  description: string;
  /** 模型档位（只存档名）。 */
  tier: DelegateTier;
  /** 工具面（`all` 或 1–7 个内建名去重规范序）。 */
  tools: SubAgentToolSelection;
  /** 做法说明（模型可见自由文本，1–8000 码点）。 */
  brief: string;
}

/** `/api/llm-connections` 响应里 `officialSubAgents` 字段的线上形状。 */
export interface OfficialSubAgentsDelivery {
  version: 1;
  agents: OfficialSubAgentEntry[];
}

/**
 * 一次解析的结果口径（诊断只对非 `ok` 的三种落一条 `sub_agents_sync`）：
 * - `ok`：全部条目合法（含配置为空清单），不落诊断；
 * - `unsupported_version`：`version !== 1`，清单作空；
 * - `fallback_all_invalid`：清单非空但合法条目为零（回落兜底），count=收到的条数；
 * - `dropped_invalid`：有丢有留，count=丢弃条数（含坏条、enabled:false、超限）。
 */
export type OfficialSubAgentsSyncOutcome =
  | 'ok'
  | 'unsupported_version'
  | 'fallback_all_invalid'
  | 'dropped_invalid';

export interface ParsedOfficialSubAgents {
  /** 合法条目（保留下发顺序；description 为清洗后的值）。 */
  agents: OfficialSubAgentEntry[];
  outcome: OfficialSubAgentsSyncOutcome;
  /** 诊断 count：fallback=收到的条数；dropped=丢弃条数；其余 0。 */
  count: number;
}

/**
 * 单条宽松校验（坏条返回 null，调用方丢弃）。写入侧与读侧（缓存文件被
 * 外部改写后的再校验）共用这一把尺，保证盘上永远只有合法条目。
 */
export function parseOfficialSubAgentEntry(raw: unknown): OfficialSubAgentEntry | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  // 双保险：后台保证停用条目不下发；带 `enabled:false` 的条目即便下发也丢弃。
  if (record.enabled === false) return null;
  const id = record.id;
  if (typeof id !== 'string' || !OFFICIAL_SUB_AGENT_ID_PATTERN.test(id)) return null;
  const name = record.name;
  // 名字：非空、≤60 码元、可发布（清洗会改写或含保留序列的名字整条拒）。
  if (typeof name !== 'string' || !isPublishableSubAgentName(name)) return null;
  const rawDescription = record.description;
  // 一句话说明：跑 C1 同一把清洗（五步），拒空值与含 `<`/`>` 的值；存清洗后的值。
  if (typeof rawDescription !== 'string') return null;
  const cleaned = cleanSubAgentDescription(rawDescription);
  if (!cleaned.ok) return null;
  const tier = record.tier;
  if (typeof tier !== 'string' || !(DELEGATE_TIERS as readonly string[]).includes(tier)) return null;
  const tools = parseSubAgentTools(record.tools);
  if (!tools) return null;
  const brief = record.brief;
  // 做法说明：模型可见自由文本，1–8000 码点；纯空白等于没有，拒。
  if (typeof brief !== 'string' || !brief.trim()) return null;
  if (Array.from(brief).length > SUB_AGENT_BRIEF_FREE_MAX_CHARS) return null;
  return { id, name, description: cleaned.value, tier: tier as DelegateTier, tools, brief };
}

/**
 * tools 的形状校验（决定表第 4 条）：`{mode:'all'}` 或
 * `{mode:'custom', names 1–7 个已知内建名、无重复}`——custom 通过时按
 * {@link SUB_AGENT_TOOL_NAMES} 规范序归一（下发顺序漂移不改变生效清单，
 * 也让缓存与签名对序不敏感）。未知名 / 空清单 / 重复 / 形状不符整条拒
 * （fail-closed：协议外名字绝不因出现在清单里就变成脑子工具）。
 */
function parseSubAgentTools(raw: unknown): SubAgentToolSelection | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.mode === 'all') return { mode: 'all' };
  if (record.mode !== 'custom') return null;
  const names = record.names;
  if (!Array.isArray(names) || names.length === 0 || names.length > SUB_AGENT_TOOL_NAMES.length) return null;
  const seen = new Set<string>();
  for (const name of names) {
    if (typeof name !== 'string' || !SUB_AGENT_TOOL_NAME_SET.has(name)) return null;
    if (seen.has(name)) return null; // 重复：下发的 names 契约就是去重的
    seen.add(name);
  }
  // 规范序归一（子集过滤保序）。
  return { mode: 'custom', names: SUB_AGENT_TOOL_NAMES.filter(kind => seen.has(kind as BrainToolKind)) };
}

/**
 * 跨条规则（POO-610 C4 审查移交②抽出的导出纯函数；规则与口径不变）：对
 * 已过单条校验的条目清单施加——
 * - id 清单内唯一（决定表第 1 条）；
 * - 名字按归一键（normalizeTitleKey）清单内唯一——后台检查项同尺；
 * - 条数按 {@link SUB_AGENT_LIST_MAX_ENTRIES} 封顶（后台清单 1–20 条）。
 * 撞车时保首个（与解析取首命中一致），后者丢弃；保留传入顺序（顺序即展
 * 示顺序）。两个消费方共用这一把尺：下发解析（parseOfficialSubAgents）与
 * 缓存读侧（official-sub-agents-cache 对外部改写脏档的再校验）——同一份
 * 磁盘文件无论走哪条路都得到同一个清单。
 */
export function dedupeAndCapOfficialSubAgents(
  entries: readonly OfficialSubAgentEntry[],
): OfficialSubAgentEntry[] {
  const survivors: OfficialSubAgentEntry[] = [];
  const seenIds = new Set<string>();
  const seenNameKeys = new Set<string>();
  for (const entry of entries) {
    if (seenIds.has(entry.id)) continue;
    const nameKey = normalizeTitleKey(entry.name);
    if (seenNameKeys.has(nameKey)) continue;
    seenIds.add(entry.id);
    seenNameKeys.add(nameKey);
    survivors.push(entry);
    if (survivors.length >= SUB_AGENT_LIST_MAX_ENTRIES) break;
  }
  return survivors;
}

/**
 * 宽松解析下发的 `officialSubAgents` 字段。永不抛错。
 * 返回 undefined ＝ 未配置（字段缺失 / 非对象 / version 合法但 agents 非数组
 * ——不落诊断，调用方照常写空缓存）；返回对象时 `agents` 是合法条目
 * （可能为空——空时按 outcome 判断回落与诊断）。
 */
export function parseOfficialSubAgents(raw: unknown): ParsedOfficialSubAgents | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) {
    // 版本不符（含缺 version 的对象）：清单作空，落 unsupported_version。
    return { agents: [], outcome: 'unsupported_version', count: 0 };
  }
  if (!Array.isArray(record.agents)) return undefined; // 形状残缺＝未配置
  const received = record.agents.length;
  const perEntryValid: OfficialSubAgentEntry[] = [];
  for (const rawEntry of record.agents) {
    const entry = parseOfficialSubAgentEntry(rawEntry);
    if (entry) perEntryValid.push(entry);
  }
  // 跨条唯一与封顶单源在 dedupeAndCapOfficialSubAgents（缓存读侧共用）。
  const survivors = dedupeAndCapOfficialSubAgents(perEntryValid);
  const dropped = received - survivors.length;
  if (received > 0 && survivors.length === 0) {
    return { agents: [], outcome: 'fallback_all_invalid', count: received };
  }
  if (dropped > 0) {
    return { agents: survivors, outcome: 'dropped_invalid', count: dropped };
  }
  return { agents: survivors, outcome: 'ok', count: 0 };
}
