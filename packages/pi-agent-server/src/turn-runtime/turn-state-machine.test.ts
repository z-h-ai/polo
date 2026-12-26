import { describe, expect, it } from 'bun:test';
import { TURN_RUNTIME } from './params.ts';
import {
  classifyStep,
  CONTINUATION_LIMITS,
  createTurnWatchdogs,
  isNearWindow,
  isOverflowShaped,
  isTrueOverflow,
  judgeStep,
  outcomeFor,
  realTurnClock,
  reasonFor,
  resolveStepAction,
  zeroAutoCounters,
  type AssistantSnapshot,
  type TurnClock,
} from './turn-state-machine.ts';

/**
 * POO-479 unit 3 — the PURE decision core: the nine-row verdict table, the
 * finalized overflow rule (word list AND window proximity) and the watchdog
 * thresholds. All thresholds are exercised through an injectable FAKE CLOCK,
 * so the four time constants (30s first event / 10min stream idle / 10s
 * post-compaction resend start / 300s compaction deadline) are each tested at
 * all four boundary points without waiting.
 */

const OVERFLOW_PATTERNS = [
  /input token count.*exceeds the maximum/i,
  /prompt is too long/i,
  /^4(?:00|13)\s*(?:status code)?\s*\(no body\)/i, // the ladder-exhausted production shape
];
const RATE_LIMIT_PATTERNS = [/rate limit/i, /too many requests/i];

function snapshot(overrides: Partial<AssistantSnapshot> = {}): AssistantSnapshot {
  return { stopReason: 'stop', hasText: true, hasToolCall: false, hasThinking: false, ...overrides };
}

describe('POO-479 unit 3 — nine-row verdict table (plan §3 每步判定)', () => {
  const TABLE: Array<{ name: string; snapshot: AssistantSnapshot; verdict: string; outcome: string; reason: string | null }> = [
    // 1. `stop` 且有正文 → 完成
    { name: '1 stop + text', snapshot: snapshot({ stopReason: 'stop', hasText: true }), verdict: 'complete', outcome: 'completed', reason: null },
    // 2. `toolUse` → 中间态
    { name: '2 toolUse', snapshot: snapshot({ stopReason: 'toolUse', hasText: false, hasToolCall: true }), verdict: 'intermediate', outcome: 'completed', reason: null },
    // 3. `length` 且有正文 → 正文被截
    { name: '3 length + text', snapshot: snapshot({ stopReason: 'length', hasText: true }), verdict: 'length_text', outcome: 'incomplete', reason: 'output_limit_text' },
    // 4. `length`、无正文、有工具调用 → 工具被截
    { name: '4 length + tool, no text', snapshot: snapshot({ stopReason: 'length', hasText: false, hasToolCall: true }), verdict: 'length_tool_call', outcome: 'incomplete', reason: 'tool_call_truncated' },
    // 5. `length`、无正文、无工具、有思考 → 只想不说
    { name: '5 length + thinking only', snapshot: snapshot({ stopReason: 'length', hasText: false, hasToolCall: false, hasThinking: true }), verdict: 'length_thinking_only', outcome: 'incomplete', reason: 'output_limit_thinking' },
    // 6. `stop`、全空 → 空
    { name: '6 stop, all empty', snapshot: snapshot({ stopReason: 'stop', hasText: false }), verdict: 'empty', outcome: 'empty_response', reason: 'empty_response' },
    // 7. `length`、全空 → 空（空判定优先于 length 分类）
    { name: '7 length, all empty', snapshot: snapshot({ stopReason: 'length', hasText: false }), verdict: 'empty', outcome: 'empty_response', reason: 'empty_response' },
    // 8. `error` 且匹配溢出词表 → 真超窗候选
    { name: '8 error overflow-shaped', snapshot: snapshot({ stopReason: 'error', hasText: false, errorMessage: '400 input token count (999999) exceeds the maximum number of tokens allowed' }), verdict: 'overflow_error', outcome: 'error', reason: 'context_overflow' },
    // 9. `error` 其他 → 错误
    { name: '9 error other', snapshot: snapshot({ stopReason: 'error', hasText: false, errorMessage: '401 unauthorized' }), verdict: 'other_error', outcome: 'error', reason: null },
  ];

  for (const row of TABLE) {
    it(row.name, () => {
      const verdict = judgeStep(row.snapshot, OVERFLOW_PATTERNS, RATE_LIMIT_PATTERNS);
      expect(verdict.kind).toBe(row.verdict);
      expect(outcomeFor(verdict)).toBe(row.outcome);
      expect(reasonFor(verdict)).toBe(row.reason);
    });
  }

  it('row 0: aborted stops win over everything and flush nothing', () => {
    const verdict = judgeStep(snapshot({ stopReason: 'aborted', hasText: true }), OVERFLOW_PATTERNS, RATE_LIMIT_PATTERNS);
    expect(verdict.kind).toBe('aborted');
    expect(outcomeFor(verdict)).toBe('aborted');
    expect(reasonFor(verdict)).toBe(null);
  });

  it('unit 3 fallback mapping is intact: outcomeFor maps every length classification to terminal incomplete', () => {
    for (const verdict of [
      classifyStep(snapshot({ stopReason: 'length', hasText: true })),
      classifyStep(snapshot({ stopReason: 'length', hasText: false, hasToolCall: true })),
      classifyStep(snapshot({ stopReason: 'length', hasText: false, hasThinking: true })),
    ]) {
      expect(outcomeFor(verdict)).toBe('incomplete');
    }
    expect(CONTINUATION_LIMITS.overflowRecoveries).toBe(1);
    expect(zeroAutoCounters()).toEqual({
      continuations: 0, thinkingRetries: 0, emptyRetries: 0, toolBlocks: 0,
      limitDowngrades: 0, overflowResends: 0, compactions: 0, segments: 0,
      // POO-481 (plan §4): the plan continuation loop's reminder counter.
      planNudges: 0,
    });
  });
});

describe('POO-480 unit 6 — continuation decision table (resolveStepAction, plan §4 单元 6)', () => {
  const autoOn = { autoContinue: true };

  it('length_text with budget left → recover text; the counter is the only budget', () => {
    for (const continuations of [0, 1, 2]) {
      expect(resolveStepAction({ kind: 'length_text' }, { ...autoOn, continuations })).toEqual({ kind: 'recover', recovery: 'text' });
    }
    expect(resolveStepAction({ kind: 'length_text' }, { ...autoOn, continuations: 3 })).toEqual({ kind: 'terminal', outcome: 'incomplete' });
    expect(resolveStepAction({ kind: 'length_text' }, { ...autoOn, continuations: 4 })).toEqual({ kind: 'terminal', outcome: 'incomplete' });
  });

  it('autoContinue:false → first truncation is terminal incomplete (维持现状: the unit 3 mapping)', () => {
    expect(resolveStepAction({ kind: 'length_text' }, { autoContinue: false, continuations: 0 }))
      .toEqual({ kind: 'terminal', outcome: 'incomplete' });
  });

  it('complete / intermediate / aborted / errors / tool rows stay terminal with their unit 3 outcomes', () => {
    for (const [verdict, outcome] of [
      [{ kind: 'complete' }, 'completed'],
      [{ kind: 'intermediate' }, 'completed'],
      [{ kind: 'length_tool_call' }, 'incomplete'],
      [{ kind: 'overflow_error' }, 'error'],
      [{ kind: 'other_error' }, 'error'],
      [{ kind: 'aborted' }, 'aborted'],
    ] as const) {
      expect(resolveStepAction(verdict, { ...autoOn, continuations: 0, thinkingRetries: 0, emptyRetries: 0 })).toEqual({ kind: 'terminal', outcome });
    }
  });

  it('POO-480 unit 7 rows: thinking-only → 升档重试 ≤2 → thinking_only; empty → 重试 1 次 → empty_response', () => {
    // Thinking-only: budget left → recover; exhausted → thinking_only.
    for (const thinkingRetries of [0, 1]) {
      expect(resolveStepAction({ kind: 'length_thinking_only' }, { ...autoOn, continuations: 0, thinkingRetries, emptyRetries: 0 }))
        .toEqual({ kind: 'recover', recovery: 'thinking' });
    }
    expect(resolveStepAction({ kind: 'length_thinking_only' }, { ...autoOn, continuations: 0, thinkingRetries: 2, emptyRetries: 0 }))
      .toEqual({ kind: 'terminal', outcome: 'thinking_only' });
    // autoContinue:false → the unit 3 mapping stays (维持现状).
    expect(resolveStepAction({ kind: 'length_thinking_only' }, { autoContinue: false, continuations: 0, thinkingRetries: 0, emptyRetries: 0 }))
      .toEqual({ kind: 'terminal', outcome: 'incomplete' });
    // Empty: one retry, then empty_response.
    expect(resolveStepAction({ kind: 'empty' }, { ...autoOn, continuations: 0, thinkingRetries: 0, emptyRetries: 0 }))
      .toEqual({ kind: 'recover', recovery: 'empty' });
    expect(resolveStepAction({ kind: 'empty' }, { ...autoOn, continuations: 0, thinkingRetries: 0, emptyRetries: 1 }))
      .toEqual({ kind: 'terminal', outcome: 'empty_response' });
    expect(resolveStepAction({ kind: 'empty' }, { autoContinue: false, continuations: 0, thinkingRetries: 0, emptyRetries: 0 }))
      .toEqual({ kind: 'terminal', outcome: 'empty_response' });
  });

  it('a custom limits object overrides the default budget (test seam)', () => {
    expect(resolveStepAction({ kind: 'length_text' }, { ...autoOn, continuations: 1, thinkingRetries: 0, emptyRetries: 0, limits: { textContinuations: 1, thinkingOnlyRetries: 2, emptyRetries: 1 } }))
      .toEqual({ kind: 'terminal', outcome: 'incomplete' });
  });
});

describe('POO-481 U1 — split-to-list branch (plan Q5/§5)', () => {
  const autoOn = { autoContinue: true, splitToList: true };

  it('the LAST budgeted text continuation becomes recovery split (占第 3 次名额)', () => {
    expect(resolveStepAction({ kind: 'length_text' }, { ...autoOn, continuations: 2 }))
      .toEqual({ kind: 'recover', recovery: 'split' });
  });

  it('earlier budgeted continuations stay plain text even in split mode', () => {
    for (const continuations of [0, 1]) {
      expect(resolveStepAction({ kind: 'length_text' }, { ...autoOn, continuations }))
        .toEqual({ kind: 'recover', recovery: 'text' });
    }
  });

  it('the exhausted budget still ends incomplete in split mode (split never extends the budget)', () => {
    expect(resolveStepAction({ kind: 'length_text' }, { ...autoOn, continuations: 3 }))
      .toEqual({ kind: 'terminal', outcome: 'incomplete' });
  });

  it('without the splitToList context the last budgeted continuation is a plain text (U2 default: unreachable)', () => {
    expect(resolveStepAction({ kind: 'length_text' }, { autoContinue: true, continuations: 2 }))
      .toEqual({ kind: 'recover', recovery: 'text' });
  });

  it('splitToList with custom limits keys off limits.textContinuations - 1', () => {
    expect(resolveStepAction({ kind: 'length_text' }, { ...autoOn, continuations: 0, limits: { textContinuations: 1, thinkingOnlyRetries: 2, emptyRetries: 1 } }))
      .toEqual({ kind: 'recover', recovery: 'split' });
  });
});

describe('POO-479 unit 3 — finalized overflow rule (word list AND window proximity)', () => {
  const NEAR = isNearWindow;

  it('word list match alone is NOT enough without window proximity', () => {
    const message = '400 status code (no body)';
    expect(isOverflowShaped(OVERFLOW_PATTERNS, RATE_LIMIT_PATTERNS, message)).toBe(true);
    expect(isTrueOverflow(OVERFLOW_PATTERNS, RATE_LIMIT_PATTERNS, message, NEAR(1000, 200_000, 16_384))).toBe(false);
  });

  it('window proximity alone is NOT enough without a word-list match', () => {
    expect(isTrueOverflow(OVERFLOW_PATTERNS, RATE_LIMIT_PATTERNS, 'connection reset by peer', true)).toBe(false);
    expect(isTrueOverflow(OVERFLOW_PATTERNS, RATE_LIMIT_PATTERNS, undefined, true)).toBe(false);
  });

  it('both conditions → true overflow', () => {
    expect(isTrueOverflow(OVERFLOW_PATTERNS, RATE_LIMIT_PATTERNS, 'prompt is too long: 300000 tokens > 200000 maximum', NEAR(190_000, 200_000, 16_384))).toBe(true);
  });

  it('rate-limit shapes are excluded even when they also match a generic overflow pattern', () => {
    expect(isOverflowShaped(OVERFLOW_PATTERNS, RATE_LIMIT_PATTERNS, '429 too many requests')).toBe(false);
  });

  it('isNearWindow is the same formula as the pre-send check (strictly greater, zero window never near)', () => {
    expect(NEAR(131_073, 147_456, 16_384)).toBe(true);
    expect(NEAR(131_072, 147_456, 16_384)).toBe(false);
    expect(NEAR(0, 3_000, 16_384)).toBe(true); // tiny declared window: any occupancy is "near"
    expect(NEAR(500_000, 0, 16_384)).toBe(false);
  });
});

describe('POO-479 unit 3 — finalized-rule single source of truth (review P3)', () => {
  // isTrueOverflow is what the turn runtime's recovery branch CALLS — these
  // rows pin the exact function the production code path consumes.
  it('the runtime-consumed verdict: proximity + word list together, never either alone', () => {
    const message = 'input token count (999999) exceeds the maximum number of tokens allowed (3000)';
    expect(isTrueOverflow(OVERFLOW_PATTERNS, RATE_LIMIT_PATTERNS, message, true)).toBe(true);
    expect(isTrueOverflow(OVERFLOW_PATTERNS, RATE_LIMIT_PATTERNS, message, false)).toBe(false);
    expect(isTrueOverflow(OVERFLOW_PATTERNS, RATE_LIMIT_PATTERNS, '429 too many requests', true)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Watchdogs on a FAKE CLOCK — the four thresholds at their four boundary
// points (ms−1 no fire, ms fires, disarm paths, re-arm paths).
// ---------------------------------------------------------------------------

/** Deterministic clock: callbacks fire only when the test advances time. */
function fakeClock(): TurnClock & { advance(ms: number): void; pending(): number } {
  let nextId = 1;
  let nowMs = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  return {
    setTimeout(callback, ms) {
      const id = nextId++;
      timers.set(id, { at: nowMs + ms, callback });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    now: () => nowMs,
    pending: () => timers.size,
    advance(ms) {
      const target = nowMs + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at);
        if (due.length === 0) break;
        const [id, timer] = due[0]!;
        timers.delete(id);
        nowMs = timer.at;
        timer.callback();
      }
      nowMs = target;
    },
  };
}

function recordingCallbacks() {
  const fired: string[] = [];
  return {
    fired,
    callbacks: {
      onFirstEventTimeout: () => fired.push('firstEvent'),
      onStreamIdleTimeout: () => fired.push('streamIdle'),
      onResendStartTimeout: () => fired.push('resendStart'),
      onCompactionDeadline: () => fired.push('compactionDeadline'),
    },
  };
}

describe('POO-479 unit 3 — watchdog thresholds on a fake clock (plan Q6)', () => {
  it('first event fires at exactly 30000ms and only once; a provider event disarms it', () => {
    const clock = fakeClock();
    const { fired, callbacks } = recordingCallbacks();
    const dogs = createTurnWatchdogs(callbacks, clock);
    dogs.onRequestIssued();
    clock.advance(29_999);
    expect(fired).toEqual([]);
    clock.advance(1);
    expect(fired).toEqual(['firstEvent']);
    clock.advance(60_000);
    expect(fired).toEqual(['firstEvent']); // one-shot
    dogs.dispose();

    const clock2 = fakeClock();
    const fired2: string[] = [];
    const dogs2 = createTurnWatchdogs({
      ...callbacks,
      onFirstEventTimeout: () => fired2.push('firstEvent'),
    }, clock2);
    dogs2.onRequestIssued();
    dogs2.onProviderEvent(); // reply started
    clock2.advance(600_000);
    expect(fired2).toEqual([]);
    dogs2.dispose();
  });

  it('stream idle: every provider event resets the 10min window; the gap itself fires stalled', () => {
    const clock = fakeClock();
    const { fired, callbacks } = recordingCallbacks();
    const dogs = createTurnWatchdogs(callbacks, clock);
    dogs.onRequestIssued();
    for (let second = 0; second < 59; second++) {
      dogs.onProviderEvent();
      clock.advance(10_000);
    }
    expect(fired).toEqual([]); // ~10min of steady deltas, idle never fires
    dogs.onProviderEvent();
    clock.advance(599_999);
    expect(fired).toEqual([]);
    clock.advance(1);
    expect(fired).toEqual(['streamIdle']);
    dogs.dispose();
  });

  it('request end clears the in-flight timers: tool execution (issue → end, no events) arms nothing', () => {
    const clock = fakeClock();
    const { fired, callbacks } = recordingCallbacks();
    const dogs = createTurnWatchdogs(callbacks, clock);
    dogs.onRequestIssued();
    dogs.onRequestEnd(); // request over (e.g. aborted) — tool execution follows
    clock.advance(10 * 60_000);
    expect(fired).toEqual([]);
    expect(clock.pending()).toBe(0);
    dogs.dispose();
  });

  it('post-compaction resend start (review I3): guards ONLY compaction end → request issue; the first-event watchdog owns the silence after issuing', () => {
    // 10s gap between compaction end and the follow-up request → fires.
    const clock = fakeClock();
    const { fired, callbacks } = recordingCallbacks();
    const dogs = createTurnWatchdogs(callbacks, clock);
    dogs.onCompactionStarted();
    clock.advance(1000);
    dogs.onCompactionEnded(true);
    clock.advance(9_999);
    expect(fired).toEqual([]);
    clock.advance(1);
    expect(fired).toEqual(['resendStart']);
    dogs.dispose();

    // The request being ISSUED ends the gap: the wait disarms there, and a
    // silent reply is the first-event watchdog's business (not resendStart).
    const clock2 = fakeClock();
    const fired2: string[] = [];
    const dogs2 = createTurnWatchdogs({
      ...callbacks,
      onResendStartTimeout: () => fired2.push('resendStart'),
      onFirstEventTimeout: () => fired2.push('firstEvent'),
    }, clock2);
    dogs2.onCompactionEnded(true);
    dogs2.onRequestIssued();
    clock2.advance(60_000);
    expect(fired2).toEqual(['firstEvent']);
    dogs2.dispose();

    // Provider events no longer affect the (already disarmed) resend wait;
    // they still drive stream idle as before.
    const clock3 = fakeClock();
    const fired3: string[] = [];
    const dogs3 = createTurnWatchdogs({
      ...callbacks,
      onResendStartTimeout: () => fired3.push('resendStart'),
      onStreamIdleTimeout: () => fired3.push('streamIdle'),
    }, clock3);
    dogs3.onCompactionEnded(true);
    dogs3.onRequestIssued();
    dogs3.onProviderEvent();
    clock3.advance(600_000);
    expect(fired3).toEqual(['streamIdle']);
    dogs3.dispose();

    // Request end also closes the gap (e.g. the request failed before any event).
    const clock4 = fakeClock();
    const fired4: string[] = [];
    const dogs4 = createTurnWatchdogs({ ...callbacks, onResendStartTimeout: () => fired4.push('resendStart') }, clock4);
    dogs4.onCompactionEnded(true);
    dogs4.onRequestIssued();
    dogs4.onRequestEnd();
    clock4.advance(600_000);
    expect(fired4).toEqual([]);
    dogs4.dispose();
  });

  it('compaction deadline: armed at step start, fires at 300s, cleared by completion', () => {
    const clock = fakeClock();
    const { fired, callbacks } = recordingCallbacks();
    const dogs = createTurnWatchdogs(callbacks, clock);
    dogs.onCompactionStarted();
    clock.advance(299_999);
    expect(fired).toEqual([]);
    clock.advance(1);
    expect(fired).toEqual(['compactionDeadline']);
    dogs.dispose();

    const clock2 = fakeClock();
    const fired2: string[] = [];
    const dogs2 = createTurnWatchdogs({ ...callbacks, onCompactionDeadline: () => fired2.push('compactionDeadline') }, clock2);
    dogs2.onCompactionStarted();
    dogs2.onCompactionEnded(false); // finished in time
    clock2.advance(600_000);
    expect(fired2).toEqual([]);
    expect(clock2.pending()).toBe(0);
    dogs2.dispose();
  });

  it('dispose stops everything; the real clock module exports a working default', () => {
    const clock = fakeClock();
    const { fired, callbacks } = recordingCallbacks();
    const dogs = createTurnWatchdogs(callbacks, clock);
    dogs.onRequestIssued();
    dogs.onCompactionEnded(true);
    dogs.dispose();
    expect(clock.pending()).toBe(0);
    clock.advance(600_000);
    expect(fired).toEqual([]);
    expect(typeof realTurnClock.now()).toBe('number');
  });
});

// ---------------------------------------------------------------------------
// POO-534 MS-02 — the LATE-TURN first-event extension. A long turn's wrap-up
// request on a near-full transcript with max thinking could not emit its
// first event within the flat 30s and was killed as no_response (real
// machine: POO-532 smoke-1/smoke-2 — deliverables already on disk, the turn
// LOOKED like "no answer"). The deadline keeps the flat calibrated 30s for
// the turn's FIRST request and grows ~1ms per live context token (capped)
// for later ones. The arming mechanics are untouched — only the value.
// ---------------------------------------------------------------------------

describe('POO-534 MS-02 — late-turn first-event extension (watchdog level)', () => {
  it('a provider deadline arms the extension (150s fires; 30s does not)', () => {
    const clock = fakeClock();
    const { fired, callbacks } = recordingCallbacks();
    const dogs = createTurnWatchdogs(callbacks, clock, { ...TURN_RUNTIME }, () => 150_000);
    dogs.onRequestIssued();
    clock.advance(30_000);
    expect(fired).toEqual([]); // the flat deadline did NOT fire
    clock.advance(119_999);
    expect(fired).toEqual([]);
    clock.advance(1);
    expect(fired).toEqual(['firstEvent']);
    dogs.dispose();
  });

  it('no provider → the flat 30s (pre-POO-534 behaviour unchanged)', () => {
    const clock = fakeClock();
    const { fired, callbacks } = recordingCallbacks();
    const dogs = createTurnWatchdogs(callbacks, clock);
    dogs.onRequestIssued();
    clock.advance(30_000);
    expect(fired).toEqual(['firstEvent']);
    dogs.dispose();
  });
})
