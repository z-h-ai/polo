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
}

/**
 * POO-479 unit 4 review (plan §7 ruling ⑦) — the MAIN-process no-motion
 * watchdog's deadline. It guards ONLY the gap between「prompt written to the
 * worker」and「the worker issued its first model request」(the worker emits
 * `polo_turn_status{phase:'started'}` at that moment, and the main process
 * permanently disarms the watch on it). After `started`, this turn's silence
 * belongs to the worker's own first-event watchdog — the main process never
 * resends and never terminates. The constant lives beside the shared flags
 * because the worker's params file (pi-agent-server/src/turn-runtime/params.ts)
 * is outside server-core's import reach, and both sides must read the SAME
 * number from a single definition. Gated by `TURN_RUNTIME_FLAGS.watchdogs`.
 */
export const NO_MOTION_RESEND_TIMEOUT_MS = 30_000
