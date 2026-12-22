import { describe, expect, it } from 'bun:test';
import {
  classifyStep,
  CONTINUATION_LIMITS,
  createTurnWatchdogs,
  isNearWindow,
  isOverflowShaped,
  isTrueOverflow,
  judgeStep,
  mergeUsage,
  outcomeFor,
  realTurnClock,
  reasonFor,
  zeroAutoCounters,
  type AssistantSnapshot,
  type TurnClock,
} from './turn-state-machine.ts';

/**
 * POO-479 unit 3 — the PURE decision core: the nine-row verdict table, the
 * finalized overflow rule (word list AND window proximity), usage merging and
 * the watchdog thresholds. All thresholds are exercised through an injectable
 * FAKE CLOCK, so the four time constants (30s first event / 10min stream
 * idle / 10s post-compaction resend start / 300s compaction deadline) are
 * each tested at all four boundary points without waiting.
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

  it('unit 3 has NO continuation path: every length classification is terminal incomplete', () => {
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
    });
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

describe('POO-479 unit 3 — usage merging (plan §3 顺序契约)', () => {
  it('last segment owns input/cacheRead/cacheWrite/totalTokens; output and cost sum across segments', () => {
    const merged = mergeUsage([
      { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, totalTokens: 165, cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2, total: 3.3 } },
      { input: 300, output: 70, cacheRead: 20, cacheWrite: 8, totalTokens: 398, cost: { input: 3, output: 4, cacheRead: 0.3, cacheWrite: 0.4, total: 7.7 } },
    ])!;
    expect(merged.input).toBe(300);
    expect(merged.cacheRead).toBe(20);
    expect(merged.cacheWrite).toBe(8);
    expect(merged.totalTokens).toBe(398);
    expect(merged.output).toBe(120);
    expect(merged.cost.input).toBeCloseTo(4);
    expect(merged.cost.output).toBeCloseTo(6);
    expect(merged.cost.cacheRead).toBeCloseTo(0.4);
    expect(merged.cost.cacheWrite).toBeCloseTo(0.6);
    expect(merged.cost.total).toBeCloseTo(11);
  });

  it('empty segment list merges to nothing', () => {
    expect(mergeUsage([])).toBeUndefined();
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

  it('post-compaction resend start: armed at compaction end, survives request issue, clears at the first provider event, fires at 10s otherwise', () => {
    // 10s silence after compaction → fires.
    const clock = fakeClock();
    const { fired, callbacks } = recordingCallbacks();
    const dogs = createTurnWatchdogs(callbacks, clock);
    dogs.onCompactionStarted();
    clock.advance(1000);
    dogs.onCompactionEnded(true);
    dogs.onRequestIssued(); // resend issued but silent — the wait SURVIVES issuing
    clock.advance(9_999);
    expect(fired).toEqual([]);
    clock.advance(1);
    expect(fired).toEqual(['resendStart']);
    dogs.dispose();

    // First provider event clears it.
    const clock2 = fakeClock();
    const fired2: string[] = [];
    const dogs2 = createTurnWatchdogs({ ...callbacks, onResendStartTimeout: () => fired2.push('resendStart') }, clock2);
    dogs2.onCompactionEnded(true);
    dogs2.onProviderEvent();
    clock2.advance(60_000);
    expect(fired2).toEqual([]);
    dogs2.dispose();

    // The reply's own deltas keep resetting stream idle while the resend wait is gone.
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
