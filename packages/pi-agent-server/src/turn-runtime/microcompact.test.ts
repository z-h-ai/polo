import { describe, expect, it } from 'bun:test';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import {
  MICROCOMPACT_KEEP_RECENT_GROUPS,
  MICROCOMPACT_KEEP_TOOL_NAMES,
  MICROCOMPACT_MIN_SAVINGS_TOKENS,
  applyMicrocompact,
  buildClearedPlaceholder,
  clearedResultFileName,
  isClearedPlaceholderText,
  microcompactDue,
  planMicrocompact,
  toolResultText,
  type MicrocompactPressureReadings,
} from './microcompact.ts';

/**
 * POO-568 A2 — the microcompact PURE module: trigger, candidate grouping,
 * the five-group / error / image / keep-list boundaries, the 256-token
 * minimum saving, deterministic cleared-file names and the original-path
 * placeholder. No I/O (the request-time wiring is A3).
 */

// SDK estimateTokens: text chars/4 — 4800 chars ≈ 1200 tokens (above the
// 1000-token candidate floor); 400 chars ≈ 100 tokens (below).
const BIG_TEXT = 'a'.repeat(4800); // ~1200 tokens
const SMALL_TEXT = 'a'.repeat(400); // ~100 tokens

function userMessage(text = 'hello'): AgentMessage {
  return { role: 'user', content: text, timestamp: 1 } as unknown as AgentMessage;
}

function assistantMessage(): AgentMessage {
  return {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'ignored', name: 'bash', arguments: {} }],
    stopReason: 'toolUse',
    timestamp: 2,
  } as unknown as AgentMessage;
}

function toolResult(opts: {
  toolCallId: string;
  toolName?: string;
  text?: string;
  isError?: boolean;
  image?: boolean;
  envelope?: boolean;
}): AgentMessage {
  const content: Array<Record<string, unknown>> = [];
  if (opts.image) content.push({ type: 'image', data: 'x', mimeType: 'image/png' });
  if ((opts.text ?? BIG_TEXT) !== undefined) content.push({ type: 'text', text: opts.text ?? BIG_TEXT });
  return {
    role: 'toolResult',
    toolCallId: opts.toolCallId,
    toolName: opts.toolName ?? 'bash',
    content,
    isError: opts.isError ?? false,
    ...(opts.envelope
      ? { details: { poloEnvelope: { path: '/p/long_responses/x.txt', bytes: 1, estTokens: 1, toolName: 'bash' } } }
      : {}),
    timestamp: 3,
  } as unknown as AgentMessage;
}

/** n groups, each = one assistant + one big bash toolResult (oldest first). */
function groupScenario(groupCount: number, groupShape?: (groupIndex: number) => AgentMessage[]): AgentMessage[] {
  const messages: AgentMessage[] = [userMessage()];
  for (let g = 0; g < groupCount; g++) {
    messages.push(...(groupShape?.(g) ?? [assistantMessage(), toolResult({ toolCallId: `call_${g}` })]));
  }
  return messages;
}

const PRESSURE: MicrocompactPressureReadings = {
  contextTokens: 90_000,
  contextWindow: 100_000,
  reserveTokens: 16_384,
};

describe('microcompactDue — pressure trigger only (D12)', () => {
  it('fires above the SAME threshold formula as the pre-send compaction check', () => {
    expect(microcompactDue(PRESSURE)).toBe(true); // 90000 > 100000-16384
    expect(microcompactDue({ contextTokens: 83_616, contextWindow: 100_000, reserveTokens: 16_384 })).toBe(false);
    expect(microcompactDue({ contextTokens: 83_617, contextWindow: 100_000, reserveTokens: 16_384 })).toBe(true);
  });

  it('no readings or zero occupancy never triggers', () => {
    expect(microcompactDue(undefined)).toBe(false);
    expect(microcompactDue({ contextTokens: 0, contextWindow: 100_000, reserveTokens: 16_384 })).toBe(false);
    expect(microcompactDue({ contextTokens: 5_000, contextWindow: 0, reserveTokens: 16_384 })).toBe(false);
  });
});

describe('clearedResultFileName — deterministic from the toolCallId (最易做错 #5)', () => {
  it('same id → same name; no timestamp, stable across calls', () => {
    expect(clearedResultFileName('call_abc-123')).toBe(clearedResultFileName('call_abc-123'));
    expect(clearedResultFileName('call_abc-123')).toMatch(/^cleared_call_abc-123\.txt$/);
  });

  it('sanitizes unsafe characters and caps length', () => {
    expect(clearedResultFileName('toolu_01/../x')).toBe('cleared_toolu_01_.._x.txt');
    expect(clearedResultFileName(`${'z'.repeat(200)}`)).toBe(`cleared_${'z'.repeat(80)}.txt`);
    expect(clearedResultFileName('')).toBe('cleared_unknown.txt');
  });
});

describe('placeholder — original absolute path (占位原路径)', () => {
  it('carries the path verbatim and is recognized as a placeholder', () => {
    const placeholder = buildClearedPlaceholder('/tmp/session/long_responses/cleared_call_1.txt', 1200);
    expect(placeholder).toContain('/tmp/session/long_responses/cleared_call_1.txt');
    expect(placeholder).toContain('~1200 tokens');
    expect(isClearedPlaceholderText(placeholder)).toBe(true);
    expect(isClearedPlaceholderText(BIG_TEXT)).toBe(false);
  });

  it('toolResultText joins only text blocks', () => {
    expect(toolResultText([{ type: 'text', text: 'a' }, { type: 'image', data: 'x' }, { type: 'text', text: 'b' }])).toBe('ab');
  });
});

describe('planMicrocompact — boundaries', () => {
  it('not_triggered below pressure: no candidates regardless of content', () => {
    const plan = planMicrocompact(groupScenario(8), { contextTokens: 1_000, contextWindow: 100_000, reserveTokens: 16_384 });
    expect(plan.decision).toBe('not_triggered');
    expect(plan.candidates).toEqual([]);
  });

  it('five groups stay (nothing_to_clear); the sixth-oldest group becomes the candidate', () => {
    expect(planMicrocompact(groupScenario(MICROCOMPACT_KEEP_RECENT_GROUPS), PRESSURE).decision).toBe('nothing_to_clear');

    const plan = planMicrocompact(groupScenario(MICROCOMPACT_KEEP_RECENT_GROUPS + 1), PRESSURE);
    expect(plan.decision).toBe('applied');
    expect(plan.candidates.map(c => c.toolCallId)).toEqual(['call_0']);
    expect(plan.tokensSaved).toBeGreaterThanOrEqual(MICROCOMPACT_MIN_SAVINGS_TOKENS);
  });

  it('one assistant + several toolResults = ONE group (group boundary is the assistant)', () => {
    const messages: AgentMessage[] = [
      userMessage(),
      // Oldest "group": TWO toolResults behind one assistant → cleared together.
      assistantMessage(),
      toolResult({ toolCallId: 'call_a' }),
      toolResult({ toolCallId: 'call_b' }),
      ...groupScenario(MICROCOMPACT_KEEP_RECENT_GROUPS).slice(1),
    ];
    const plan = planMicrocompact(messages, PRESSURE);
    expect(plan.decision).toBe('applied');
    expect(plan.candidates.map(c => c.toolCallId).sort()).toEqual(['call_a', 'call_b']);
  });

  it('error results are never cleared (even in the oldest group)', () => {
    const messages = groupScenario(MICROCOMPACT_KEEP_RECENT_GROUPS + 1, g => [
      assistantMessage(),
      toolResult({ toolCallId: `call_${g}`, isError: g === 0 }),
    ]);
    const plan = planMicrocompact(messages, PRESSURE);
    // The only clearable groups are 5 → nothing_to_clear.
    expect(plan.decision).toBe('nothing_to_clear');
  });

  it('image results are never cleared (even in the oldest group)', () => {
    const messages = groupScenario(MICROCOMPACT_KEEP_RECENT_GROUPS + 1, g => [
      assistantMessage(),
      toolResult({ toolCallId: `call_${g}`, image: g === 0, text: BIG_TEXT }),
    ]);
    expect(planMicrocompact(messages, PRESSURE).decision).toBe('nothing_to_clear');
  });

  it('envelope-marked results (details.poloEnvelope) are never cleared — explicit exclusion, not just the token floor (P2-5)', () => {
    const messages = groupScenario(MICROCOMPACT_KEEP_RECENT_GROUPS + 1, g => [
      assistantMessage(),
      toolResult({ toolCallId: `call_${g}`, envelope: g === 0 }),
    ]);
    // The envelope group is excluded → only 5 clearable groups remain.
    expect(planMicrocompact(messages, PRESSURE).decision).toBe('nothing_to_clear');
  });

  it('keep-list tools are never cleared (only non-keep groups count)', () => {
    const keepNames = [...MICROCOMPACT_KEEP_TOOL_NAMES];
    const messages: AgentMessage[] = [userMessage()];
    for (const name of keepNames) {
      messages.push(assistantMessage(), toolResult({ toolCallId: `call_${name}`, toolName: name }));
    }
    // Five recent default groups fill the keep quota; the 6th default group
    // is the only clearable one — keep-list results never appear among the
    // candidates even though their groups are OLDER.
    messages.push(...groupScenario(MICROCOMPACT_KEEP_RECENT_GROUPS + 1).slice(1));
    const plan = planMicrocompact(messages, PRESSURE);
    expect(plan.decision).toBe('applied');
    expect(plan.candidates.map(c => c.toolCallId)).toEqual(['call_0']);
    expect(plan.candidates.every(c => !MICROCOMPACT_KEEP_TOOL_NAMES.has(c.toolName))).toBe(true);
  });

  it('below-floor results are not worth clearing', () => {
    const messages = groupScenario(MICROCOMPACT_KEEP_RECENT_GROUPS + 1, g => [
      assistantMessage(),
      toolResult({ toolCallId: `call_${g}`, text: g === 0 ? SMALL_TEXT : BIG_TEXT }),
    ]);
    expect(planMicrocompact(messages, PRESSURE).decision).toBe('nothing_to_clear');
  });

  it('below the 256-token minimum saving nothing lands', () => {
    // The shipped 1000-token floor plus a ~45-token placeholder means a
    // single default candidate always saves far more than 256 — by design
    // (清小结果不划算). The gate itself is exercised with a lowered floor:
    // a ~100-token candidate saves ~100 − ~45 < 256 → below_min_savings.
    const messages = groupScenario(MICROCOMPACT_KEEP_RECENT_GROUPS + 1, g => [
      assistantMessage(),
      toolResult({ toolCallId: `call_${g}`, text: g === 0 ? SMALL_TEXT : BIG_TEXT }),
    ]);
    const plan = planMicrocompact(messages, PRESSURE, { minCandidateTokens: 50 });
    expect(plan.decision).toBe('below_min_savings');
    expect(plan.candidates).toEqual([]);
    expect(plan.tokensSaved).toBeLessThan(MICROCOMPACT_MIN_SAVINGS_TOKENS);
  });

  it('the shipped 1000-token floor keeps small results out of the plan', () => {
    const messages = groupScenario(MICROCOMPACT_KEEP_RECENT_GROUPS + 1, g => [
      assistantMessage(),
      toolResult({ toolCallId: `call_${g}`, text: g === 0 ? SMALL_TEXT : BIG_TEXT }),
    ]);
    expect(planMicrocompact(messages, PRESSURE).decision).toBe('nothing_to_clear');
  });

  it('an already-cleared placeholder is never re-planned (idempotent across requests)', () => {
    const placeholder = buildClearedPlaceholder('/tmp/session/long_responses/cleared_call_0.txt', 1200);
    const messages = groupScenario(MICROCOMPACT_KEEP_RECENT_GROUPS + 1, g => [
      assistantMessage(),
      toolResult({ toolCallId: `call_${g}`, text: g === 0 ? placeholder : BIG_TEXT }),
    ]);
    expect(planMicrocompact(messages, PRESSURE).decision).toBe('nothing_to_clear');
  });
});

describe('applyMicrocompact — request-copy transform (最易做错 #4)', () => {
  it('replaces only the planned entries; placeholder carries the ORIGINAL path', () => {
    const messages = groupScenario(MICROCOMPACT_KEEP_RECENT_GROUPS + 1);
    const plan = planMicrocompact(messages, PRESSURE);
    expect(plan.decision).toBe('applied');
    const originalPath = '/tmp/session/long_responses/cleared_call_0.txt';
    const { messages: next, clearedToolCallIds } = applyMicrocompact(
      messages,
      plan.candidates.map(c => ({ index: c.index, path: originalPath })),
    );
    expect(clearedToolCallIds).toEqual(['call_0']);
    expect(next.length).toBe(messages.length);
    const cleared = next[plan.candidates[0]!.index] as unknown as { role: string; toolCallId: string; content: Array<{ text: string }> };
    expect(cleared.role).toBe('toolResult');
    expect(cleared.toolCallId).toBe('call_0');
    expect(cleared.content[0]!.text).toContain(originalPath);
    expect(isClearedPlaceholderText(cleared.content[0]!.text)).toBe(true);
  });

  it('never mutates the input array and keeps untouched entries identical', () => {
    const messages = groupScenario(MICROCOMPACT_KEEP_RECENT_GROUPS + 1);
    const snapshot = [...messages];
    const plan = planMicrocompact(messages, PRESSURE);
    applyMicrocompact(messages, plan.candidates.map(c => ({ index: c.index, path: '/tmp/x.txt' })));
    expect(messages).toEqual(snapshot);
    expect(messages[1]).toBe(snapshot[1]); // cleared slot object identity of the INPUT unchanged
    const { messages: next } = applyMicrocompact(messages, plan.candidates.map(c => ({ index: c.index, path: '/tmp/x.txt' })));
    expect(next[0]).toBe(messages[0]); // untouched user message: same object
    expect(next[4]).toBe(messages[4]); // kept recent group's result: same object
    expect(next[1]).toBe(messages[1]); // the assistant before the cleared slot: same object
    expect(next[2]).not.toBe(messages[2]); // replaced entry: fresh object
  });

  it('no replacements → a plain copy, no cleared ids', () => {
    const messages = groupScenario(2);
    const { messages: next, clearedToolCallIds } = applyMicrocompact(messages, []);
    expect(clearedToolCallIds).toEqual([]);
    expect(next).toEqual(messages);
    expect(next).not.toBe(messages);
  });

  it('round-trip: applying the plan makes the next plan a no-op (stable prefixes)', () => {
    const messages = groupScenario(MICROCOMPACT_KEEP_RECENT_GROUPS + 1);
    const plan = planMicrocompact(messages, PRESSURE);
    const { messages: next } = applyMicrocompact(
      messages,
      plan.candidates.map(c => ({ index: c.index, path: `/tmp/s/long_responses/${clearedResultFileName(c.toolCallId)}` })),
    );
    const nextPlan = planMicrocompact(next, PRESSURE);
    expect(nextPlan.decision).toBe('nothing_to_clear');
  });
});
