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
