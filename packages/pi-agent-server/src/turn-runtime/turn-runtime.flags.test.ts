import { afterEach, describe, expect, it, mock } from 'bun:test';
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import type { TurnClock, TurnOutcome } from './turn-state-machine.ts';

/**
 * POO-479 review B2/I1 — the rollback flags and the abort bounds, against the
 * REAL turn-runtime orchestration with a scripted fake session:
 *  - `overflowRecovery:false` → an overflow-shaped error goes straight to the
 *    existing error path (no compaction chain entry, no resend);
 *  - `watchdogs:false` → no first-event/stream-idle/post-compaction timer is
 *    ever armed (a late reply still completes);
 *  - `requestAbort` bounds the WHOLE abort path (timer starts before
 *    session.abort) and finalizes 'aborted' on timeout;
 *  - a watchdog halt starts a SECONDARY deadline that finalizes directly when
 *    the abort wedges.
 *
 * bun's mock.module swaps the shared flags module BEFORE turn-runtime.ts is
 * imported; every test mutates the SAME object the runtime reads.
 */

// Review N9: restore the flags in ONE afterEach instead of trailing restore
// lines — a failing assertion mid-test used to leak the mutated flag into the
// next test. The defaults must be a PRISTINE copy: after mock.module the
// imported TURN_RUNTIME_FLAGS IS the mutated `flags` object, so restoring
// "from itself" would be a no-op.
const FLAGS_DEFAULTS = { ...TURN_RUNTIME_FLAGS };
const flags = { ...TURN_RUNTIME_FLAGS };
mock.module('../../../shared/src/turn-runtime-flags.ts', () => ({ TURN_RUNTIME_FLAGS: flags }));

afterEach(() => { Object.assign(flags, FLAGS_DEFAULTS); });

const { createTurnRuntime } = await import('./turn-runtime.ts');

const OVERFLOW_MESSAGE = 'input token count (999999) exceeds the maximum number of tokens allowed (3000)';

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

interface HarnessEvents {
  events: Array<Record<string, unknown>>;
  errors: Array<{ message: string; code: string }>;
}

/** A scripted session: prompt/continue/compact mutate `state.messages` per the test. */
function fakeSession(options: {
  state: { messages: AgentMessage[] };
  contextWindow?: number;
  prompt?: () => Promise<void>;
  continue?: () => Promise<void>;
  abort?: () => Promise<void>;
  compact?: () => Promise<void>;
}) {
  const session = {
    model: { contextWindow: options.contextWindow ?? 3000 },
    agent: {
      state: options.state,
      continue: options.continue ?? (async () => { }),
      waitForIdle: async () => { },
    },
    prompt: options.prompt ?? (async () => { }),
    abort: options.abort ?? (async () => { }),
    compact: options.compact ?? (async () => ({ message: 'summary' })),
    abortCompaction() { },
    clearQueue() { },
    subscribe: () => () => { },
    _agentEventQueue: Promise.resolve(),
  };
  return session as unknown as Parameters<typeof createTurnRuntime>[0]['session'];
}

function harness(session: ReturnType<typeof fakeSession>, clock: TurnClock, extraDeps: Partial<Parameters<typeof createTurnRuntime>[0]> = {}) {
  const record: HarnessEvents = { events: [], errors: [] };
  const chainRuns: number[] = [];
  const runtime = createTurnRuntime({
    session,
    turnId: 'test-turn',
    userMessage: 'hello',
    emitEvent: event => record.events.push(event),
    forwardEvent: event => record.events.push(event as unknown as Record<string, unknown>),
    emitError: (message, code) => record.errors.push({ message, code }),
    reserveTokens: () => 16_384,
    compactionChain: { run: async operation => { chainRuns.push(1); return operation(); } },
    params: { firstEventTimeoutMs: 30_000, streamIdleTimeoutMs: 600_000, compactResendStartTimeoutMs: 10_000, drainDeadlineMs: 10_000, compactionDeadlineMs: 300_000 },
    clock,
    debug: message => { if (process.env.TURN_FLAGS_DEBUG) console.error(`[turn] ${message}`); },
    ...extraDeps,
  });
  return { runtime, record, chainRuns };
}

function assistant(content: Array<Record<string, unknown>>, stopReason: string, errorMessage?: string): AgentMessage {
  return { role: 'assistant', content, stopReason, errorMessage } as unknown as AgentMessage;
}

const textBlock = (text: string) => ({ type: 'text', text });

async function outcomeOf(events: Array<Record<string, unknown>>): Promise<TurnOutcome> {
  const end = events.find(event => event.type === 'polo_turn_end');
  return (end?.outcome as TurnOutcome) ?? 'missing';
}

describe('POO-479 review B2 — overflowRecovery flag', () => {
  it('false: an overflow-shaped error takes the plain error path — no compaction, no resend', async () => {
    flags.overflowRecovery = false;
    const state = { messages: [] as AgentMessage[] };
    const session = fakeSession({
      state,
      prompt: async () => {
        state.messages.push({ role: 'user', content: 'hello' } as unknown as AgentMessage);
        state.messages.push(assistant([], 'error', OVERFLOW_MESSAGE));
      },
    });
    const clock = fakeClock();
    const { runtime, record, chainRuns } = harness(session, clock);
    runtime.onRequestIssued();
    runtime.onRequestEnd();
    await runtime.run();
    expect(await outcomeOf(record.events)).toBe('error');
    expect(chainRuns).toEqual([]); // NO compaction ran
    const end = record.events.find(event => event.type === 'polo_turn_end') as { auto?: Record<string, number>; reasons?: string[] };
    expect(end.auto?.overflowResends).toBe(0);
    expect(end.reasons).toContain('context_overflow'); // classified, just not recovered
    expect(record.errors).toHaveLength(0);
  });

  it('true (same script): the recovery runs — compact → drop → continue → completed', async () => {
    const state = { messages: [] as AgentMessage[] };
    const session = fakeSession({
      state,
      prompt: async () => {
        state.messages.push({ role: 'user', content: 'hello' } as unknown as AgentMessage);
        state.messages.push(assistant([], 'error', OVERFLOW_MESSAGE));
      },
      compact: async () => {
        // compact() rebuilds agent state FROM THE SESSION ENTRIES — the error
        // message is still in history and comes back.
        state.messages.length = 0;
        state.messages.push({ role: 'compactionSummary', summary: 's' } as unknown as AgentMessage);
        state.messages.push({ role: 'user', content: 'hello' } as unknown as AgentMessage);
        state.messages.push(assistant([], 'error', OVERFLOW_MESSAGE));
      },
      continue: async () => {
        state.messages.push(assistant([textBlock('recovered reply')], 'stop'));
      },
    });
    const clock = fakeClock();
    const { runtime, record, chainRuns } = harness(session, clock);
    runtime.onRequestIssued();
    runtime.onRequestEnd();
    await runtime.run();
    // Tiny declared window → any occupancy is "near" → the recovery fires.
    expect(await outcomeOf(record.events)).toBe('completed');
    expect(chainRuns).toEqual([1]); // exactly one recovery compaction
    const end = record.events.find(event => event.type === 'polo_turn_end') as { auto?: Record<string, number>; reasons?: string[] };
    expect(end.auto?.overflowResends).toBe(1);
    expect(end.auto?.compactions).toBe(1);
    expect(end.reasons).toContain('context_overflow');
    // The error assistant is gone from the resent context (dropped post-compact).
    expect(state.messages.some(message => (message as { stopReason?: string }).stopReason === 'error')).toBe(false);
  });
});

describe('POO-479 review B2 — watchdogs flag', () => {
  it('false: no first-event timer is armed — a late reply still completes', async () => {
    flags.watchdogs = false;
    const state = { messages: [] as AgentMessage[] };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const session = fakeSession({
      state,
      prompt: async () => {
        await gate; // the request hangs well past firstEventTimeoutMs
        state.messages.push({ role: 'user', content: 'hello' } as unknown as AgentMessage);
        state.messages.push(assistant([textBlock('late reply')], 'stop'));
      },
    });
    const clock = fakeClock();
    const { runtime, record } = harness(session, clock);
    const done = runtime.run();
    runtime.onRequestIssued(); // the streamFn hook fired; watchdogs=false arms nothing
    clock.advance(10 * 60_000); // far past firstEventTimeoutMs AND streamIdleTimeoutMs
    expect(clock.pending()).toBe(0); // nothing was ever armed
    release();
    await done;
    expect(await outcomeOf(record.events)).toBe('completed'); // NOT no_response
  });

  it('true (contrast): the same silence halts as no_response, and the halt deadline finalizes even when abort wedges (review I1)', async () => {
    const state = { messages: [] as AgentMessage[] };
    const session = fakeSession({
      state,
      prompt: () => new Promise<void>(() => { /* wedged request */ }),
      abort: () => new Promise<void>(() => { /* wedged abort — the I1 subject */ }),
    });
    const clock = fakeClock();
    const { runtime, record } = harness(session, clock);
    void runtime.run();
    runtime.onRequestIssued();
    clock.advance(30_000); // first-event watchdog fires → halt(no_response)
    expect(record.events.find(event => event.type === 'polo_turn_end')).toBeUndefined();
    clock.advance(10_000); // the SECONDARY deadline finalizes directly
    const end = record.events.find(event => event.type === 'polo_turn_end') as { outcome?: TurnOutcome };
    expect(end.outcome).toBe('no_response');
    expect(record.events.some(event => event.type === 'agent_end')).toBe(true);
  });
});

describe('POO-479 review I1 — requestAbort is truly bounded', () => {
  it('the timer starts BEFORE session.abort: a wedged abort still finalizes aborted within the deadline', async () => {
    const state = { messages: [] as AgentMessage[] };
    const session = fakeSession({
      state,
      abort: () => new Promise<void>(() => { /* wedged session.abort() */ }),
    });
    const clock = fakeClock();
    const { runtime, record } = harness(session, clock);
    const aborted = runtime.requestAbort();
    clock.advance(10_000); // drainDeadlineMs of the injected params
    await aborted; // resolves WITHOUT session.abort settling
    const end = record.events.find(event => event.type === 'polo_turn_end') as { outcome?: TurnOutcome };
    expect(end.outcome).toBe('aborted');
    expect(record.events.some(event => event.type === 'agent_end')).toBe(true);
  });

  it('a settling abort still wins the race (loop finalizes through the abort agent_end)', async () => {
    const state = { messages: [] as AgentMessage[] };
    let releasePrompt!: () => void;
    const gate = new Promise<void>(resolve => { releasePrompt = resolve; });
    const session = fakeSession({
      state,
      prompt: () => gate,
      abort: async () => {
        state.messages.push({ role: 'user', content: 'hello' } as unknown as AgentMessage);
        state.messages.push(assistant([], 'aborted'));
        releasePrompt();
      },
    });
    const clock = fakeClock();
    const { runtime, record } = harness(session, clock);
    const done = runtime.run();
    await runtime.requestAbort();
    await done;
    expect(await outcomeOf(record.events)).toBe('aborted');
  });
});
