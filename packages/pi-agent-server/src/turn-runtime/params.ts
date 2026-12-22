/**
 * POO-479 / POO-480 — every turn-runtime tunable in one place.
 *
 * Plan §3: the time values here are DEFAULTS; the turn state machine (unit 3)
 * receives `{setTimeout, clearTimeout, now}` so tests can inject a fake clock
 * — the constants themselves stay hard-coded (unit 5 calibration adjusts them
 * here, with a comment, not at call sites).
 */
export const TURN_RUNTIME = {
  /** Watchdog: no first provider event this long after the request was issued ends the turn as no_response. */
  firstEventTimeoutMs: 30_000,
  /** Watchdog: no stream data for this long while a request is in flight ends the turn as stalled. */
  streamIdleTimeoutMs: 600_000,
  /** After a compaction, this long without the resend starting ends the turn. */
  compactResendStartTimeoutMs: 10_000,
  /** Deadline for the "wait until the SDK event queue is stable" drain step. */
  drainDeadlineMs: 10_000,
  /** Deadline for one explicit compaction operation. */
  compactionDeadlineMs: 300_000,
} as const;

/**
 * POO-480 — per-turn continuation budgets. Each counter is independent;
 * compaction requests do not count against any of them.
 */
export const CONTINUATION_LIMITS = {
  /** Text continuations after a `length` stop with body text. */
  textContinuations: 3,
  /** Thinking-only retries after a `length` stop with no body and no tool calls. */
  thinkingOnlyRetries: 2,
  /** Consecutive truncated tool calls blocked (the 4th is the last one run into). */
  toolTruncationBlocks: 3,
  /** Retries after a completely empty reply. */
  emptyRetries: 1,
  /** Overflow recovery attempts (compact + resend) per turn. */
  overflowRecoveries: 1,
} as const;

/** POO-479 unit 1 — explicit per-request output limits and the fallback ladders. */
export const OUTPUT_LIMITS = {
  /** Registered value for models without a positive model.maxTokens. */
  unregisteredDefault: 32_000,
  /**
   * Transparent downgrade ladder for rejected explicit caps: on a gateway 400
   * (non-overflow / non-auth / non-rate-limit) the request is resent at the
   * first ladder value strictly below the rejected one. Rejected at the last
   * rung → the original error surfaces.
   *
   * Production gateway rejection shape (POO-479 probe, plan unit 5): a bare
   * EMPTY-BODY 400 — openai-node surfaces it as "400 status code (no body)".
   * The SDK's isContextOverflow matches that shape via its Cerebras pattern,
   * which the exclusion table in turn-runtime/output-limit.ts filters out.
   * Handoff risk for unit 3: when the ladder is exhausted the surfaced error
   * IS overflow-shaped, so judge overflow only after checking
   * limitDowngrades > 0 — a turn that already downgraded must NOT go through
   * compaction (logic lives in unit 3; documented here and in
   * output-limit.ts's header).
   */
  downgradeLadder: [32_000, 16_384, 8_192],
  /**
   * POO-480 (thinking-only retries): first value strictly above the current
   * effective limit, used as the raised cap for the next request.
   */
  thinkingRaiseLadder: [131_072, 262_144],
} as const;
