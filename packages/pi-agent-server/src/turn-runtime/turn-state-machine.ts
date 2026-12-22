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
 *     Unit 3 implements NO continuation retries: every `length` classification
 *     ends the turn as `incomplete` (reasons only), and `empty` ends as
 *     `empty_response` — the continuation paths are unit 6/7 (autoContinue
 *     flag is preset in shared/src/turn-runtime-flags.ts but not wired here).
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
  | 'tool_call_truncated';

/**
 * The auto counters reported on every `polo_turn_end` (plan §3). Unit 3 only
 * ever increments limitDowngrades / overflowResends / compactions; the rest
 * stay zero until unit 6/7 wire the continuation paths.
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

/** The finalized TRUE-overflow verdict: word list match AND window proximity. */
export function isTrueOverflow(
  overflowPatterns: readonly RegExp[],
  excludedPatterns: readonly RegExp[],
  errorMessage: string | undefined,
  nearWindow: boolean,
): boolean {
  return nearWindow && isOverflowShaped(overflowPatterns, excludedPatterns, errorMessage);
}

// ---------------------------------------------------------------------------
// Usage merging (plan §3 顺序契约: 合并 usage) — consumed by the forwarding
// layer once continuation segments exist (unit 6); the runtime already keeps
// the turn's merged record.
// ---------------------------------------------------------------------------

export interface UsageSegment {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

/**
 * `input/cacheRead/cacheWrite/totalTokens` from the LAST segment (they
 * describe the accumulated context, not per-segment work); `output` and every
 * `cost` field are summed across segments.
 */
export function mergeUsage(segments: readonly UsageSegment[]): UsageSegment | undefined {
  if (segments.length === 0) return undefined;
  const last = segments[segments.length - 1]!;
  const sumCost = (key: 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'total') =>
    segments.reduce((total, segment) => total + (segment.cost?.[key] ?? 0), 0);
  return {
    input: last.input,
    output: segments.reduce((total, segment) => total + (segment.output ?? 0), 0),
    cacheRead: last.cacheRead,
    cacheWrite: last.cacheWrite,
    totalTokens: last.totalTokens,
    cost: { input: sumCost('input'), output: sumCost('output'), cacheRead: sumCost('cacheRead'), cacheWrite: sumCost('cacheWrite'), total: sumCost('total') },
  };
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
  /** Compaction finished but the resend produced no first event within compactResendStartTimeoutMs. */
  onResendStartTimeout(): void;
  /** One compaction operation exceeded compactionDeadlineMs. */
  onCompactionDeadline(): void;
}

export interface TurnWatchdogs {
  /** A model request was actually issued (streamFn wrapper invoked). */
  onRequestIssued(): void;
  /** A provider event arrived (first event disarms firstEvent AND the resend-start wait; every event resets idle). */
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
): TurnWatchdogs {
  let disposed = false;
  /**
   * Two slots. The phase slot follows the request/compaction lifecycle — its
   * kinds are mutually exclusive (firstEvent → streamIdle within one request;
   * compactionDeadline while nothing is in flight). The resend-start slot is
   * INDEPENDENT: it must survive the resend request being issued (plan Q6
   * calls wrapper invocation "request issued") and only clears when the model
   * actually starts replying — "整理后等待 10 秒内没开始" judges the reply,
   * not the socket.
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
      armPhase('firstEvent', params.firstEventTimeoutMs, callbacks.onFirstEventTimeout);
    },
    onProviderEvent() {
      if (phase?.kind === 'firstEvent' || phase?.kind === 'streamIdle') {
        // Every event resets the idle window; the first one converts firstEvent → streamIdle.
        armPhase('streamIdle', params.streamIdleTimeoutMs, callbacks.onStreamIdleTimeout);
      }
      // Any provider event means the post-compaction reply HAS started.
      clearResendStart();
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
