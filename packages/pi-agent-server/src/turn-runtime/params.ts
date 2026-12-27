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
  /**
   * Watchdog: no first provider event this long after the request was issued
   * ends the turn as no_response. 2026-12-22 预发实测校准 (staging,
   * deepseek-flash, thinking high, streaming — probe-firstevent.json): the
   * first reasoning delta arrived at 855 / 812 / 770 ms over 3 runs, ≈35×
   * margin — the 30s default STAYS. The earlier "content only at the end"
   * shapes (probe-ceiling-b.log, 71s/114s) were total-latency artifacts of
   * non-streaming probes, not the streaming production path.
   */
  firstEventTimeoutMs: 30_000,
  /**
   * POO-534 MS-02 — the LATE-TURN first-event extension cap. Watchdog
   * deadline for a model request = `firstEventTimeoutMs` for the FIRST
   * request of a turn (the 2026-12-22 calibration: p95 855ms, ~35x margin)
   * — but for SUBSEQUENT requests the deadline grows with the live context:
   * base + min(contextTokens, this cap) milliseconds (~1s per 1k tokens,
   * capped). Real-machine evidence (POO-532 smoke-1/smoke-2): a long turn's
   * WRAP-UP request on a ~full-context transcript with max thinking could
   * not produce its first event within the flat 30s and was killed as
   * no_response — the deliverables were already on disk and the turn LOOKED
   * like "no answer". The arming mechanics are unchanged; only the deadline
   * value scales. 工程定，POLO_TURN_RUNTIME_PARAMS-overridable.
   */
  lateTurnFirstEventCapMs: 120_000,
  /** Watchdog: no stream data for this long while a request is in flight ends the turn as stalled. */
  streamIdleTimeoutMs: 600_000,
  /** After a compaction, this long without the resend starting ends the turn. */
  compactResendStartTimeoutMs: 10_000,
  /** Deadline for the "wait until the SDK event queue is stable" drain step. */
  drainDeadlineMs: 10_000,
  /** Deadline for one explicit compaction operation. */
  compactionDeadlineMs: 300_000,
  /**
   * POO-481 (plan §5): the worker's deadline for awaiting the main process'
   * independent plan verification (`plan_verify_response`) after emitting
   * `polo_plan_verify`. Wired by the plan continuation loop (unit U3/U5);
   * override via POLO_TURN_RUNTIME_PARAMS so wire tests can tighten it, like
   * every other value above. On deadline (or abort) the verification is
   * treated as PASSED per the plan §3 ruling (写 diag，不卡用户).
   */
  planVerifyTimeoutMs: 300_000,
  /**
   * POO-534 (plan §3.6): the worker's deadline for awaiting the main process'
   * answer to a `polo_pre_deliver_verify` request (交付前核一遍，出场② 的
   * 新停泊点). Same value as `planVerifyTimeoutMs` — the check brain runs
   * INSIDE this wait, so the main process caps its run at
   * min(DELEGATE_RUNTIME.preDeliverCheckRunMs, waitMs − 60_000). Override via
   * POLO_TURN_RUNTIME_PARAMS like every value above. Gated by
   * TURN_RUNTIME_FLAGS.preDeliverCheck (false = the parking point never
   * fires; the turn behaviour stays byte-for-byte identical).
   */
  preDeliverVerifyTimeoutMs: 300_000,
} as const;

/**
 * POO-481 (plan §2/§4 单元 U1) — the plan (task list) counting limits. These
 * are structural bounds shared by the worker's pure plan state
 * (turn-runtime/plan-state.ts) and the main process; they are NOT
 * millisecond params, so they stay OUT of the POLO_TURN_RUNTIME_PARAMS
 * vocabulary on purpose (a bad env value here would silently reshape the
 * list contract, not just a watchdog window).
 */
export const PLAN_LIMITS = {
  /** Maximum steps in one list (the todo tool schema rejects more). */
  maxItems: 50,
  /** Consecutive no-progress self-stops before the list stops as no_progress. */
  noProgressRounds: 2,
  /** Consecutive failed verifications before the list stops as no_progress. */
  verifyFailures: 2,
  /** Bounded trace rows kept on the record. */
  trace: 40,
  /** Bounded execution facts kept on the record (main process). */
  facts: 40,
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

/**
 * POO-569 B1 — the post-compaction reinjection budgets (plan B1). The WHOLE
 * message scales with the window so a small window is not pushed back over
 * the compaction threshold by the cure itself; sections are capped
 * individually and the trimmer drops whole sections from the LOWEST priority
 * (saved-outputs → read files → modified files → key requirements → plan).
 * Token counts use the repo-wide chars/4 density (SDK estimateTokens).
 */
export const REINJECT_LIMITS = {
  /** The approved plan's section cap (chars). */
  planMaxChars: 4_000,
  /** Key requirements: total and per-item caps (chars). */
  keyRequirementsMaxTotalChars: 2_500,
  keyRequirementMaxChars: 1_500,
  /** Recent files section: total and per-file caps (tokens). */
  filesMaxTokens: 4_000,
  fileMaxTokens: 1_500,
  /** A file larger than this is NOT re-read — a path-only line goes back instead (bytes). */
  fileRereadMaxBytes: 64 * 1024,
  /** The saved-outputs (envelope) list shows at most this many entries. */
  envelopeListMaxItems: 20,
  /**
   * The whole message's token budget: min(10000, max(2000, floor(window × 0.08)))
   * — bounded at 2000 so even a tiny window gets a meaningful injection, and
   * at 10000 so a 1M-window model does not carry a huge fixed tax.
   */
  totalTokens(contextWindowTokens: number): number {
    return Math.min(10_000, Math.max(2_000, Math.floor(contextWindowTokens * 0.08)));
  },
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
   * Production gateway rejection shapes (POO-479 probes, plan unit 5): TWO
   * forms coexist on the gateway. (a) a bare EMPTY-BODY 400 — openai-node
   * surfaces it as "400 status code (no body)" (probe-ceiling-a.log);
   * (b) a 400 WITH a JSON error body, e.g. an explicit 1048576 cap returns
   * `{"error":{"message":"Invalid max_tokens value, the valid range of
   * max_tokens is [1, 393216] …"}}` (probe-firstevent.json, 2026-12-22). The
   * output-limit classifier covers BOTH (OL-02/03 empty body, OL-05 JSON
   * body); the SDK's isContextOverflow matches the empty-body shape via its
   * Cerebras pattern, which the exclusion table in turn-runtime/output-limit.ts
   * filters out.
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
 * Unit 5 pre-production calibration — RESULTS, recorded 2026-12-22 (plan §4
 * unit 5; probes in the 2026-12-21 user-session-continue-diagnosis report).
 * Every constant below was re-checked against these numbers; none changed.
 *
 *  1. cap-accept, re-run 2026-12-22 (probe-firstevent.json): 32768 / 65536 /
 *     131072 / 262144 all accepted (200); an explicit 1048576 is rejected
 *     400 WITH a JSON error body ("Invalid max_tokens value, the valid range
 *     of max_tokens is [1, 393216] …"). The earlier probe had recorded an
 *     EMPTY-body 400 (probe-ceiling-a.log) — BOTH shapes coexist on the
 *     gateway; the output-limit classifier already has tests for both
 *     (OL-02/03 empty body, OL-05 JSON body). No code change needed.
 *  2. First-event latency (预发 deepseek-flash 实测, thinking high,
 *     streaming, 3 runs): firstReasoningAtMs = 855 / 812 / 770 — <1s to the
 *     first reasoning delta on the streaming path. Margin vs
 *     `firstEventTimeoutMs` ≈ 35× → 30s STAYS (see the constant above).
 *  3. TRUE overflow shape (probe-ceiling-c.json): an ~888k-token input
 *     returns 502 "Credential proxy upstream request failed" — wrapped by
 *     the credential proxy, the upstream error text is NOT visible, so the
 *     overflow word list cannot match and true-overflow recovery does not
 *     trigger in that shape. Impact is bounded: deepseek-flash's DECLARED
 *     window (131072) is far below its real one (≥510k), so the pre-send
 *     compaction fires long before a real overflow can; for models that
 *     declare ≥ their real window, a true overflow ends the turn as `error`
 *     (bounded, content preserved, the message is visible). Known
 *     limitation, not a defect.
 *  4. Compaction end → resend request issued (`compactResendStartTimeoutMs`
 *     guards exactly this Polo-internal gap — review I3): not re-probed on
 *     staging; the loopback wire tests (turn-runtime.wire.test.ts W4) pin
 *     the resend to be issued within milliseconds of the compaction → 10s
 *     STAYS.
 *  5. (POO-479 unit 4 review) prompt written → first model request issued —
 *     the WHOLE gap the main-process no-motion watch covers, INCLUDING the
 *     worker's session restore. Real `session-server.ts` subprocess + loop
 *     upstream, 5 fresh workers per variant, 2026-12-22 (Bun, M-series;
 *     restore measured locally — the cost is JSONL parse + agent-state
 *     rebuild, independent of the gateway):
 *      - fresh small session (session creation included): p95 = 7ms,
 *        max = 7ms (values 6,6,6,6,7);
 *      - warm second turn in the same worker: ≤ 2ms;
 *      - a PREWRITTEN 2000-message session (1000 user/assistant pairs)
 *        restored by ensureSession()/continueRecent(): p95 = 11ms,
 *        max = 11ms (values 11,11,11,11,11; the issued request carried all
 *        2000 restored messages, proving the restore ran inside the
 *        measured gap).
 *     Margin vs NO_MOTION_RESEND_TIMEOUT_MS (30s, shared/src/
 *     turn-runtime-flags.ts) ≈ 2700× → BOTH 30s constants STAY. If a real
 *     environment ever approaches 30s here (huge session file, cold caches,
 *     slow disk), raise THAT constant (3× the observed p95, rounded up to a
 *     multiple of 5s) rather than letting restores kill turns.
 */
