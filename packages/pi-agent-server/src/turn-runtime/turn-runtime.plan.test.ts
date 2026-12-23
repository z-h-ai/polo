import { afterEach, describe, expect, it, mock } from 'bun:test';
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import { realTurnClock, type TurnClock } from './turn-state-machine.ts';
import { PLAN_SPLIT_REMINDER_TEXT, TURN_REMINDER_CUSTOM_TYPE } from './reminders.ts';
import { createPlanStore, type PlanRecordUpdate } from './plan-store.ts';
import type { PlanRecord } from '../../../shared/src/protocol/plan.ts';

/**
 * POO-481 unit U3 — the plan (task list) continuation loop, against the REAL
 * turn-runtime orchestration with a scripted session whose runs emit the SDK
 * event sequence through a captured subscriber (the same写法 as the
 * continuation tests, plus a real worker plan store wired through deps.plan —
 * the exact surface session-server wires in production).
 *
 * Card contracts pinned here (plan §3/§5; card PLAN-02..07 runtime half):
 *  - 催: a run-final autonomous stop with open steps is HELD (plan §5 持有门),
 *    merged into ONE reply, and the plan-nudge reminder keeps the loop going;
 *  - 等你确认: an awaiting step means NO hold, NO reminder, the round ends;
 *  - 两轮无进展: two self-stops without a first completion stop the list
 *    (stopped / no_progress, reasons plan_no_progress) — counting SURVIVES
 *    across turns through the adopted record, and output-limit / thinking /
 *    empty retries never count as no-progress rounds;
 *  - split: the segment's 3rd continuation becomes the plan-split reminder
 *    and the per-segment budget resets at tool boundaries;
 *  - trace rows (continue / nudge / verify_failed / compact kind+phase+done);
 *  - verification: pass / fail / error / timeout / abort over the
 *    deps.planVerify wire (the U2 placeholder answers ok:false → treated as
 *    passed per plan §3);
 *  - abort mid-continuation keeps the written text and does NOT touch the
 *    plan status (plan §3: aborted 不动状态).
 */

// bun's mock.module swaps the shared flags module BEFORE turn-runtime.ts is
// imported; every test mutates the SAME object the runtime reads (same
// pattern as turn-runtime.flags.test.ts / the continuation tests).
const FLAGS_DEFAULTS = { ...TURN_RUNTIME_FLAGS };
const flags = { ...TURN_RUNTIME_FLAGS };
mock.module('../../../shared/src/turn-runtime-flags.ts', () => ({ TURN_RUNTIME_FLAGS: flags }));

afterEach(() => { Object.assign(flags, FLAGS_DEFAULTS); });

const { createTurnRuntime } = await import('./turn-runtime.ts');

function fakeClock(): TurnClock {
  return {
    setTimeout: () => 1,
    clearTimeout: () => { },
    now: () => 0,
  };
}

type FakeMessage = Record<string, unknown>;
type StoreLike = ReturnType<typeof createPlanStore>;

interface ScriptedRun {
  /** Assistant messages of ONE agent run, emitted + appended in order. */
  assistant: FakeMessage[];
  /** A custom message_end emitted before the run's assistant (the reminder). */
  reminder?: FakeMessage;
  /** A `todo` snapshot the model sent (applied through the plan store at run start, like the real tool call). */
  todo?: Array<Record<string, unknown>>;
}

interface PlanHarness {
  /** Every store emission (items / counters / trace / status) in order. */
  updates: PlanRecordUpdate[]
  /** The finalize-time final snapshots (plan §4, before polo_turn_end). */
  finalSnapshots: Array<{ turnId: string; record: PlanRecord }>
  /** The `polo_plan_verify` requestIds the runtime emitted. */
  verifyRequests: string[]
  /** Set by harness(): lets the final-snapshot marker ride the ordered event log. */
  onFinalSnapshot?: (record: PlanRecord) => void
  turnId: string
  plan: NonNullable<Parameters<typeof createTurnRuntime>[0]['plan']>
}

function makePlanHarness(seedRecord: PlanRecord | null, continuation: boolean, turnId = 'plan-turn'): {
  env: PlanHarness
  store: StoreLike
  setVerifyResponse: (response: { ok: boolean; verdict?: unknown; error?: string } | null) => void
  hangVerify: () => void
} {
  const updates: PlanRecordUpdate[] = [];
  const finalSnapshots: Array<{ turnId: string; record: PlanRecord }> = [];
  const verifyRequests: string[] = [];
  const store = createPlanStore({
    now: () => 1_000,
    currentUserMessage: () => 'the user objective',
    emitUpdate: update => updates.push(update),
  });
  store.beginTurn({ record: seedRecord, continuation }, turnId);
  let verifyResponse: { ok: boolean; verdict?: unknown; error?: string } | null = { ok: false, error: 'verification not configured in this unit' };
  let verifyHangs = false;
  const env: PlanHarness = {
    updates,
    finalSnapshots,
    verifyRequests,
    turnId,
    plan: {
      continuationActive: () => store.continuationActive(),
      getRecord: () => store.getRecord(),
      setStatus: (status, extra, tid) => store.setStatus(status, extra, tid),
      countNoProgressRound: (progressed, tid) => store.countNoProgressRound(progressed, tid),
      reopenVerificationFailures: (failedIds, tid) => store.reopenVerificationFailures(failedIds, tid),
      recordTrace: (row, tid) => store.recordTrace(row, tid),
      planVerify: requestId => {
        verifyRequests.push(requestId);
        if (verifyHangs) return new Promise(() => { });
        return Promise.resolve(verifyResponse ?? { ok: false, error: 'no response configured' });
      },
      emitFinalSnapshot: tid => {
        const current = store.getRecord();
        if (current) {
          finalSnapshots.push({ turnId: tid, record: current });
          env.onFinalSnapshot?.(current);
        }
      },
    },
  };
  return {
    env,
    store,
    setVerifyResponse: response => { verifyResponse = response; },
    hangVerify: () => { verifyHangs = true; },
  };
}

function scriptedSession(runs: ScriptedRun[], store: StoreLike, turnId: string, options: {
  holdContinuation?: boolean;
} = {}) {
  const state = { messages: [] as AgentMessage[] };
  let subscriber: ((event: unknown) => void) | null = null;
  let runIndex = 0;
  const reminders: Array<{ message: FakeMessage; options: FakeMessage }> = [];
  let releaseContinuation: (() => void) | null = null;
  const continuationGate = new Promise<void>(resolve => { releaseContinuation = resolve; });

  const emitRun = (run: ScriptedRun): void => {
    if (run.todo) {
      const applied = store.applySnapshot(run.todo, turnId);
      if (process.env.PLAN_TEST_DEBUG) console.error(`[plan-test] todo applied: ok=${applied.ok} items=${JSON.stringify(store.getRecord()?.items.map(entry => [entry.id, entry.status, entry.credited]))}`);
    }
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
      // The SDK executes toolCall blocks between assistant messages: one
      // tool_execution_start per call (the per-segment budget reads these).
      for (const block of (Array.isArray(message.content) ? message.content : []) as Array<{ type?: string; id?: string; name?: string }>) {
        if (block?.type === 'toolCall') {
          subscriber?.({ type: 'tool_execution_start', id: `exec-${block.id ?? 'x'}`, name: block.name ?? 'tool', callId: block.id });
        }
      }
    }
    subscriber?.({ type: 'turn_end', message: run.assistant.at(-1), toolResults: [] });
    subscriber?.({ type: 'agent_end', messages: run.assistant });
  };

  const nextRun = (): ScriptedRun | null => {
    if (runIndex >= runs.length) return null;
    return runs[runIndex++]!;
  };

  const session = {
    model: { contextWindow: 200_000 },
    agent: {
      state,
      // The overflow-recovery resend (agent.continue) emits the next scripted
      // run, like the SDK's own recovery request.
      continue: async () => {
        const run = nextRun();
        if (run) emitRun(run);
      },
      waitForIdle: async () => { },
    },
    prompt: async () => {
      const run = nextRun();
      if (run) emitRun(run);
    },
    sendCustomMessage: async (message: FakeMessage, sendOptions: FakeMessage) => {
      reminders.push({ message, options: sendOptions });
      if (options.holdContinuation) await continuationGate;
      const run = nextRun();
      if (run) emitRun(run);
    },
    abort: async () => {
      const run = nextRun();
      if (run) emitRun({ ...run, assistant: run.assistant.map(message => ({ ...message, stopReason: 'aborted' })) });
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
  return {
    session: session as unknown as Parameters<typeof createTurnRuntime>[0]['session'],
    reminders,
    state,
  };
}

function harness(session: Parameters<typeof createTurnRuntime>[0]['session'], env: PlanHarness, options: {
  params?: Record<string, number>;
  clock?: TurnClock;
} = {}) {
  const events: Array<Record<string, unknown>> = [];
  env.onFinalSnapshot = record => { events.push({ type: '__plan_final_snapshot', record }); };
  const runtime = createTurnRuntime({
    session,
    turnId: env.turnId,
    userMessage: 'hello',
    emitEvent: event => events.push(event),
    forwardEvent: event => events.push(event as unknown as Record<string, unknown>),
    emitError: () => { },
    reserveTokens: () => 16_384,
    compactionChain: { run: async operation => operation() },
    plan: env.plan,
    params: {
      firstEventTimeoutMs: 30_000,
      streamIdleTimeoutMs: 600_000,
      compactResendStartTimeoutMs: 10_000,
      drainDeadlineMs: 10_000,
      compactionDeadlineMs: 300_000,
      planVerifyTimeoutMs: 300_000,
      ...options.params,
    },
    clock: options.clock ?? fakeClock(),
    debug: message => { if (process.env.PLAN_TEST_DEBUG) console.error(`[plan-test] ${message}`); },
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

const statusesOf = (events: Array<Record<string, unknown>>, phase: string) =>
  events.filter(event => event.type === 'polo_turn_status' && event.phase === phase);

const item = (id: string, content: string, status: PlanRecord['items'][number]['status'], credited = status === 'completed') =>
  ({ id, content, status, credited });

/** A main-process-shaped record to adopt (the plan §4 prompt.plan payload). */
function planRecord(overrides: Partial<PlanRecord> = {}): PlanRecord {
  return {
    id: 'plan-seed-1',
    status: 'active',
    objective: 'build the page',
    items: [item('t1', 'write the intro', 'in_progress'), item('t2', 'write the body', 'pending')],
    noProgressRounds: 0,
    verificationFailures: 0,
    trace: [],
    writtenPaths: [],
    facts: [],
    createdAt: 1,
    updatedAt: 1,
    revision: 3,
    turnId: 'turn-0',
    ...overrides,
  };
}

/** A complete todo snapshot (the todo tool REJECTS partial lists). */
const snapshotWith = (store: StoreLike, overrides: Record<string, PlanRecord['items'][number]['status']>) =>
  store.getRecord()!.items.map(entry => ({ id: entry.id, content: entry.content, status: overrides[entry.id] ?? entry.status }));

const reminderKinds = (reminders: Array<{ message: FakeMessage }>) =>
  reminders.map(reminder => (reminder.message.details as { kind?: string } | undefined)?.kind);

const PASS_VERDICT = (ids: string[]) => ({ overall: 'passed', items: ids.map(id => ({ id, passed: true })) });

// ---------------------------------------------------------------------------
// 催 + the whole arc (hold → merge → nudge → progress → verify → completed).
// ---------------------------------------------------------------------------

describe('POO-481 U3 — 催 (plan §5 持有门 + merge + nudge)', () => {
  it('first-round hold → merged ONE reply → plan-nudge reminders → verification passes → completed, final snapshot before the terminal', async () => {
    const { env, store, setVerifyResponse } = makePlanHarness(planRecord(), true);
    setVerifyResponse({ ok: true, verdict: PASS_VERDICT(['t1', 't2']) });
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'intro done for now', stopReason: 'stop', id: 'seg-1' })] },
      { todo: snapshotWith(store, { t1: 'completed' }), assistant: [assistantMessage({ text: 'body part written', stopReason: 'stop', id: 'seg-2' })] },
      { todo: snapshotWith(store, { t1: 'completed', t2: 'completed' }), assistant: [assistantMessage({ text: 'all steps done', stopReason: 'stop', id: 'seg-3' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    // Exactly ONE assistant message_end — the merged reply of all three runs.
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'intro done for nowbody part writtenall steps done' }]);
    // The reminders went out hidden, twice, with the plan-nudge kind. The
    // FIRST nudge follows a no-progress round → the plan §8 change-approach
    // sentence; the second follows progress → without it.
    expect(reminders).toHaveLength(2);
    expect(reminderKinds(reminders)).toEqual(['plan-nudge', 'plan-nudge']);
    expect(reminders[0]!.message.content).toContain('- [t1] [~] write the intro');
    expect(reminders[0]!.message.content).toContain('The previous round made no progress on the list.');
    expect(reminders[1]!.message.content).not.toContain('The previous round made no progress on the list.');
    expect(reminders.every(reminder => reminder.message.display === false && reminder.options.triggerTurn === true)).toBe(true);
    expect(reminders.every(reminder => reminder.message.customType === TURN_REMINDER_CUSTOM_TYPE)).toBe(true);
    // 催不发状态事件 (plan §4): no continuing status anywhere.
    expect(statusesOf(events, 'continuing')).toHaveLength(0);
    // Verification ran over the wire, then the plan completed.
    expect(env.verifyRequests).toHaveLength(1);
    expect(env.verifyRequests[0]).toBe(`${env.turnId}:plan-verify-1`);
    expect(statusesOf(events, 'verifying')).toHaveLength(1);
    expect(store.getRecord()!.status).toBe('completed');
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(turnEndOf(events)!.auto).toMatchObject({ planNudges: 2 });
    expect(turnEndOf(events)!.reasons).not.toContain('plan_no_progress');
    // The FINAL snapshot (status completed) went out BEFORE polo_turn_end.
    const finalIndex = events.findIndex(event => event.type === '__plan_final_snapshot');
    expect(finalIndex).toBeGreaterThanOrEqual(0);
    expect((events[finalIndex]! as { record: PlanRecord }).record.status).toBe('completed');
    expect(finalIndex).toBeLessThan(events.findIndex(event => event.type === 'polo_turn_end'));
    // Trace: two nudge rows, the second after the first step completed.
    expect(store.getRecord()!.trace.map(row => [row.kind, row.phase ?? null, row.done])).toEqual([
      ['nudge', null, 0],
      ['nudge', null, 1],
    ]);
    // The no-progress counter was RESET by the progress round.
    expect(store.getRecord()!.noProgressRounds).toBe(0);
  });

  it('an awaiting step holds nothing: the reply flows live, the round ends, the item stays', async () => {
    const record = planRecord({ items: [item('t1', 'write the intro', 'in_progress'), item('t2', 'pick the palette', 'awaiting_confirmation')] });
    const { env, store } = makePlanHarness(record, true);
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'which palette do you want?', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(reminders).toHaveLength(0);
    // Live flow: the message_end streams through, no merge, no verify.
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).stopReason).toBe('stop');
    expect(statusesOf(events, 'verifying')).toHaveLength(0);
    expect(env.verifyRequests).toHaveLength(0);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(turnEndOf(events)!.auto).toMatchObject({ planNudges: 0 });
    // The list is untouched: the awaiting step stays, no status transition.
    const recordNow = store.getRecord()!;
    expect(recordNow.status).toBe('active');
    expect(recordNow.items.find(entry => entry.id === 't2')!.status).toBe('awaiting_confirmation');
    // One no-progress round was counted (plan §3: every autonomous stop counts).
    expect(recordNow.noProgressRounds).toBe(1);
  });
});

describe('POO-481 U3 — 两轮无进展 (plan §3)', () => {
  it('two self-stops without a first completion stop the list: stopped/no_progress, reasons plan_no_progress, the reply still lands', async () => {
    const { env, store } = makePlanHarness(planRecord(), true);
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'thinking about the intro', stopReason: 'stop', id: 'seg-1' })] },
      { assistant: [assistantMessage({ text: 'still stuck on the intro', stopReason: 'stop', id: 'seg-2' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    // One nudge, then the stop — the second no-progress round reached 2.
    expect(reminders).toHaveLength(1);
    expect(reminderKinds(reminders)).toEqual(['plan-nudge']);
    expect(store.getRecord()!.status).toBe('stopped');
    expect(store.getRecord()!.stopReason).toBe('no_progress');
    expect(store.getRecord()!.noProgressRounds).toBe(2);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(turnEndOf(events)!.reasons).toContain('plan_no_progress');
    expect(turnEndOf(events)!.auto).toMatchObject({ planNudges: 1 });
    // The held replies merged into the ONE final body before the terminal.
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'thinking about the introstill stuck on the intro' }]);
  });

  it('the no-progress count survives across turns through the adopted record (跨回合计数)', async () => {
    // Turn 1 ends on an awaiting step: one no-progress round counted, the
    // turn just ends (no stop branch at rounds 1).
    const first = makePlanHarness(
      planRecord({ items: [item('t1', 'write the intro', 'in_progress'), item('t2', 'pick the palette', 'awaiting_confirmation')] }),
      true,
      'turn-a',
    );
    {
      const { session } = scriptedSession([
        { assistant: [assistantMessage({ text: 'waiting for the palette', stopReason: 'stop', id: 'seg-1' })] },
      ], first.store, first.env.turnId);
      const { runtime } = harness(session, first.env);
      await runtime.run();
    }
    expect(first.store.getRecord()!.noProgressRounds).toBe(1);
    expect(first.store.getRecord()!.status).toBe('active');

    // Turn 2 adopts the persisted record (noProgressRounds 1 travels with
    // it). The main process' resolvePlanTurn flips the awaiting item back to
    // pending on the user's message — simulated here on the adopted copy.
    const adopted = first.store.getRecord()!;
    expect(adopted.id).toBe('plan-seed-1');
    expect(adopted.noProgressRounds).toBe(1);
    const adoptedForTurn2: PlanRecord = {
      ...adopted,
      items: adopted.items.map(entry => entry.status === 'awaiting_confirmation' ? { ...entry, status: 'pending' } : entry),
    };
    const second = makePlanHarness(adoptedForTurn2, true, 'turn-b');
    {
      const { session, reminders } = scriptedSession([
        { assistant: [assistantMessage({ text: 'still waiting on the palette', stopReason: 'stop', id: 'seg-2' })] },
      ], second.store, second.env.turnId);
      const { runtime, events } = harness(session, second.env);
      await runtime.run();
      expect(reminders).toHaveLength(0);
      expect(second.store.getRecord()!.noProgressRounds).toBe(2);
      expect(second.store.getRecord()!.status).toBe('stopped');
      expect(second.store.getRecord()!.stopReason).toBe('no_progress');
      expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
      expect(turnEndOf(events)!.reasons).toContain('plan_no_progress');
      const messageEnds = assistantEndsOf(events);
      expect(messageEnds).toHaveLength(1);
      expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'still waiting on the palette' }]);
    }
  });

  it('a length continuation is NOT a no-progress round: the first autonomous stop nudges (rounds 1), the second stops (rounds 2)', async () => {
    const { env, store } = makePlanHarness(planRecord(), true);
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'part one', stopReason: 'length', id: 'seg-1' })] },
      { assistant: [assistantMessage({ text: 'part two', stopReason: 'stop', id: 'seg-2' })] },
      { assistant: [assistantMessage({ text: 'part three', stopReason: 'stop', id: 'seg-3' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    // Output-limit continuation reminder, then exactly ONE plan nudge: the
    // first autonomous stop saw rounds 1 (the length continuation did NOT
    // count) → nudge; the second reached 2 → stop. Had the length
    // continuation counted, the FIRST stop would have stopped with NO nudge.
    expect(reminderKinds(reminders)).toEqual(['continue', 'plan-nudge']);
    expect(store.getRecord()!.noProgressRounds).toBe(2);
    expect(store.getRecord()!.status).toBe('stopped');
    expect(turnEndOf(events)!.reasons).toContain('plan_no_progress');
  });
});

describe('POO-481 U3 — split 提醒与按段预算 (plan Q5/§5)', () => {
  it('the segment\'s 3rd continuation is the plan-split reminder (占第 3 次名额), then the budget is exhausted', async () => {
    const { env, store } = makePlanHarness(planRecord(), true);
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 's1', stopReason: 'length', id: 'seg-1' })] },
      { assistant: [assistantMessage({ text: 's2', stopReason: 'length', id: 'seg-2' })] },
      { assistant: [assistantMessage({ text: 's3', stopReason: 'length', id: 'seg-3' })] },
      { assistant: [assistantMessage({ text: 's4', stopReason: 'length', id: 'seg-4' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(reminderKinds(reminders)).toEqual(['continue', 'continue', 'plan-split']);
    expect(reminders[2]!.message.content).toBe(PLAN_SPLIT_REMINDER_TEXT);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'incomplete' });
    expect(turnEndOf(events)!.auto).toMatchObject({ continuations: 3 });
    expect(turnEndOf(events)!.reasons).toContain('output_limit_text');
    // Trace: every continuation (split included) is a 'continue' row.
    expect(store.getRecord()!.trace.map(row => [row.kind, row.done])).toEqual([['continue', 0], ['continue', 0], ['continue', 0]]);
  });

  it('a tool boundary on an open list resets the per-segment budget: the split fires LATER than the 3rd continuation', async () => {
    const { env, store } = makePlanHarness(planRecord(), true);
    const toolCallMessage = (id: string): FakeMessage => ({
      role: 'assistant',
      content: [{ type: 'text', text: `wrote part ${id}` }, { type: 'toolCall', id: `call-${id}`, name: 'write', arguments: { path: 'x' } }],
      stopReason: 'toolUse',
      id,
    });
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'p1', stopReason: 'length', id: 'seg-1' })] },
      { assistant: [toolCallMessage('seg-2a'), assistantMessage({ text: 'p2', stopReason: 'length', id: 'seg-2b' })] },
      { assistant: [toolCallMessage('seg-3a'), assistantMessage({ text: 'p3', stopReason: 'length', id: 'seg-3b' })] },
      { assistant: [assistantMessage({ text: 'p4', stopReason: 'length', id: 'seg-4' })] },
      { assistant: [assistantMessage({ text: 'p5', stopReason: 'length', id: 'seg-5' })] },
      { assistant: [assistantMessage({ text: 'p6', stopReason: 'length', id: 'seg-6' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    // Without the reset the 3rd continuation (run 3) would be the split; the
    // two tool boundaries reset the budget, so the split lands on the 5th
    // continuation and the 6th is terminal incomplete.
    expect(reminderKinds(reminders)).toEqual(['continue', 'continue', 'continue', 'continue', 'plan-split']);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'incomplete' });
    // counters.continuations stays the cumulative diag counter (5).
    expect(turnEndOf(events)!.auto).toMatchObject({ continuations: 5 });
    // The tool boundaries were forwarded live (observe passes them through).
    expect(events.filter(event => event.type === 'tool_execution_start').length).toBeGreaterThanOrEqual(2);
  });
});

describe('POO-481 U3 — trace 行 (plan §2)', () => {
  it('a pre-send compaction traces compact/pre; nudges trace nudge — all with done counts', async () => {
    const { env, store, setVerifyResponse } = makePlanHarness(planRecord(), true);
    setVerifyResponse({ ok: true, verdict: PASS_VERDICT(['t1', 't2']) });
    const { session } = scriptedSession([
      { assistant: [assistantMessage({ text: 'intro done for now', stopReason: 'stop', id: 'seg-1' })] },
      { todo: snapshotWith(store, { t1: 'completed' }), assistant: [assistantMessage({ text: 'body done too', stopReason: 'stop', id: 'seg-2' })] },
      { todo: snapshotWith(store, { t1: 'completed', t2: 'completed' }), assistant: [assistantMessage({ text: 'all done', stopReason: 'stop', id: 'seg-3' })] },
    ], store, env.turnId);
    // Seed the agent state near the window BEFORE run(): the pre-send check
    // reads the last valid usage and compacts before the prompt.
    (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages.push({
      role: 'assistant',
      content: [{ type: 'text', text: 'earlier work' }],
      stopReason: 'stop',
      id: 'seeded-usage',
      usage: { totalTokens: 190_000, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } as unknown as AgentMessage);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    const rows = store.getRecord()!.trace.map(row => [row.kind, row.phase ?? null, row.done]);
    expect(rows).toEqual([
      ['compact', 'pre', 0],
      ['nudge', null, 0],
      ['nudge', null, 1],
    ]);
  });

  it('an overflow recovery compaction traces compact/mid during the task', async () => {
    const { env, store } = makePlanHarness(planRecord(), true);
    const { session } = scriptedSession([
      // Run 1 stops autonomously (no progress) → nudge; its usage parks the
      // context near the window — NOT visible at the pre-send check (the
      // state is empty before the prompt).
      { assistant: [assistantMessage({ text: 'stopped here', stopReason: 'stop', id: 'seg-1', usage: { totalTokens: 190_000, input: 190_000, output: 0, cacheRead: 0, cacheWrite: 0 } })] },
      // Run 2 dies on a true overflow shape → recovery compaction (mid).
      { assistant: [assistantMessage({ stopReason: 'error', id: 'seg-2', errorMessage: '400 status code (no body)' })] },
      // Run 3 (after the recovery) stops again with no progress → rounds 2 → stop.
      { assistant: [assistantMessage({ text: 'still stopped', stopReason: 'stop', id: 'seg-3' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(store.getRecord()!.trace.map(row => [row.kind, row.phase ?? null, row.done])).toEqual([
      ['nudge', null, 0],
      ['compact', 'mid', 0],
    ]);
    expect(store.getRecord()!.status).toBe('stopped');
    expect(turnEndOf(events)!.reasons).toContain('plan_no_progress');
    expect(turnEndOf(events)!.reasons).toContain('context_overflow');
  });
});

describe('POO-481 U3 — 独立核验线缆 (plan §4/§5; U5 换真核验)', () => {
  // The NATURAL flow: the model completes the last step through the todo
  // tool during the round (a NEW credit → the no-progress counter resets),
  // stops, and the all-done list triggers the verification. (An adopted
  // all-done record without in-round progress would count a no-progress
  // round first — plan §3 counts every autonomous stop — which is the
  // change-approach flow, not the verify flow.)
  const almostDoneRecord = (): PlanRecord => planRecord({
    items: [item('t1', 'write the intro', 'completed', true), item('t2', 'write the body', 'in_progress')],
  });
  const completeAll = [{ id: 't1', content: 'write the intro', status: 'completed' }, { id: 't2', content: 'write the body', status: 'completed' }];

  it('all done → verifying status → polo_plan_verify → passed verdict → plan completed (no reminder)', async () => {
    const { env, store, setVerifyResponse } = makePlanHarness(almostDoneRecord(), true);
    setVerifyResponse({ ok: true, verdict: PASS_VERDICT(['t1', 't2']) });
    const { session, reminders } = scriptedSession([
      { todo: completeAll, assistant: [assistantMessage({ text: 'everything is done', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(reminders).toHaveLength(0);
    expect(statusesOf(events, 'verifying')).toHaveLength(1);
    expect(env.verifyRequests).toHaveLength(1);
    expect(env.verifyRequests[0]).toBe(`${env.turnId}:plan-verify-1`);
    expect(store.getRecord()!.status).toBe('completed');
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(env.finalSnapshots).toHaveLength(1);
    expect(env.finalSnapshots[0]!.record.status).toBe('completed');
  });

  it('failed verdict → failed items reopen (pending, uncredited) → verify-failed reminder + continuing status → redo → verify passes', async () => {
    const { env, store } = makePlanHarness(almostDoneRecord(), true);
    const { session, reminders } = scriptedSession([
      { todo: completeAll, assistant: [assistantMessage({ text: 'done!', stopReason: 'stop', id: 'seg-1' })] },
      { todo: completeAll, assistant: [assistantMessage({ text: 'redone for real', stopReason: 'stop', id: 'seg-2' })] },
    ], store, env.turnId);
    const responses = [
      { ok: true, verdict: { overall: 'failed', items: [{ id: 't1', passed: true }, { id: 't2', passed: false, note: 'the body file is empty' }] } },
      { ok: true, verdict: PASS_VERDICT(['t1', 't2']) },
    ];
    let calls = 0;
    env.plan.planVerify = async requestId => {
      env.verifyRequests.push(requestId);
      return responses[Math.min(calls++, responses.length - 1)]!;
    };
    const { runtime, events } = harness(session, env);
    await runtime.run();

    // First verify failed: the redo reminder went out with the failed step
    // and its note, and the continuing status carried the verify-failed
    // reason (plan §4).
    expect(reminderKinds(reminders)).toEqual(['plan-verify-failed']);
    expect(reminders[0]!.message.content).toContain('- [t2] write the body — the body file is empty');
    const continuing = statusesOf(events, 'continuing');
    expect(continuing).toHaveLength(1);
    expect(continuing[0]).toMatchObject({ reason: 'plan_verify_failed', attempt: 1 });
    // The failed item reopened pending and lost its credit, then the redo
    // re-completed it (a NEW credit — the reopen reset the bookkeeping).
    expect(store.getRecord()!.status).toBe('completed');
    expect(store.getRecord()!.verificationFailures).toBe(1);
    expect(store.getRecord()!.items.find(entry => entry.id === 't2')).toMatchObject({ status: 'completed', credited: true });
    // trace verify_failed with the post-reopen done count (1).
    expect(store.getRecord()!.trace.map(row => [row.kind, row.done])).toEqual([['verify_failed', 1]]);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(turnEndOf(events)!.reasons).toContain('plan_verify_failed');
    expect(turnEndOf(events)!.auto).toMatchObject({ planNudges: 1 });
  });

  it('two failed verifications stop the list as no_progress with both reasons', async () => {
    const { env, store } = makePlanHarness(almostDoneRecord(), true);
    const { session, reminders } = scriptedSession([
      { todo: completeAll, assistant: [assistantMessage({ text: 'done!', stopReason: 'stop', id: 'seg-1' })] },
      { todo: completeAll, assistant: [assistantMessage({ text: 'redone again', stopReason: 'stop', id: 'seg-2' })] },
    ], store, env.turnId);
    let calls = 0;
    env.plan.planVerify = async requestId => {
      env.verifyRequests.push(requestId);
      calls += 1;
      return { ok: true, verdict: { overall: 'failed', items: [{ id: 't1', passed: true }, { id: 't2', passed: false, note: 'still empty' }] } };
    };
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(calls).toBe(2);
    expect(reminders).toHaveLength(1); // only the FIRST failure sends the redo reminder
    expect(store.getRecord()!.status).toBe('stopped');
    expect(store.getRecord()!.stopReason).toBe('no_progress');
    expect(store.getRecord()!.verificationFailures).toBe(2);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(turnEndOf(events)!.reasons).toContain('plan_verify_failed');
    expect(turnEndOf(events)!.reasons).toContain('plan_no_progress');
  });

  it('the U2 placeholder (ok:false) is an ERROR: treated as passed per plan §3, no reminder, completed', async () => {
    const { env, store } = makePlanHarness(almostDoneRecord(), true);
    const { session, reminders } = scriptedSession([
      { todo: completeAll, assistant: [assistantMessage({ text: 'everything is done', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(env.verifyRequests).toHaveLength(1);
    expect(reminders).toHaveLength(0);
    expect(statusesOf(events, 'continuing')).toHaveLength(0);
    expect(store.getRecord()!.status).toBe('completed');
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
  });

  it('an unparseable verdict is an error: treated as passed per plan §3', async () => {
    const { env, store, setVerifyResponse } = makePlanHarness(almostDoneRecord(), true);
    // Missing t2 in the verdict items → strict structure violation → error.
    setVerifyResponse({ ok: true, verdict: { overall: 'passed', items: [{ id: 't1', passed: true }] } });
    const { session, reminders } = scriptedSession([
      { todo: completeAll, assistant: [assistantMessage({ text: 'done', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(reminders).toHaveLength(0);
    expect(store.getRecord()!.status).toBe('completed');
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
  });

  it('the verification deadline gives up and treats the verification as passed (real clock, tightened planVerifyTimeoutMs)', async () => {
    const { env, store, hangVerify } = makePlanHarness(almostDoneRecord(), true);
    hangVerify();
    const { session, reminders } = scriptedSession([
      { todo: completeAll, assistant: [assistantMessage({ text: 'done', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env, { params: { planVerifyTimeoutMs: 60 }, clock: realTurnClock });
    const started = Date.now();
    await runtime.run();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(env.verifyRequests).toHaveLength(1);
    expect(reminders).toHaveLength(0);
    expect(store.getRecord()!.status).toBe('completed');
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
  });

  it('an abort during the verification wait gives up the wait, finalizes aborted, and does NOT touch the plan status', async () => {
    const { env, store, hangVerify } = makePlanHarness(almostDoneRecord(), true);
    hangVerify();
    const { session } = scriptedSession([
      { todo: completeAll, assistant: [assistantMessage({ text: 'done, please verify', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env, { clock: realTurnClock });
    const done = runtime.run();
    await new Promise(resolve => setTimeout(resolve, 30)); // the loop parks in the verify wait
    expect(env.verifyRequests).toHaveLength(1);
    await runtime.requestAbort();
    await done;

    expect(turnEndOf(events)).toMatchObject({ outcome: 'aborted' });
    // plan §3: aborted 不动状态 — the main process owns the pause.
    expect(store.getRecord()!.status).toBe('active');
    // The held reply still landed before the terminal.
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'done, please verify' }]);
    const terminalIndex = events.findIndex(event => event.type === 'polo_turn_end');
    expect(events.slice(terminalIndex + 1).map(event => event.type)).toEqual(['agent_end']);
  });

  it('planVerification=false: an all-done list completes directly — no verify request, no verifying status', async () => {
    flags.planVerification = false;
    const { env, store } = makePlanHarness(almostDoneRecord(), true);
    const { session, reminders } = scriptedSession([
      { todo: completeAll, assistant: [assistantMessage({ text: 'all done', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(env.verifyRequests).toHaveLength(0);
    expect(statusesOf(events, 'verifying')).toHaveLength(0);
    expect(reminders).toHaveLength(0);
    expect(store.getRecord()!.status).toBe('completed');
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
  });
});

describe('POO-481 U3 — abort 中途与关闭项', () => {
  it('an abort mid-nudge-merge flushes the merged text (outcome aborted) and leaves the plan status untouched', async () => {
    const { env, store } = makePlanHarness(planRecord(), true);
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'kept', stopReason: 'stop', id: 'seg-1' })] },
      { assistant: [assistantMessage({ text: 'partial', stopReason: 'stop', id: 'seg-2' })] },
    ], store, env.turnId, { holdContinuation: true });
    const { runtime, events } = harness(session, env, { clock: realTurnClock });
    const done = runtime.run();
    await new Promise(resolve => setTimeout(resolve, 30)); // the loop parks on the nudge continuation
    expect(reminders).toHaveLength(1);
    expect(reminderKinds(reminders)).toEqual(['plan-nudge']);
    await runtime.requestAbort();
    await done;

    expect(turnEndOf(events)).toMatchObject({ outcome: 'aborted' });
    expect(turnEndOf(events)!.auto).toMatchObject({ planNudges: 1 });
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'keptpartial' }]);
    // aborted 不动状态 (plan §3).
    expect(store.getRecord()!.status).toBe('active');
  });

  it('no plan field (continuation false): zero plan behaviour — no hold, no reminder, no final snapshot, live flow unchanged', async () => {
    const { env, store } = makePlanHarness(planRecord(), false);
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'stopped early', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(reminders).toHaveLength(0);
    expect(env.verifyRequests).toHaveLength(0);
    expect(env.finalSnapshots).toHaveLength(0);
    expect(statusesOf(events, 'verifying')).toHaveLength(0);
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).stopReason).toBe('stop');
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(turnEndOf(events)!.auto).toMatchObject({ planNudges: 0 });
    // The record was never touched (not even the no-progress counter or trace).
    expect(store.getRecord()!.noProgressRounds).toBe(0);
    expect(store.getRecord()!.trace).toHaveLength(0);
  });

  it('planContinuation=false flag: the same zero-plan behaviour even with a continuation prompt', async () => {
    flags.planContinuation = false;
    const { env, store } = makePlanHarness(planRecord(), true);
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'stopped early', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(reminders).toHaveLength(0);
    expect(env.finalSnapshots).toHaveLength(0);
    expect(store.getRecord()!.status).toBe('active');
    expect(store.getRecord()!.noProgressRounds).toBe(0);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
  });
});
