/**
 * POO-479 unit 3 — the worker turn state machine's PURE decision core.
 *
 * No SDK imports, no I/O, injectable clock: everything here is plain data in
 * → plain data out, so the decision table and the watchdog thresholds are
 * unit-testable without a subprocess (turn-state-machine.test.ts). The
 * orchestration that FEEDS this module lives in turn-runtime.ts.
 *
 * Two halves:
 *  1. The per-step verdict table (plan §3 每步判定) — one final assistant
 *     message in, one verdict out. The nine rows are the contract; the
 *     worker's turn loop maps a verdict to recovery actions or a terminal.
 *     POO-479 unit 3 shipped WITHOUT continuation retries (every `length`
 *     classification ended `incomplete` via outcomeFor); POO-480 unit 6/7 add
 *     the continuation DECISION as resolveStepAction — the runtime performs
 *     the recoveries (reminder/raise/merge), outcomeFor stays the rollback
 *     (autoContinue:false) mapping.
 *  2. The watchdogs (plan Q6) — armed/cleared from the streamFn wrapper's
 *     hooks, so a watchdog only runs while a model request is actually in
 *     flight (tool execution has no request in flight and never arms one).
 *     Thresholds come from turn-runtime/params.ts; the clock is injectable
 *     and defaults to the real timers.
 */
import { CONTINUATION_LIMITS, TURN_RUNTIME, type TurnRuntimeParams } from './params.ts';

/** Worker-produced terminal outcomes for one user-visible turn (plan §3). */
export type TurnOutcome =
  | 'completed'
  | 'aborted'
  | 'error'
  | 'incomplete'
  | 'thinking_only'
  | 'empty_response'
  | 'stalled'
  | 'no_response'
  | 'compaction_failed';

/**
 * Process facts recorded on `polo_turn_end.reasons` (plan §3). Not a
 * stopReason: a turn may carry several (e.g. context_overflow followed by a
 * successful recovery).
 */
export type TurnReason =
  | 'output_limit_text'
  | 'output_limit_thinking'
  | 'empty_response'
  | 'context_overflow'
  | 'tool_call_truncated'
  /** A PRE-SEND compaction failed (review I4 leaves the trace on reasons, not only stderr); the turn still sends. */
  | 'compaction_failed_presend'
  /** The RECOVERY compaction on a true overflow failed → the turn ends `compaction_failed`. */
  | 'compaction_failed_recovery'
  /** Legacy exit (review I2): rejected at the FIFO entry, before its turn runtime existed. */
  | 'prompt_turn_rejected'
  /** Legacy exit (review I2): failed between admission and the turn runtime taking over. */
  | 'runtime_setup_failed'
  /** POO-481 (plan §3/§4): the list stopped after two no-progress self-stops (or failed verifications). */
  | 'plan_no_progress'
  /** POO-481 (plan §3/§4): the independent verification rejected the list. */
  | 'plan_verify_failed'
  /** POO-481 review (建议1): the verification itself ERRORED (deadline / ok:false / unparseable verdict) — POO-534 sends the plan-verify-error self-check reminder instead of finalizing (diag only). The main-process aggregation is unit U4. */
  | 'plan_verify_error'
  /** POO-534 (plan §3.6): the pre-delivery check wait timed out — the reply released, FR-24 的自查兜底端（diag only）. */
  | 'pre_deliver_verify_timeout'
  /** POO-534 (FR-17): the SECOND pre-delivery check still failed — the reply released with the trace (the unfixed issues go back to the master). */
  | 'pre_deliver_check_failed'
  /** POO-569 B4: the compaction-loop breaker refused a NEEDED auto compaction (third consecutive rapid refill) — the turn ends `compaction_failed` without one. */
  | 'compaction_loop_breaker';

/**
 * The auto counters reported on every `polo_turn_end` (plan §3). Unit 3 only
 * ever increments limitDowngrades / overflowResends / compactions; the rest
 * stay zero until unit 6/7 wire the continuation paths. POO-481 (plan §4)
 * adds `planNudges` — the plan continuation loop's hidden keep-going reminder
 * count (the nudge AND the verify-failed redo reminder).
 */
export interface TurnAutoCounters {
  continuations: number;
  thinkingRetries: number;
  emptyRetries: number;
  toolBlocks: number;
  limitDowngrades: number;
  overflowResends: number;
  compactions: number;
  segments: number;
  planNudges: number;
}

export function zeroAutoCounters(): TurnAutoCounters {
  return {
    continuations: 0,
    thinkingRetries: 0,
    emptyRetries: 0,
    toolBlocks: 0,
    limitDowngrades: 0,
    overflowResends: 0,
    compactions: 0,
    segments: 0,
    planNudges: 0,
  };
}

/** Per-turn continuation budgets (plan §3); unit 3 consumes overflowRecoveries. */
export { CONTINUATION_LIMITS };

/** Structural snapshot of ONE final assistant message — no SDK types. */
export interface AssistantSnapshot {
  stopReason: 'stop' | 'length' | 'toolUse' | 'error' | 'aborted';
  /** Any non-empty text content block. */
  hasText: boolean;
  /** Any toolCall content block (arguments may be truncated). */
  hasToolCall: boolean;
  /** Any thinking content block. */
  hasThinking: boolean;
  errorMessage?: string;
}

/**
 * The nine-row verdict table (plan §3 每步判定). Row order matters:
 * aborted first, then error classification, then the content-based
 * classification of stop/length/toolUse stops.
 */
export type StepVerdict =
  | { kind: 'complete' }
  | { kind: 'intermediate' }
  | { kind: 'length_text' }
  | { kind: 'length_tool_call' }
  | { kind: 'length_thinking_only' }
  | { kind: 'empty' }
  | { kind: 'overflow_error' }
  | { kind: 'other_error' }
  | { kind: 'aborted' };

export function classifyStep(snapshot: AssistantSnapshot): StepVerdict {
  if (snapshot.stopReason === 'aborted') return { kind: 'aborted' };
  // stop / length / toolUse stops classify on CONTENT (the error rows live in
  // judgeStep, which owns the overflow word list).
  if (snapshot.stopReason === 'toolUse') return { kind: 'intermediate' };
  if (snapshot.hasText) {
    // `stop` with body → 完成; `length` with body → 正文被截.
    return snapshot.stopReason === 'length' ? { kind: 'length_text' } : { kind: 'complete' };
  }
  if (snapshot.hasToolCall) {
    // 无正文、有工具调用（无论 length 还是 SDK 在工具边界停下）→ 工具被截类.
    return snapshot.stopReason === 'length' ? { kind: 'length_tool_call' } : { kind: 'intermediate' };
  }
  if (snapshot.stopReason === 'length' && snapshot.hasThinking) return { kind: 'length_thinking_only' };
  // `length` 或 `stop`、无正文、无工具、无思考 → 空.
  return { kind: 'empty' };
}

/**
 * The error rows of the table need the overflow word list, which comes from
 * the SDK (pi-ai getOverflowPatterns) — the state machine itself stays
 * dependency-free, so judgeStep takes the verdict patterns as arguments.
 * `excludedPatterns` (rate-limit shapes) win over `overflowPatterns`.
 */
export function judgeStep(
  snapshot: AssistantSnapshot,
  overflowPatterns: readonly RegExp[],
  excludedPatterns: readonly RegExp[],
): StepVerdict {
  if (snapshot.stopReason === 'aborted') return { kind: 'aborted' };
  if (snapshot.stopReason === 'error') {
    if (isOverflowShaped(overflowPatterns, excludedPatterns, snapshot.errorMessage)) {
      return { kind: 'overflow_error' };
    }
    return { kind: 'other_error' };
  }
  return classifyStep(snapshot);
}

/** 过程原因 → polo_turn_end.reasons (plan §3). */
export function reasonFor(verdict: StepVerdict): TurnReason | null {
  switch (verdict.kind) {
    case 'length_text': return 'output_limit_text';
    case 'length_thinking_only': return 'output_limit_thinking';
    case 'length_tool_call': return 'tool_call_truncated';
    case 'empty': return 'empty_response';
    case 'overflow_error': return 'context_overflow';
    default: return null;
  }
}

/** The terminal outcome a verdict maps to in unit 3 (no continuation paths). */
export function outcomeFor(verdict: StepVerdict): TurnOutcome {
  switch (verdict.kind) {
    case 'complete':
    case 'intermediate':
      // `toolUse` mid-turn means the SDK loop is still going; a run that ENDS
      // on an intermediate verdict simply completed its last action.
      return 'completed';
    case 'length_text':
    case 'length_tool_call':
    case 'length_thinking_only':
      // 本单元不做续写：`length` 停止（无论带不带正文/工具）一律按 incomplete 收.
      return 'incomplete';
    case 'empty':
      return 'empty_response';
    case 'overflow_error':
    case 'other_error':
      return 'error';
    case 'aborted':
      return 'aborted';
  }
}

// ---------------------------------------------------------------------------
// POO-480 units 6/7 — the per-step CONTINUATION decision (plan §3 每步判定).
// Pure: the runtime maps `recover` to the actual reminder / raise / merge
// actions; `terminal` carries the outcome directly.
// ---------------------------------------------------------------------------

export type StepRecovery = 'text' | 'thinking' | 'empty' | 'split';

export type StepAction =
  | { kind: 'recover'; recovery: StepRecovery }
  | { kind: 'terminal'; outcome: TurnOutcome };

export interface StepActionContext {
  /** `autoContinue:false` = judge + record only, never continue (unit 3 behaviour). */
  autoContinue: boolean;
  continuations: number;
  thinkingRetries: number;
  emptyRetries: number;
  /**
   * POO-481 (plan Q5/§5): the list mode's segment budget marker. When true,
   * the LAST budgeted text continuation is remapped to the split-to-list
   * reminder (占第 3 次名额) instead of the plain continuation. Only the
   * plan continuation loop passes this (the turn runtime does not until
   * unit U3 wires it), so a `split` recovery is unreachable without it.
   */
  splitToList?: boolean;
  limits?: Pick<typeof CONTINUATION_LIMITS, 'textContinuations' | 'thinkingOnlyRetries' | 'emptyRetries'>;
}

/**
 * The continuation budgets of the judged verdict (plan §3 每步判定 rows 3-6):
 * each counter is independent, and an exhausted budget (or the rollback flag)
 * ends the turn with the classification's terminal.
 *
 * - `length_text` → 续写 ≤3 → `incomplete` (exhausted).
 * - `length_thinking_only` → 升档 + 定向提醒 ≤2 → `thinking_only` when the
 *   auto path is live (the plan §3 terminal vocabulary owns this row — the
 *   stop-explanation copy is the same chat.turnStop.incomplete), the unit 3
 *   `incomplete` mapping when `autoContinue:false` (维持现状).
 * - `empty` → 重试 1 次 → `empty_response` (exhausted).
 * - `length_tool_call` → the interception is safety behaviour handled LIVE at
 *   tool-execution time (unit 7, NOT gated by autoContinue); at judgment time
 *   the row stays the unit 3 `incomplete` fallback.
 */
export function resolveStepAction(verdict: StepVerdict, context: StepActionContext): StepAction {
  const limits = context.limits ?? CONTINUATION_LIMITS;
  switch (verdict.kind) {
    case 'length_text':
      if (context.autoContinue && context.continuations < limits.textContinuations) {
        // POO-481 split-to-list (plan Q5/§5): the FINAL budgeted continuation
        // of the segment becomes the split reminder — same merge path as
        // `text`, different reminder text (the runtime owns that swap; unit
        // U3 wires `splitToList` and the plan-split reminder).
        if (context.splitToList && context.continuations === limits.textContinuations - 1) {
          return { kind: 'recover', recovery: 'split' };
        }
        return { kind: 'recover', recovery: 'text' };
      }
      return { kind: 'terminal', outcome: 'incomplete' };
    case 'length_thinking_only':
      if (context.autoContinue && context.thinkingRetries < limits.thinkingOnlyRetries) {
        return { kind: 'recover', recovery: 'thinking' };
      }
      return { kind: 'terminal', outcome: context.autoContinue ? 'thinking_only' : outcomeFor(verdict) };
    case 'empty':
      if (context.autoContinue && context.emptyRetries < limits.emptyRetries) {
        return { kind: 'recover', recovery: 'empty' };
      }
      return { kind: 'terminal', outcome: 'empty_response' };
    default:
      return { kind: 'terminal', outcome: outcomeFor(verdict) };
  }
}

/**
 * "上下文占用逼近窗口" — the FINALIZED overflow rule's second condition
 * (POO-479 review round), shared verbatim with the pre-send compaction check
 * and the SDK's own threshold formula (compaction.js shouldCompact).
 */
export function isNearWindow(contextTokens: number, contextWindow: number, reserveTokens: number): boolean {
  if (!(contextWindow > 0)) return false;
  return contextTokens > contextWindow - reserveTokens;
}

/**
 * Case-1-only overflow shape check (plan §1: Polo only trusts the error
 * MESSAGE patterns; the declared-window Case 2/3 checks stay SDK-internal).
 * `excludedPatterns` (rate-limit / throttling shapes) win.
 */
export function isOverflowShaped(
  overflowPatterns: readonly RegExp[],
  excludedPatterns: readonly RegExp[],
  errorMessage: string | undefined,
): boolean {
  if (!errorMessage) return false;
  if (excludedPatterns.some(pattern => pattern.test(errorMessage))) return false;
  return overflowPatterns.some(pattern => pattern.test(errorMessage));
}

/**
 * The finalized TRUE-overflow verdict: word list match AND window proximity.
 * The SINGLE source of truth — the turn runtime's recovery branch calls this
 * instead of re-inlining the two conditions (POO-479 review: dead-code round).
 */
export function isTrueOverflow(
  overflowPatterns: readonly RegExp[],
  excludedPatterns: readonly RegExp[],
  errorMessage: string | undefined,
  nearWindow: boolean,
): boolean {
  return nearWindow && isOverflowShaped(overflowPatterns, excludedPatterns, errorMessage);
}

// ---------------------------------------------------------------------------
// Watchdogs (plan Q6) — injectable clock, armed/cleared from streamFn hooks.
// ---------------------------------------------------------------------------

/** Injectable time source (plan §3: 时间参数必须可注入). */
export interface TurnClock {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

export const realTurnClock: TurnClock = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export interface TurnWatchdogCallbacks {
  /** Request issued but no provider event within firstEventTimeoutMs. */
  onFirstEventTimeout(): void;
  /** Request in flight and no stream data within streamIdleTimeoutMs. */
  onStreamIdleTimeout(): void;
  /** Compaction finished but the follow-up request was not ISSUED within compactResendStartTimeoutMs (once issued, the first-event watchdog owns the silence — plan §7 ruling ③). */
  onResendStartTimeout(): void;
  /** One compaction operation exceeded compactionDeadlineMs. */
  onCompactionDeadline(): void;
}

export interface TurnWatchdogs {
  /** A model request was actually issued (streamFn wrapper invoked). Arms firstEvent; disarms the post-compaction resend-start wait (review I3). */
  onRequestIssued(): void;
  /** A provider event arrived (first event converts to stream idle; every event resets idle). */
  onProviderEvent(): void;
  /** The request finished — nothing is in flight, all request-scoped timers clear. */
  onRequestEnd(): void;
  /** A compaction STEP started (arms the compaction deadline). */
  onCompactionStarted(): void;
  /** The compaction finished; `awaitingResend` arms the resend-start watchdog. */
  onCompactionEnded(awaitingResend: boolean): void;
  /** Stop every timer (turn finalized). */
  dispose(): void;
}

type PhaseTimerKind = 'firstEvent' | 'streamIdle' | 'compactionDeadline';

export function createTurnWatchdogs(
  callbacks: TurnWatchdogCallbacks,
  clock: TurnClock = realTurnClock,
  params: TurnRuntimeParams = { ...TURN_RUNTIME },
  /**
   * POO-534 MS-02: the first-event deadline SOURCE, evaluated at arming
   * time. The turn runtime supplies a provider that keeps the flat
   * `firstEventTimeoutMs` for the turn's FIRST request and extends for
   * later ones with the live context size (capped — see
   * `lateTurnFirstEventCapMs`). Optional: absent → the flat param (the
   * pre-POO-534 behaviour, unit tests unchanged). The arming mechanics
   * (slots, disarm points) are untouched.
   */
  firstEventDeadlineMs?: () => number,
): TurnWatchdogs {
  let disposed = false;
  /**
   * Two slots. The phase slot follows the request/compaction lifecycle — its
   * kinds are mutually exclusive (firstEvent → streamIdle within one request;
   * compactionDeadline while nothing is in flight). The resend-start slot
   * guards ONLY the gap between "compaction ended" and "the follow-up request
   * was issued" (review I3: once the request IS issued, the first-event
   * watchdog owns the silence) — it disarms at onRequestIssued.
   */
  let phase: { kind: PhaseTimerKind; handle: unknown } | null = null;
  let resendStart: { handle: unknown } | null = null;

  const armPhase = (kind: PhaseTimerKind, ms: number, fire: () => void): void => {
    clearPhase();
    if (disposed) return;
    phase = {
      kind,
      handle: clock.setTimeout(() => {
        phase = null;
        fire();
      }, ms),
    };
  };
  const armResendStart = (): void => {
    clearResendStart();
    if (disposed) return;
    resendStart = {
      handle: clock.setTimeout(() => {
        resendStart = null;
        callbacks.onResendStartTimeout();
      }, params.compactResendStartTimeoutMs),
    };
  };
  const clearPhase = (): void => {
    if (phase) {
      clock.clearTimeout(phase.handle);
      phase = null;
    }
  };
  const clearResendStart = (): void => {
    if (resendStart) {
      clock.clearTimeout(resendStart.handle);
      resendStart = null;
    }
  };

  return {
    onRequestIssued() {
      // The follow-up request IS out — the resend-start gap is over (I3);
      // firstEvent now owns the request's silence.
      clearResendStart();
      armPhase('firstEvent', firstEventDeadlineMs?.() ?? params.firstEventTimeoutMs, callbacks.onFirstEventTimeout);
    },
    onProviderEvent() {
      if (phase?.kind === 'firstEvent' || phase?.kind === 'streamIdle') {
        // Every event resets the idle window; the first one converts firstEvent → streamIdle.
        armPhase('streamIdle', params.streamIdleTimeoutMs, callbacks.onStreamIdleTimeout);
      }
    },
    onRequestEnd() {
      if (phase?.kind === 'firstEvent' || phase?.kind === 'streamIdle') clearPhase();
      // A finished request closes the resend-start question with it.
      clearResendStart();
    },
    onCompactionStarted() {
      armPhase('compactionDeadline', params.compactionDeadlineMs, callbacks.onCompactionDeadline);
    },
    onCompactionEnded(awaitingResend: boolean) {
      if (phase?.kind === 'compactionDeadline') clearPhase();
      if (awaitingResend) armResendStart();
    },
    dispose() {
      disposed = true;
      clearPhase();
      clearResendStart();
    },
  };
}
