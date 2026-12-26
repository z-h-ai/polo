import { describe, expect, it } from 'bun:test'
import { TURN_RUNTIME } from './params.ts'
import { createTurnRuntime, type TurnRuntime } from './turn-runtime.ts'
import type { AgentMessage } from '@mariozechner/pi-agent-core'
import type { TurnClock } from './turn-state-machine.ts'
import { estimateContextTokensOfMessages } from './compaction.ts'

/**
 * POO-534 MS-02 — the long-turn wrap-up request must NOT be killed by the
 * flat 30s first-event watchdog. Real machine (POO-532 smoke-1/smoke-2): a
 * ~20-minute turn's wrap-up request on a near-full transcript with max
 * thinking could not emit its first event within 30s → no_response, while
 * the deliverables were already on disk ("没有得到回应" was an illusion).
 *
 * The fix (params layer, arming mechanics untouched): the deadline keeps the
 * flat calibrated 30s for the turn's FIRST request and grows ~1ms per live
 * context token (capped at `lateTurnFirstEventCapMs`, default 120s) for
 * subsequent requests. Fake-clock tests:
 *  - a late request on a 160k-token context survives past the flat 30s and
 *    completes;
 *  - with NO context evidence the extension is 0 → the flat 30s still kills
 *    (the discriminator: context-driven, not blanket).
 */

/** A manual clock whose timers actually fire on advance(). */
function manualClock(): TurnClock & { advance(ms: number): void; nowMs: number } {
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

interface Fixture {
  runtime: TurnRuntime
  events: Array<Record<string, unknown>>
  release: () => void
  clock: ReturnType<typeof manualClock>
}

/** A session parked inside prompt() until released; optional context usage seeded. */
function fixture(options: { contextTokens?: number } = {}): Fixture {
  const usageAssistant = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: 'earlier work' }],
    usage: {
      totalTokens: options.contextTokens ?? 0,
      input: Math.max(0, (options.contextTokens ?? 0) - 100),
      output: 100,
      cacheRead: 0,
      cacheWrite: 0,
    },
  } as unknown as AgentMessage;
  const state = { messages: options.contextTokens ? [usageAssistant] as unknown as AgentMessage[] : [] as AgentMessage[] };
  let subscriber: ((event: unknown) => void) | null = null;
  let releaseGate: () => void = () => { };
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  let runReleased = false;
  const finalRun = {
    role: 'assistant',
    content: [{ type: 'text', text: 'the wrap-up reply' }],
    stopReason: 'stop',
    id: 'wrap-1',
  };
  const emitFinalRun = (): void => {
    subscriber?.({ type: 'message_start', message: finalRun });
    subscriber?.({ type: 'message_end', message: finalRun });
    state.messages.push(finalRun as unknown as AgentMessage);
    subscriber?.({ type: 'turn_end', message: finalRun, toolResults: [] });
    subscriber?.({ type: 'agent_end', messages: [finalRun] });
  };
  const clock = manualClock();
  const session = {
    model: { contextWindow: 200_000 },
    agent: {
      state,
      continue: async () => { },
      waitForIdle: async () => { },
    },
    prompt: async () => {
      await gate;
      if (!runReleased) {
        runReleased = true;
        emitFinalRun();
      }
    },
    sendCustomMessage: async () => { },
    abort: async () => {
      // The real SDK's abort unwedges the in-flight prompt — the fake mirrors
      // that by releasing the gate (the loop then finalizes via the halt).
      releaseGate();
    },
    compact: async () => ({ message: 'summary' }),
    abortCompaction() { },
    clearQueue() { },
    subscribe: (listener: (event: unknown) => void) => {
      subscriber = listener;
      return () => { subscriber = null; };
    },
    sessionManager: { getLeafId: () => 'leaf-1' },
    _agentEventQueue: Promise.resolve(),
  };
  const events: Array<Record<string, unknown>> = [];
  const runtime = createTurnRuntime({
    session: session as unknown as Parameters<typeof createTurnRuntime>[0]['session'],
    turnId: 'late-turn',
    userMessage: 'hello',
    emitEvent: event => events.push(event),
    forwardEvent: event => events.push(event as unknown as Record<string, unknown>),
    emitError: () => { },
    reserveTokens: () => 16_384,
    compactionChain: { run: async operation => operation() },
    params: {
      firstEventTimeoutMs: 30_000,
      streamIdleTimeoutMs: 600_000,
      compactResendStartTimeoutMs: 10_000,
      drainDeadlineMs: 10_000,
      compactionDeadlineMs: 300_000,
      planVerifyTimeoutMs: 300_000,
      lateTurnFirstEventCapMs: 120_000,
    },
    clock,
    debug: () => { },
  });
  session.subscribe(event => {
    if (runtime.observe(event as never)) events.push(event as Record<string, unknown>);
  });
  return {
    runtime,
    events,
    release: () => { releaseGate(); },
    clock,
  };
}

const turnEndOf = (events: Array<Record<string, unknown>>) =>
  events.find(event => event.type === 'polo_turn_end') as { outcome: string } | undefined;

describe('POO-534 MS-02 — long-turn wrap-up survives the first-event watchdog (fake clock)', () => {
  it('a late request on a 160k-token context: first request flat-armed, wrap-up request context-scaled — the turn COMPLETES past the flat 30s', async () => {
    const fx = fixture({ contextTokens: 160_000 });

    const done = fx.runtime.run();
    // Request 1 (ordinal 1): flat 30s armed. 25s in — alive.
    fx.runtime.onRequestIssued();
    fx.clock.advance(25_000);
    expect(turnEndOf(fx.events)).toBeUndefined();
    fx.runtime.onRequestEnd();
    // Request 2 (the wrap-up, ordinal 2): 30s + min(160k, 120s) = 150s armed.
    fx.runtime.onRequestIssued();
    fx.clock.advance(60_000); // total 85s — PAST the flat 30s, INSIDE 150s
    expect(turnEndOf(fx.events)).toBeUndefined(); // survived
    // The wrap-up reply arrives; the turn completes normally.
    fx.release();
    await done;
    expect(turnEndOf(fx.events)).toMatchObject({ outcome: 'completed' });
    // No no_response anywhere.
    expect(fx.events.some(event => event.type === 'polo_turn_end' && event.outcome === 'no_response')).toBe(false);
  });

  it('the discriminator: NO context evidence → the extension is 0 → the flat 30s still kills a silent request', async () => {
    const fx = fixture({}); // no usage seeded → contextTokens 0
    const done = fx.runtime.run();
    fx.runtime.onRequestIssued(); // ordinal 1 → 30s
    fx.runtime.onRequestEnd();
    fx.runtime.onRequestIssued(); // ordinal 2 → 30s + 0 = 30s
    fx.clock.advance(31_000);
    await done;
    expect(turnEndOf(fx.events)).toMatchObject({ outcome: 'no_response' });
  });

  it('the FIRST request keeps the flat 30s even with a big context (the calibrated window unchanged)', async () => {
    const fx = fixture({ contextTokens: 160_000 });
    const done = fx.runtime.run();
    fx.runtime.onRequestIssued(); // ordinal 1 → flat 30s
    fx.clock.advance(31_000);
    await done;
    expect(turnEndOf(fx.events)).toMatchObject({ outcome: 'no_response' });
  });
})
