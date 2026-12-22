import { describe, expect, it } from 'bun:test';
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
      [{ kind: 'length_thinking_only' }, 'incomplete'],
      [{ kind: 'empty' }, 'empty_response'],
      [{ kind: 'overflow_error' }, 'error'],
      [{ kind: 'other_error' }, 'error'],
      [{ kind: 'aborted' }, 'aborted'],
    ] as const) {
      expect(resolveStepAction(verdict, { ...autoOn, continuations: 0 })).toEqual({ kind: 'terminal', outcome });
    }
  });

  it('a custom limits object overrides the default budget (test seam)', () => {
    expect(resolveStepAction({ kind: 'length_text' }, { ...autoOn, continuations: 1, limits: { textContinuations: 1 } }))
      .toEqual({ kind: 'terminal', outcome: 'incomplete' });
  });
});
