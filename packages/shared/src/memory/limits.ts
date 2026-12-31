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
