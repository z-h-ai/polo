import { afterEach, describe, expect, it, mock } from 'bun:test';
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import { realTurnClock, type TurnClock } from './turn-state-machine.ts';
import { CONTINUE_REMINDER_TEXT, TURN_REMINDER_CUSTOM_TYPE } from './reminders.ts';
import { createToolTruncationGate, type ToolTruncationGate } from './tool-truncation.ts';

/**
 * POO-480 unit 6 — the continuation path and the forwarding MERGE layer,
 * against the REAL turn-runtime orchestration with a scripted session whose
 * prompt()/sendCustomMessage() runs emit the SDK event sequence (agent_start
 * → turn_start → message_end(assistant) → turn_end → agent_end) through a
 * captured subscriber — the merge layer decides on EVENTS, so the fake must
 * produce them.
 *
 * Wire-level counterparts (real subprocess + loopback upstream, session-file
 * assertions) live in __tests__/turn-runtime.wire.test.ts W16-W19.
 */

// bun's mock.module swaps the shared flags module BEFORE turn-runtime.ts is
// imported; every test mutates the SAME object the runtime reads (same
// pattern as turn-runtime.flags.test.ts).
const flags = { ...TURN_RUNTIME_FLAGS };
mock.module('../../../shared/src/turn-runtime-flags.ts', () => ({ TURN_RUNTIME_FLAGS: flags }));

afterEach(() => { flags.autoContinue = true; });

const { createTurnRuntime, mergeUsage } = await import('./turn-runtime.ts');

function fakeClock(): TurnClock {
  return {
    setTimeout: () => 1,
    clearTimeout: () => { },
    now: () => 0,
  };
}

type FakeMessage = Record<string, unknown>;

interface ScriptedRun {
  /** Assistant messages of ONE agent run, emitted + appended in order. */
  assistant: FakeMessage[];
  /** A custom message_end emitted before the run's assistant (the reminder). */
  reminder?: FakeMessage;
}

function scriptedSession(runs: ScriptedRun[], options: {
  holdContinuation?: boolean;
  abortDelayMs?: number;
  /** The SDK abort never settles at all (no aborted segment, no gate release) — the「永不收尾」shape. */
  abortNeverSettles?: boolean;
  /** sendCustomMessage itself throws (the reminder send fails). */
  sendCustomMessageError?: Error;
} = {}) {
  const state = { messages: [] as AgentMessage[] };
  let subscriber: ((event: unknown) => void) | null = null;
  let runIndex = 0;
  const reminders: Array<{ message: FakeMessage; options: FakeMessage }> = [];
  let releaseContinuation: (() => void) | null = null;
  const continuationGate = new Promise<void>(resolve => { releaseContinuation = resolve; });

  const emitRun = (run: ScriptedRun): void => {
    subscriber?.({ type: 'agent_start' });
    subscriber?.({ type: 'turn_start' });
    if (run.reminder) {
      subscriber?.({ type: 'message_start', message: run.reminder });
      subscriber?.({ type: 'message_end', message: run.reminder });
    }
    for (const message of run.assistant) {
      subscriber?.({ type: 'message_start', message });
      subscriber?.({ type: 'message_end', message });
      state.messages.push(message as unknown as AgentMessage);
    }
    subscriber?.({ type: 'turn_end', message: run.assistant.at(-1), toolResults: [] });
    subscriber?.({ type: 'agent_end', messages: run.assistant });
  };

  const session = {
    model: { contextWindow: 200_000 },
    agent: {
      state,
      continue: async () => { },
      waitForIdle: async () => { },
    },
    prompt: async () => {
      if (runIndex < runs.length) emitRun(runs[runIndex++]!);
    },
    sendCustomMessage: async (message: FakeMessage, sendOptions: FakeMessage) => {
      reminders.push({ message, options: sendOptions });
      if (options.sendCustomMessageError) throw options.sendCustomMessageError;
      if (options.holdContinuation) await continuationGate;
      if (runIndex < runs.length) emitRun(runs[runIndex++]!);
    },
    abort: async () => {
      // The SDK abort path: the in-flight run ends aborted; a held
      // continuation is released so the turn can settle. abortDelayMs models
      // a SLOW SDK abort (the run settles long after session.abort() was
      // called) for the P3-3 flush-grace test — real timers. abortNeverSettles
      // models a fully WEDGED SDK: no aborted segment ever arrives, no gate
      // release — the runtime must still finalize through its own bail.
      if (options.abortNeverSettles) return;
      const settle = (): void => {
        if (runIndex < runs.length) {
          const run = runs[runIndex++]!;
          emitRun({
            ...run,
            assistant: run.assistant.map(message => ({ ...message, stopReason: 'aborted' })),
          });
        }
        releaseContinuation?.();
      };
      if (options.abortDelayMs !== undefined) setTimeout(settle, options.abortDelayMs);
      else settle();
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
  return { session: session as unknown as Parameters<typeof createTurnRuntime>[0]['session'], reminders, state };
}

function harness(session: ReturnType<typeof scriptedSession>['session']) {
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
  // session-server wires the SDK subscriber through the runtime's gate
  // (handleAdmittedPrompt): observe first, forward when it returns true.
  session.subscribe(event => {
    if (runtime.observe(event as never)) events.push(event as Record<string, unknown>);
  });
  return { runtime, events };
}

const textBlock = (text: string) => ({ type: 'text', text });

const assistantMessage = (overrides: {
  text?: string;
  stopReason?: string;
  id?: string;
  usage?: Record<string, unknown>;
  errorMessage?: string;
}): FakeMessage => {
  const content: FakeMessage[] = [];
  if (overrides.text) content.push(textBlock(overrides.text));
  return {
    role: 'assistant',
    content,
    stopReason: overrides.stopReason ?? 'stop',
    id: overrides.id ?? `msg-${Math.random().toString(36).slice(2, 8)}`,
    usage: overrides.usage,
    errorMessage: overrides.errorMessage,
  };
};

const turnEndOf = (events: Array<Record<string, unknown>>) =>
  events.find(event => event.type === 'polo_turn_end') as
    { outcome: string; reasons: string[]; auto: Record<string, number> } | undefined;

const assistantEndsOf = (events: Array<Record<string, unknown>>) =>
  events.filter(event => event.type === 'message_end' && (event.message as FakeMessage | undefined)?.role === 'assistant');

describe('POO-480 unit 6 — mergeUsage (plan §3 / §7 ruling ④)', () => {
  it('input/cacheRead/cacheWrite/totalTokens from the LAST segment; output and cost summed', () => {
    const merged = mergeUsage([
      { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, totalTokens: 165, cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0.002, total: 0.033 } },
      { input: 200, output: 70, cacheRead: 20, cacheWrite: 8, totalTokens: 298, cost: { input: 0.02, output: 0.03, cacheRead: 0.002, cacheWrite: 0.003, total: 0.055 } },
    ]);
    expect(merged).toEqual({
      input: 200,
      cacheRead: 20,
      cacheWrite: 8,
      totalTokens: 298,
      output: 120,
      cost: { input: 0.03, output: 0.05, cacheRead: 0.003, cacheWrite: 0.005, total: 0.088 },
    });
  });

  it('P3-2: input reads the LAST NON-ZERO segment (a trailing output-only segment has an empty context)', () => {
    // POO-480 unit 8 review P3-5, corrected in the review closing: the
    // non-empty criterion is input/cacheRead/cacheWrite — NOT totalTokens,
    // which pi-ai computes as input + output + cacheRead + cacheWrite
    // (openai-completions.js:813). The aborted segment here billed only its
    // output: input 0 / output 3 / totalTokens 3 — an empty CONTEXT that must
    // be skipped backwards, not taken as the context carrier (under the old
    // totalTokens-inclusive criterion this fixture zeroed the merged input).
    const merged = mergeUsage([
      { input: 150, output: 50, cacheRead: 10, cacheWrite: 0, totalTokens: 210, cost: { total: 0.01 } },
      { input: 0, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { total: 0 } },
    ]);
    expect(merged!.input).toBe(150);
    // Output stays summed across segments (each request billed its own).
    expect(merged!.output).toBe(53);
  });

  it('POO-480 review closing (probe N13): every context field reads the LAST NON-ZERO segment — an aborted continuation segment must not zero the reading', () => {
    // The probe N13 shape: the first segment billed the real context
    // (cacheRead 4800), the continuation segment died on an abort before its
    // request was billed (all-zero CONTEXT; totalTokens 2 = its own output)
    // — the merged reply must still reflect the context that was actually
    // live.
    const merged = mergeUsage([
      { input: 2000, output: 900, cacheRead: 4800, cacheWrite: 256, totalTokens: 7956, cost: { total: 0.02 } },
      { input: 0, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
    ]);
    expect(merged).toMatchObject({
      input: 2000,
      cacheRead: 4800,
      cacheWrite: 256,
      totalTokens: 7956,
      output: 902,
    });
  });

  it('POO-480 unit 8 review P3-5: a FULLY-CACHED segment (input 0, cacheRead billed) is NOT skipped — any context field other than totalTokens counts', () => {
    // pi-ai's accounting: input = prompt − cacheRead − cacheWrite. A segment
    // served entirely from cache reports input 0 with cacheRead carrying the
    // real context — an input-only non-zero test would treat it as an empty
    // segment, skip backwards past it, and misreport the merged context.
    // totalTokens does NOT count (review closing): it includes the segment's
    // own output, so it can be non-zero on an empty-context segment.
    const merged = mergeUsage([
      { input: 120, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 160, cost: { total: 0.01 } },
      { input: 0, output: 30, cacheRead: 5000, cacheWrite: 0, totalTokens: 5030, cost: { total: 0.02 } },
    ]);
    expect(merged).toMatchObject({
      input: 0,
      cacheRead: 5000,
      cacheWrite: 0,
      totalTokens: 5030,
      output: 70,
    });
    // cacheWrite alone also counts.
    const byWrite = mergeUsage([
      { input: 90, output: 10, totalTokens: 100 },
      { input: 0, output: 5, cacheWrite: 700, totalTokens: 700 },
    ]);
    expect(byWrite).toMatchObject({ cacheWrite: 700, totalTokens: 700, input: 0 });
  });

  it('P3-2: the cost structure is ALWAYS present (zero-valued when no segment carries cost)', () => {
    expect(mergeUsage([])).toBeUndefined();
    expect(mergeUsage([{ input: 10, output: 3 }])).toEqual({
      input: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 0, output: 3,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    expect(mergeUsage([{}])).toEqual({
      input: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, output: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
  });
});

describe('POO-480 unit 6 — the text continuation path (fake session, real runtime)', () => {
  it('length → reminder → stop: ONE merged message_end (text concatenated, usage merged), one continuing status, counters', async () => {
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'part one', stopReason: 'length', id: 'seg-1', usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 2, totalTokens: 162, cost: { total: 0.01 } } })] },
      { reminder: { role: 'custom', customType: TURN_REMINDER_CUSTOM_TYPE, content: CONTINUE_REMINDER_TEXT, display: false }, assistant: [assistantMessage({ text: 'part two', stopReason: 'stop', id: 'seg-2', usage: { input: 150, output: 30, cacheRead: 12, cacheWrite: 3, totalTokens: 195, cost: { total: 0.02 } } })] },
    ]);
    const { runtime, events } = harness(session);
    await runtime.run();

    // Exactly ONE assistant message_end forwarded — the merged one.
    const messageEnds = assistantEndsOf(events);    expect(messageEnds).toHaveLength(1);
    const merged = messageEnds[0]! as { message: FakeMessage; sdkMessageId?: string };
    expect(merged.message.content).toEqual([{ type: 'text', text: 'part onepart two' }]);
    expect(merged.message.stopReason).toBe('stop');
    expect(merged.sdkMessageId).toBe('seg-2');
    expect(merged.message.usage).toEqual({
      input: 150, cacheRead: 12, cacheWrite: 3, totalTokens: 195, output: 80,
      // P3-2: cost is ALWAYS present — the segments' `total`s sum; the
      // sub-fields neither segment reports come out zero.
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.03 },
    });
    // Its anchor follows immediately, then the LAST held turn_end.
    const anchor = events[events.indexOf(messageEnds[0]!) + 1] as { type: string; sdkMessageId: string; sdkTurnAnchor: string };
    expect(anchor.type).toBe('pi_turn_anchor');
    expect(anchor.sdkMessageId).toBe('seg-2');
    expect(events[events.indexOf(anchor) + 1]!.type).toBe('turn_end');

    // Terminal order: merged reply → turn_end → polo_turn_end → agent_end.
    const order = events.map(event => String(event.type));
    expect(order.indexOf('message_end')).toBeLessThan(order.indexOf('polo_turn_end'));
    expect(order.indexOf('polo_turn_end')).toBeLessThan(order.indexOf('agent_end'));

    // `continuing` exactly once, with the plan §3 shape.
    const continuing = events.filter(event => event.type === 'polo_turn_status' && event.phase === 'continuing');
    expect(continuing).toHaveLength(1);
    expect(continuing[0]).toMatchObject({ reason: 'output_limit_text', attempt: 1 });

    // The reminder went out through sendCustomMessage, hidden from the user.
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.message).toMatchObject({
      customType: TURN_REMINDER_CUSTOM_TYPE,
      content: CONTINUE_REMINDER_TEXT,
      display: false,
      details: { kind: 'continue' },
    });
    expect(reminders[0]!.options).toEqual({ triggerTurn: true });

    // Counters: one continuation, two segments; reason recorded.
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(turnEndOf(events)!.auto).toMatchObject({ continuations: 1, segments: 2 });
    expect(turnEndOf(events)!.reasons).toContain('output_limit_text');

    // The continuation run's lifecycle events never reached the main process;
    // the original run's did (one agent_start / turn_start). No custom or
    // user message events at all.
    expect(events.filter(event => event.type === 'agent_start')).toHaveLength(1);
    expect(events.filter(event => event.type === 'turn_start')).toHaveLength(1);
    const messageEvents = events.filter(event => event.type === 'message_start' || event.type === 'message_end');
    expect(messageEvents.filter(event => (event.message as FakeMessage | undefined)?.role === 'custom')).toHaveLength(0);
    expect(messageEvents.filter(event => (event.message as FakeMessage | undefined)?.role === 'user')).toHaveLength(0);
  });

  it('three continuations still length → terminal incomplete, 4 segments merged', async () => {
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 's1', stopReason: 'length', id: 'seg-1' })] },
      { reminder: { role: 'custom' }, assistant: [assistantMessage({ text: 's2', stopReason: 'length', id: 'seg-2' })] },
      { reminder: { role: 'custom' }, assistant: [assistantMessage({ text: 's3', stopReason: 'length', id: 'seg-3' })] },
      { reminder: { role: 'custom' }, assistant: [assistantMessage({ text: 's4', stopReason: 'length', id: 'seg-4' })] },
    ]);
    const { runtime, events } = harness(session);
    await runtime.run();

    expect(reminders).toHaveLength(3);
    const continuing = events.filter(event => event.type === 'polo_turn_status' && event.phase === 'continuing');
    expect(continuing).toHaveLength(1); // first continuation only (plan §3)
    expect(turnEndOf(events)).toMatchObject({ outcome: 'incomplete' });
    expect(turnEndOf(events)!.auto).toMatchObject({ continuations: 3, segments: 4 });
    expect(turnEndOf(events)!.reasons).toContain('output_limit_text');
    const messageEnds = assistantEndsOf(events);    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 's1s2s3s4' }]);
    expect((messageEnds[0]!.message as FakeMessage).stopReason).toBe('length');
  });

  it('abort mid-continuation flushes the merged text (outcome=aborted) and swallows the rest', async () => {
    const { session } = scriptedSession([
      { assistant: [assistantMessage({ text: 'kept', stopReason: 'length', id: 'seg-1' })] },
      { assistant: [assistantMessage({ text: 'partial', stopReason: 'length', id: 'seg-2' })] },
    ], { holdContinuation: true });
    const { runtime, events } = harness(session);
    const done = runtime.run();
    // Let the loop reach the parked continuation (the reminder sent, the
    // merge layer active) before the user aborts.
    await new Promise(resolve => setTimeout(resolve, 20));
    // The user aborts while the continuation request is in flight: the fake
    // abort() replays the run with stopReason aborted and releases the gate.
    await runtime.requestAbort();
    await done;

    expect(turnEndOf(events)).toMatchObject({ outcome: 'aborted' });
    expect(turnEndOf(events)!.auto).toMatchObject({ continuations: 1, segments: 2 });
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'keptpartial' }]);
    // Nothing after the terminal.
    const terminalIndex = events.findIndex(event => event.type === 'polo_turn_end');
    expect(events.slice(terminalIndex + 1).map(event => event.type)).toEqual(['agent_end']);
  });

  it('P1-1: a tool call inside the continuation run flushes the accumulated text as an intermediate message_end (nothing dangling, nothing duplicated)', async () => {
    const { session } = scriptedSession([
      { assistant: [assistantMessage({ text: 'seg0 ', stopReason: 'length', id: 'seg-1', usage: { input: 100, output: 40, totalTokens: 140, cost: { total: 0.01 } } })] },
      {
        reminder: { role: 'custom' },
        // The continuation run: commentary text + a tool call (the tool batch
        // executes live), then the same run delivers the final text.
        assistant: [
          { role: 'assistant', content: [{ type: 'text', text: 't1 ' }, { type: 'toolCall', id: 'call-a', name: 'read', arguments: { path: 'a.txt' } }], stopReason: 'length', id: 'seg-2', usage: { input: 150, output: 30, totalTokens: 180, cost: { total: 0.02 } } },
          assistantMessage({ text: 't2', stopReason: 'stop', id: 'seg-3', usage: { input: 180, output: 10, totalTokens: 190, cost: { total: 0.03 } } }),
        ],
      },
    ]);
    const { runtime, events } = harness(session);
    await runtime.run();

    // TWO assistant message_ends reach the main process: the tool-boundary
    // flush (intermediate) and the final release. The flush carries the
    // accumulated text under stopReason 'toolUse' — the same shape a live
    // text+toolCall assistant produces, so the adapter closes the streamed
    // sub-turn before the tool events.
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(2);
    const flush = messageEnds[0]! as { message: FakeMessage };
    expect(flush.message.stopReason).toBe('toolUse');
    expect(flush.message.content).toEqual([{ type: 'text', text: 'seg0 t1 ' }]);
    const final = messageEnds[1]! as { message: FakeMessage };
    expect(final.message.stopReason).toBe('stop');
    expect(final.message.content).toEqual([{ type: 'text', text: 't2' }]);
    // The final usage covers EVERY segment (flushed + buffered) — P3-2 in
    // effect: cost always present, input from the last non-zero segment.
    expect(final.message.usage).toEqual({
      input: 180, cacheRead: 0, cacheWrite: 0, totalTokens: 190, output: 80,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.06 },
    });
    // Order: flush → final → terminal; counters keep all three segments.
    expect(events.indexOf(messageEnds[0]!)).toBeLessThan(events.indexOf(messageEnds[1]!));
    expect(events.indexOf(messageEnds[1]!)).toBeLessThan(events.findIndex(event => event.type === 'polo_turn_end'));
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(turnEndOf(events)!.auto).toMatchObject({ continuations: 1, segments: 3 });
  });

  it('P1-2: a plain (non-overflow) error on the continuation segment keeps the written body, then the red card', async () => {
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'kept body ', stopReason: 'length', id: 'seg-1', usage: { input: 120, output: 40, totalTokens: 160 } })] },
      { assistant: [assistantMessage({ stopReason: 'error', id: 'seg-2', errorMessage: 'HTTP 500: upstream exploded' })] },
    ]);
    const { runtime, events } = harness(session);
    await runtime.run();

    expect(reminders).toHaveLength(1);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'error' });
    // The error message_end NEVER carries the buffered text (a merged error
    // would make the adapter swallow it) — the body goes out as its own
    // message_end first, the error verbatim after it, both before the
    // terminal.
    const errorEnd = events.find(event => event.type === 'message_end' && (event.message as FakeMessage | undefined)?.stopReason === 'error') as { message: FakeMessage } | undefined;
    expect(errorEnd).toBeDefined();
    expect(JSON.stringify(errorEnd!.message.content)).not.toContain('kept body');
    const textEnds = assistantEndsOf(events).filter(event => (event.message as FakeMessage).stopReason !== 'error');
    expect(textEnds).toHaveLength(1);
    expect((textEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'kept body ' }]);
    expect(events.indexOf(textEnds[0]!)).toBeLessThan(events.indexOf(errorEnd!));
    expect(events.indexOf(errorEnd!)).toBeLessThan(events.findIndex(event => event.type === 'polo_turn_end'));
  });

  it('P2-2: thinking-only retry holds every run boundary — exactly ONE turn_end goes out, at finalize', async () => {
    const { session } = scriptedSession([
      { assistant: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'long reasoning' }], stopReason: 'length', id: 'seg-1' }] },
      { reminder: { role: 'custom' }, assistant: [assistantMessage({ text: 'the answer', stopReason: 'stop', id: 'seg-2' })] },
    ]);
    const { runtime, events } = harness(session);
    await runtime.run();

    // The recovery runs' turn boundaries never reach the main process; the
    // single turn_end is released at finalize (before polo_turn_end), so the
    // adapter's sub-turn state survives into the recovery reply (the
    // adapter-level continuity assertion lives in
    // __tests__/turn-runtime.adapter-merge.test.ts).
    const turnEnds = events.filter(event => event.type === 'turn_end');
    expect(turnEnds).toHaveLength(1);
    const turnEndIndex = events.findIndex(event => event.type === 'turn_end');
    expect(turnEndIndex).toBeLessThan(events.findIndex(event => event.type === 'polo_turn_end'));
    const turnStarts = events.filter(event => event.type === 'turn_start');
    expect(turnStarts).toHaveLength(1); // the recovery run's turn_start stays suppressed
  });

  it('P3-3: a slow SDK abort still flushes the in-flight segment — the abort bail grants the bounded flush grace (real clock)', async () => {
    // The SDK abort settles 150ms after session.abort() — AFTER the abort
    // race's own window (drainDeadlineMs 100ms) has fired the bail, but
    // INSIDE the bounded flush grace. The grace must keep capturing until
    // the aborted segment lands, so the released text is never shorter than
    // what the renderer already streamed.
    const { session } = scriptedSession([
      { assistant: [assistantMessage({ text: 'kept', stopReason: 'length', id: 'seg-1' })] },
      { assistant: [assistantMessage({ text: 'partial tail', stopReason: 'length', id: 'seg-2' })] },
    ], { holdContinuation: true, abortDelayMs: 150 });
    const events: Array<Record<string, unknown>> = [];
    const runtime = createTurnRuntime({
      session,
      turnId: 'grace-turn',
      userMessage: 'hello',
      emitEvent: event => events.push(event),
      forwardEvent: event => events.push(event as unknown as Record<string, unknown>),
      emitError: () => { },
      reserveTokens: () => 16_384,
      compactionChain: { run: async operation => operation() },
      params: { firstEventTimeoutMs: 30_000, streamIdleTimeoutMs: 600_000, compactResendStartTimeoutMs: 10_000, drainDeadlineMs: 100, compactionDeadlineMs: 300_000 },
      clock: realTurnClock,
      debug: () => { },
    });
    session.subscribe(event => {
      if (runtime.observe(event as never)) events.push(event as Record<string, unknown>);
    });
    const done = runtime.run();
    await new Promise(resolve => setTimeout(resolve, 30)); // the loop reaches the parked continuation
    await runtime.requestAbort();
    await done;

    expect(turnEndOf(events)).toMatchObject({ outcome: 'aborted' });
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'keptpartial tail' }]);
  });

  it('POO-480 review closing: an abort in the JUDGMENT GAP releases the held candidate as the final body — no reminder, no continuation', async () => {
    // The abort lands after the length message_end was held as a continuation
    // candidate (pendingSegment) but BEFORE the loop judged it: performRecovery's
    // abort re-check must win, so the candidate is released verbatim-equivalent
    // as the terminal body and no reminder request ever goes out.
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'part one', stopReason: 'length', id: 'seg-1' })] },
    ]);
    const { runtime, events } = harness(session);
    const done = runtime.run();
    // requestAbort runs synchronously to its first await — abortRequested is
    // set while the loop is parked on the prompt/drain awaits, i.e. inside the
    // judgment gap.
    await runtime.requestAbort();
    await done;

    expect(reminders).toHaveLength(0);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'aborted' });
    expect(turnEndOf(events)!.auto).toMatchObject({ continuations: 0, segments: 0 });
    expect(events.filter(event => event.type === 'polo_turn_status' && event.phase === 'continuing')).toHaveLength(0);
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'part one' }]);
    expect((messageEnds[0]!.message as FakeMessage).stopReason).toBe('length');
  });

  it('POO-480 review P3-4: a FAILED reminder send clears the pending raise override before the turn ends in error', async () => {
    // The thinking-only retry set the one-request raise override, then
    // sendCustomMessage threw: no continuation request will consume the
    // override, and a left-behind value would silently raise the NEXT turn's
    // first request. The catch must clear it (setNextRequestMaxTokens(undefined)).
    const policy = stubPolicy({ raise: 131_072 });
    const { session, reminders } = scriptedSession([
      { assistant: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'long reasoning' }], stopReason: 'length', id: 'seg-1' }] },
    ], { sendCustomMessageError: new Error('subprocess is shutting down') });
    const events: Array<Record<string, unknown>> = [];
    const runtime = createTurnRuntime({
      session,
      turnId: 'override-clear-turn',
      userMessage: 'hello',
      emitEvent: event => events.push(event),
      forwardEvent: event => events.push(event as unknown as Record<string, unknown>),
      emitError: (message, code) => events.push({ type: 'error', message, code }),
      reserveTokens: () => 16_384,
      compactionChain: { run: async operation => operation() },
      outputLimitPolicy: policy as never,
      params: { firstEventTimeoutMs: 30_000, streamIdleTimeoutMs: 600_000, compactResendStartTimeoutMs: 10_000, drainDeadlineMs: 10_000, compactionDeadlineMs: 300_000 },
      clock: fakeClock(),
      debug: () => { },
    });
    session.subscribe(event => {
      if (runtime.observe(event as never)) events.push(event as Record<string, unknown>);
    });
    await runtime.run();

    // The raise was applied, the send failed, the override was cleared.
    expect(reminders).toHaveLength(1);
    expect(policy.calls).toContainEqual({ method: 'setNextRequestMaxTokens', value: 131_072 });
    expect(policy.calls).toContainEqual({ method: 'setNextRequestMaxTokens', value: undefined });
    // The failure surfaced on the error channel and the turn ended in error.
    expect(events.find(event => event.type === 'error')).toMatchObject({ message: 'subprocess is shutting down', code: 'prompt_error' });
    expect(turnEndOf(events)).toMatchObject({ outcome: 'error' });
    // No further continuation was attempted after the failed send.
    expect(turnEndOf(events)!.auto).toMatchObject({ thinkingRetries: 1 });
  });

  it('P3-3 closing half: the flush grace EXPIRES when the SDK never delivers the aborted segment — the buffered content is released as-is (real clock)', async () => {
    // The abort bail fired, a merge is active, and the SDK never settles (no
    // aborted message_end ever lands): the bounded grace must expire and the
    // turn must still finalize — releasing whatever is buffered (「按已缓冲
    // 内容放行」), bounded at 2×drainDeadlineMs total.
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'kept', stopReason: 'length', id: 'seg-1' })] },
      { assistant: [assistantMessage({ text: 'never arrives', stopReason: 'length', id: 'seg-2' })] },
    ], { holdContinuation: true, abortNeverSettles: true });
    const events: Array<Record<string, unknown>> = [];
    const runtime = createTurnRuntime({
      session,
      turnId: 'grace-expiry-turn',
      userMessage: 'hello',
      emitEvent: event => events.push(event),
      forwardEvent: event => events.push(event as unknown as Record<string, unknown>),
      emitError: () => { },
      reserveTokens: () => 16_384,
      compactionChain: { run: async operation => operation() },
      params: { firstEventTimeoutMs: 30_000, streamIdleTimeoutMs: 600_000, compactResendStartTimeoutMs: 10_000, drainDeadlineMs: 100, compactionDeadlineMs: 300_000 },
      clock: realTurnClock,
      debug: () => { },
    });
    session.subscribe(event => {
      if (runtime.observe(event as never)) events.push(event as Record<string, unknown>);
    });
    const done = runtime.run();
    await new Promise(resolve => setTimeout(resolve, 30)); // the loop reaches the parked continuation ('kept' in the buffer)
    const t0 = Date.now();
    await runtime.requestAbort();
    // Bounded: bail (100ms) + grace (100ms) ≈ 200ms. The bound is 10× the
    // nominal worst case (review P3-7(h)): the point is "bounded, nowhere
    // near the parked SDK's forever", not timer precision — a tight 500ms
    // bound flaked under bun --parallel timer pressure.
    expect(Date.now() - t0).toBeLessThan(2_000);
    await Promise.race([done, new Promise(resolve => setTimeout(resolve, 50))]);

    expect(turnEndOf(events)).toMatchObject({ outcome: 'aborted' });
    expect(turnEndOf(events)!.auto).toMatchObject({ continuations: 1 });
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    // The buffered segment went out as-is; the never-delivered segment added nothing.
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'kept' }]);
    // The reminder WAS sent (the continuation committed before the abort) —
    // this test pins the expiry, not the reminder suppression.
    expect(reminders).toHaveLength(1);
  });

  it('autoContinue:false keeps the unit 3 live flow: no hold, no reminder, terminal incomplete', async () => {
    flags.autoContinue = false;
    try {
      const { session, reminders } = scriptedSession([
        { assistant: [assistantMessage({ text: 'truncated', stopReason: 'length', id: 'seg-1', usage: { input: 90, output: 20, totalTokens: 110 } })] },
      ]);
      const { runtime, events } = harness(session);
      await runtime.run();
      expect(reminders).toHaveLength(0);
      expect(turnEndOf(events)).toMatchObject({ outcome: 'incomplete' });
      expect(turnEndOf(events)!.auto).toMatchObject({ continuations: 0, segments: 0 });
      // Live flow, untouched by the merge layer: the message_end and its
      // turn_end stream through exactly as unit 3 forwarded them.
      const messageEnds = assistantEndsOf(events);
      expect(messageEnds).toHaveLength(1);
      expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'truncated' }]);
      expect((messageEnds[0]!.message as FakeMessage).stopReason).toBe('length');
      expect((messageEnds[0]!.message as FakeMessage).usage).toEqual({ input: 90, output: 20, totalTokens: 110 });
      const order = events.map(event => String(event.type));
      expect(order.indexOf('message_end')).toBeLessThan(order.indexOf('turn_end'));
      expect(order.indexOf('turn_end')).toBeLessThan(order.indexOf('polo_turn_end'));
      expect(order).not.toContain('pi_turn_anchor'); // the anchor is handleSessionEvent's job on the live path
    } finally {
      flags.autoContinue = true;
    }
  });

  it('an overflow error on the continuation segment releases the merged content, THEN the red card', async () => {
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'kept', stopReason: 'length', id: 'seg-1' })] },
      { assistant: [assistantMessage({ stopReason: 'error', id: 'seg-2', errorMessage: '400 status code (no body)' })] },
    ]);
    const { runtime, events } = harness(session);
    await runtime.run();

    expect(reminders).toHaveLength(1);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'error' });
    const errorEndIndex = events.findIndex(event => event.type === 'message_end' && (event.message as FakeMessage | undefined)?.stopReason === 'error');
    expect(errorEndIndex).toBeGreaterThan(0);
    const textEnds = assistantEndsOf(events).filter(event => (event.message as FakeMessage).stopReason !== 'error');
    expect(textEnds).toHaveLength(1);
    expect((textEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'kept' }]);
    expect(events.indexOf(textEnds[0]!)).toBeLessThan(errorEndIndex);
    expect(errorEndIndex).toBeLessThan(events.findIndex(event => event.type === 'polo_turn_end'));
  });
});

// ---------------------------------------------------------------------------
// POO-480 unit 7 — thinking-only retries (raise + 定向提醒), the empty-reply
// retry, and the truncated-tool-call gate wiring.
// ---------------------------------------------------------------------------

/** OutputLimitPolicy stub recording the raise surface. */
function stubPolicy(options: { raise: number | null } = { raise: 131_072 }) {
  const calls: Array<{ method: string; value?: number | null }> = [];
  return {
    calls,
    effective: (model: { maxTokens: number }) => {
      calls.push({ method: 'effective' });
      return model.maxTokens;
    },
    setNextRequestMaxTokens: (n?: number) => { calls.push({ method: 'setNextRequestMaxTokens', value: n }); },
    onRejected: () => {
      calls.push({ method: 'onRejected' });
      return null;
    },
    nextRaise: () => {
      calls.push({ method: 'nextRaise' });
      return options.raise;
    },
  };
}

function harnessWithDeps(session: ReturnType<typeof scriptedSession>['session'], deps: {
  outputLimitPolicy?: ReturnType<typeof stubPolicy>;
  toolTruncation?: { gate: ToolTruncationGate; onBudgetExceeded: () => void };
}) {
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
    outputLimitPolicy: deps.outputLimitPolicy as never,
    toolTruncation: deps.toolTruncation?.gate,
    params: { firstEventTimeoutMs: 30_000, streamIdleTimeoutMs: 600_000, compactResendStartTimeoutMs: 10_000, drainDeadlineMs: 10_000, compactionDeadlineMs: 300_000 },
    clock: fakeClock(),
    debug: () => { },
  });
  session.subscribe(event => {
    if (runtime.observe(event as never)) events.push(event as Record<string, unknown>);
  });
  return { runtime, events };
}

describe('POO-480 unit 7 — thinking-only retries (plan §4 单元 7)', () => {
  it('thinking-only → raised request + thinking-retry reminder → the retry replies → completed, thinkingRetries=1', async () => {
    const policy = stubPolicy({ raise: 131_072 });
    const { session, reminders } = scriptedSession([
      { assistant: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'long reasoning' }], stopReason: 'length', id: 'seg-1' }] },
      { reminder: { role: 'custom' }, assistant: [assistantMessage({ text: 'finally the answer', stopReason: 'stop', id: 'seg-2' })] },
    ]);
    const { runtime, events } = harnessWithDeps(session, { outputLimitPolicy: policy });
    await runtime.run();

    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.message).toMatchObject({
      customType: TURN_REMINDER_CUSTOM_TYPE,
      display: false,
      details: { kind: 'thinking-retry' },
    });
    expect(reminders[0]!.message.content).toContain('spent its entire output allowance on reasoning');
    // The raise went through the policy for the NEXT request.
    expect(policy.calls).toContainEqual({ method: 'nextRaise' });
    expect(policy.calls).toContainEqual({ method: 'setNextRequestMaxTokens', value: 131_072 });
    // Two replies flow LIVE (the thinking-only segment is not held — nothing
    // to merge): the thinking-only seg1 and the retry's own answer.
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(2);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'thinking', thinking: 'long reasoning' }]);
    expect((messageEnds[1]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'finally the answer' }]);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(turnEndOf(events)!.auto).toMatchObject({ thinkingRetries: 1, continuations: 0 });
    const continuing = events.filter(event => event.type === 'polo_turn_status' && event.phase === 'continuing');
    expect(continuing).toHaveLength(1);
    expect(continuing[0]).toMatchObject({ reason: 'output_limit_thinking', attempt: 1 });
  });

  it('two thinking-only retries with no available raise → terminal thinking_only', async () => {
    const policy = stubPolicy({ raise: null }); // no higher rung (ceiling/ladder) — reminder only
    const { session, reminders } = scriptedSession([
      { assistant: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'r1' }], stopReason: 'length', id: 'seg-1' }] },
      { assistant: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'r2' }], stopReason: 'length', id: 'seg-2' }] },
      { assistant: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'r3' }], stopReason: 'length', id: 'seg-3' }] },
    ]);
    const { runtime, events } = harnessWithDeps(session, { outputLimitPolicy: policy });
    await runtime.run();

    expect(reminders).toHaveLength(2);
    expect(reminders.every(r => r.message.details?.kind === 'thinking-retry')).toBe(true);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'thinking_only' });
    expect(turnEndOf(events)!.auto).toMatchObject({ thinkingRetries: 2 });
    expect(turnEndOf(events)!.reasons).toContain('output_limit_thinking');
  });
});

describe('POO-480 unit 7 — the empty-reply retry (plan §4 单元 7)', () => {
  it('empty → empty-retry reminder once → still empty → terminal empty_response', async () => {
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ stopReason: 'stop', id: 'seg-1' })] },
      { assistant: [assistantMessage({ stopReason: 'stop', id: 'seg-2' })] },
    ]);
    const { runtime, events } = harnessWithDeps(session, {});
    await runtime.run();

    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.message).toMatchObject({
      customType: TURN_REMINDER_CUSTOM_TYPE,
      display: false,
      details: { kind: 'empty-retry' },
    });
    expect(reminders[0]!.message.content).toContain('Your previous reply was empty');
    expect(turnEndOf(events)).toMatchObject({ outcome: 'empty_response' });
    expect(turnEndOf(events)!.auto).toMatchObject({ emptyRetries: 1 });
    expect(turnEndOf(events)!.reasons).toContain('empty_response');
  });
});

describe('POO-480 unit 7 — the truncated-tool-call gate wiring', () => {
  it('a length-stopped message whose LAST block is a toolCall records its id; earlier calls are untouched', async () => {
    const recordedIds: string[][] = [];
    const gate = createToolTruncationGate({ onBudgetExceeded: () => { }, debug: () => { } });
    const originalRecord = gate.recordTruncatedToolCallIds.bind(gate);
    gate.recordTruncatedToolCallIds = ids => { recordedIds.push([...ids]); originalRecord(ids); };
    const { session } = scriptedSession([
      {
        assistant: [
          // A complete tool call, then the TRUNCATED one as the LAST block
          // (the plan Q5 shape).
          { role: 'assistant', content: [{ type: 'toolCall', id: 'call-complete', name: 'read', arguments: {} }, { type: 'toolCall', id: 'call-cut', name: 'write', arguments: { path: 'x' } }], stopReason: 'length', id: 'seg-1' },
        ],
      },
    ]);
    const { runtime, events } = harnessWithDeps(session, { toolTruncation: { gate, onBudgetExceeded: () => { } } });
    await runtime.run();

    expect(recordedIds).toEqual([['call-cut']]);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'incomplete' });
    expect(turnEndOf(events)!.reasons).toContain('tool_call_truncated');
  });

  it('the gate blocks the recorded id at execution time and halts the turn after the budget (4th block → incomplete, via haltForToolTruncationBudget)', async () => {
    // The gate's own counting/budget contract.
    let budgetExceeded = 0;
    const gate = createToolTruncationGate({ onBudgetExceeded: () => { budgetExceeded += 1; }, debug: () => { } });
    gate.recordTruncatedToolCallIds(['c1', 'c2', 'c3', 'c4']);
    expect(gate.intercept('c1')).toBe(true);
    expect(gate.intercept('c2')).toBe(true);
    expect(gate.intercept('c3')).toBe(true);
    expect(budgetExceeded).toBe(0);
    expect(gate.intercept('c4')).toBe(true); // the 4th block: 照拦不执行…
    expect(budgetExceeded).toBe(1); // …and the turn halts
    expect(gate.intercept('c1')).toBe(false); // one block per id; unknown ids pass
    expect(gate.isTruncated('c2')).toBe(false); // consumed by its block
    // Unknown ids and undefined never intercept.
    expect(gate.intercept('never-recorded')).toBe(false);
    expect(gate.intercept(undefined)).toBe(false);
    gate.beginTurn();
    expect(gate.isTruncated('c3')).toBe(false);

    // The runtime wiring: the budget-exceeded callback halts the turn.
    const { session } = scriptedSession([
      { assistant: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'write', arguments: {} }], stopReason: 'length', id: 'seg-1' }] },
    ]);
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
      toolTruncation: gate,
      params: { firstEventTimeoutMs: 30_000, streamIdleTimeoutMs: 600_000, compactResendStartTimeoutMs: 10_000, drainDeadlineMs: 10_000, compactionDeadlineMs: 300_000 },
      clock: fakeClock(),
      debug: () => { },
    });
    session.subscribe(event => {
      if (runtime.observe(event as never)) events.push(event as Record<string, unknown>);
    });
    const done = runtime.run();
    runtime.haltForToolTruncationBudget(); // what onBudgetExceeded calls in production
    await done;
    expect(turnEndOf(events)).toMatchObject({ outcome: 'incomplete' });
    expect(events.some(event => event.type === 'agent_end')).toBe(true);
  });
});
