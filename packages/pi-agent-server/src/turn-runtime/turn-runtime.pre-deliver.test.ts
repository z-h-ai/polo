import { afterEach, describe, expect, it, mock } from 'bun:test';
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import { realTurnClock, type TurnClock } from './turn-state-machine.ts';
import { TURN_REMINDER_CUSTOM_TYPE } from './reminders.ts';
import { createTurnOutputState, noteReadishObservation, noteSuccessfulWrite, substantialOutputMet } from '../../../shared/src/agent/delegate/turn-output.ts';
import { resolveDelegateRuntimeParams } from '../../../shared/src/agent/delegate/runtime-params.ts';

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
    // 阻塞 4 裁决落点（FR-17）： TWO reminders — the round-1 fix reminder
    // AND the final remaining-issues reminder (the model must state what
    // remains unfixed in its reply; no third check runs).
    expect(reminderKinds(reminders)).toEqual(['pre-deliver-failed', 'pre-deliver-failed']);
    const firstReminder = reminders[0]!.message;
    expect(firstReminder.display).toBe(false);
    expect(firstReminder.customType).toBe(TURN_REMINDER_CUSTOM_TYPE);
    expect(firstReminder.content).toContain('- [not_done] the second section is missing (source: report.md)');
    expect(firstReminder.content).not.toContain('second and final check');
    const finalReminder = reminders[1]!.message;
    expect(finalReminder.display).toBe(false);
    expect(finalReminder.content).toContain('- [not_done] the second section is missing (source: report.md)');
    expect(finalReminder.content).toContain('This was the second and final check — it will NOT run again.');
    expect(finalReminder.content).toContain('state plainly which of these problems remain unfixed');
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

describe('POO-534 — the pre-delivery gates (no threshold / plan loop / flag / autoContinue)', () => {
  const singleStop = (): ScriptedRun[] => [
    { assistant: [assistantMessage({ text: 'a short answer', id: 'seg-1' })] },
  ];

  /**
   * 阻塞 2 的真实门槛计算：the tracker state is built by the SAME shared
   * pure accounting the worker wrapper feeds (turn-output.ts) — no injected
   * `preDeliverActive:false`. Three NP-15～17 shapes:
   *  - a small one-line Edit to a ≥4KB file (the on-disk size no longer
   *    counts — NP-16 stays below the threshold);
   *  - a substantial Edit (new text ≥ threshold);
   *  - a brand-new substantial Write.
   */
  function trackedHarness(options: { edits?: Array<{ toolName: string; args: Record<string, unknown>; isError?: boolean }>; reads?: number; generateApp?: boolean }): {
    env: PreDeliverHarness
    verifyRequests: PreDeliverHarness['verifyRequests']
  } {
    const state = createTurnOutputState();
    for (const edit of options.edits ?? []) {
      if (edit.isError) continue;
      noteSuccessfulWrite(state, edit.toolName, edit.args);
    }
    for (let index = 0; index < options.reads ?? 0; index++) {
      noteReadishObservation(state, 'Read', { file_path: `/ws/read-${index}.md` });
    }
    if (options.generateApp) state.generateAppCalled = true;
    const { env } = makePreDeliverHarness();
    env.preDeliver.preDeliverActive = () => substantialOutputMet(state, resolveDelegateRuntimeParams().substantialOutputMinBytes);
    env.preDeliver.writtenPaths = () => [...state.writtenPaths];
    return { env, verifyRequests: env.verifyRequests };
  }

  it('NP-16（真实计算）: a ≥4KB file with a ONE-LINE edit stays below the threshold — no parking, no request', async () => {
    const bigExisting = 'x'.repeat(6_000);
    const { env, verifyRequests } = trackedHarness({
      // Pi SDK 0.73.1 的真实 edit 形状：path + edits[{oldText,newText}]。
      edits: [{ toolName: 'Edit', args: { path: '/ws/big.md', edits: [{ oldText: 'a', newText: 'b' }] } }],
    });
    expect(env.preDeliver.preDeliverActive()).toBe(false); // 本回合写入字节 = 1，盘上 6KB 不计
    const { session, reminders } = scriptedSession(singleStop());
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(verifyRequests).toHaveLength(0);
    expect(reminders).toHaveLength(0);
    expect(statusesOf(events, 'verifying')).toHaveLength(0);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
  });

  it('NP-15～17（真实计算）: a substantial Edit / a brand-new Write crosses the threshold — the parking fires', async () => {
    {
      const { env, verifyRequests } = trackedHarness({
        edits: [{ toolName: 'Edit', args: { path: '/ws/report.md', edits: [{ oldText: 'a', newText: 'c'.repeat(5_000) }] } }],
      });
      expect(env.preDeliver.preDeliverActive()).toBe(true);
      const { session } = scriptedSession(singleStop());
      const { runtime } = harness(session, env);
      await runtime.run();
      expect(verifyRequests).toHaveLength(1);
    }
    {
      const { env, verifyRequests } = trackedHarness({
        edits: [{ toolName: 'Write', args: { file_path: '/ws/new.md', content: 'c'.repeat(5_000) } }],
      });
      expect(env.preDeliver.preDeliverActive()).toBe(true);
      const { session } = scriptedSession(singleStop());
      const { runtime } = harness(session, env);
      await runtime.run();
      expect(verifyRequests).toHaveLength(1);
    }
  });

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

  it('阻塞 5: autoContinue=false → the parking never fires (the order contract needs the merge machinery)', async () => {
    const { env, setActive, setWrittenPaths } = makePreDeliverHarness();
    setActive(true);
    setWrittenPaths(['/tmp/report.md']);
    flags.autoContinue = false;
    const { session, reminders } = scriptedSession(singleStop());
    const { runtime, events } = harness(session, env);
    await runtime.run();

    expect(env.verifyRequests).toHaveLength(0);
    expect(reminders).toHaveLength(0);
    expect(statusesOf(events, 'verifying')).toHaveLength(0);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
    // The turn_end went out (live flow — no auto-continue holding).
    expect(events.some(event => event.type === 'turn_end')).toBe(true);
  });

  it('阻塞 6（真 diff）: flag ON (check passes) vs a BASELINE with no preDeliver deps — the ONLY event difference is the added verifying status', async () => {
    const scripted = (): ScriptedRun[] => [
      {
        deltas: [deltaEvent('seg-1', 'the report')],
        assistant: [assistantMessage({ text: 'the report', id: 'seg-1' })],
      },
    ];
    // Baseline: the SAME runtime, NO preDeliver deps (the parking is inert —
    // exactly the现状 wiring for sessions without the feature).
    const baselineEvents = (): Array<Record<string, unknown>> => {
      const { session } = scriptedSession(scripted());
      const events: Array<Record<string, unknown>> = [];
      const runtime = createTurnRuntime({
        session,
        turnId: 'diff-turn',
        userMessage: 'hello',
        emitEvent: event => events.push(event),
        forwardEvent: event => events.push(event as unknown as Record<string, unknown>),
        emitError: () => { },
        reserveTokens: () => 16_384,
        compactionChain: { run: async operation => operation() },
        params: {
          firstEventTimeoutMs: 30_000, streamIdleTimeoutMs: 600_000, compactResendStartTimeoutMs: 10_000,
          drainDeadlineMs: 10_000, compactionDeadlineMs: 300_000, planVerifyTimeoutMs: 300_000, preDeliverVerifyTimeoutMs: 300_000,
        },
        clock: fakeClock(),
        debug: () => { },
      });
      session.subscribe(event => {
        if (runtime.observe(event as never)) events.push(event as Record<string, unknown>);
      });
      return runtime.run().then(() => events);
    };
    const withCheckEvents = async (): Promise<Array<Record<string, unknown>>> => {
      const { env, setActive, setWrittenPaths, setResponse } = makePreDeliverHarness('diff-turn');
      setActive(true);
      setWrittenPaths(['/tmp/report.md']);
      setResponse({ ok: true, verdict: PASS_VERDICT });
      const { session } = scriptedSession(scripted());
      const { runtime, events } = harness(session, env);
      await runtime.run();
      return events;
    };

    const baseline = await baselineEvents();
    const withCheck = await withCheckEvents();
    // 阻塞 6: the ONLY event-sequence difference is the added verifying
    // status (inserted after message_start) plus the release machinery's
    // pi_turn_anchor — in PRODUCTION the baseline carries the same anchor
    // (handleSessionEvent emits it after every assistant message_end; the
    // scripted fixture does not), so the anchor is the hold path's faithful
    // substitute, not an extra. Skeleton comparison:
    const skeleton = (events: Array<Record<string, unknown>>): string[] =>
      events.map(event => (event.type === 'polo_turn_status' ? `status:${event.phase}` : String(event.type)));
    expect(skeleton(baseline)).toEqual(['agent_start', 'turn_start', 'message_update', 'message_start', 'message_end', 'turn_end', 'polo_turn_end', 'agent_end']);
    expect(skeleton(withCheck)).toEqual(['agent_start', 'turn_start', 'message_update', 'message_start', 'status:verifying', 'message_end', 'pi_turn_anchor', 'turn_end', 'polo_turn_end', 'agent_end']);
    // The HELD reply's released message_end is byte-identical in CONTENT to
    // the baseline's live message_end (verbatim-equivalent release, H1).
    const baselineEnd = baseline.find(event => event.type === 'message_end') as { message: FakeMessage };
    const withCheckEnd = withCheck.find(event => event.type === 'message_end') as { message: FakeMessage };
    expect(JSON.stringify(withCheckEnd.message)).toBe(JSON.stringify(baselineEnd.message));
    // The body deltas are identical on both runs, and each precedes its
    // run's terminal (nothing buffered away).
    const baselineDeltas = baseline.filter(event => event.type === 'message_update');
    const withCheckDeltas = withCheck.filter(event => event.type === 'message_update');
    expect(JSON.stringify(withCheckDeltas)).toBe(JSON.stringify(baselineDeltas));
    expect(withCheckDeltas.length).toBeGreaterThanOrEqual(1);
  });

  it('顺手 1（三轮补回）: flag OFF (preDeliverCheck=false) vs the no-preDeliver-deps BASELINE — full skeleton byte-identical', async () => {
    const scripted = (): ScriptedRun[] => [
      {
        deltas: [deltaEvent('seg-1', 'the report')],
        assistant: [assistantMessage({ text: 'the report', id: 'seg-1' })],
      },
    ];
    const runWith = (wiring: 'off' | 'baseline'): Promise<Array<Record<string, unknown>>> => {
      const { session } = scriptedSession(scripted());
      const events: Array<Record<string, unknown>> = [];
      if (wiring === 'off') flags.preDeliverCheck = false;
      const runtime = createTurnRuntime({
        session,
        turnId: 'off-diff-turn',
        userMessage: 'hello',
        emitEvent: event => events.push(event),
        forwardEvent: event => events.push(event as unknown as Record<string, unknown>),
        emitError: () => { },
        reserveTokens: () => 16_384,
        compactionChain: { run: async operation => operation() },
        // 'baseline' wires NO preDeliver deps at all (the pre-card shape);
        // 'off' wires the deps but the flag disarms them.
        ...(wiring === 'off'
          ? {
              preDeliver: {
                preDeliverActive: () => true, // threshold MET — the flag alone must disarm
                writtenPaths: () => ['/tmp/report.md'],
                preDeliverVerify: () => new Promise(() => { }),
              },
            }
          : {}),
        params: {
          firstEventTimeoutMs: 30_000, streamIdleTimeoutMs: 600_000, compactResendStartTimeoutMs: 10_000,
          drainDeadlineMs: 10_000, compactionDeadlineMs: 300_000, planVerifyTimeoutMs: 300_000, preDeliverVerifyTimeoutMs: 300_000,
        },
        clock: fakeClock(),
        debug: () => { },
      });
      session.subscribe(event => {
        if (runtime.observe(event as never)) events.push(event as Record<string, unknown>);
      });
      return runtime.run().then(() => events);
    };

    const off = await runWith('off');
    const baseline = await runWith('baseline');
    // Byte-for-byte IDENTICAL — the flag OFF is the现状 even with the
    // threshold met (the review probe's contract, pinned here).
    expect(JSON.stringify(off)).toBe(JSON.stringify(baseline));
    expect(off.some(event => event.type === 'polo_turn_status' && event.phase === 'verifying')).toBe(false);
    flags.preDeliverCheck = true; // restore for later tests
  });

  it('阻塞 6: the body deltas reach the main process BEFORE the check request (H1 + ordering)', async () => {
    const { env, setActive, setWrittenPaths, setResponse } = makePreDeliverHarness();
    setActive(true);
    setWrittenPaths(['/tmp/report.md']);
    setResponse({ ok: true, verdict: PASS_VERDICT });
    const { session } = scriptedSession([
      {
        deltas: [deltaEvent('seg-1', 'the '), deltaEvent('seg-1', 'report')],
        assistant: [assistantMessage({ text: 'the report', id: 'seg-1' })],
      },
    ]);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    const firstDeltaIndex = events.findIndex(event => event.type === 'message_update');
    const requestIndex = env.verifyRequests.length; // requests recorded only when the wire fired
    expect(firstDeltaIndex).toBeGreaterThanOrEqual(0);
    expect(requestIndex).toBe(1);
    const deltaIsBeforeTerminal = events.findIndex(event => event.type === 'polo_turn_end') > firstDeltaIndex;
    expect(deltaIsBeforeTerminal).toBe(true);
    // The deltas were forwarded BEFORE the verifying status (live, not buffered).
    const verifyingIndex = events.findIndex(event => event.type === 'polo_turn_status' && event.phase === 'verifying');
    expect(verifyingIndex).toBeGreaterThan(firstDeltaIndex);
  });

  it('建议 7: a length 续写 merge captures the final stop — the completed exit STILL parks (the check is not bypassed)', async () => {
    const { env, setActive, setWrittenPaths, setResponse } = makePreDeliverHarness();
    setActive(true);
    setWrittenPaths(['/tmp/report.md']);
    setResponse({ ok: true, verdict: PASS_VERDICT });
    const { session, reminders } = scriptedSession([
      // Run 1: a length stop with body text (the continuation candidate —
      // parked as a length candidate, then recovered via the hidden reminder).
      { assistant: [assistantMessage({ text: 'first part ', stopReason: 'length', id: 'seg-1' })] },
      // Run 2 (after the continuation reminder): the final autonomous stop —
      // captured by the ACTIVE MERGE, never seen by the hold gate.
      { assistant: [assistantMessage({ text: 'and the final part', id: 'seg-2' })] },
    ]);
    const { runtime, events } = harness(session, env);
    await runtime.run();

    // The check RAN (建议 7: the merge-eligibility arm) and the merged reply
    // released as ONE message_end after the pass.
    expect(env.verifyRequests).toHaveLength(1);
    expect(reminderKinds(reminders)).toEqual(['continue']);
    const messageEnds = assistantEndsOf(events);
    expect(messageEnds).toHaveLength(1);
    expect((messageEnds[0]!.message as FakeMessage).content).toEqual([{ type: 'text', text: 'first part and the final part' }]);
    expect(statusesOf(events, 'verifying')).toHaveLength(1);
    expect(turnEndOf(events)).toMatchObject({ outcome: 'completed' });
  });
});
