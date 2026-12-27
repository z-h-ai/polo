import { describe, expect, it } from 'bun:test';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import type { TurnClock, TurnOutcome } from './turn-state-machine.ts';
import {
  COMPACTION_LOOP_BREAKER_THRESHOLD,
  consecutiveRapidRefills,
  type DerivableSessionEntry,
} from './compaction.ts';
import { createTurnRuntime } from './turn-runtime.ts';

/**
 * POO-569 B4 — the compaction-loop breaker.
 *
 * Unit layer:
 *  - the ENTRY DERIVATION (consecutiveRapidRefills) on synthetic branch
 *    entries: the allow/block cadence (初次压缩后再允许两次，第三次快速回满后
 *    停止), the real-work break, and the manual-compaction reset (review
 *    P1-5: 连击清零, each manual buys a fresh bounded budget);
 *  - the RUNTIME verdicts: a tripped breaker at pre-send and at overflow
 *    recovery ends the turn `compaction_failed` with the
 *    compaction_loop_breaker reason WITHOUT running a compaction and without
 *    sending the message; below the threshold the compaction still runs.
 * (The end-to-end separator/retry-card presentation is covered by the
 * existing compaction wire tests — unchanged.)
 */

// ---------------------------------------------------------------------------
// The derivation
// ---------------------------------------------------------------------------

/** Entry builders mirroring the real branch-entry shapes (structural). */
const compactionEntry = (): DerivableSessionEntry => ({ type: 'compaction' });
const toolAssistant = (): DerivableSessionEntry => ({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall' }] } });
const plainAssistant = (): DerivableSessionEntry => ({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } });
const userEntry = (): DerivableSessionEntry => ({ type: 'message', message: { role: 'user', content: 'hi' } });
/** Review P1-5: the entry handleCompact appends after a completed manual /compact. */
const manualCompactionEvent = (): DerivableSessionEntry => ({ type: 'custom', customType: 'polo.compaction-event', data: { kind: 'manual' } });

describe('POO-569 B4 consecutiveRapidRefills derivation', () => {
  it('no compaction entries → 0 (never trips)', () => {
    expect(consecutiveRapidRefills([userEntry(), toolAssistant(), userEntry()])).toBe(0);
    expect(consecutiveRapidRefills([])).toBe(0);
  });

  it('the allow/block cadence: initial + two refills allowed, the third pending refill trips', () => {
    const firstRapidRefill = [userEntry(), compactionEntry(), userEntry(), plainAssistant()];
    expect(consecutiveRapidRefills(firstRapidRefill)).toBe(1);
    expect(consecutiveRapidRefills(firstRapidRefill)).toBeLessThan(COMPACTION_LOOP_BREAKER_THRESHOLD);

    const secondRapidRefill = [...firstRapidRefill, compactionEntry(), userEntry()];
    expect(consecutiveRapidRefills(secondRapidRefill)).toBe(2);
    expect(consecutiveRapidRefills(secondRapidRefill)).toBeLessThan(COMPACTION_LOOP_BREAKER_THRESHOLD);

    const thirdRapidRefill = [...secondRapidRefill, compactionEntry(), userEntry()];
    expect(consecutiveRapidRefills(thirdRapidRefill)).toBe(COMPACTION_LOOP_BREAKER_THRESHOLD);
  });

  it('real work (3+ tool-bearing assistants) between compactions breaks the streak', () => {
    const entries = [
      userEntry(), compactionEntry(),
      userEntry(), toolAssistant(), toolAssistant(), toolAssistant(),
      compactionEntry(), // compacted AFTER real work
      userEntry(), plainAssistant(), // the pending refill is rapid again
    ];
    // The walk stops at the real-work interval: only the pending refill counts.
    expect(consecutiveRapidRefills(entries)).toBe(1);
  });

  it('review P1-5: a manual compaction RESETS the streak (连击清零) and each manual buys a fresh bounded budget', () => {
    const loop = [userEntry(), compactionEntry(), userEntry(), compactionEntry()];
    expect(consecutiveRapidRefills(loop)).toBe(2); // the loop is hot
    // The user runs /compact manually (SDK entry + the kind:'manual' event
    // handleCompact appends) → the burned streak is forgiven.
    const afterManual = [...loop, compactionEntry(), manualCompactionEvent(), plainAssistant()];
    expect(consecutiveRapidRefills(afterManual)).toBe(0);
    // A rapid refill AFTER the manual compact counts from zero again — the
    // first auto after the reset is the free one, up to three autos.
    const manualThenOneRapid = [...afterManual, userEntry(), compactionEntry(), plainAssistant()];
    expect(consecutiveRapidRefills(manualThenOneRapid)).toBe(1);
    expect(consecutiveRapidRefills(manualThenOneRapid)).toBeLessThan(COMPACTION_LOOP_BREAKER_THRESHOLD);
    // Three rapid autos after the manual → the NEXT needed auto is refused.
    const manualThenThreeRapid = [
      ...afterManual,
      compactionEntry(), userEntry(),
      compactionEntry(), userEntry(),
      compactionEntry(), plainAssistant(),
    ];
    expect(consecutiveRapidRefills(manualThenThreeRapid)).toBe(COMPACTION_LOOP_BREAKER_THRESHOLD);
  });

  it('review P1-5: a manual compact followed by real work stays at zero (real work breaks the streak too)', () => {
    const loop = [userEntry(), compactionEntry(), userEntry(), compactionEntry(), userEntry(), compactionEntry()];
    expect(consecutiveRapidRefills(loop)).toBe(3); // the loop is hot
    // The user runs /compact manually, then the model does real work.
    const afterManualAndWork = [...loop, compactionEntry(), manualCompactionEvent(), userEntry(), toolAssistant(), toolAssistant(), toolAssistant()];
    expect(consecutiveRapidRefills(afterManualAndWork)).toBe(0);
  });

  it('review P1-5: compactions BEFORE the last manual event are forgiven entirely (only post-reset entries count)', () => {
    const burned = [userEntry(), compactionEntry(), userEntry(), compactionEntry(), userEntry(), compactionEntry()];
    // A manual compact with NO compaction after it → the derivation sees no
    // post-reset compaction at all → 0.
    expect(consecutiveRapidRefills([...burned, manualCompactionEvent(), plainAssistant()])).toBe(0);
  });

  it('text-only activity counts as rapid (only tool-bearing assistants count toward the 3)', () => {
    const entries = [
      userEntry(), compactionEntry(),
      plainAssistant(), plainAssistant(), plainAssistant(), plainAssistant(), // 0 tool-bearing
      compactionEntry(),
      userEntry(),
    ];
    expect(consecutiveRapidRefills(entries)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// The runtime verdicts
// ---------------------------------------------------------------------------

const OVERFLOW_MESSAGE = 'input token count (999999) exceeds the maximum number of tokens allowed (3000)';

function fakeClock(): TurnClock {
  let nextId = 1;
  const timers = new Map<number, () => void>();
  return {
    setTimeout(callback) { timers.set(nextId++, callback); return nextId - 1; },
    clearTimeout(handle) { timers.delete(handle as number); },
    now: () => 0,
  };
}

function fakeSession(options: {
  state: { messages: AgentMessage[] };
  contextWindow?: number;
  prompt?: () => Promise<void>;
  continue?: () => Promise<void>;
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
    abort: async () => { },
    compact: options.compact ?? (async () => ({ message: 'summary' })),
    abortCompaction() { },
    clearQueue() { },
    subscribe: () => () => { },
    _agentEventQueue: Promise.resolve(),
  };
  return session as unknown as Parameters<typeof createTurnRuntime>[0]['session'];
}

function harness(session: ReturnType<typeof fakeSession>, rapidRefills: number, extraDeps: Partial<Parameters<typeof createTurnRuntime>[0]> = {}) {
  const events: Array<Record<string, unknown>> = [];
  const errors: Array<{ message: string; code: string }> = [];
  let chainRuns = 0;
  let promptCalls = 0;
  const runtime = createTurnRuntime({
    session,
    turnId: 'test-turn',
    userMessage: 'hello',
    emitEvent: event => events.push(event),
    forwardEvent: event => events.push(event as unknown as Record<string, unknown>),
    emitError: (message, code) => errors.push({ message, code }),
    reserveTokens: () => 16_384,
    consecutiveRapidRefills: () => rapidRefills,
    compactionChain: { run: async operation => { chainRuns += 1; return operation(); } },
    params: { firstEventTimeoutMs: 30_000, streamIdleTimeoutMs: 600_000, compactResendStartTimeoutMs: 10_000, drainDeadlineMs: 10_000, compactionDeadlineMs: 300_000 },
    clock: fakeClock(),
    debug: () => { },
    ...extraDeps,
  });
  return {
    runtime,
    events,
    errors,
    chainRuns: () => chainRuns,
    promptCalls: () => promptCalls,
    promptProbe: () => { promptCalls += 1; },
    turnEnd: () => events.find(event => event.type === 'polo_turn_end') as { outcome?: TurnOutcome; reasons?: string[] } | undefined,
  };
}

/** A valid assistant usage → non-zero occupancy → "near" on the tiny window. */
const usageAssistant = (): AgentMessage => ({
  role: 'assistant', content: [{ type: 'text', text: 'busy' }], stopReason: 'stop',
  usage: { totalTokens: 2500, input: 2500, output: 0, cacheRead: 0, cacheWrite: 0 },
} as unknown as AgentMessage);

describe('POO-569 B4 the breaker at pre-send', () => {
  it('a tripped breaker ends the turn compaction_failed WITH the reason, no compaction, message never sent', async () => {
    const state = { messages: [usageAssistant()] };
    const session = fakeSession({ state, prompt: async () => { throw new Error('prompt must never run under the breaker'); } });
    const h = harness(session, 3);
    await h.runtime.run();
    expect(h.turnEnd()?.outcome).toBe('compaction_failed');
    expect(h.turnEnd()?.reasons).toContain('compaction_loop_breaker');
    expect(h.chainRuns()).toBe(0); // the compaction was refused, not skipped
    expect(h.promptCalls()).toBe(0); // 最易做错 #6: not a skip-and-send
    expect(h.errors).toHaveLength(0);
  });

  it('below the threshold the pre-send compaction still runs (the breaker is not a blanket ban)', async () => {
    const state = { messages: [usageAssistant()] };
    const session = fakeSession({
      state,
      prompt: async () => { state.messages.push({ role: 'user', content: 'hello' } as unknown as AgentMessage); },
      compact: async () => { state.messages.length = 0; state.messages.push({ role: 'compactionSummary', summary: 's' } as unknown as AgentMessage); },
    });
    const h = harness(session, 2);
    await h.runtime.run();
    expect(h.chainRuns()).toBe(1); // the pre-send compaction ran
    expect(h.turnEnd()?.reasons ?? []).not.toContain('compaction_loop_breaker');
  });
});

describe('POO-569 B4 the breaker at overflow recovery', () => {
  it('a tripped breaker refuses the recovery compaction: compaction_failed + reason, budget not spent, held error released', async () => {
    const state = { messages: [] as AgentMessage[] };
    const session = fakeSession({
      state,
      prompt: async () => {
        state.messages.push({ role: 'user', content: 'hello' } as unknown as AgentMessage);
        state.messages.push({ role: 'assistant', content: [], stopReason: 'error', errorMessage: OVERFLOW_MESSAGE } as unknown as AgentMessage);
      },
      compact: async () => { throw new Error('recovery compaction must never run under the breaker'); },
    });
    const h = harness(session, 3);
    // The SDK event flow, driven by hand (the fake session has no event
    // stream): the overflow error message_end passes the observe gate and is
    // HELD for the recovery verdict.
    h.runtime.observe({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: OVERFLOW_MESSAGE } });
    await h.runtime.run();
    expect(h.turnEnd()?.outcome).toBe('compaction_failed');
    expect(h.turnEnd()?.reasons).toContain('compaction_loop_breaker');
    expect(h.chainRuns()).toBe(0);
    const end = h.turnEnd() as { auto?: Record<string, number> };
    expect(end.auto?.overflowResends).toBe(0); // budget NOT spent — nothing was attempted
    // The held overflow error was RELEASED before the terminal (the red card
    // lands on the baseline error path — 失败重试卡照常).
    const errorIndex = h.events.findIndex(event => event.type === 'message_end'
      && (event as { message?: { stopReason?: string } }).message?.stopReason === 'error');
    const endIndex = h.events.findIndex(event => event.type === 'polo_turn_end');
    expect(errorIndex).toBeGreaterThanOrEqual(0);
    expect(errorIndex).toBeLessThan(endIndex);
  });
});
