/**
 * POO-260 U0（客户端侧）— 个人记忆一期数值常量（落死）。
 *
 * 单一来源：代码级 Plan（已锁定 2026-12-31）D6 数值表（含复核修订追加的三行）
 * ＋ §4 接口约定的时限/正文上限。契约编号 `poo260-memory-contract-r1`；admin
 * 侧镜像同值（两仓共用同一组测试向量，调数值＝契约修订）。
 *
 * 全部为编译期常量——任何运行时改写都是契约破坏。
 */

// ── 预召回（D6）──────────────────────────────────────────────────────────

/** 预召回注入条数上限。 */
export const MEMORY_RECALL_MAX_ITEMS = 8;
/** 预召回注入整块字符预算。 */
export const MEMORY_RECALL_MAX_CHARS = 2000;
/** 单条注入截断（全文走 memory_search 工具）。 */
export const MEMORY_RECALL_ITEM_MAX_CHARS = 200;
/** 预召回硬时延上限（到点即取消，本轮不注入）。 */
export const MEMORY_RECALL_TIMEOUT_MS = 800;
/** 首轮偏好保底条数。 */
export const MEMORY_RECALL_PREFERENCE_FLOOR_ITEMS = 3;
/** 延续语兜底条数（最近更新的 ongoing）。 */
export const MEMORY_RECALL_CONTINUITY_ITEMS = 3;
/** 连续超时熔断阈值（次）。 */
export const MEMORY_RECALL_SUSPEND_AFTER = 3;
/** 熔断时长（ms）。 */
export const MEMORY_RECALL_SUSPEND_MS = 600000;
/** 自适应降档后的超时（滚动 20 轮 p95>600ms 时）。 */
export const MEMORY_RECALL_ADAPTIVE_TIMEOUT_MS = 400;
/** 预召回准入线：只作用在命中分上（≥1.5 = 至少一个 ≥4 字关键词命中）。 */
export const MEMORY_RECALL_MIN_MATCH_SCORE = 1.5;

// ── 打分（D2 r2）────────────────────────────────────────────────────────

/** 时近因子下限（I2：recencyFactor ∈ (0.5, 1]）。 */
export const MEMORY_RECENCY_FLOOR = 0.5;
/** 时近衰减分量的时间常数（天）。 */
export const MEMORY_RECENCY_HALF_LIFE_DAYS = 30;

// ── 关键词与候选（D2 r2）────────────────────────────────────────────────

/** 单次抽取的关键词上限。 */
export const MEMORY_KEYWORDS_MAX = 24;
/** 服务端候选上限（截断按相关，不按时近）。 */
export const MEMORY_SEARCH_CANDIDATE_LIMIT = 200;

// ── 时限与可检索（§4 接口约定）───────────────────────────────────────────

/** memory_search 工具检索时限。 */
export const MEMORY_TOOL_TIMEOUT_MS = 8000;
/** 管理面列表时限（超时显式错误态）。 */
export const MEMORY_MANAGE_LIST_TIMEOUT_MS = 10000;
/** 写成功到另一设备可检索的端到端上限（超出即 MEM-18 失败）。 */
export const MEMORY_SEARCHABLE_SLA_MS = 5000;

// ── 正文上限（D1 / §4，JS 字符数，DB CHECK 镜像契约）────────────────────

/** 条目标题上限。 */
export const MEMORY_ENTRY_TITLE_MAX_CHARS = 200;
/** 条目正文上限。 */
export const MEMORY_ENTRY_BODY_MAX_CHARS = 2000;
/** 历史会话提炼上限（超限按句界截断并标记）。 */
export const MEMORY_DIGEST_MAX_CHARS = 1000;

// ── 抑制/忘掉（D11／§4）────────────────────────────────────────────────

/** forget 单条长度上限（契约 §2 MEMORY_FORGET_ITEM_MAX_CHARS；批 3 顺带 A3 收进单一来源）。 */
export const MEMORY_FORGET_ITEM_MAX_CHARS = 500;

// ── 批量应用（契约 §2；迁移分块用）──────────────────────────────────────

/** 批量应用单批条目上限（迁移三步的超限段按此分块，幂等键不受分块影响）。 */
export const MEMORY_BATCH_MAX_ITEMS = 50;

// ── 沉淀漏斗与排水（D3 r2 机制 2/4/6）────────────────────────────────────

/** 单次采集快照字符上限（超限保尾部、丢头部，写 snapshot_truncated）。 */
export const MEMORY_SNAPSHOT_MAX_CHARS = 12000;
/** 排除集上限（先入先出）。 */
export const MEMORY_EXCLUDED_CAP = 500;
/** 待提炼记录过期时限（7 天）。 */
export const MEMORY_PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 边界后排水延迟（每来一个边界重置）。 */
export const MEMORY_DRAIN_DELAY_MS = 15 * 1000;
/** 提取候选预取上限（关键词检索命中）。 */
export const MEMORY_EXTRACT_CANDIDATE_LIMIT = 20;
/** 提取时当前项目 ongoing 清单上限。 */
export const MEMORY_EXTRACT_ONGOING_LIMIT = 30;
/** 提取时抑制清单上限。 */
export const MEMORY_EXTRACT_SUPPRESSION_LIMIT = 200;
/** 失败退避步长（1m/5m/15m/30m；第 5 次失败落 failed）。 */
export const MEMORY_EXTRACT_BACKOFF_STEPS_MS: readonly number[] = [
  60 * 1000,
  5 * 60 * 1000,
  15 * 60 * 1000,
  30 * 60 * 1000,
];
/** 失败次数上限（含首次；≥5 次 → failed）。 */
export const MEMORY_EXTRACT_MAX_ATTEMPTS = 5;

// ── 自动整理（D4，批 3 U-C8）────────────────────────────────────────────

/** 自动整理下限：活动 system 条目 <30 条不跑。 */
export const MEMORY_ORGANIZE_MIN_SYSTEM_ENTRIES = 30;
/** 自动整理触发臂：距上次成功整理 ≥20 条 system 新增。 */
export const MEMORY_ORGANIZE_NEW_ENTRIES_TRIGGER = 20;
/** 自动整理节流：每用户×空间 24h 内最多 1 次（也是 24h 触发臂）。 */
export const MEMORY_ORGANIZE_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** 整理样本上限：system 条目 ≤150（标题＋正文前 300 字）。 */
export const MEMORY_ORGANIZE_SAMPLE_SYSTEM_MAX = 150;
/** 整理样本上限：user 条目 ≤100（仅标题——亲口让记的只提醒不擅改）。 */
export const MEMORY_ORGANIZE_SAMPLE_USER_MAX = 100;
/** system 样本正文预览长度。 */
export const MEMORY_ORGANIZE_BODY_PREVIEW_CHARS = 300;
