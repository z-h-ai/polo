import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import type { Context } from '@mariozechner/pi-ai';
import type { StreamFn } from '@mariozechner/pi-agent-core';
import { installMicrocompactStream, SDK_COMPACTION_SUMMARY_PREFIX, type MicrocompactClearedInfo, type MicrocompactStreamDeps } from './output-limit.ts';
import {
  buildClearedPlaceholder,
  clearedResultFileName,
  estimateRequestTokens,
  MICROCOMPACT_PLACEHOLDER_PREFIX,
  planMicrocompact,
} from './microcompact.ts';
import { convertToLlm } from '@mariozechner/pi-coding-agent';
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts';
import { setTurnRuntimeDiagWriter } from '../../../shared/src/diagnostics/turn-runtime-diag.ts';

/**
 * POO-568 A3 — installMicrocompactStream wiring (fake session, no SDK):
 * the request-copy transform under pressure, the recent-five boundary, the
 * write-failure fallback, the deterministic stable prefix across requests,
 * event emission and the flag-off rollback (= no wrap at all).
 * POO-568 review: P1-1 usage self-calibration, P1-2 bounded event/write
 * amplification, P2-3 production request shape, P1-3 per-request switch.
 */

const BIG_TEXT = 'a'.repeat(4800); // ~1200 tokens
const WINDOW = 20_000;
const RESERVE = 16_384; // threshold 3616 tokens (request-copy estimate)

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

function toolResult(toolCallId: string): AgentMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName: 'bash',
    content: [{ type: 'text', text: BIG_TEXT }],
    isError: false,
    timestamp: 3,
  } as unknown as AgentMessage;
}

/** n groups of (assistant, big bash result), oldest first. */
function groups(n: number): AgentMessage[] {
  const messages: AgentMessage[] = [userMessage()];
  for (let g = 0; g < n; g++) messages.push(assistantMessage(), toolResult(`call_${g}`));
  return messages;
}

/** A big bash result whose text length (chars ≈ tokens×4) is controllable. */
function toolResultWithText(toolCallId: string, chars: number): AgentMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName: 'bash',
    content: [{ type: 'text', text: 'a'.repeat(chars) }],
    isError: false,
    timestamp: 3,
  } as unknown as AgentMessage;
}

/** A toolUse assistant optionally carrying the context usage of its request. */
function assistantWithUsage(id: string, usageTokens: number | undefined, timestamp: number): AgentMessage {
  return {
    role: 'assistant',
    content: [{ type: 'toolCall', id, name: 'bash', arguments: { command: 'ls' } }],
    stopReason: 'toolUse',
    timestamp,
    ...(usageTokens !== undefined
      ? { usage: { input: usageTokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } }
      : {}),
  } as unknown as AgentMessage;
}

/** True when a message is a cleared-result placeholder in the sent copy. */
function isPlaceholderMessage(message: AgentMessage): boolean {
  const shaped = message as unknown as { role?: string; content?: Array<{ text?: string }> };
  return shaped.role === 'toolResult'
    && String(shaped.content?.[0]?.text ?? '').startsWith(MICROCOMPACT_PLACEHOLDER_PREFIX);
}

function fakeSession() {
  const received: Context[] = [];
  const session = {
    agent: {
      streamFn: ((_model: unknown, context: Context, _options: unknown) => {
        received.push(context);
        return Promise.resolve({ fake: true });
      }) as unknown as StreamFn,
    },
  };
  return { session, received };
}

function deps(overrides: Partial<MicrocompactStreamDeps> = {}): MicrocompactStreamDeps & { written: Array<{ toolCallId: string; path: string | null }> } {
  const written: Array<{ toolCallId: string; path: string | null }> = [];
  return {
    written,
    contextWindow: () => WINDOW,
    reserveTokens: () => RESERVE,
    writeClearedResult: candidate => {
      const path = `/tmp/session/long_responses/${clearedResultFileName(candidate.toolCallId)}`;
      written.push({ toolCallId: candidate.toolCallId, path });
      return path;
    },
    ...overrides,
  };
}

let savedFlag: boolean | undefined;

beforeEach(() => {
  savedFlag = TURN_RUNTIME_FLAGS.compactionAutomation;
  TURN_RUNTIME_FLAGS.compactionAutomation = true;
  // The P1-1 fallback/calibration diag events fire per request; tests that
  // assert them install their own capturing writer below.
  setTurnRuntimeDiagWriter(() => {});
});

afterEach(() => {
  TURN_RUNTIME_FLAGS.compactionAutomation = savedFlag ?? true;
  setTurnRuntimeDiagWriter(null);
});

describe('installMicrocompactStream — flag rollback', () => {
  it('engineering flag off → the streamFn is NOT wrapped at all (关=现状)', () => {
    TURN_RUNTIME_FLAGS.compactionAutomation = false;
    const { session } = fakeSession();
    const original = session.agent.streamFn;
    installMicrocompactStream(session, deps());
    expect(session.agent.streamFn).toBe(original);
  });

  it('install is idempotent — a second call does not double-wrap', () => {
    const { session, received } = fakeSession();
    const original = session.agent.streamFn;
    installMicrocompactStream(session, deps());
    const once = session.agent.streamFn;
    installMicrocompactStream(session, deps());
    expect(session.agent.streamFn).toBe(once);
    void original;
    void received;
  });
});

describe('installMicrocompactStream — pressure transform', () => {
  it('early results become placeholders (with the persisted path); the recent 5 groups stay identical', async () => {
    const { session, received } = fakeSession();
    const d = deps();
    installMicrocompactStream(session, d);

    const messages = groups(7); // 2 oldest cleared, 5 recent kept
    const originalResult0 = messages[2];
    const originalResult6 = messages[14];
    await session.agent.streamFn({} as never, { systemPrompt: 'sys', messages: messages as never[] }, {});

    expect(received).toHaveLength(1);
    const sent = received[0]!;
    expect(sent).not.toBe(messages); // fresh context object
    expect(sent.systemPrompt).toBe('sys');
    const sentMessages = sent.messages as unknown as AgentMessage[];

    // Cleared: placeholder text carries the persisted absolute path.
    const cleared = sentMessages[2] as unknown as { role: string; toolCallId: string; content: Array<{ text: string }> };
    expect(cleared.role).toBe('toolResult');
    expect(cleared.toolCallId).toBe('call_0');
    expect(cleared.content[0]!.text).toContain('/tmp/session/long_responses/cleared_call_0.txt');
    expect(cleared).not.toBe(originalResult0);
    // Both clears were persisted BEFORE the request went out.
    expect(d.written.map(w => w.toolCallId)).toEqual(['call_0', 'call_1']);

    // Recent five groups: same objects (prompt-cache identity). call_6's
    // result sits at message index 14.
    expect(sentMessages[14]).toBe(originalResult6);
    expect(sentMessages[0]).toBe(messages[0]); // user message untouched
    // Pairing intact: the assistant before the cleared slot is untouched.
    expect(sentMessages[1]).toBe(messages[1]);
  });

  it('a failed write keeps that result uncleared (no placeholder without a file)', async () => {
    const { session, received } = fakeSession();
    installMicrocompactStream(session, deps({
      writeClearedResult: () => null, // every write fails
    }));
    const messages = groups(7);
    const passed: Context = { systemPrompt: 'sys', messages: messages as never[] };
    await session.agent.streamFn({} as never, passed, {});
    // Nothing cleared → the SAME context object goes out (zero transform).
    expect(received[0]).toBe(passed);
    expect((received[0]!.messages as unknown[])[2]).toBe(messages[2]);
  });

  it('production shape: the history APPENDS one group per request — cleared slots are byte-stable and the cleared set only grows (P2-3)', async () => {
    const { session, received } = fakeSession();
    const cleared: MicrocompactClearedInfo[] = [];
    installMicrocompactStream(session, deps({ onCleared: info => cleared.push(info) }));

    // Real production shape: the SESSION state is never slimmed — every
    // request carries the fat history plus the newest group, and the transform
    // re-applies the placeholders to the request copy each time.
    const history: AgentMessage[] = [userMessage()];
    const snapshots: string[][] = [];
    for (let round = 1; round <= 8; round++) {
      history.push(assistantMessage(), toolResult(`call_${round - 1}`));
      await session.agent.streamFn({} as never, { messages: [...history] as never[] }, {});
      const sent = received[round - 1]!.messages as unknown as AgentMessage[];
      snapshots.push(sent.map(message => JSON.stringify(message)));
    }

    // Each slot changes at most ONCE (original → its placeholder) and then
    // stays byte-identical: the common prefix monotonically extends to the
    // newly cleared entries and never rewrites an already-cleared one.
    const slotCount = snapshots[0]!.length;
    for (let slot = 0; slot < slotCount; slot++) {
      const versions = new Set(snapshots.map(snap => snap[slot] ?? null));
      expect(versions.size).toBeLessThanOrEqual(2);
    }
    // A slot that became a placeholder keeps the SAME bytes in every later
    // request (prompt-cache identity across the whole turn).
    for (let round = 1; round < snapshots.length; round++) {
      const previous = snapshots[round - 1]!;
      const current = snapshots[round]!;
      for (let slot = 0; slot < previous.length; slot++) {
        if (previous[slot]!.includes(MICROCOMPACT_PLACEHOLDER_PREFIX)) {
          expect(current[slot]).toBe(previous[slot]);
        }
      }
    }
    // The cleared set only ever GROWS: every event lists ids no earlier event
    // listed, oldest first.
    const listed: string[] = [];
    for (const event of cleared) {
      for (const id of event.clearedToolCallIds) expect(listed).not.toContain(id);
      listed.push(...event.clearedToolCallIds);
    }
    expect(cleared.length).toBeGreaterThan(0);
    expect(listed[0]).toBe('call_0');
  });

  it('onCleared fires once per applied clear with ids, files and the saving estimate', async () => {
    const { session } = fakeSession();
    const cleared: MicrocompactClearedInfo[] = [];
    installMicrocompactStream(session, deps({
      onCleared: info => cleared.push(info),
    }));
    await session.agent.streamFn({} as never, { messages: groups(7) as never[] }, {});
    expect(cleared).toHaveLength(1);
    expect(cleared[0]!.clearedToolCallIds).toEqual(['call_0', 'call_1']);
    expect(cleared[0]!.files).toEqual([
      '/tmp/session/long_responses/cleared_call_0.txt',
      '/tmp/session/long_responses/cleared_call_1.txt',
    ]);
    expect(cleared[0]!.tokensSaved).toBeGreaterThan(0);
  });

  it('a throwing deps function is isolated: original context goes out + one diag event', async () => {
    const { session, received } = fakeSession();
    const diagEvents: Array<{ event: string; reason: string }> = [];
    setTurnRuntimeDiagWriter(event => {
      if (event.event === 'microcompact_failed') diagEvents.push({ event: event.event, reason: event.reason });
    });
    installMicrocompactStream(session, deps({
      contextWindow: () => {
        throw new Error('window read exploded');
      },
    }));
    const messages = groups(7);
    await session.agent.streamFn({} as never, { messages: messages as never[] }, {});
    expect((received[0]!.messages as unknown[])[2]).toBe(messages[2]); // untouched
    expect(diagEvents).toHaveLength(1);
    expect(diagEvents[0]!.reason).toContain('window read exploded');
  });

  it('below pressure the request goes out untouched', async () => {
    const { session, received } = fakeSession();
    installMicrocompactStream(session, deps({
      contextWindow: () => 1_000_000, // threshold far above the payload
    }));
    const messages = groups(3);
    await session.agent.streamFn({} as never, { messages: messages as never[] }, {});
    expect(received[0]!.messages).toBe(messages); // same array reference — zero transform
  });

  it('the placeholder the wiring builds matches the pure module contract', () => {
    expect(buildClearedPlaceholder('/p/cleared_x.txt', 1200)).toContain('/p/cleared_x.txt');
  });

  // ── POO-568 review P1-1: usage self-calibration of the pressure reading ──

  it('P1-1: a large fixed overhead is calibrated in — usage minus the LAST EMITTED estimate crosses the threshold the message estimate alone misses (review round 2 defect 1)', async () => {
    const { session, received } = fakeSession();
    const diagEvents: Array<{ event: string; reason: string }> = [];
    setTurnRuntimeDiagWriter(event => {
      if (event.event === 'microcompact_estimate_calibrated' || event.event === 'microcompact_estimate_fallback') {
        diagEvents.push({ event: event.event, reason: event.reason });
      }
    });
    installMicrocompactStream(session, deps({
      // 131k window + 16k reserve — the plan's production shape: threshold
      // 114688 tokens. The fixed overhead (system prompt, tool definitions,
      // skill catalog) dominates it; the message copy alone never gets there.
      contextWindow: () => 131_072,
      reserveTokens: () => 16_384,
      onCleared: () => {},
    }));

    // Request 1: a tiny copy — records the emitted estimate this install
    // calibrates against, falls back to the pure estimate (no usage yet).
    await session.agent.streamFn({} as never, { messages: [userMessage()] as never[] }, {});
    expect(diagEvents.some(e => e.event === 'microcompact_estimate_fallback')).toBe(true);

    // Request 2: the new assistant CARRIES the usage of the request that
    // just went out (~128k tokens incl. the fixed overhead); the message
    // copy itself estimates far below threshold.
    const assistantWithUsage: AgentMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'earlier turn' }],
      stopReason: 'stop',
      usage: { input: 120_000, output: 100, cacheRead: 8_000, cacheWrite: 0, totalTokens: 0 },
      timestamp: 2,
    } as unknown as AgentMessage;
    const messages: AgentMessage[] = [userMessage(), assistantWithUsage];
    for (let g = 0; g < 6; g++) messages.push(assistantMessage(), toolResult(`call_${g}`));

    // The uncalibrated premise: the pure message estimate is BELOW threshold.
    const messageEstimate = estimateRequestTokens(messages);
    expect(messageEstimate).toBeLessThan(131_072 - 16_384);

    await session.agent.streamFn({} as never, { messages: messages as never[] }, {});

    // The calibrated reading (≈ usage 128100) crosses 114688 → the oldest
    // group is cleared. Slots: user@0, assistant-with-usage@1, assistant@2,
    // result call_0@3.
    const sent = received[1]!.messages as unknown as AgentMessage[];
    const clearedSlot = sent[3] as unknown as { content: Array<{ text: string }> };
    expect(clearedSlot.content[0]!.text).toContain('/tmp/session/long_responses/cleared_call_0.txt');
    // Exactly one first-calibration diag line naming the two inputs, and
    // only the one pre-usage fallback line from request 1.
    const calibrated = diagEvents.filter(e => e.event === 'microcompact_estimate_calibrated');
    expect(calibrated).toHaveLength(1);
    expect(calibrated[0]!.reason).toContain('128100');
    expect(calibrated[0]!.reason).toContain('last-emitted estimate');
    expect(diagEvents.filter(e => e.event === 'microcompact_estimate_fallback')).toHaveLength(1);
  });

  it('P1-1: no usage in the request copy → pure message-estimate fallback + one fallback diag line, no calibration line', async () => {
    const { session, received } = fakeSession();
    const diagEvents: Array<{ event: string }> = [];
    setTurnRuntimeDiagWriter(event => {
      if (event.event === 'microcompact_estimate_calibrated' || event.event === 'microcompact_estimate_fallback') {
        diagEvents.push({ event: event.event });
      }
    });
    installMicrocompactStream(session, deps());
    // groups(7) estimate ≈ 8.6k > threshold 3616 — pressure WITHOUT any
    // assistant usage: the transform still runs on the pure estimate.
    const messages = groups(7);
    await session.agent.streamFn({} as never, { messages: messages as never[] }, {});
    expect((received[0]!.messages as unknown[])[2]).not.toBe(messages[2]);
    expect(diagEvents.some(e => e.event === 'microcompact_estimate_fallback')).toBe(true);
    expect(diagEvents.some(e => e.event === 'microcompact_estimate_calibrated')).toBe(false);
  });

  // ── POO-568 review round 2, defect 1: the slim/fat oscillation ──
  // The shipped reading max(E_all, U − E_all) clamped to 0 after a slim
  // request (the raw copy is back above the trigger), let ONE fat request
  // out (135221 > 131072 at OH=25k, step 44 in the review probe), then
  // slimmed again — rewriting the prompt cache every other step (CEV-06).

  it('P1-1 defect 1: a usage-fed multi-step sequence keeps EVERY post-trigger request slim and never crosses the window', async () => {
    const WINDOW = 131_072;
    const RESERVE = 16_384;
    const RESULT_CHARS = 10_000; // ~2500 tokens per tool result, one per step

    const runFeedLoop = async (overheadTokens: number, steps: number, label: string) => {
      const { session, received } = fakeSession();
      const diagEvents: string[] = [];
      setTurnRuntimeDiagWriter(event => {
        if (event.event === 'microcompact_estimate_calibrated' || event.event === 'microcompact_estimate_fallback') {
          diagEvents.push(event.event);
        }
      });
      installMicrocompactStream(session, deps({
        contextWindow: () => WINDOW,
        reserveTokens: () => RESERVE,
        onCleared: () => {},
      }));

      // Production shape: the SESSION state never shrinks — every request
      // carries the full history plus one new (assistant[usage of the
      // request that produced it], big result) group, and the provider's
      // usage reflects the SENT copy plus the fixed overhead.
      const history: AgentMessage[] = [userMessage()];
      const slimmedByStep: boolean[] = [];
      const realSentByStep: number[] = [];
      let lastUsage: number | undefined;
      for (let step = 0; step < steps; step++) {
        if (step > 0) {
          history.push(assistantWithUsage(`a${step - 1}`, lastUsage, step));
          history.push(toolResultWithText(`call_${step - 1}`, RESULT_CHARS));
        }
        await session.agent.streamFn({} as never, { messages: [...history] as never[] }, {});
        const sent = received[step]!.messages as unknown as AgentMessage[];
        slimmedByStep.push(sent.some(isPlaceholderMessage));
        const realSent = estimateRequestTokens(sent) + overheadTokens;
        realSentByStep.push(realSent);
        lastUsage = realSent;
      }

      const triggerStep = slimmedByStep.findIndex(Boolean);
      expect(triggerStep).toBeGreaterThan(0); // pressure did build up
      // After the trigger EVERY request stays slim — no fat/unslimmed
      // request ever re-appears (the shipped formula alternated S/F/S/F).
      expect(slimmedByStep.slice(triggerStep).every(Boolean)).toBe(true);
      // No step's real sent size (copy estimate + fixed overhead) crosses
      // the window; before the fix the OH=25k variant sent 135221 > 131072.
      expect(Math.max(...realSentByStep)).toBeLessThanOrEqual(WINDOW);
      // The reading bookkeeping stays quiet: exactly one pre-usage fallback
      // (step 0) and one first-calibration line for the whole sequence.
      expect(diagEvents.filter(e => e === 'microcompact_estimate_fallback')).toHaveLength(1);
      expect(diagEvents.filter(e => e === 'microcompact_estimate_calibrated')).toHaveLength(1);
      return `${label}: trigger@${triggerStep}, maxRealSent=${Math.max(...realSentByStep)}`;
    };

    const summary = [
      await runFeedLoop(20_000, 51, 'OH=20k'), // the review's mandated sequence
      await runFeedLoop(25_000, 51, 'OH=25k'), // the variant that overflowed pre-fix
    ].join('; ');
    expect(summary).toContain('trigger@');
  });

  // ── POO-568 review round 2, defect 2: post-compaction stale usage ──

  it('P1-1 defect 2 guard ①: a compaction summary stamped after the last usage → the stale pre-compaction usage is NOT calibrated (no clears, fallback diag, no calibrated diag)', async () => {
    const { session, received } = fakeSession();
    const diagEvents: Array<{ event: string; reason: string }> = [];
    setTurnRuntimeDiagWriter(event => {
      if (event.event === 'microcompact_estimate_calibrated' || event.event === 'microcompact_estimate_fallback') {
        diagEvents.push({ event: event.event, reason: event.reason });
      }
    });
    installMicrocompactStream(session, deps({
      contextWindow: () => 131_072,
      reserveTokens: () => 16_384,
      onCleared: () => {},
    }));

    // Request 1: a modest history records the emitted estimate (below the
    // big-window threshold — nothing clears, no usage evidence yet).
    await session.agent.streamFn({} as never, { messages: groups(7) as never[] }, {});

    // Request 2: the post-compaction copy as convertToLlm shapes it — the
    // summary as a USER message, then the kept tail whose assistants still
    // carry the PRE-compaction usage (~118k). Real context ≈ 43k tokens,
    // far below threshold 114688; the review's probe measured a bogus
    // calibration of 94965 tokens and clears of call_0/call_1 here.
    const summary: AgentMessage = {
      role: 'user',
      content: [{ type: 'text', text: SDK_COMPACTION_SUMMARY_PREFIX + 'earlier conversation summary' }],
      timestamp: 1_000, // the compaction ran AFTER the kept messages
    } as unknown as AgentMessage;
    const postCompaction: AgentMessage[] = [summary];
    for (let g = 0; g < 7; g++) {
      postCompaction.push(assistantWithUsage(`k${g}`, 118_000, 900));
      postCompaction.push(toolResult(`kept_${g}`));
    }
    await session.agent.streamFn({} as never, { messages: [...postCompaction] as never[] }, {});

    const sent = received[1]!.messages as unknown as AgentMessage[];
    // Nothing cleared — the stale usage must not read as current occupancy.
    expect(sent.some(isPlaceholderMessage)).toBe(false);
    expect(sent[2]).toBe(postCompaction[2]); // kept results keep object identity

    // The fallback diag names the staleness; no calibration line. (Request 1
    // produced the first fallback — no usage; request 2 trips guard ①.)
    const fallbacks = diagEvents.filter(e => e.event === 'microcompact_estimate_fallback');
    expect(fallbacks).toHaveLength(2);
    expect(fallbacks[1]!.reason).toContain('compaction after the last usage');
    expect(diagEvents.some(e => e.event === 'microcompact_estimate_calibrated')).toBe(false);

    // Recovery: once a POST-compaction usage exists (timestamp after the
    // summary), calibration resumes — this time against honest numbers.
    const recovered = [...postCompaction, assistantWithUsage('fresh', 29_000, 1_001), toolResult('new_0')];
    await session.agent.streamFn({} as never, { messages: [...recovered] as never[] }, {});
    const calibrated = diagEvents.filter(e => e.event === 'microcompact_estimate_calibrated');
    expect(calibrated).toHaveLength(1);
    expect(calibrated[0]!.reason).toContain('29000');
  });

  it('P1-1 defect 2 guard ②: a copy with FEWER messages than the last emitted request (compaction/truncation) is not calibrated', async () => {
    const { session, received } = fakeSession();
    const diagEvents: Array<{ event: string; reason: string }> = [];
    setTurnRuntimeDiagWriter(event => {
      if (event.event === 'microcompact_estimate_calibrated' || event.event === 'microcompact_estimate_fallback') {
        diagEvents.push({ event: event.event, reason: event.reason });
      }
    });
    installMicrocompactStream(session, deps({
      contextWindow: () => 131_072,
      reserveTokens: () => 16_384,
      onCleared: () => {},
    }));

    // Request 1 records a 15-message emission.
    await session.agent.streamFn({} as never, { messages: groups(7) as never[] }, {});

    // Request 2: 14 messages — one message was dropped upstream, and the
    // surviving assistant carries a huge stale usage. No summary in the copy
    // (guard ① must NOT be what fires here); unguarded, 130000 − recorded
    // would read ~130k occupancy and clear call_0.
    const truncated: AgentMessage[] = [userMessage(), assistantWithUsage('stale', 130_000, 500)];
    for (let g = 0; g < 6; g++) {
      truncated.push(assistantMessage(), toolResult(`kept_${g}`));
    }
    expect(truncated.length).toBe(14);
    await session.agent.streamFn({} as never, { messages: [...truncated] as never[] }, {});

    const sent = received[1]!.messages as unknown as AgentMessage[];
    expect(sent.some(isPlaceholderMessage)).toBe(false);
    expect(sent[3]).toBe(truncated[3]); // kept results keep object identity
    const fallbacks = diagEvents.filter(e => e.event === 'microcompact_estimate_fallback');
    expect(fallbacks).toHaveLength(2);
    expect(fallbacks[1]!.reason).toContain('fewer messages');
    expect(diagEvents.some(e => e.event === 'microcompact_estimate_calibrated')).toBe(false);
  });

  it('P1-1 defect 2: the pinned summary prefix matches what the SDK actually puts on the wire (convertToLlm output)', () => {
    const shaped = convertToLlm([
      {
        role: 'compactionSummary',
        summary: 'hello',
        tokensBefore: 1,
        timestamp: 1,
      } as unknown as AgentMessage,
    ]);
    const text = (shaped[0] as unknown as { content: Array<{ type: string; text: string }> }).content
      .find(block => block.type === 'text')!.text;
    expect(text.startsWith(SDK_COMPACTION_SUMMARY_PREFIX)).toBe(true);
  });

  // ── POO-568 review P1-2: bounded event/write amplification ──

  it('P1-2: a second identical pressure request re-plans the same candidates but writes NOTHING and emits NO event', async () => {
    const { session, received } = fakeSession();
    const cleared: MicrocompactClearedInfo[] = [];
    const d = deps({ onCleared: info => cleared.push(info) });
    installMicrocompactStream(session, d);

    const messages = groups(7); // the FAT session state — never slimmed
    await session.agent.streamFn({} as never, { messages: messages as never[] }, {});
    expect(d.written).toHaveLength(2);
    expect(cleared).toHaveLength(1);
    const firstSentJson = JSON.stringify(received[0]!.messages);

    // Same session state again (next request, nothing new happened): the
    // transform still re-applies the placeholders (byte-identical), but the
    // already-cleared ids reuse their recorded path — zero writes, zero events.
    await session.agent.streamFn({} as never, { messages: messages as never[] }, {});
    expect(d.written).toHaveLength(2); // no new files
    expect(cleared).toHaveLength(1); // no new event
    expect(JSON.stringify(received[1]!.messages)).toBe(firstSentJson);
  });

  it('P1-2: when the cleared set grows, the event lists only the NEW ids and only they hit the writer', async () => {
    const { session, received } = fakeSession();
    const cleared: MicrocompactClearedInfo[] = [];
    const d = deps({ onCleared: info => cleared.push(info) });
    installMicrocompactStream(session, d);

    await session.agent.streamFn({} as never, { messages: groups(7) as never[] }, {});
    expect(cleared[0]!.clearedToolCallIds).toEqual(['call_0', 'call_1']);

    // Two more groups appended: the plan now clears call_0..call_3, but only
    // call_2/call_3 are new — the event must list exactly those.
    await session.agent.streamFn({} as never, { messages: groups(9) as never[] }, {});
    expect(cleared).toHaveLength(2);
    expect(cleared[1]!.clearedToolCallIds).toEqual(['call_2', 'call_3']);
    expect(cleared[1]!.files).toEqual([
      '/tmp/session/long_responses/cleared_call_2.txt',
      '/tmp/session/long_responses/cleared_call_3.txt',
    ]);
    expect(d.written.map(w => w.toolCallId)).toEqual(['call_0', 'call_1', 'call_2', 'call_3']);
    expect(cleared[1]!.tokensSaved).toBeGreaterThan(0);
  });

  // ── POO-568 review P2-6 / P2-3: partial write failure ──

  it('P2-6: a PARTIAL write failure keeps the failed result uncleared and recomputes tokensSaved from the actually cleared candidates', async () => {
    const { session, received } = fakeSession();
    const cleared: MicrocompactClearedInfo[] = [];
    installMicrocompactStream(session, deps({
      writeClearedResult: candidate => {
        if (candidate.toolCallId === 'call_1') return null; // the second write fails
        return `/tmp/session/long_responses/${clearedResultFileName(candidate.toolCallId)}`;
      },
      onCleared: info => cleared.push(info),
    }));
    const messages = groups(7);
    await session.agent.streamFn({} as never, { messages: messages as never[] }, {});

    const sent = received[0]!.messages as unknown as AgentMessage[];
    const clearedSlot = sent[2] as unknown as { content: Array<{ text: string }> };
    expect(clearedSlot.content[0]!.text).toContain('cleared_call_0.txt');
    expect(sent[4]).toBe(messages[4]); // call_1's result keeps object identity

    expect(cleared).toHaveLength(1);
    expect(cleared[0]!.clearedToolCallIds).toEqual(['call_0']);
    expect(cleared[0]!.files).toEqual(['/tmp/session/long_responses/cleared_call_0.txt']);
    // The event's saving covers ONLY the candidate that actually cleared —
    // strictly less than the plan's all-candidates number, still positive.
    const plan = planMicrocompact(messages, { contextTokens: 999_999, contextWindow: WINDOW, reserveTokens: RESERVE });
    expect(plan.decision).toBe('applied');
    expect(cleared[0]!.tokensSaved).toBeGreaterThan(0);
    expect(cleared[0]!.tokensSaved).toBeLessThan(plan.tokensSaved!);
  });

  // ── POO-568 review P1-3: the operational switch is judged PER REQUEST ──

  it('P1-3: flipping the operational switch off stops the transform on the NEXT request (prompt channel)', async () => {
    const { session, received } = fakeSession();
    let operationalSwitch = true; // the worker's runtimeCompactionAutomation
    installMicrocompactStream(session, deps({ enabled: () => operationalSwitch }));

    const messages = groups(7);
    await session.agent.streamFn({} as never, { messages: messages as never[] }, {});
    expect((received[0]!.messages as unknown[])[2]).not.toBe(messages[2]); // slimmed

    // A prompt message carrying compactionAutomation=false updated the
    // worker's runtime value: the next request goes out untouched.
    operationalSwitch = false;
    await session.agent.streamFn({} as never, { messages: messages as never[] }, {});
    expect(received[1]!.messages).toBe(messages);
  });
});
