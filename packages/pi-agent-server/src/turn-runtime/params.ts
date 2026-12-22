/**
 * POO-479 / POO-480 — every turn-runtime tunable in one place.
 *
 * Plan §3: the time values here are DEFAULTS; the turn state machine (unit 3)
 * receives `{setTimeout, clearTimeout, now}` so tests can inject a fake clock
 * — the constants themselves stay hard-coded (unit 5 calibration adjusts them
 * here, with a comment, not at call sites).
 */
export type TurnRuntimeParams = { -readonly [K in keyof typeof TURN_RUNTIME]: number };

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
 * Test seam for the loopback wire tests (POO-479 unit 3): those tests run the
 * REAL `session-server.ts` subprocess, and the 30s / 10min watchdogs cannot
 * be waited out inside a test budget. The tests spawn the worker with
 * `POLO_TURN_RUNTIME_PARAMS` (a JSON object of positive millisecond values);
 * production never sets it, so the shipped defaults above stay the single
 * source of truth. Invalid or out-of-vocabulary values are ignored.
 */
export function resolveTurnRuntimeParams(): TurnRuntimeParams {
  const raw = process.env.POLO_TURN_RUNTIME_PARAMS;
  if (!raw) return { ...TURN_RUNTIME };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const merged = { ...TURN_RUNTIME } as TurnRuntimeParams;
    for (const key of Object.keys(TURN_RUNTIME) as Array<keyof typeof TURN_RUNTIME>) {
      const value = parsed[key];
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) merged[key] = value;
    }
    return merged;
  } catch {
    return { ...TURN_RUNTIME };
  }
}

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
   *
   * Overflow verdict (FINAL, POO-479 review round): TRUE overflow = the error
   * message matches the SDK overflow word list AND the context occupancy is
   * nearing the window (`contextTokens > contextWindow - reserveTokens`, the
   * SAME formula as the pre-send check). `limitDowngrades > 0` with usage NOT
   * near the window → an output-limit rejection: the original error surfaces
   * verbatim and NO compaction runs. Usage near the window → true overflow:
   * compact and resend (implemented in unit 3's turn runtime; documented here
   * and in output-limit.ts's header).
   */
  downgradeLadder: [32_000, 16_384, 8_192],
  /**
   * POO-480 (thinking-only retries): first value strictly above the current
   * effective limit, used as the raised cap for the next request.
   */
  thinkingRaiseLadder: [131_072, 262_144],
} as const;

/**
 * Unit 5 pre-production calibration checklist — results are recorded HERE and
 * in the test fixtures (plan §4 unit 5):
 *  1. Probe the gateway's rejection text for an explicit 1048576 cap
 *     (`scripts/probe/length-probe.ts` `cap-accept`) and pin the fixture to
 *     that exact shape.
 *  2. Measure the p95 of request-issue → first stream event with thinking ON
 *     (probe logs show first content arriving only at the END of the total
 *     latency — 71s / 114s). If the healthy path can exceed
 *     `firstEventTimeoutMs`, raise the constant HERE before the release;
 *     the 30s default must not kill healthy long generations.
 *  3. Probe what shape the gateway returns for a TRUE context overflow
 *     (needed to keep the overflow verdict's word list honest — the
 *     downgrade ladder's empty-body 400 shape must stay distinguishable
 *     from it).
 *  4. The delay from a compaction END to the follow-up request being issued
 *     (`compactResendStartTimeoutMs` guards exactly that gap — review I3;
 *     first-event latency after the request is item 2's measurement). The
 *     gap is normally milliseconds; if a real environment (slow disk
 *     rebuilding agent state, big kept-recent sets) can exceed 10s, raise
 *     the constant HERE.
 *  5. (POO-479 unit 4 review) The p95 of SESSION RESTORE (ensureSessionReady
 *     / worker session rebuild) → request issued. The main process's 30s
 *     「prompt written → request issued」watch spans the WHOLE gap INCLUDING
 *     that restore (the worker emits `started` only once the request is
 *     actually issued), so a slow rebuild (big session file, cold caches,
 *     slow disk) eats into the same budget — measure it; if a healthy
 *     restore can approach 30s, raise the main-process constant (or split
 *     the phase) rather than letting restores kill turns.
 */
