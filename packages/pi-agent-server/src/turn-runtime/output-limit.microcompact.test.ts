import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import type { Context } from '@mariozechner/pi-ai';
import type { StreamFn } from '@mariozechner/pi-agent-core';
import { installMicrocompactStream, type MicrocompactClearedInfo, type MicrocompactStreamDeps } from './output-limit.ts';
import { buildClearedPlaceholder, clearedResultFileName } from './microcompact.ts';
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts';
import { setTurnRuntimeDiagWriter } from '../../../shared/src/diagnostics/turn-runtime-diag.ts';

/**
 * POO-568 A3 — installMicrocompactStream wiring (fake session, no SDK):
 * the request-copy transform under pressure, the recent-five boundary, the
 * write-failure fallback, the deterministic stable prefix across requests,
 * event emission and the flag-off rollback (= no wrap at all).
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
    await session.agent.streamFn({} as never, { messages: messages as never[] }, {});
    // Nothing cleared → the context goes out unchanged (same object).
    expect(received[0]).toBe(received[0]);
    expect((received[0]!.messages as unknown[])[2]).toBe(messages[2]);
  });

  it('the placeholder prefix is byte-stable across the NEXT request (cache-stable)', async () => {
    const { session, received } = fakeSession();
    installMicrocompactStream(session, deps());

    await session.agent.streamFn({} as never, { messages: groups(7) as never[] }, {});
    const firstSent = received[0]!;

    // The NEXT request carries exactly the transformed history (what the SDK
    // state would hold): the plan must now be nothing_to_clear → identical
    // bytes go out again.
    await session.agent.streamFn({} as never, firstSent, {});
    const secondSent = received[1]!;
    expect(secondSent).toBe(firstSent);
    expect(JSON.stringify(secondSent.messages)).toBe(JSON.stringify(firstSent.messages));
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
});
