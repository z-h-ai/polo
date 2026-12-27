/**
 * POO-479 / POO-480 — turn-runtime feature flags, shared by the Electron main
 * process and the pi-agent-server worker.
 *
 * These are the single rollback surface for the POO-479/480 turn runtime:
 * every risky behaviour is switchable here without code changes. The engine
 * pin itself (POO-479 unit 2: auto-compaction OFF + no conversation-layer
 * auto-continue) deliberately has NO flag — re-enabling it would also require
 * restoring the main-process overflow state machine, so rollback is a revert
 * of the release commit instead (plan §5).
 */
export const TURN_RUNTIME_FLAGS = {
  /** false = no compaction before sending a new message; only a real context overflow triggers one. */
  preSendCompaction: true,
  /** false = a model overflow error goes straight down the existing error path. */
  overflowRecovery: true,
  /**
   * 'registered' = every model request explicitly sends the registered output
   * limit (model.maxTokens, 32000 for unregistered models) with the
   * downgrade ladder as fallback. 'sdk_default' = back to the SDK behaviour
   * of not sending maxTokens (min(registered, 32000) applies provider-side).
   */
  outputLimit: 'registered' as 'registered' | 'sdk_default',
  /** POO-480: false = judge truncated turns only, never auto-continue them. */
  autoContinue: true,
  /** false = all turn watchdogs (first event / stream idle) and the no-activity resend are off. */
  watchdogs: true,
  /**
   * POO-481 (plan 回滚): false = the worker does not register the `todo`
   * tool — sessions go back to the v0.91.0 toolset and request bytes
   * (managed-file-only never registers it regardless of this flag).
   */
  planTool: true,
  /**
   * POO-481: false = the plan list is recorded and reported
   * (`polo_plan_update`) but the runtime never nudges / continues / verifies
   * from it — the strip still shows progress.
   */
  planContinuation: true,
  /**
   * POO-481 (plan Q5): false = the 3rd same-reply continuation is a plain
   * continuation again instead of the split-to-list reminder.
   */
  splitToList: true,
  /**
   * POO-481 (plan §3/回滚): false = an all-done list ends the turn directly
   * as completed — the independent verification (polo_plan_verify → U5's
   * real query) never runs. The plan continuation loop feeds this to the
   * four-state prediction (plan-state.predictPlanAction).
   */
  planVerification: true,
  /**
   * POO-533 换脑底座（plan 回滚）：false = `delegate` 工具不注册（会话层
   * 每回合的 allowDelegate 判定一律 false）、`call_llm` 不做档位解析。
   * 关掉后行为与卡合并前逐字节一致——配置没下发时本来就 fail-closed，
   * 这个开关是工程侧的总闸。
   */
  delegate: true,
  /**
   * POO-533/POO-534（plan 回滚，卡 4 消费）：false = 交付前核对的**新停泊
   * 点**不触发（回合行为与现状逐字节一致）。出场② 的既有核验停泊点不归
   * 本开关管。本卡只定义开关本身，不接线。
   */
  preDeliverCheck: true,
  /**
   * POO-568（plan 回滚，工程总闸）：false = 信封落盘不跳过摘要、自动瘦身
   * 不安装——行为与现状逐字节一致。运营开关是另一道闸（管理端下发、
   * 不配即关，经 init 消息 `compactionAutomation` 到 worker）；两道闸都
   * 开，信封与瘦身才生效。
   */
  compactionAutomation: true,
  /**
   * POO-569 B0 (plan 回滚)：false = the compaction parameters fall back to
   * the pre-policy fixed values — the settings-file/SDK-default
   * reserveTokens (16384) for both the runtime threshold and the summary
   * request cap, keepRecentTokens untouched. true = both knobs derive from
   * the ACTIVE model's metadata per turn (turn-runtime/compaction-policy.ts;
   * the settings-manager pin in retry-policy.ts evaluates the closure on
   * every read, so a mid-session model switch retunes the very next
   * request).
   */
  modelCompactionPolicy: true,
  /**
   * POO-569 B4 (plan 回滚)：false = the auto compactions (pre-send AND
   * overflow recovery) run unconditionally again, even when the session has
   * been rapid-refilling through consecutive compactions without real work.
   * true = at the third consecutive rapid refill (fewer than 3 tool-bearing
   * assistant messages per interval, derived from the session entries —
   * compaction.ts) the needed AUTO compaction is refused and the turn ends
   * compaction_failed with reason compaction_loop_breaker. Manual /compact
   * is never gated by this.
   */
  compactionLoopBreaker: true,
  /**
   * POO-569 B1 (plan 回滚)：false = no post-compaction reinjection — the
   * worker never appends the polo.context-restored message at the turn start
   * or after an in-turn compaction; transcript and requests stay
   * byte-for-byte pre-B1. true = the executor (turn-runtime/reinject.ts)
   * puts the approved plan / key requirements / recent files / saved-outputs
   * back, budget-capped, when the session entries show a compaction since the
   * last injection. Manual /compact is never an injection point (plan
   * 最易做错 #1); it is covered by the NEXT turn's start judgment.
   */
  postCompactionReinject: true,
}

/**
 * POO-479 unit 4 review (plan §7 ruling ⑦) — the MAIN-process no-motion
 * watchdog's deadline. It guards ONLY the gap between「prompt written to the
 * worker」and「the worker issued its first model request」(the worker emits
 * `polo_turn_status{phase:'started'}` at that moment, and the main process
 * permanently disarms the watch on it). After `started`, this turn's silence
 * belongs to the worker's first-event watchdog — the main process never
 * resends and never terminates. The constant lives beside the shared flags
 * because the worker's params file (pi-agent-server/src/turn-runtime/params.ts)
 * is outside server-core's import reach, and both sides must read the SAME
 * number from a single definition. Gated by `TURN_RUNTIME_FLAGS.watchdogs`.
 *
 * 2026-12-22 预发实测校准：维持 30s。该空档的端到端实测（真实 worker 子进程 +
 * 回环上游，各 5 次，详见 turn-runtime/params.ts 校准记录第 5 条）：普通小会话
 * p95 = 7ms（含会话创建），2000 条消息大会话恢复 p95 = 11ms（发请求时带上全部
 * 2000 条，证明恢复在测量窗口内），裕量 ≈ 2700×。若未来实测 p95 逼近 30s，按
 * 「p95 × 3、向上取整到 5s 整数倍」上调此值。
 */
export const NO_MOTION_RESEND_TIMEOUT_MS = 30_000
