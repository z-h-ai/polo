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
  /**
   * A `todo` snapshot the model sent. Applied through the plan store at run
   * start — UNLESS the run's assistant carries a `todo` toolCall block, in
   * which case it applies AT THAT BLOCK's execution (real SDK order:
   * tool_execution_start → the tool applies the snapshot → tool_execution_end),
   * which is what the per-segment budget's end-boundary check reads.
   */
  todo?: Array<Record<string, unknown>>;
}

interface PlanHarness {
  /** Every store emission (items / counters / trace / status) in order. */
  updates: PlanRecordUpdate[]
  /** The finalize-time final snapshots (plan §4, before polo_turn_end). */
  finalSnapshots: Array<{ turnId: string; record: PlanRecord }>
  /** The `polo_plan_verify` requestIds the runtime emitted. */
  verifyRequests: string[]
  /** The held reply excerpts that rode the `polo_plan_verify` calls (parallel to verifyRequests; U5 review 必修2). */
  verifyReplyExcerpts: Array<string | undefined>
  /** The requestIds the runtime gave up waiting on (deadline / abort — review 建议5). */
  abandonedRequests: string[]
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
  const verifyReplyExcerpts: Array<string | undefined> = [];
  const abandonedRequests: string[] = [];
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
    verifyReplyExcerpts,
    abandonedRequests,
    turnId,
    plan: {
      continuationActive: () => store.continuationActive(),
      getRecord: () => store.getRecord(),
      setStatus: (status, extra, tid) => store.setStatus(status, extra, tid),
      countNoProgressRound: (progressed, tid) => store.countNoProgressRound(progressed, tid),
      reopenVerificationFailures: (failedIds, tid) => store.reopenVerificationFailures(failedIds, tid),
      recordTrace: (row, tid) => store.recordTrace(row, tid),
      planVerify: (requestId, replyExcerpt) => {
        verifyRequests.push(requestId);
        verifyReplyExcerpts.push(replyExcerpt);
        if (verifyHangs) return new Promise(() => { });
        return Promise.resolve(verifyResponse ?? { ok: false, error: 'no response configured' });
      },
      planVerifyAbandoned: requestId => { abandonedRequests.push(requestId); },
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
  /** Every reminder send throws (the plan §5 send-failure path). */
  failReminderSends?: boolean;
  /** The SDK event queue parks on a deferred the test controls (abort-in-drain-gap). */
  gateDrain?: boolean;
} = {}) {
  const state = { messages: [] as AgentMessage[] };
  let subscriber: ((event: unknown) => void) | null = null;
  let runIndex = 0;
  const reminders: Array<{ message: FakeMessage; options: FakeMessage }> = [];
  let releaseContinuation: (() => void) | null = null;
  const continuationGate = new Promise<void>(resolve => { releaseContinuation = resolve; });
  let releaseDrain: () => void = () => { };
  const drainQueue: PromiseLike<unknown> = options.gateDrain
    ? new Promise<void>(resolve => { releaseDrain = resolve; })
    : Promise.resolve();

  const applyTodo = (run: ScriptedRun): void => {
    if (!run.todo) return;
    const applied = store.applySnapshot(run.todo, turnId);
    if (process.env.PLAN_TEST_DEBUG) console.error(`[plan-test] todo applied: ok=${applied.ok} items=${JSON.stringify(store.getRecord()?.items.map(entry => [entry.id, entry.status, entry.credited]))}`);
  };

  const emitRun = (run: ScriptedRun): void => {
    // A run whose assistant carries a `todo` toolCall applies its snapshot at
    // that block's execution (the real SDK order); runs without the block keep
    // the run-start apply the older tests rely on.
    const todoBlock = run.todo
      ? run.assistant
        .flatMap(message => (Array.isArray(message.content) ? message.content : []) as Array<{ type?: string; id?: string; name?: string }>)
        .find(block => block?.type === 'toolCall' && block.name === 'todo')
      : undefined;
    if (run.todo && !todoBlock) applyTodo(run);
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
      // tool_execution_start per call (the per-segment budget reads these),
      // then tool_execution_end after the tool's execute() ran — the point
      // where a `todo` snapshot has become visible on the store.
      for (const block of (Array.isArray(message.content) ? message.content : []) as Array<{ type?: string; id?: string; name?: string }>) {
        if (block?.type === 'toolCall') {
          subscriber?.({ type: 'tool_execution_start', id: `exec-${block.id ?? 'x'}`, name: block.name ?? 'tool', callId: block.id });
          if (block === todoBlock) applyTodo(run);
          subscriber?.({ type: 'tool_execution_end', toolCallId: block.id ?? 'x', toolName: block.name ?? 'tool', result: null, isError: false });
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
      if (options.failReminderSends) throw new Error('reminder send failed (scripted)');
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
    _agentEventQueue: drainQueue,
  };
  return {
    session: session as unknown as Parameters<typeof createTurnRuntime>[0]['session'],
    reminders,
    state,
    releaseDrain,
  };
}

function harness(session: Parameters<typeof createTurnRuntime>[0]['session'], env: PlanHarness, options: {
  params?: Record<string, number>;
  clock?: TurnClock;
  /** Omit deps.plan entirely (a plain no-plan turn — the P1 pin builds on this). */
  noPlan?: boolean;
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
    ...(options.noPlan ? { } : { plan: env.plan }),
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
    // ONE user-visible turn across all three runs (inRecovery 语义 — review
    // 建议2): exactly one agent_start/turn_start boundary pair reaches the
    // main process (the continuation runs' boundaries are suppressed), one
    // turn_end (P2-2 hold) and one final agent_end.
    expect(events.filter(event => event.type === 'agent_start')).toHaveLength(1);
    expect(events.filter(event => event.type === 'turn_start')).toHaveLength(1);
    expect(events.filter(event => event.type === 'turn_end')).toHaveLength(1);
    expect(events.filter(event => event.type === 'agent_end')).toHaveLength(1);
    // Verification ran over the wire, then the plan completed.
    expect(env.verifyRequests).toHaveLength(1);
    expect(env.verifyRequests[0]).toBe(`${env.turnId}:plan-verify-1`);
    // U5 review P3 (mergeBuffer 摘录): the excerpt that rode the verify
    // request is the MERGED multi-segment hold — exactly the prefix of the
    // body releaseMergedReply forwards at finalize (the one message_end
    // asserted above).
    expect(env.verifyReplyExcerpts[0]).toBe('intro done for nowbody part writtenall steps done');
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
    // 持有门突变钉 (review 建议2): an awaiting stop must NOT be held. The
    // runtime-held release is the only path that emits pi_turn_anchor in this
    // harness, so a wrongly-held (awaiting also holds) mutation shows up as
    // exactly one synthesized anchor here.
    expect(events.filter(event => event.type === 'pi_turn_anchor')).toHaveLength(0);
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
    // trace verify_failed with the post-reopen done count (1) and THIS
    // verification's own failed count (1 — t2): the renderer reads the row's
    // failedCount because the redo round may grow the list.
    expect(store.getRecord()!.trace.map(row => [row.kind, row.done, row.failedCount])).toEqual([['verify_failed', 1, 1]]);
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
    // Both failure rows carry the verification's own failed count (t2 both times).
    expect(store.getRecord()!.trace.map(row => [row.kind, row.done, row.failedCount]))
      .toEqual([['verify_failed', 1, 1], ['verify_failed', 1, 1]]);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(turnEndOf(events)!.reasons).toContain('plan_verify_failed');
    expect(turnEndOf(events)!.reasons).toContain('plan_no_progress');
  });

  // POO-534 (plan §3.6 出错按通过的替代): the error paths no longer finalize
  // as completed directly — the runtime sends the FIXED plan-verify-error
  // self-check reminder (hidden custom_message) and keeps the loop going,
  // WITHOUT bumping verificationFailures. The reminders are BOUNDED per turn
  // (2 — an all-done list predicts 'verify' forever, so the third error
  // falls back to the old release exit with the diag reason).
  it('the U2 placeholder (ok:false) is an ERROR: two plan-verify-error reminders, then the release fallback (POO-534)', async () => {
    const { env, store } = makePlanHarness(almostDoneRecord(), true);
    const { session, reminders } = scriptedSession([
      { todo: completeAll, assistant: [assistantMessage({ text: 'everything is done', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    // Three verification attempts (reminder → re-judge → verify again), two
    // reminders, then the bounded release.
    expect(env.verifyRequests).toHaveLength(3);
    expect(reminderKinds(reminders)).toEqual(['plan-verify-error', 'plan-verify-error']);
    expect(reminders.every(reminder => reminder.message.display === false && reminder.options.triggerTurn === true)).toBe(true);
    // The failure counter is NOT bumped (POO-534: 出错不计入失败).
    expect(store.getRecord()!.verificationFailures).toBe(0);
    expect(store.getRecord()!.status).toBe('completed');
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    // POO-481 review (建议1): ok:false lands the diag reason on the terminal.
    expect(turnEndOf(events)!.reasons).toContain('plan_verify_error');
  });

  it('an unparseable verdict is an error: plan-verify-error reminders, then the release fallback (POO-534)', async () => {
    const { env, store, setVerifyResponse } = makePlanHarness(almostDoneRecord(), true);
    // Missing t2 in the verdict items → strict structure violation → error.
    setVerifyResponse({ ok: true, verdict: { overall: 'passed', items: [{ id: 't1', passed: true }] } });
    const { session, reminders } = scriptedSession([
      { todo: completeAll, assistant: [assistantMessage({ text: 'done', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(reminderKinds(reminders)).toEqual(['plan-verify-error', 'plan-verify-error']);
    expect(store.getRecord()!.verificationFailures).toBe(0);
    expect(store.getRecord()!.status).toBe('completed');
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    // POO-481 review (建议1): the parse failure is the third error path.
    expect(turnEndOf(events)!.reasons).toContain('plan_verify_error');
  });

  it('the verification deadline sends the bounded self-check reminders and then releases (real clock, tightened planVerifyTimeoutMs; POO-534)', async () => {
    const { env, store, hangVerify } = makePlanHarness(almostDoneRecord(), true);
    hangVerify();
    const { session, reminders } = scriptedSession([
      { todo: completeAll, assistant: [assistantMessage({ text: 'done', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env, { params: { planVerifyTimeoutMs: 60 }, clock: realTurnClock });
    const started = Date.now();
    await runtime.run();
    // Three attempts × 60ms deadline each — well inside the old budget.
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(env.verifyRequests).toHaveLength(3);
    expect(reminderKinds(reminders)).toEqual(['plan-verify-error', 'plan-verify-error']);
    expect(store.getRecord()!.verificationFailures).toBe(0);
    expect(store.getRecord()!.status).toBe('completed');
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    // POO-481 review (建议1): the deadline is an error path — diag reason.
    expect(turnEndOf(events)!.reasons).toContain('plan_verify_error');
    // POO-481 review (建议5): every give-up reached the wire (resolver drop).
    expect(env.abandonedRequests).toEqual([
      `${env.turnId}:plan-verify-1`,
      `${env.turnId}:plan-verify-2`,
      `${env.turnId}:plan-verify-3`,
    ]);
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
    // An abort give-up is NOT a verification error (no diag reason)…
    expect(turnEndOf(events)!.reasons).not.toContain('plan_verify_error');
    // …but it IS an abandoned wait on the wire (review 建议5).
    expect(env.abandonedRequests).toEqual([`${env.turnId}:plan-verify-1`]);
    // The held reply still landed before the terminal.
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'done, please verify' }]);
    const terminalIndex = events.findIndex(event => event.type === 'polo_turn_end');
    expect(events.slice(terminalIndex + 1).map(event => event.type)).toEqual(['agent_end']);
  });

  // POO-481 review (P2): session-server's releasePendingWaitsForAbort now
  // CLEARS pendingPlanVerifies without resolving {ok:false} — an ok:false
  // racing ahead of requestAbort used to read as the 核验出错 branch
  // (treat-as-passed → completed) and swallowed the abort. This pins the
  // runtime side of that contract: after the abort wake settled the wait,
  // even a response that resolves the deps promise afterwards (microtask
  // inserted, or a genuinely late main-process reply) must stay inert —
  // the settled guard ignores it, the turn stays aborted, the list is
  // untouched (session-server's symmetric resolver drop is the existing
  // planVerifyAbandoned delete; its end-to-end check lands with U5).
  it('an ok:false response arriving AFTER the abort settled the wait stays inert: aborted, list untouched, no verify_error', async () => {
    const { env, store } = makePlanHarness(almostDoneRecord(), true);
    let releaseVerify: (response: { ok: boolean; error: string }) => void = () => { };
    env.plan.planVerify = requestId => {
      env.verifyRequests.push(requestId);
      return new Promise(resolve => { releaseVerify = resolve; }); // parks until the test releases it
    };
    const { session } = scriptedSession([
      { todo: completeAll, assistant: [assistantMessage({ text: 'done, please verify', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env, { clock: realTurnClock });
    const done = runtime.run();
    await new Promise(resolve => setTimeout(resolve, 30)); // the loop parks in the verify wait
    expect(env.verifyRequests).toHaveLength(1);

    const updatesBeforeAbort = env.updates.length;
    const aborting = runtime.requestAbort(); // verifyAbortWake settles the wait as 'abort'
    // The OLD releasePendingWaitsForAbort would resolve {ok:false} right
    // here — before requestAbort fired the wake. Now the only ok:false that
    // can ever show up is this late one; it must not flip the outcome.
    releaseVerify({ ok: false, error: 'Aborted' });
    await Promise.all([aborting, done]);

    expect(turnEndOf(events)).toMatchObject({ outcome: 'aborted' });
    // The late ok:false did NOT read as 核验出错 (no treat-as-passed diag).
    expect(turnEndOf(events)!.reasons).not.toContain('plan_verify_error');
    // aborted 不动状态 — the list is exactly as the todo left it, and the
    // abort produced no extra record writes (no completed transition).
    expect(store.getRecord()!.status).toBe('active');
    expect(store.getRecord()!.items.map(entry => entry.status)).toEqual(['completed', 'completed']);
    expect(env.updates.length).toBe(updatesBeforeAbort);
    // The give-up reached the wire (the abandon call), and the final
    // snapshot still carries the live list.
    expect(env.abandonedRequests).toEqual([`${env.turnId}:plan-verify-1`]);
    expect(env.finalSnapshots).toHaveLength(1);
    expect(env.finalSnapshots[0]!.record.status).toBe('active');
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

describe('POO-481 U5 review 必修2 — polo_plan_verify 随行被扣回复摘录 (held reply excerpt)', () => {
  // The hold gate parks the run-final reply through the whole verification
  // wait — the main process' transcript has NOTHING at request time, so the
  // reply can only reach the verifier ON the request. These tests drive the
  // REAL merge layer: the natural verify flow holds the final text in
  // pendingSegment (single run) / the merge buffer (multi-segment), and the
  // excerpt must be exactly `releaseMergedReply`'s text, capped at 2 000
  // chars. (The seed is the natural verify shape: one step completes through
  // the todo tool in-round, the final stop predicts verify.)
  const oneLeftRecord = (): PlanRecord => planRecord({
    items: [item('t1', 'write the intro', 'completed', true), item('t2', 'write the body', 'in_progress')],
  });
  const completeAllNow = [{ id: 't1', content: 'write the intro', status: 'completed' }, { id: 't2', content: 'write the body', status: 'completed' }];

  it('the natural verify flow attaches the HELD final reply as replyExcerpt (single held segment)', async () => {
    const { env, store, setVerifyResponse } = makePlanHarness(oneLeftRecord(), true);
    setVerifyResponse({ ok: true, verdict: PASS_VERDICT(['t1', 't2']) });
    const { session } = scriptedSession([
      { todo: completeAllNow, assistant: [assistantMessage({ text: 'everything is done', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(env.verifyRequests).toHaveLength(1);
    // The held reply's text — the same content releaseMergedReply forwards
    // at finalize, riding the request instead of the (still empty) wire.
    expect(env.verifyReplyExcerpts).toEqual(['everything is done']);
    // And the turn still completes with the reply released at finalize
    // (exactly one assistant message_end — the held one, verbatim-equivalent).
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(assistantEndsOf(events).map(event => (event.message as { content: Array<{ text?: string }> }).content
      .map(block => block.text ?? '').join(''))).toContain('everything is done');
  });

  it('the excerpt is capped at 2000 chars (the material budget the verifier slices to)', async () => {
    const { env, store, setVerifyResponse } = makePlanHarness(oneLeftRecord(), true);
    setVerifyResponse({ ok: true, verdict: PASS_VERDICT(['t1', 't2']) });
    const long = 'y'.repeat(5000);
    const { session } = scriptedSession([
      { todo: completeAllNow, assistant: [assistantMessage({ text: long, stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime } = harness(session, env);
    await runtime.run();

    expect(env.verifyRequests).toHaveLength(1);
    expect(env.verifyReplyExcerpts[0]).toBe('y'.repeat(2000));
  });

  it('the cap cuts on CODE POINTS — a surrogate pair straddling the 2000 boundary is not split', async () => {
    const { env, store, setVerifyResponse } = makePlanHarness(oneLeftRecord(), true);
    setVerifyResponse({ ok: true, verdict: PASS_VERDICT(['t1', 't2']) });
    // 1999 a's + three emoji = 2001 code points (2003 UTF-16 units). The
    // excerpt keeps 1999 a's + exactly ONE whole emoji; the old UTF-16
    // slice(0, 2000) ended on a lone high surrogate.
    const text = 'a'.repeat(1999) + '😀😀😀';
    const { session } = scriptedSession([
      { todo: completeAllNow, assistant: [assistantMessage({ text, stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime } = harness(session, env);
    await runtime.run();

    expect(env.verifyRequests).toHaveLength(1);
    expect(env.verifyReplyExcerpts[0]).toBe('a'.repeat(1999) + '😀');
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

// ---------------------------------------------------------------------------
// POO-481 U3 review fixes (P1-a / P1-b / P2 + the hardening batch).
// ---------------------------------------------------------------------------

describe('POO-481 U3 review P1-a — 非自主终态迁移清单状态 (stopped stopReason=outcome)', () => {
  it('an open list + 4×length (budget exhausted) → outcome incomplete AND the final snapshot carries stopped/incomplete before polo_turn_end', async () => {
    const { env, store } = makePlanHarness(planRecord(), true); // t1 in_progress, t2 pending
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 's1', stopReason: 'length', id: 'seg-1' })] },
      { assistant: [assistantMessage({ text: 's2', stopReason: 'length', id: 'seg-2' })] },
      { assistant: [assistantMessage({ text: 's3', stopReason: 'length', id: 'seg-3' })] },
      { assistant: [assistantMessage({ text: 's4', stopReason: 'length', id: 'seg-4' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    // The turn itself is the plain budget-exhaustion terminal…
    expect(reminderKinds(reminders)).toEqual(['continue', 'continue', 'plan-split']);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'incomplete' });
    expect(turnEndOf(events)!.reasons).toContain('output_limit_text');
    // …but the LIST migrated off active: stopped with the outcome as the
    // reason (review P1-a), and the FINAL snapshot — the last plan state the
    // main process persists for the turn — already carries it.
    expect(store.getRecord()!.status).toBe('stopped');
    expect(store.getRecord()!.stopReason).toBe('incomplete');
    expect(env.finalSnapshots).toHaveLength(1);
    expect(env.finalSnapshots[0]!.record.status).toBe('stopped');
    expect(env.finalSnapshots[0]!.record.stopReason).toBe('incomplete');
    const finalIndex = events.findIndex(event => event.type === '__plan_final_snapshot');
    expect(finalIndex).toBeLessThan(events.findIndex(event => event.type === 'polo_turn_end'));
    // The transition emitted its own update before the final snapshot.
    expect(env.updates.some(update => update.record.status === 'stopped' && update.record.stopReason === 'incomplete')).toBe(true);
  });

  it('a failed plan reminder send → outcome error AND the list stops with stopReason=error', async () => {
    const { env, store } = makePlanHarness(planRecord(), true);
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'held for the nudge', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId, { failReminderSends: true });
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(reminders).toHaveLength(0);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'error' });
    expect(turnEndOf(events)!.auto).toMatchObject({ planNudges: 1 });
    // The held reply still landed (the merge released it before the terminal),
    // then the list stopped with the error outcome.
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'held for the nudge' }]);
    expect(store.getRecord()!.status).toBe('stopped');
    expect(store.getRecord()!.stopReason).toBe('error');
    expect(env.finalSnapshots[0]!.record.status).toBe('stopped');
    expect(env.finalSnapshots[0]!.record.stopReason).toBe('error');
    const finalIndex = events.findIndex(event => event.type === '__plan_final_snapshot');
    expect(finalIndex).toBeLessThan(events.findIndex(event => event.type === 'polo_turn_end'));
  });

  it('an aborted turn still leaves the list untouched (plan §3) even with uncompleted items', async () => {
    const { env, store } = makePlanHarness(planRecord(), true);
    const { session } = scriptedSession([
      { assistant: [assistantMessage({ text: 'kept', stopReason: 'stop', id: 'seg-1' })] },
      { assistant: [assistantMessage({ text: 'partial', stopReason: 'stop', id: 'seg-2' })] },
    ], store, env.turnId, { holdContinuation: true });
    const { runtime, events } = harness(session, env, { clock: realTurnClock });
    const done = runtime.run();
    await new Promise(resolve => setTimeout(resolve, 30)); // parked on the nudge continuation
    await runtime.requestAbort();
    await done;

    expect(turnEndOf(events)).toMatchObject({ outcome: 'aborted' });
    // aborted is NOT in the P1-a migration set — no stopped transition.
    expect(store.getRecord()!.status).toBe('active');
    expect(store.getRecord()!.stopReason).toBeUndefined();
  });

  // Mutation pins for the two guards of the P1-a migration condition
  // (`record.status === 'active' && hasUncompletedItems(record.items)`):
  // each test fails if its guard is removed, so the pair cannot regress
  // into migrating lists the runtime must leave alone.

  it('MUTATION PIN (drop status===\'active\' → would wrongly migrate): a completed-status list with open items stays completed on a stop outcome', async () => {
    // A record the MAIN process already closed (verify passed → completed)
    // can still carry open items (the main is the authority). Without the
    // status guard, this turn's non-autonomous terminal would overwrite
    // 'completed' with 'stopped' — destroying the finished state.
    const { env, store } = makePlanHarness(planRecord({
      status: 'completed',
      items: [item('t1', 'write the intro', 'in_progress'), item('t2', 'write the body', 'pending')],
    }), true);
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 's1', stopReason: 'length', id: 'seg-1' })] },
      { assistant: [assistantMessage({ text: 's2', stopReason: 'length', id: 'seg-2' })] },
      { assistant: [assistantMessage({ text: 's3', stopReason: 'length', id: 'seg-3' })] },
      { assistant: [assistantMessage({ text: 's4', stopReason: 'length', id: 'seg-4' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    // The stop outcome still happens…
    expect(reminderKinds(reminders)).toEqual(['continue', 'continue', 'plan-split']);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'incomplete' });
    // …but the completed list is NOT migrated: no stopped transition in the
    // update stream, and the final snapshot the main process persists still
    // says completed.
    expect(store.getRecord()!.status).toBe('completed');
    expect(store.getRecord()!.stopReason).toBeUndefined();
    expect(env.updates.some(update => update.record.status === 'stopped')).toBe(false);
    expect(env.finalSnapshots).toHaveLength(1);
    expect(env.finalSnapshots[0]!.record.status).toBe('completed');
  });

  it('MUTATION PIN (drop hasUncompletedItems → would wrongly migrate): an empty-items list stays active on a stop outcome', async () => {
    // An empty list has nothing uncompleted — there is no open work for a
    // stopped transition to describe. Without the hasUncompletedItems guard,
    // this turn's non-autonomous terminal would push a pointless
    // stopped/incomplete onto a list with zero items.
    const { env, store } = makePlanHarness(planRecord({ items: [] }), true);
    const { session } = scriptedSession([
      { assistant: [assistantMessage({ text: 's1', stopReason: 'length', id: 'seg-1' })] },
      { assistant: [assistantMessage({ text: 's2', stopReason: 'length', id: 'seg-2' })] },
      { assistant: [assistantMessage({ text: 's3', stopReason: 'length', id: 'seg-3' })] },
      { assistant: [assistantMessage({ text: 's4', stopReason: 'length', id: 'seg-4' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(turnEndOf(events)).toMatchObject({ outcome: 'incomplete' });
    expect(turnEndOf(events)!.reasons).toContain('output_limit_text');
    // The empty list is NOT migrated.
    expect(store.getRecord()!.status).toBe('active');
    expect(store.getRecord()!.stopReason).toBeUndefined();
    expect(env.updates.some(update => update.record.status === 'stopped')).toBe(false);
    expect(env.finalSnapshots).toHaveLength(1);
    expect(env.finalSnapshots[0]!.record.status).toBe('active');
    expect(env.finalSnapshots[0]!.record.items).toHaveLength(0);
  });
});

describe('POO-481 U3 review P1-b — 核验分支的 abort 复查 (drain 间隙)', () => {
  it('an abort landing in the drain gap of an all-done turn: no polo_plan_verify, no verifying status, list untouched, no 300s hang', async () => {
    const { env, store, hangVerify } = makePlanHarness(planRecord({
      items: [item('t1', 'write the intro', 'completed', true), item('t2', 'write the body', 'completed', true)],
    }), true);
    hangVerify(); // even a wedged verify must not matter — the request never goes out
    const { session, releaseDrain } = scriptedSession([
      { todo: [{ id: 't1', content: 'write the intro', status: 'completed' }, { id: 't2', content: 'write the body', status: 'completed' }], assistant: [assistantMessage({ text: 'all done', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId, { gateDrain: true });
    const { runtime, events } = harness(session, env, { clock: realTurnClock });
    const done = runtime.run();
    await new Promise(resolve => setTimeout(resolve, 30)); // the loop parks INSIDE drainTurnEvents
    expect(env.verifyRequests).toHaveLength(0);
    expect(statusesOf(events, 'verifying')).toHaveLength(0);

    const started = Date.now();
    const aborting = runtime.requestAbort(); // abort requested while still parked in the drain
    releaseDrain(); // …and the drain only completes afterwards
    await Promise.all([aborting, done]);
    expect(Date.now() - started).toBeLessThan(5_000); // no 300s-deadline hold on the next message

    expect(turnEndOf(events)).toMatchObject({ outcome: 'aborted' });
    expect(env.verifyRequests).toHaveLength(0); // P1-b ①: the plan exit never entered
    expect(statusesOf(events, 'verifying')).toHaveLength(0);
    expect(env.abandonedRequests).toHaveLength(0); // no wait was ever registered
    // aborted 不动状态: the completed list stays exactly as the todo left it.
    expect(store.getRecord()!.status).toBe('active');
    expect(store.getRecord()!.items.map(entry => entry.status)).toEqual(['completed', 'completed']);
    // The held reply still landed before the terminal.
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'all done' }]);
  });
});

describe('POO-481 U3 review P1 — 无 plan 回合的判定间隙 abort 保持 completed (POO-479 契约)', () => {
  // Pins the ORDER inside planCompletedExit: the no-plan gate must run BEFORE
  // the abort re-check. A plain turn (no deps.plan) whose abort lands in the
  // drain gap — after the events settled, before the completed judgment —
  // ends 'completed' (POO-479 terminal contract / 验收 2: no-plan turns are
  // byte-identical to the pre-plan runtime). If the two checks are ever
  // swapped back, checkAborted would finalize this turn 'aborted'.
  it('a no-deps.plan turn with the abort landing in the drain gap finalizes completed, not aborted', async () => {
    const { env, store } = makePlanHarness(null, false); // plan hooks exist but stay unused
    const { session, releaseDrain } = scriptedSession([
      { assistant: [assistantMessage({ text: 'plain reply', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId, { gateDrain: true });
    const { runtime, events } = harness(session, env, { clock: realTurnClock, noPlan: true });
    const done = runtime.run();
    await new Promise(resolve => setTimeout(resolve, 30)); // the loop parks INSIDE drainTurnEvents

    const aborting = runtime.requestAbort(); // the abort lands in the judgment gap
    releaseDrain(); // …and the drain only completes afterwards
    await Promise.all([aborting, done]);

    // THE PIN: the plain turn keeps the POO-479 'completed' terminal —
    // planCompletedExit passed through BEFORE looking at the abort.
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    // Zero plan machinery on the wire, as in the pre-plan runtime.
    expect(env.verifyRequests).toHaveLength(0);
    expect(env.finalSnapshots).toHaveLength(0);
    expect(env.abandonedRequests).toHaveLength(0);
    expect(statusesOf(events, 'verifying')).toHaveLength(0);
    // The reply still landed as one message_end before the terminal, then the
    // single turn-boundary agent_end (POO-479 event sequence).
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'plain reply' }]);
    const terminalIndex = events.findIndex(event => event.type === 'polo_turn_end');
    expect(events.slice(terminalIndex + 1).map(event => event.type)).toEqual(['agent_end']);
  });
});

describe('POO-481 U3 review P2 — split→列清单→纯文本的按段预算 (验收 7)', () => {
  it('after the split reminder the todo-created list resets the budget: the NEXT length continues (not a terminal)', async () => {
    const { env, store } = makePlanHarness(null, true); // no list yet — the model creates it after the split
    const twoSteps = [{ id: 't1', content: 'step one', status: 'pending' }, { id: 't2', content: 'step two', status: 'pending' }];
    const todoCallMessage = (): FakeMessage => ({
      role: 'assistant',
      content: [
        { type: 'text', text: 'breaking the rest into steps' },
        { type: 'toolCall', id: 'call-todo', name: 'todo', arguments: { todos: twoSteps } },
      ],
      stopReason: 'toolUse',
      id: 'todo-call',
    });
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 's1', stopReason: 'length', id: 'seg-1' })] },
      { assistant: [assistantMessage({ text: 's2', stopReason: 'length', id: 'seg-2' })] },
      { assistant: [assistantMessage({ text: 's3', stopReason: 'length', id: 'seg-3' })] },
      // The split segment: lists the steps through the todo tool, then keeps
      // writing — the snapshot applies BETWEEN tool_execution_start and end,
      // so only the END boundary sees the new open list.
      { todo: twoSteps, assistant: [todoCallMessage(), assistantMessage({ text: 's4', stopReason: 'length', id: 'seg-4' })] },
      { assistant: [assistantMessage({ text: 's5', stopReason: 'length', id: 'seg-5' })] },
      { assistant: [assistantMessage({ text: 's6', stopReason: 'length', id: 'seg-6' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    // The 4th continuation fires normally after the todo boundary (fresh
    // budget) — without the end-boundary reset it would be a terminal
    // incomplete right here.
    expect(reminderKinds(reminders)).toEqual(['continue', 'continue', 'plan-split', 'continue', 'continue', 'plan-split']);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'incomplete' });
    expect(turnEndOf(events)!.auto).toMatchObject({ continuations: 6 });
    // The todo-created list exists (fresh id, two pending steps) and — composed
    // with P1-a — the non-autonomous terminal stopped it.
    const record = store.getRecord()!;
    expect(record.id).not.toBe('plan-seed-1');
    expect(record.items.map(entry => [entry.id, entry.status])).toEqual([['t1', 'pending'], ['t2', 'pending']]);
    expect(record.status).toBe('stopped');
    expect(record.stopReason).toBe('incomplete');
  });
});

describe('POO-481 U3 review — 持有门不持有的钉 (无进展停)', () => {
  it('an adopted rounds-exhausted list: the run-final stop flows LIVE (no hold), the list stops no_progress', async () => {
    const { env, store } = makePlanHarness(planRecord({ noProgressRounds: 2 }), true);
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'still no progress', stopReason: 'stop', id: 'seg-1' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(reminders).toHaveLength(0);
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).stopReason).toBe('stop');
    // Same hold-gate mutation pin as the awaiting case: a wrongly-held
    // no-progress stop would release through the merge layer and synthesize
    // the anchor.
    expect(events.filter(event => event.type === 'pi_turn_anchor')).toHaveLength(0);
    expect(store.getRecord()!.status).toBe('stopped');
    expect(store.getRecord()!.stopReason).toBe('no_progress');
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(turnEndOf(events)!.reasons).toContain('plan_no_progress');
  });
});

describe('POO-481 U3 review — trace 行上限 (PLAN_LIMITS.trace=40)', () => {
  it('a long tool-boundary continuation chain records far more rows than are kept: the trace is capped at 40', async () => {
    const { env, store } = makePlanHarness(planRecord(), true);
    const toolCallMessage = (id: string): FakeMessage => ({
      role: 'assistant',
      content: [{ type: 'text', text: `wrote ${id}` }, { type: 'toolCall', id, name: 'write', arguments: { path: 'x' } }],
      stopReason: 'toolUse',
      id,
    });
    const runs = Array.from({ length: 45 }, (_, index) => ({
      assistant: [toolCallMessage(`call-${index}`), assistantMessage({ text: `p${index}`, stopReason: 'length', id: `len-${index}` })],
    }));
    const { session, reminders } = scriptedSession(runs, store, env.turnId);
    const { runtime } = harness(session, env);
    await runtime.run();

    // Every tool boundary reset the per-segment budget, so the chain ran well
    // past 40 continuation trace rows…
    expect(reminders.length).toBeGreaterThan(40);
    expect(reminders.every(reminder => ['continue', 'plan-split'].includes(reminderKinds([reminder])[0]!))).toBe(true);
    // …and the record kept exactly the LAST 40.
    const trace = store.getRecord()!.trace;
    expect(trace).toHaveLength(40);
    expect(trace.every(row => row.kind === 'continue')).toBe(true);
  });
});

describe('POO-481 U3 review — 无 plan 字段 + 存量清单的续写路径 (recordPlanTrace 门控)', () => {
  it('a continuation turn WITHOUT the plan field: plain text continuations run, but no trace row / update / snapshot ever reaches the wire', async () => {
    const { env, store } = makePlanHarness(planRecord(), false); // adopted list, continuation false
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'x1', stopReason: 'length', id: 'seg-1' })] },
      { assistant: [assistantMessage({ text: 'x2', stopReason: 'length', id: 'seg-2' })] },
      { assistant: [assistantMessage({ text: 'x3', stopReason: 'length', id: 'seg-3' })] },
      { assistant: [assistantMessage({ text: 'x4', stopReason: 'length', id: 'seg-4' })] },
    ], store, env.turnId);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    // The continuation machinery itself is the pre-plan behaviour (autoContinue
    // is not plan-gated): 3 plain continuations, then the budget terminal.
    expect(reminderKinds(reminders)).toEqual(['continue', 'continue', 'continue']);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'incomplete' });
    // …but the PLAN side stays byte-silent (review 建议4 gating): every trace
    // write would bump the revision and emit polo_plan_update — events the
    // no-plan baseline never sent.
    expect(env.updates).toHaveLength(0);
    expect(store.getRecord()!.trace).toHaveLength(0);
    expect(store.getRecord()!.status).toBe('active');
    expect(store.getRecord()!.noProgressRounds).toBe(0);
    expect(env.finalSnapshots).toHaveLength(0);
    expect(env.verifyRequests).toHaveLength(0);
  });
});
