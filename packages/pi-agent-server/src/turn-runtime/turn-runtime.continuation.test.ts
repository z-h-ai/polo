import { afterEach, describe, expect, it, mock } from 'bun:test';
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import type { TurnClock } from './turn-state-machine.ts';
import { CONTINUE_REMINDER_TEXT, TURN_REMINDER_CUSTOM_TYPE } from './reminders.ts';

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

function scriptedSession(runs: ScriptedRun[], options: { holdContinuation?: boolean } = {}) {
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
      if (options.holdContinuation) await continuationGate;
      if (runIndex < runs.length) emitRun(runs[runIndex++]!);
    },
    abort: async () => {
      // The SDK abort path: the in-flight run ends aborted; a held
      // continuation is released so the turn can settle.
      if (runIndex < runs.length) {
        const run = runs[runIndex++]!;
        emitRun({
          ...run,
          assistant: run.assistant.map(message => ({ ...message, stopReason: 'aborted' })),
        });
      }
      releaseContinuation?.();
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

  it('one segment is a no-op; missing pieces fall back to zero; no cost fields → no cost object', () => {
    expect(mergeUsage([])).toBeUndefined();
    expect(mergeUsage([{ input: 10, output: 3 }])).toEqual({ input: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 0, output: 3 });
    expect(mergeUsage([{}])).toEqual({ input: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, output: 0 });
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
      input: 150, cacheRead: 12, cacheWrite: 3, totalTokens: 195, output: 80, cost: { total: 0.03 },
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
