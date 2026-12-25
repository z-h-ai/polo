import { afterEach, describe, expect, it, mock } from 'bun:test';
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import { realTurnClock, type TurnClock } from './turn-state-machine.ts';
import { TURN_REMINDER_CUSTOM_TYPE } from './reminders.ts';

/**
 * POO-534 — the pre-delivery check parking point (出场② 的新停泊点,
 * plan §3.6), against the REAL turn-runtime orchestration with a scripted
 * session (the same 写法 as the plan tests).
 *
 * Card contracts pinned here:
 *  - 达到门槛 (substantialOutputMinBytes / generate_app) 的自主 stop 被扣住:
 *    `message_end` / `turn_end` / `agent_end` 全部扣到核对结束后再放
 *    （收尾边界）；`message_update` 的正文增量照常转发（H1）;
 *  - `polo_pre_deliver_verify { requestId, writtenPaths, replyExcerpt,
 *    waitMs }` 的 wire 形状；等待期限 = `preDeliverVerifyTimeoutMs`;
 *  - 每次停泊只跑一次核对；不过 → `pre-deliver-failed` 隐藏提醒回主人改
 *    → 改完再次停泊再核一次；第二次仍不过 → 放行（FR-17，reasons
 *    pre_deliver_check_failed）;
 *  - skipped (ok:false / ok+passed) → 放行;
 *  - 核对等待超时 (preDeliverVerifyTimeoutMs) → 放行（FR-24 自查兜底端）;
 *  - 没达到门槛的回合不触发（NP-15～17）;
 *  - 有清单的回合（plan loop active）不走新停泊点（结构互斥）;
 *  - 旗标关闭（preDeliverCheck=false）与门槛不命中时，事件序列与现状
 *    逐字节一致（含 text_delta / message_update 增量）.
 */

// bun's mock.module swaps the shared flags module BEFORE turn-runtime.ts is
// imported; every test mutates the SAME object the runtime reads (same
// pattern as turn-runtime.plan.test.ts).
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

interface ScriptedRun {
  assistant: FakeMessage[];
  /** Deltas streamed during the run (message_update — the H1 body path). */
  deltas?: Array<Record<string, unknown>>;
  /** A custom message_end emitted before the run's assistant (the reminder). */
  reminder?: FakeMessage;
}

interface PreDeliverHarness {
  verifyRequests: Array<{ requestId: string; writtenPaths: string[]; replyExcerpt?: string; waitMs: number }>
  abandonedRequests: string[]
  turnId: string
  preDeliver: NonNullable<Parameters<typeof createTurnRuntime>[0]['preDeliver']>
}

function makePreDeliverHarness(turnId = 'pre-deliver-turn'): {
  env: PreDeliverHarness
  setActive: (active: boolean) => void
  setWrittenPaths: (paths: string[]) => void
  setResponse: (response: { ok: boolean; verdict?: unknown; error?: string } | 'hang' | null) => void
} {
  const env: PreDeliverHarness = {
    verifyRequests: [],
    abandonedRequests: [],
    turnId,
    preDeliver: {
      preDeliverActive: () => active,
      writtenPaths: () => writtenPaths,
      preDeliverVerify: (requestId, payload) => {
        env.verifyRequests.push({ requestId, ...payload });
        if (response === 'hang') return new Promise(() => { });
        if (response === null) return new Promise(() => { });
        return Promise.resolve(response);
      },
      preDeliverVerifyAbandoned: requestId => { env.abandonedRequests.push(requestId); },
    },
  };
  let active = false;
  let writtenPaths: string[] = [];
  let response: { ok: boolean; verdict?: unknown; error?: string } | 'hang' | null = { ok: false, error: 'verification not configured in this unit' };
  return {
    env,
    setActive: value => { active = value; },
    setWrittenPaths: paths => { writtenPaths = paths; },
    setResponse: value => { response = value; },
  };
}

function scriptedSession(runs: ScriptedRun[], options: { failReminderSends?: boolean } = {}) {
  const state = { messages: [] as AgentMessage[] };
  let subscriber: ((event: unknown) => void) | null = null;
  let runIndex = 0;
  const reminders: Array<{ message: FakeMessage; options: FakeMessage }> = [];

  const emitRun = (run: ScriptedRun): void => {
    subscriber?.({ type: 'agent_start' });
    subscriber?.({ type: 'turn_start' });
    if (run.reminder) {
      subscriber?.({ type: 'message_start', message: run.reminder });
      subscriber?.({ type: 'message_end', message: run.reminder });
    }
    for (const delta of run.deltas ?? []) {
      subscriber?.(delta);
    }
    for (const message of run.assistant) {
      subscriber?.({ type: 'message_start', message });
      subscriber?.({ type: 'message_end', message });
      state.messages.push(message as unknown as AgentMessage);
      for (const block of (Array.isArray(message.content) ? message.content : []) as Array<{ type?: string; id?: string; name?: string }>) {
        if (block?.type === 'toolCall') {
          subscriber?.({ type: 'tool_execution_start', id: `exec-${block.id ?? 'x'}`, name: block.name ?? 'tool', callId: block.id });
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
      const run = nextRun();
      if (run) emitRun(run);
    },
    abort: async () => {
      const run = nextRun();
      if (run) emitRun({ ...run, assistant: run.assistant.map(message => ({ ...message, stopReason: 'aborted' })) });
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

function harness(session: Parameters<typeof createTurnRuntime>[0]['session'], env: PreDeliverHarness, options: {
  params?: Record<string, number>;
  clock?: TurnClock;
  /** Wire a live plan loop (deps.plan with a continuation-active store stub). */
  withPlan?: boolean;
} = {}) {
  const events: Array<Record<string, unknown>> = [];
  const runtime = createTurnRuntime({
    session,
    turnId: env.turnId,
    userMessage: 'hello',
    emitEvent: event => events.push(event),
    forwardEvent: event => events.push(event as unknown as Record<string, unknown>),
    emitError: () => { },
    reserveTokens: () => 16_384,
    compactionChain: { run: async operation => operation() },
    ...(options.withPlan
      ? {
          // A LIVE plan loop (continuationActive true) with a non-empty list:
          // the plan gate owns the parking, the pre-deliver gate must stay
          // out of the way (structural mutual exclusion).
          plan: {
            continuationActive: () => true,
            getRecord: () => ({
              id: 'seed', status: 'active', objective: 'obj', revision: 1,
              items: [{ id: 't1', content: 'done step', status: 'completed', credited: true }],
              noProgressRounds: 0, verificationFailures: 0, trace: [], writtenPaths: [], facts: [],
              createdAt: 1, updatedAt: 1, turnId: 'turn-0',
            }),
            setStatus: () => { },
            countNoProgressRound: () => 0,
            reopenVerificationFailures: () => ({ items: [], reopened: 0 }),
            recordTrace: () => { },
            planVerify: () => Promise.resolve({ ok: true, verdict: { overall: 'passed', items: [{ id: 't1', passed: true }] } }),
            emitFinalSnapshot: () => { },
          },
        }
      : {}),
    preDeliver: env.preDeliver,
    params: {
      firstEventTimeoutMs: 30_000,
      streamIdleTimeoutMs: 600_000,
      compactResendStartTimeoutMs: 10_000,
      drainDeadlineMs: 10_000,
      compactionDeadlineMs: 300_000,
      planVerifyTimeoutMs: 300_000,
      preDeliverVerifyTimeoutMs: 300_000,
      ...options.params,
    },
    clock: options.clock ?? fakeClock(),
    debug: () => { },
  });
  // session-server wires the SDK subscriber through the runtime's gate.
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
}): FakeMessage => {
  const content: FakeMessage[] = [];
  if (overrides.text) content.push(textBlock(overrides.text));
  return {
    role: 'assistant',
    content,
    stopReason: overrides.stopReason ?? 'stop',
    id: overrides.id ?? `msg-${Math.random().toString(36).slice(2, 8)}`,
  };
};

const deltaEvent = (id: string, text: string): Record<string, unknown> => ({
  type: 'message_update',
  id,
  message: { role: 'assistant', id, content: [{ type: 'text', text }] },
});

const turnEndOf = (events: Array<Record<string, unknown>>) =>
  events.find(event => event.type === 'polo_turn_end') as
    { outcome: string; reasons: string[]; auto: Record<string, number> } | undefined;

const assistantEndsOf = (events: Array<Record<string, unknown>>) =>
  events.filter(event => event.type === 'message_end' && (event.message as FakeMessage | undefined)?.role === 'assistant');

const statusesOf = (events: Array<Record<string, unknown>>, phase: string) =>
  events.filter(event => event.type === 'polo_turn_status' && event.phase === phase);

const reminderKinds = (reminders: Array<{ message: FakeMessage }>) =>
  reminders.map(reminder => (reminder.message.details as { kind?: string } | undefined)?.kind);

const FAIL_VERDICT = {
  overall: 'failed',
  issues: [{ kind: 'not_done' as const, detail: 'the second section is missing', sources: ['report.md'] }],
  summary: 'incomplete',
};
const PASS_VERDICT = { overall: 'passed', issues: [], summary: 'ok' };

// ---------------------------------------------------------------------------
// The parking point.
// ---------------------------------------------------------------------------

describe('POO-534 — the pre-delivery parking point (plan §3.6)', () => {
  it('threshold met: the autonomous stop is HELD, one check runs, pass → completed with the reply released', async () => {
    const { env, setActive, setWrittenPaths, setResponse } = makePreDeliverHarness();
    setActive(true);
    setWrittenPaths(['/tmp/report.md']);
    setResponse({ ok: true, verdict: PASS_VERDICT });
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'the report is ready', id: 'seg-1' })] },
    ]);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(env.verifyRequests).toHaveLength(1);
    expect(env.verifyRequests[0]!.requestId).toBe(`${env.turnId}:pre-deliver-1`);
    expect(env.verifyRequests[0]!.writtenPaths).toEqual(['/tmp/report.md']);
    expect(env.verifyRequests[0]!.replyExcerpt).toBe('the report is ready');
    // waitMs rides the request (the worker's own resolved deadline).
    expect(env.verifyRequests[0]!.waitMs).toBe(300_000);
    // The verifying status went out exactly once.
    expect(statusesOf(events, 'verifying')).toHaveLength(1);
    // ONE held reply released at finalize (message_end → turn boundary → polo_turn_end → agent_end).
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'the report is ready' }]);
    const terminalIndex = events.findIndex(event => event.type === 'polo_turn_end');
    expect(events.slice(0, terminalIndex).map(event => event.type)).toContain('turn_end');
    expect(events.slice(terminalIndex + 1).map(event => event.type)).toEqual(['agent_end']);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(reminders).toHaveLength(0);
  });

  it('H1: message_update body deltas flow through LIVE while the reply is parked', async () => {
    const { env, setActive, setWrittenPaths, setResponse } = makePreDeliverHarness();
    setActive(true);
    setWrittenPaths(['/tmp/report.md']);
    setResponse({ ok: true, verdict: PASS_VERDICT });
    const deltas = [deltaEvent('seg-1', 'the '), deltaEvent('seg-1', 'report '), deltaEvent('seg-1', 'is ready')];
    const { session } = scriptedSession([
      { deltas, assistant: [assistantMessage({ text: 'the report is ready', id: 'seg-1' })] },
    ]);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    // The deltas reached the main process BEFORE the terminal (live, not buffered).
    const terminalIndex = events.findIndex(event => event.type === 'polo_turn_end');
    const forwardedDeltas = events.slice(0, terminalIndex).filter(event => event.type === 'message_update');
    expect(forwardedDeltas).toHaveLength(3);
    expect(forwardedDeltas).toEqual(deltas);
  });

  it('first round fails: ONE pre-deliver-failed reminder, then the SECOND parking checks again; second fail releases (FR-17)', async () => {
    const { env, setActive, setWrittenPaths, setResponse } = makePreDeliverHarness();
    setActive(true);
    setWrittenPaths(['/tmp/report.md']);
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'draft one', id: 'seg-1' })] },
      // The fix run after the reminder (its stop is captured by the merge —
      // the second check parks on the merged buffer).
      { assistant: [assistantMessage({ text: 'draft one fixed', id: 'seg-2' })] },
    ]);
    setResponse({ ok: true, verdict: FAIL_VERDICT });
    // The second check passes… — use a queue of responses instead: fail then fail.
    const responses = [
      { ok: true, verdict: FAIL_VERDICT },
      { ok: true, verdict: FAIL_VERDICT },
    ];
    env.preDeliver.preDeliverVerify = (requestId, payload) => {
      env.verifyRequests.push({ requestId, ...payload });
      return Promise.resolve(responses.shift() ?? { ok: true, verdict: PASS_VERDICT });
    };
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(env.verifyRequests).toHaveLength(2);
    expect(env.verifyRequests[0]!.requestId).toBe(`${env.turnId}:pre-deliver-1`);
    expect(env.verifyRequests[1]!.requestId).toBe(`${env.turnId}:pre-deliver-2`);
    // The FIRST reply parked (released only at finalize), the fix run merged in.
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'draft onedraft one fixed' }]);
    expect(reminderKinds(reminders)).toEqual(['pre-deliver-failed']);
    const reminderMessage = reminders[0]!.message;
    expect(reminderMessage.display).toBe(false);
    expect(reminderMessage.customType).toBe(TURN_REMINDER_CUSTOM_TYPE);
    expect(reminderMessage.content).toContain('- [not_done] the second section is missing (source: report.md)');
    // FR-17: the second failure releases WITH the trace.
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(turnEndOf(events)!.reasons).toContain('pre_deliver_check_failed');
  });

  it('first round fails, second passes → completed without a trace (the 两轮 rhythm)', async () => {
    const { env, setActive, setWrittenPaths } = makePreDeliverHarness();
    setActive(true);
    setWrittenPaths(['/tmp/report.md']);
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'draft one', id: 'seg-1' })] },
      { assistant: [assistantMessage({ text: 'draft one fixed', id: 'seg-2' })] },
    ]);
    const responses = [
      { ok: true, verdict: FAIL_VERDICT },
      { ok: true, verdict: PASS_VERDICT },
    ];
    env.preDeliver.preDeliverVerify = (requestId, payload) => {
      env.verifyRequests.push({ requestId, ...payload });
      return Promise.resolve(responses.shift() ?? { ok: true, verdict: PASS_VERDICT });
    };
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(env.verifyRequests).toHaveLength(2);
    expect(reminderKinds(reminders)).toEqual(['pre-deliver-failed']);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(turnEndOf(events)!.reasons).not.toContain('pre_deliver_check_failed');
  });

  it('skipped (ok:true + passed with a marker) releases without a reminder', async () => {
    const { env, setActive, setWrittenPaths, setResponse } = makePreDeliverHarness();
    setActive(true);
    setWrittenPaths(['/tmp/report.md']);
    setResponse({ ok: true, verdict: { overall: 'passed', issues: [], summary: 'skipped (budget)', skipped: 'budget' } });
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'the report is ready', id: 'seg-1' })] },
    ]);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(env.verifyRequests).toHaveLength(1);
    expect(reminders).toHaveLength(0);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    expect(turnEndOf(events)!.reasons).not.toContain('pre_deliver_check_failed');
  });

  it('ok:false (check error) releases the reply', async () => {
    const { env, setActive, setWrittenPaths, setResponse } = makePreDeliverHarness();
    setActive(true);
    setWrittenPaths(['/tmp/report.md']);
    setResponse({ ok: false, error: 'check brain timed out' });
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'the report is ready', id: 'seg-1' })] },
    ]);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(env.verifyRequests).toHaveLength(1);
    expect(reminders).toHaveLength(0);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
  });

  it('the wait deadline (preDeliverVerifyTimeoutMs) releases the reply (real clock, tightened)', async () => {
    const { env, setActive, setWrittenPaths } = makePreDeliverHarness();
    setActive(true);
    setWrittenPaths(['/tmp/report.md']);
    const { session, reminders } = scriptedSession([
      { assistant: [assistantMessage({ text: 'the report is ready', id: 'seg-1' })] },
    ]);
    env.preDeliver.preDeliverVerify = (requestId, payload) => {
      env.verifyRequests.push({ requestId, ...payload });
      return new Promise(() => { }); // hangs forever
    };
    const { runtime, events } = harness(session, env, { params: { preDeliverVerifyTimeoutMs: 80 }, clock: realTurnClock });
    const started = Date.now();
    await runtime.run();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(env.verifyRequests).toHaveLength(1);
    expect(reminders).toHaveLength(0);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    // FR-24 自查兜底端: the timeout is on the terminal as a reason.
    expect(turnEndOf(events)!.reasons).toContain('pre_deliver_verify_timeout');
    // The give-up reached the wire (resolver drop).
    expect(env.abandonedRequests).toEqual([`${env.turnId}:pre-deliver-1`]);
  });

  it('a run-final stop carrying a toolCall block does NOT park (only the autonomous tool-free stop does)', async () => {
    const { env, setActive, setWrittenPaths } = makePreDeliverHarness();
    setActive(true);
    setWrittenPaths(['/tmp/report.md']);
    const withToolCall = {
      role: 'assistant',
      content: [textBlock('writing the report'), { type: 'toolCall', id: 'call-1', name: 'generate_app' }],
      stopReason: 'stop',
      id: 'seg-1',
    };
    const { session } = scriptedSession([
      { assistant: [withToolCall] },
    ]);
    const { runtime, events } = harness(session, env);
    await runtime.run();
    // The toolCall stop flowed through live (the model is still working) — no
    // parking, no check, no verifying status.
    expect(env.verifyRequests).toHaveLength(0);
    expect(statusesOf(events, 'verifying')).toHaveLength(0);
    const forwarded = events.filter(event => event.type === 'message_end' && (event.message as FakeMessage | undefined)?.role === 'assistant');
    expect(forwarded).toHaveLength(1);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
  });

  it('an abort during the check wait finalizes aborted with the reply released', async () => {
    const { env, setActive, setWrittenPaths } = makePreDeliverHarness();
    setActive(true);
    setWrittenPaths(['/tmp/report.md']);
    const { session } = scriptedSession([
      { assistant: [assistantMessage({ text: 'the report is ready', id: 'seg-1' })] },
    ]);
    env.preDeliver.preDeliverVerify = (requestId, payload) => {
      env.verifyRequests.push({ requestId, ...payload });
      return new Promise(() => { }); // hangs — the user stops the turn
    };
    const { runtime, events } = harness(session, env, { clock: realTurnClock });
    const done = runtime.run();
    await new Promise(resolve => setTimeout(resolve, 30)); // the loop parks in the check wait
    expect(env.verifyRequests).toHaveLength(1);
    await runtime.requestAbort();
    await done;

    expect(turnEndOf(events)).toMatchObject({ outcome: 'aborted' });
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect(env.abandonedRequests).toEqual([`${env.turnId}:pre-deliver-1`]);
  });
});

// ---------------------------------------------------------------------------
// The gates that keep the turn at the 现状 (NP-15～17, 互斥, 旗标).
// ---------------------------------------------------------------------------

describe('POO-534 — the pre-delivery gates (no threshold / plan loop / flag)', () => {
  const singleStop = (): ScriptedRun[] => [
    { assistant: [assistantMessage({ text: 'a short answer', id: 'seg-1' })] },
  ];

  it('NP-15～17: below the threshold the turn ends exactly like the现状 — no request, no hold', async () => {
    const { env, setActive, setWrittenPaths } = makePreDeliverHarness();
    setActive(false); // threshold NOT met (small turn)
    setWrittenPaths([]);
    const { session, reminders } = scriptedSession(singleStop());
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(env.verifyRequests).toHaveLength(0);
    expect(reminders).toHaveLength(0);
    expect(statusesOf(events, 'verifying')).toHaveLength(0);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'a short answer' }]);
  });

  it('有清单的回合（plan loop active）不走新停泊点 — the plan gate owns the parking', async () => {
    const { env, setActive, setWrittenPaths, setResponse } = makePreDeliverHarness();
    setActive(true);
    setWrittenPaths(['/tmp/report.md']);
    setResponse({ ok: true, verdict: PASS_VERDICT });
    const { session } = scriptedSession(singleStop());
    const { runtime, events } = harness(session, env, { withPlan: true });
    await runtime.run();

    // The plan verify wire ran (the plan loop's parking), NOT the pre-deliver wire.
    expect(env.verifyRequests).toHaveLength(0);
    expect(statusesOf(events, 'verifying')).toHaveLength(1); // the plan loop's verifying status
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
  });

  it('flag off (preDeliverCheck=false): byte-for-byte the现状, threshold or not', async () => {
    const buildEvents = (thresholdMet: boolean): Array<Record<string, unknown>> => {
      const { env, setActive, setWrittenPaths } = makePreDeliverHarness();
      setActive(thresholdMet);
      setWrittenPaths(thresholdMet ? ['/tmp/report.md'] : []);
      flags.preDeliverCheck = false;
      const { session } = scriptedSession([
        {
          deltas: [deltaEvent('seg-1', 'a short '), deltaEvent('seg-1', 'answer')],
          assistant: [assistantMessage({ text: 'a short answer', id: 'seg-1' })],
        },
      ]);
      const { runtime, events } = harness(session, env);
      void runtime.run();
      return events;
    };

    const offWithThreshold = buildEvents(true);
    const offWithoutThreshold = buildEvents(false);
    // Both runs are byte-for-byte identical — the flag OFF is the现状,
    // threshold state is irrelevant when the parking is disarmed.
    expect(JSON.stringify(offWithThreshold)).toBe(JSON.stringify(offWithoutThreshold));
    // And the wire never saw a request.
    // (fresh harness per build — verify via a third run with an explicit probe)
    const { env, setActive, setWrittenPaths } = makePreDeliverHarness();
    setActive(true);
    setWrittenPaths(['/tmp/report.md']);
    flags.preDeliverCheck = false;
    const { session } = scriptedSession(singleStop());
    const { runtime, events } = harness(session, env);
    await runtime.run();
    expect(env.verifyRequests).toHaveLength(0);
    expect(statusesOf(events, 'verifying')).toHaveLength(0);
  });

  it('threshold met + flag ON still matches the现状 event SEQUENCE for deltas (H1 byte-parity with flag off)', async () => {
    const runWith = (flagOn: boolean): Array<Record<string, unknown>> => {
      const { env, setActive, setWrittenPaths, setResponse } = makePreDeliverHarness();
      setActive(true);
      setWrittenPaths(['/tmp/report.md']);
      setResponse({ ok: true, verdict: PASS_VERDICT });
      flags.preDeliverCheck = flagOn;
      const { session } = scriptedSession([
        {
          deltas: [deltaEvent('seg-1', 'the '), deltaEvent('seg-1', 'report')],
          assistant: [assistantMessage({ text: 'the report', id: 'seg-1' })],
        },
      ]);
      const { runtime, events } = harness(session, env);
      void runtime.run();
      return events.filter(event => event.type === 'message_update');
    };
    // The body deltas are byte-identical whether the check parked the
    // boundaries or not — 正文增量照常转发 is the H1 assertion.
    expect(JSON.stringify(runWith(true))).toBe(JSON.stringify(runWith(false)));
  });
});
