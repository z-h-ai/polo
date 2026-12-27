/**
 * POO-516 V2 — first-insight budget constants (认识上限).
 *
 * The engine's whole spend is bounded by THIS table (SETUP-10: 首次认识不扣
 * 用户积分 → 达到上限即停，如实显示「先了解到这里」). Every consumer imports
 * from here — no engine-local magic numbers. Values follow plan-stage2
 * §接口约定「认识上限」 verbatim:
 *
 *   每来源查询 3 次 / 取回 8 条 / 摘要截 300 字；
 *   归纳调用 ≤4 次 / 输入 12000 字 / 总时长 120s；
 *   交底 3–5 条 / 建议 ≤3；每空间最多跑 2 次。
 */

/** Search calls per data source (feishu / wecom / dingtalk planes). */
export const FIRST_INSIGHT_QUERIES_PER_SOURCE = 3

/** Items taken from each source's results. */
export const FIRST_INSIGHT_ITEMS_PER_SOURCE = 8

/** Title/snippet text is truncated to this many characters before synthesis. */
export const FIRST_INSIGHT_SNIPPET_MAX_CHARS = 300

/** Synthesis (归纳) mini-model calls for the whole run. */
export const FIRST_INSIGHT_MAX_SYNTHESIS_CALLS = 4

/** Total input characters across synthesis calls. */
export const FIRST_INSIGHT_MAX_SYNTHESIS_INPUT_CHARS = 12000

/** Wall-clock budget of one full run (ms). */
export const FIRST_INSIGHT_MAX_TOTAL_MS = 120_000

/** 交底卡 entries — at least this many, at most that many. */
export const FIRST_INSIGHT_CARD_MIN_ENTRIES = 3
export const FIRST_INSIGHT_CARD_MAX_ENTRIES = 5

/** Starter suggestions carried per run (建议卡 ≤3). */
export const FIRST_INSIGHT_MAX_SUGGESTIONS = 3

/** A space runs the insight at most this many times, ever. */
export const FIRST_INSIGHT_MAX_RUNS_PER_SPACE = 2
