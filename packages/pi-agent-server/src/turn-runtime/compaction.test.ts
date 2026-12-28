import { describe, expect, it } from 'bun:test';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import {
  appendCompactionEvent,
  createCompactionChain,
  dropTrailingErrorAssistant,
  hasCompactionAfterLastUsage,
  overflowProximity,
  preSendCompactionDue,
  runCompactionWithDeadline,
  type SerializedCompactions,
} from './compaction.ts';
import type { TurnClock } from './turn-state-machine.ts';

/**
 * POO-479 unit 3 (review I4) — the shared compaction pieces as pure unit
 * tests: the serial chain, the deadline runner, the "何时整理" threshold
 * readings, the recovery message surgery and the overflow proximity half of
 * the finalized rule (including its staleness guard).
 */

/** Assistant message the threshold readings accept as a valid usage record. */
function assistantUsage(totalTokens: number, timestamp: number, stopReason = 'stop'): AgentMessage {
  return {
    role: 'assistant',
    timestamp,
    stopReason,
    content: [],
    usage: { totalTokens, input: totalTokens - 4, output: 4, cacheRead: 0, cacheWrite: 0 },
  } as unknown as AgentMessage;
}

function compactionSummary(timestamp: number): AgentMessage {
  return { role: 'compactionSummary', timestamp, summary: 'summary' } as unknown as AgentMessage;
}

function userMessage(timestamp: number, text = 'hello'): AgentMessage {
  return { role: 'user', timestamp, content: text } as unknown as AgentMessage;
}

/** A session-like reading source: window 147456 → threshold 131,072. */
function fakeSession(messages: AgentMessage[], contextWindow = 147_456): Parameters<typeof preSendCompactionDue>[0] {
  return { model: { contextWindow }, agent: { state: { messages } } };
}

describe('POO-479 unit 3 — preSendCompactionDue (threshold / no usage / staleness)', () => {
  it('fires only above the SAME threshold formula as the SDK (strictly greater)', () => {
    expect(preSendCompactionDue(fakeSession([assistantUsage(131_100, 1)]), 16_384)).toBe(true);
    expect(preSendCompactionDue(fakeSession([assistantUsage(151_000, 1)]), 16_384)).toBe(true);
    expect(preSendCompactionDue(fakeSession([assistantUsage(131_072, 1)]), 16_384)).toBe(false);
    expect(preSendCompactionDue(fakeSession([assistantUsage(130_978, 1)]), 16_384)).toBe(false);
  });

  it('no valid usage (fresh session or only errors) never pre-compacts', () => {
    expect(preSendCompactionDue(fakeSession([]), 16_384)).toBe(false);
    expect(preSendCompactionDue(fakeSession([userMessage(1), assistantUsage(999_999, 2, 'error')]), 16_384)).toBe(false);
  });

  it('no model window → no verdict', () => {
    expect(preSendCompactionDue(fakeSession([assistantUsage(999_999, 1)], 0), 16_384)).toBe(false);
  });

  it('staleness: usage from before the latest compaction must not retrigger', () => {
    const messages = [assistantUsage(999_999, 100), compactionSummary(200), userMessage(300)];
    expect(hasCompactionAfterLastUsage(messages)).toBe(true);
    expect(preSendCompactionDue(fakeSession(messages), 16_384)).toBe(false);
  });
});

describe('POO-479 unit 3 — overflowProximity (finalized rule, proximity half)', () => {
  it('near the window → true; below → false', () => {
    expect(overflowProximity(fakeSession([assistantUsage(131_100, 1)]), 16_384, false)).toBe(true);
    expect(overflowProximity(fakeSession([assistantUsage(130_000, 1)]), 16_384, false)).toBe(false);
    expect(overflowProximity(fakeSession([assistantUsage(999_999, 1)], 0), 16_384, false)).toBe(false);
  });

  it('staleness guard (review ruling ②, N5): a compaction IN THIS TURN freezes the reading', () => {
    // This turn compacted (pre-send or recovery): the rebuilt state still
    // carries the PRE-compaction usage — without the guard this would misroute
    // any overflow-shaped error into a recovery.
    const messages = [
      userMessage(1, 'long ago'),
      assistantUsage(200_000, 100),
      compactionSummary(200),
      userMessage(300, 'fresh turn'),
      assistantUsage(0, 400, 'error'),
    ];
    expect(overflowProximity(fakeSession(messages), 16_384, true)).toBe(false);
    expect(overflowProximity(fakeSession([assistantUsage(131_100, 1)]), 16_384, true)).toBe(false);
  });

  it('the marker is TURN-LOCAL (N5): a compaction from BEFORE this turn no longer gates the verdict', () => {
    // The same stale-usage shape — but this turn did NOT compact (a manual
    // /compact or a previous turn's pre-send produced the summary). The
    // stale-but-best-available usage is still the occupancy evidence: the
    // old message-timestamp guard that froze these judgments is gone.
    const messages = [
      userMessage(1, 'long ago'),
      assistantUsage(200_000, 100),
      compactionSummary(200),
      userMessage(300, 'fresh turn'),
      assistantUsage(0, 400, 'error'),
    ];
    expect(hasCompactionAfterLastUsage(messages)).toBe(true);
    expect(overflowProximity(fakeSession(messages), 16_384, false)).toBe(true);
  });
});

describe('POO-479 unit 3 — dropTrailingErrorAssistant', () => {
  it('drops a trailing error assistant from agent state, exactly one', () => {
    const messages: AgentMessage[] = [userMessage(1), assistantUsage(100, 2), assistantUsage(0, 3, 'error')];
    const state = { messages };
    const session = { agent: { state } };
    expect(dropTrailingErrorAssistant(session as typeof session & { agent: { state: { messages: AgentMessage[] } } })).toBe(true);
    expect(state.messages).toHaveLength(2); // dropTrailingErrorAssistant REASSIGNS state.messages
    expect((state.messages[1] as { stopReason?: string }).stopReason).toBe('stop');
  });

  it('leaves the state alone when the trailing message is not an error assistant', () => {
    for (const tail of [assistantUsage(100, 2), userMessage(2)]) {
      const messages: AgentMessage[] = [userMessage(1), tail];
      const state = { messages };
      const session = { agent: { state } };
      expect(dropTrailingErrorAssistant(session as typeof session & { agent: { state: { messages: AgentMessage[] } } })).toBe(false);
      expect(state.messages).toHaveLength(2);
    }
  });
});

describe('POO-479 unit 3 — createCompactionChain (serial, no reentrancy)', () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(r => { resolve = r; });
    return { promise, resolve };
  }

  it('runs queued operations strictly one after another, never reentrantly', async () => {
    const chain: SerializedCompactions = createCompactionChain();
    const events: string[] = [];
    const gate1 = deferred();
    const gate2 = deferred();
    const p1 = chain.run(async () => { events.push('op1:start'); await gate1.promise; events.push('op1:end'); return 'r1'; });
    const p2 = chain.run(async () => { events.push('op2:start'); await gate2.promise; events.push('op2:end'); return 'r2'; });
    await Promise.resolve();
    expect(events).toEqual(['op1:start']); // op2 did NOT start while op1 was in flight
    gate1.resolve();
    expect(await p1).toBe('r1');
    await Promise.resolve();
    expect(events).toEqual(['op1:start', 'op1:end', 'op2:start']); // serialized
    gate2.resolve();
    expect(await p2).toBe('r2');
    expect(events[events.length - 1]).toBe('op2:end');
  });

  it('a rejected operation propagates and leaves the chain usable for the next one', async () => {
    const chain: SerializedCompactions = createCompactionChain();
    await expect(chain.run(async () => { throw new Error('summary backend exploded'); })).rejects.toThrow('summary backend exploded');
    const started: string[] = [];
    const result = await chain.run(async () => { started.push('next'); return 'ok'; });
    expect(started).toEqual(['next']); // the rejection did not wedge the tail
    expect(result).toBe('ok');
  });
});

describe('POO-479 unit 3 — runCompactionWithDeadline (timeout)', () => {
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
      clearTimeout(handle) { timers.delete(handle as number); },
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

  it('passes a successful compaction through and leaves no timer behind', async () => {
    const clock = fakeClock();
    let aborts = 0;
    const result = await runCompactionWithDeadline({
      compact: async () => ({ message: 'summary ok' } as never),
      abortCompaction: () => { aborts += 1; },
    }, { deadlineMs: 30_000, clock });
    expect((result as { message?: string }).message).toBe('summary ok');
    expect(aborts).toBe(0);
    expect(clock.pending()).toBe(0);
  });

  it('a wedged compaction rejects at the deadline, cancels the SDK compaction and reports onDeadline', async () => {
    const clock = fakeClock();
    const events: string[] = [];
    let aborts = 0;
    const pending = runCompactionWithDeadline({
      compact: () => new Promise<never>(() => { /* wedged */ }),
      abortCompaction: () => { aborts += 1; events.push('abortCompaction'); },
    }, { deadlineMs: 300_000, clock, onDeadline: () => events.push('deadline') });
    clock.advance(300_000);
    await expect(pending).rejects.toThrow('300s deadline');
    expect(events).toEqual(['deadline', 'abortCompaction']);
    expect(aborts).toBe(1);
    expect(clock.pending()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// POO-568 A1 — appendCompactionEvent (polo.compaction-event jsonl entries)
// ---------------------------------------------------------------------------

describe('appendCompactionEvent', () => {
  const ENVELOPE_EVENT = {
    kind: 'envelope' as const,
    toolName: 'bash',
    path: '/tmp/session/long_responses/envelope.txt',
    bytes: 48_000,
    estTokens: 12_000,
  };

  function fakeSession() {
    const entries: Array<{ customType: string; data: unknown }> = [];
    return {
      entries,
      sessionManager: {
        appendCustomEntry(customType: string, data?: unknown) {
          entries.push({ customType, data });
          return `entry-${entries.length}`;
        },
      },
    };
  }

  it('writes a polo.compaction-event custom entry carrying the event data', () => {
    const session = fakeSession();
    appendCompactionEvent(session, ENVELOPE_EVENT);
    expect(session.entries).toEqual([
      { customType: 'polo.compaction-event', data: ENVELOPE_EVENT },
    ]);
  });

  it('no session (ephemeral / not yet created) is a silent no-op', () => {
    expect(() => appendCompactionEvent(null, ENVELOPE_EVENT)).not.toThrow();
    expect(() => appendCompactionEvent(undefined, ENVELOPE_EVENT)).not.toThrow();
  });

  it('a failing append (closed store) never breaks the tool path', () => {
    const throwingSession = {
      sessionManager: {
        appendCustomEntry() {
          throw new Error('session store closed');
        },
      },
    };
    expect(() => appendCompactionEvent(throwingSession, ENVELOPE_EVENT)).not.toThrow();
  });
});
