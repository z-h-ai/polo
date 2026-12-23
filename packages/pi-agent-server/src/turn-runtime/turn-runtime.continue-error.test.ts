import { describe, expect, it } from 'bun:test';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import type { TurnClock } from './turn-state-machine.ts';
import { createTurnRuntime } from './turn-runtime.ts';

/**
 * POO-479 unit 5 review (P3, 单元 4 复核遗留) — the overflow-recovery
 * continue() failure exit. The recovery path DISCARDS the held overflow
 * error message_end when it commits the resend (the original error must
 * never surface for a recovery that was already attempted), so when
 * `session.agent.continue()` itself throws there is usually nothing left in
 * the hold slot: `finalize('error')` alone would end the turn SILENTLY —
 * polo_turn_end(error) + agent_end reach the main process, but no error
 * event, so the user sees nothing and the baseline error presentation never
 * runs. The catch must surface the failure on the error channel (same as the
 * outer `turn loop failed` handler) BEFORE finalizing.
 */

/** Deterministic clock: callbacks fire only when the test advances time. */
function fakeClock(): TurnClock & { advance(ms: number): void } {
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

/** A scripted session: prompt produces an overflow-shaped error assistant;
 * `continue` throws per the test (the recovery resend request dies). */
function fakeSession(options: { continueError: Error }) {
  const state = { messages: [] as AgentMessage[] };
  const session = {
    model: { contextWindow: 3000 }, // window < reserveTokens → any occupancy reads "near"
    agent: {
      state,
      continue: async () => { throw options.continueError; },
      waitForIdle: async () => { },
    },
    prompt: async () => {
      state.messages.push({ role: 'user', content: 'hello' } as unknown as AgentMessage);
      state.messages.push({
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: 'input token count (999999) exceeds the maximum number of tokens allowed (3000)',
      } as unknown as AgentMessage);
    },
    abort: async () => { },
    compact: async () => ({ message: 'summary' }),
    abortCompaction() { },
    clearQueue() { },
    subscribe: () => () => { },
    _agentEventQueue: Promise.resolve(),
  };
  return session as unknown as Parameters<typeof createTurnRuntime>[0]['session'];
}

describe('POO-479 unit 5 review P3 — the recovery continue() failure is NOT silent', () => {
  it('continue() throwing surfaces an error event and outcome=error, in terminal order', async () => {
    const session = fakeSession({ continueError: new Error('continue exploded') });
    const events: Array<Record<string, unknown>> = [];
    const runtime = createTurnRuntime({
      session,
      turnId: 'test-turn',
      userMessage: 'hello',
      emitEvent: event => events.push(event),
      forwardEvent: event => events.push(event as unknown as Record<string, unknown>),
      emitError: (message, code) => events.push({ type: 'error', message, code }),
      reserveTokens: () => 16_384,
      compactionChain: { run: async operation => operation() },
      params: { firstEventTimeoutMs: 30_000, streamIdleTimeoutMs: 600_000, compactResendStartTimeoutMs: 10_000, drainDeadlineMs: 10_000, compactionDeadlineMs: 300_000 },
      clock: fakeClock(),
      debug: () => { },
    });

    await runtime.run();

    // The recovery ran (exactly one overflow resend budget) and the compaction
    // succeeded — the failure is the continue() itself.
    const end = events.find(event => event.type === 'polo_turn_end') as
      { outcome: string; reasons: string[]; auto: Record<string, number> } | undefined;
    expect(end).toBeDefined();
    expect(end!.outcome).toBe('error');
    expect(end!.reasons).toContain('context_overflow');
    expect(end!.auto.overflowResends).toBe(1);
    expect(end!.auto.compactions).toBe(1);

    // NOT silent: the error event reaches the main process…
    const error = events.find(event => event.type === 'error') as
      { message: string; code: string } | undefined;
    expect(error).toBeDefined();
    expect(error!.message).toBe('continue exploded');
    expect(error!.code).toBe('prompt_error');

    // …exactly once per channel, in the baseline terminal order
    // error → polo_turn_end → agent_end.
    expect(events.filter(event => event.type === 'error')).toHaveLength(1);
    expect(events.filter(event => event.type === 'polo_turn_end')).toHaveLength(1);
    expect(events.filter(event => event.type === 'agent_end')).toHaveLength(1);
    const errorIndex = events.findIndex(event => event.type === 'error');
    const endIndex = events.findIndex(event => event.type === 'polo_turn_end');
    const agentEndIndex = events.findIndex(event => event.type === 'agent_end');
    expect(errorIndex).toBeGreaterThanOrEqual(0);
    expect(endIndex).toBeGreaterThan(errorIndex);
    expect(agentEndIndex).toBeGreaterThan(endIndex);
  });
});
