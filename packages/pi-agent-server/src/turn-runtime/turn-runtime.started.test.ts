import { describe, expect, it } from 'bun:test';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import type { TurnClock } from './turn-state-machine.ts';
import { createTurnRuntime } from './turn-runtime.ts';

/**
 * POO-479 unit 4 review (plan §7 ruling ⑦) — the worker's authoritative
 * 「已开始」signal: the FIRST model request issue of a turn emits
 * `polo_turn_status{phase:'started'}` exactly once; continuation requests and
 * later provider traffic never re-emit it. The main process permanently
 * disarms its no-motion watchdog on this event — after it, this turn's
 * silence belongs to the worker's own first-event watchdog.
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

/** A scripted session: prompt mutates `state.messages` per the test. */
function fakeSession(options: {
  state: { messages: AgentMessage[] };
  prompt?: () => Promise<void>;
}) {
  const session = {
    model: { contextWindow: 3000 },
    agent: {
      state: options.state,
      continue: async () => { },
      waitForIdle: async () => { },
    },
    prompt: options.prompt ?? (async () => { }),
    abort: async () => { },
    compact: async () => ({ message: 'summary' }),
    abortCompaction() { },
    clearQueue() { },
    subscribe: () => () => { },
    _agentEventQueue: Promise.resolve(),
  };
  return session as unknown as Parameters<typeof createTurnRuntime>[0]['session'];
}

function harness(session: ReturnType<typeof fakeSession>) {
  const events: Array<Record<string, unknown>> = [];
  const runtime = createTurnRuntime({
    session,
    turnId: 'test-turn',
    userMessage: 'hello',
    emitEvent: event => events.push(event),
    forwardEvent: event => events.push(event as unknown as Record<string, unknown>),
    emitError: () => { },
    reserveTokens: () => 16_384,
    compactionChain: { run: async operation => operation() },
    params: { firstEventTimeoutMs: 30_000, streamIdleTimeoutMs: 600_000, compactResendStartTimeoutMs: 10_000, drainDeadlineMs: 10_000, compactionDeadlineMs: 300_000 },
    clock: fakeClock(),
    debug: () => { },
  });
  return { runtime, events };
}

const assistant = (content: Array<Record<string, unknown>>, stopReason: string): AgentMessage =>
  ({ role: 'assistant', content, stopReason } as unknown as AgentMessage);

describe('POO-479 review ruling ⑦ — the started signal', () => {
  it('the first request issue emits polo_turn_status{phase:"started"} exactly once, before the terminal', async () => {
    const state = { messages: [] as AgentMessage[] };
    const session = fakeSession({
      state,
      prompt: async () => {
        state.messages.push({ role: 'user', content: 'hello' } as unknown as AgentMessage);
        state.messages.push(assistant([{ type: 'text', text: 'reply' }], 'stop'));
      },
    });
    const { runtime, events } = harness(session);
    const done = runtime.run();
    // The streamFn hook fires while the turn loop is waiting on the reply.
    runtime.onRequestIssued();
    await done;

    const started = events.filter(event => event.type === 'polo_turn_status' && event.phase === 'started');
    expect(started).toHaveLength(1);

    // Order: started comes BEFORE the terminal pair (polo_turn_end → agent_end).
    const startedIndex = events.findIndex(event => event.type === 'polo_turn_status' && event.phase === 'started');
    const endIndex = events.findIndex(event => event.type === 'polo_turn_end');
    expect(startedIndex).toBeGreaterThanOrEqual(0);
    expect(endIndex).toBeGreaterThan(startedIndex);
  });

  it('continuation requests (a second onRequestIssued in the same turn) never re-emit started', async () => {
    const state = { messages: [] as AgentMessage[] };
    const session = fakeSession({
      state,
      prompt: async () => {
        state.messages.push({ role: 'user', content: 'hello' } as unknown as AgentMessage);
        state.messages.push(assistant([{ type: 'text', text: 'reply' }], 'stop'));
      },
    });
    const { runtime, events } = harness(session);
    void runtime.run();
    // The first request issues, streams (provider events feed the watchdogs),
    // ends; the recovery/continuation request issues again — still one turn.
    runtime.onRequestIssued();
    runtime.onProviderEvent();
    runtime.onRequestEnd();
    runtime.onRequestIssued();
    runtime.onRequestEnd();
    await runtime.run();

    const started = events.filter(event => event.type === 'polo_turn_status' && event.phase === 'started');
    expect(started).toHaveLength(1);
  });

  it('a watchdog-halted turn still leaves the started signal as the first turn event', async () => {
    // The ruling ⑦ main-process contract depends on ORDER: started must reach
    // the main process ahead of the terminal even when the request dies
    // silently afterwards (the main watchdog stood down at `started`).
    const state = { messages: [] as AgentMessage[] };
    const session = fakeSession({
      state,
      prompt: () => new Promise<void>(() => { /* wedged request */ }),
    });
    const { runtime, events } = harness(session);
    void runtime.run();
    runtime.onRequestIssued();

    const startedIndex = events.findIndex(event => event.type === 'polo_turn_status' && event.phase === 'started');
    expect(startedIndex).toBe(0);
    expect(events.filter(event => event.type === 'polo_turn_status' && event.phase === 'started')).toHaveLength(1);
  });
});
