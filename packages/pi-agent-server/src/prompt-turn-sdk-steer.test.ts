import { expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentSession, DefaultResourceLoader, AuthStorage, SessionManager, type AgentSession } from '@mariozechner/pi-coding-agent';
import { createAssistantMessageEventStream, getModel } from '@mariozechner/pi-ai';
import { PromptTurnContexts, createPiPromptEventDrain } from './prompt-turn-context.ts';
import { createPoloRetrySettingsManager } from './retry-policy.ts';
import { createSteerAckController, type SteerAckController } from './steer-ack.ts';

/**
 * Steer/FIFO contract over a REAL SDK session.
 *
 * POO-479 unit 3 shape: the fixture uses POLO'S PINNED settings manager
 * (retry-policy.ts — conversation retry OFF, engine autonomy OFF), mirroring
 * production. The engine can no longer schedule its own compact→continue
 * turns, so the drain no longer tracks continuations (the old fixture pinned
 * that removed mechanism with compaction: { enabled: true }; unit 3 rewrote
 * this file). What stays pinned here — unchanged FIFO semantics:
 *  1. a steer sent while A's agent run is active is delivered INSIDE A's run
 *     (both model requests carry A's FIFO identity, one agent_end), and B is
 *     admitted only after A's bounded drain settles;
 *  2. an abort (the production sequence: abortCompaction + clearQueue +
 *     abort) removes a queued steer before the loop polls it — no A model
 *     request carries it and normal B stays clean.
 *
 * POO-502 adds the ack bookkeeping over the SAME real base: the
 * steer-ack controller rides the fixture session and proves the delivery
 * signal (text gone from getSteeringMessages() when the user message_start
 * fires) and the finalize sweep on the real queue semantics.
 */
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const STEER = 'owned A queued steering content';
const ACK_STEER = 'POO-502 acked steer content';
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
async function bounded<T>(promise: Promise<T>): Promise<T> { let timer: ReturnType<typeof setTimeout> | undefined; try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Owned SDK turn did not settle')), 2500); })]); } finally { clearTimeout(timer); } }
async function timerWindow() { let timer: ReturnType<typeof setTimeout> | undefined; try { await new Promise<void>(resolve => { timer = setTimeout(resolve, 180); }); } finally { clearTimeout(timer); } }
const guardedDrain = createPiPromptEventDrain as (session: AgentSession, options?: { deadlineMs?: number }) => () => Promise<void>;

interface Fixture {
  session: AgentSession;
  requests: Array<{ turnId: string; content: string }>;
  order: string[];
  /** Resolved when the FIRST request has been issued (and the steer queued). */
  firstRequestIssued: { promise: Promise<void>; resolve: () => void };
  /** Holds request 1's stream open until the test releases it. */
  releaseFirstStream: { promise: Promise<void>; resolve: () => void };
  cleanup(): Promise<void>;
}

async function fixture(turns: PromptTurnContexts, options: { steerOnFirstRequest?: boolean; firstAnswerToolCall?: boolean } = {}): Promise<Fixture> {
  const directory = mkdtempSync(join(tmpdir(), 'polo-pi-steer-drain-'));
  const requests: Array<{ turnId: string; content: string }> = [];
  const order: string[] = [];
  // POLO'S pinned policy (production mirror): no engine continuation, no
  // conversation retry — the loop ends after steering is consumed.
  const settings = createPoloRetrySettingsManager(directory, directory);
  const auth = AuthStorage.inMemory(); auth.setRuntimeApiKey('openai', 'owned-stream-only-no-network');
  const firstRequestIssued = deferred();
  const releaseFirstStream = deferred();
  const loader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, settingsManager: settings, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true, noExtensions: true });
  await loader.reload();
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, settingsManager: settings, authStorage: auth, resourceLoader: loader, sessionManager: SessionManager.inMemory(directory), model: getModel('openai', 'gpt-4o'), tools: [] });
  session.agent.streamFn = (_model, context) => {
    let turnId = 'closed'; try { turnId = turns.capture().turnId; } catch {}
    requests.push({ turnId, content: JSON.stringify(context.messages) }); const count = requests.length;
    if (count === 1) {
      // A steer arriving while the run is active is delivered at the next
      // loop turn boundary — INSIDE A's run, under A's FIFO identity.
      // POO-502 ack tests pass steerOnFirstRequest:false and drive their own
      // steer through the controller at this same boundary.
      if (options.steerOnFirstRequest !== false) void session.steer(STEER);
      firstRequestIssued.resolve();
    }
    const stream = createAssistantMessageEventStream(); queueMicrotask(async () => {
      if (count === 1) await releaseFirstStream.promise;
      // POO-502 r3: firstAnswerToolCall gives request 1's answer a toolCall
      // block (the base executes it as a not-found error result and keeps
      // polling steering) — the mid-turn-steer-is-consumed contract.
      const message = { role: 'assistant' as const, api: 'openai-completions' as const, provider: 'openai', model: 'gpt-4o', content: [
        ...(options.firstAnswerToolCall && count === 1 ? [{ type: 'toolCall' as const, id: 'tc-fixture-1', name: 'fixture_missing_tool', arguments: {} }] : []),
        { type: 'text' as const, text: `owned reply ${count}` },
      ], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop' as const, timestamp: Date.now() };
      stream.push({ type: 'done', reason: 'stop', message }); stream.end(message);
    });
    return stream;
  };
  return {
    session,
    requests,
    order,
    firstRequestIssued,
    releaseFirstStream,
    async cleanup() {
      await session.abort();
      await timerWindow();
      await (session as unknown as { _agentEventQueue: Promise<void> })._agentEventQueue;
      session.dispose();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

it('a steer during A run is delivered inside A run (both requests under A), B stays behind A drain', async () => {
  const turns = new PromptTurnContexts(), f = await fixture(turns); let finish: (() => Promise<void>) | undefined;
  const a = turns.run(A, async () => {
    const original = turns.capture(); finish = guardedDrain(f.session);
    f.session.subscribe(event => { try { turns.assert(original); } catch { return; } if (event.type === 'agent_end') f.order.push('A:agent_end'); });
    await f.session.prompt('owned A');
  }, async () => { await finish?.(); });
  let b: Promise<void> | undefined;
  try {
    await bounded(f.firstRequestIssued.promise);   // request 1 in flight, steer queued
    f.releaseFirstStream.resolve();                // let the run continue → loop polls steering → request 2
    await bounded(Promise.resolve()); await bounded(Promise.resolve());
    b = turns.run(B, async () => { f.order.push('B:subscribed'); });
    await bounded(Promise.all([a, b]));
    // Both model requests rode A's FIFO identity (the steer was consumed
    // inside A's run — the engine owns no separate continuation turn).
    expect(f.requests.map(request => request.turnId)).toEqual([A, A]);
    expect(f.requests[1]!.content).toContain(STEER);
    // Exactly one agent_end, forwarded under A, BEFORE B is admitted — the
    // drain keeps A's FIFO slot until the queued terminal events dispatch.
    expect(f.order).toEqual(['A:agent_end', 'B:subscribed']);
  } finally { f.releaseFirstStream.resolve(); await f.cleanup(); await bounded(Promise.allSettled([a, b])); }
});

it('abort with the production sequence (abortCompaction + clearQueue + abort) drops the queued steer: no A request carries it, normal B stays clean', async () => {
  const turns = new PromptTurnContexts(), f = await fixture(turns), allowB = deferred(); let finishA: (() => Promise<void>) | undefined, finishB: (() => Promise<void>) | undefined;
  const a = turns.run(A, async () => {
    const original = turns.capture(); finishA = guardedDrain(f.session);
    await f.session.prompt('owned A');
  }, async () => { await finishA?.(); });
  let b: Promise<void> | undefined;
  try {
    await bounded(f.firstRequestIssued.promise);
    // Production handleAbort sequence (POO-479 unit 3): the drain guarded the
    // old engine continuation timer; today the queued-steer cleanup is
    // clearQueue + abort — the steer must never reach the model. The abort is
    // kicked off while request 1 is still in flight, then its stream is
    // released so the abort can settle.
    const aborting = turns.abortAndDrain(A, async () => {
      f.session.abortCompaction();
      f.session.clearQueue();
      await f.session.abort();
    });
    f.releaseFirstStream.resolve();
    await bounded(aborting);
    // Wait beyond the loop's steering poll window: no second A request.
    await timerWindow();
    expect(f.requests).toHaveLength(1);
    b = turns.run(B, async () => { await allowB.promise; const original = turns.capture(); finishB = guardedDrain(f.session); await f.session.prompt('owned B'); }, async () => { await finishB?.(); });
    allowB.resolve(); await bounded(Promise.all([a, b]));
    expect(f.requests.map(request => request.turnId)).toEqual([A, B]);
    expect(f.requests[1]!.content).not.toContain(STEER);
    expect(f.session.agent.hasQueuedMessages()).toBe(false);
  } finally { allowB.resolve(); f.releaseFirstStream.resolve(); await f.cleanup(); await bounded(Promise.allSettled([a, b])); }
});

// ============================================================
// POO-502 — the steer-ack bookkeeping over the SAME real base.
// ============================================================

/** Wire the ack controller to the fixture session and feed it the SDK events. */
function wireSteerAck(session: AgentSession): { steerAck: SteerAckController; acks: Array<{ id: string; accepted: boolean }> } {
  const acks: Array<{ id: string; accepted: boolean }> = [];
  const steerAck = createSteerAckController({
    getSession: () => session,
    reply: (id, accepted) => acks.push({ id, accepted }),
  });
  session.subscribe(event => steerAck.observeSdkEvent(event));
  return { steerAck, acks };
}

it('POO-502: a steer queued before the turn starts is injected BEFORE the first model request and acked delivered', async () => {
  const turns = new PromptTurnContexts(), f = await fixture(turns, { steerOnFirstRequest: false });
  const { steerAck, acks } = wireSteerAck(f.session);
  let finish: (() => Promise<void>) | undefined;
  const a = turns.run(A, async () => {
    const original = turns.capture(); finish = guardedDrain(f.session);
    await f.session.prompt('owned A');
  }, async () => { await finish?.(); });
  try {
    steerAck.beginTurn();                              // the gate opens with the turn runtime
    await steerAck.handleSteer(ACK_STEER, 's1');       // queued while the gate is open, before any prompt
    await bounded(f.firstRequestIssued.promise);       // request 1 issued
    // The loop polls the steering queue at start: the injected user message
    // (and its delivery ack) precede the FIRST model request.
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]!.content).toContain(ACK_STEER);
    expect(acks).toEqual([{ id: 's1', accepted: true }]);
    f.releaseFirstStream.resolve();                    // let the turn finish
    await bounded(a);
    expect(f.requests).toHaveLength(1);
    // Delivered entries are retired — the finalize sweep adds nothing.
    steerAck.closeTurn();
    expect(acks).toEqual([{ id: 's1', accepted: true }]);
  } finally { f.releaseFirstStream.resolve(); await f.cleanup(); await bounded(Promise.allSettled([a])); }
});

it('POO-502 r3: an answer WITHOUT tool calls closes the turn at its message_end — the mid-answer steer is acked NOT accepted, no invisible second request', async () => {
  const turns = new PromptTurnContexts(), f = await fixture(turns, { steerOnFirstRequest: false });
  const { steerAck, acks } = wireSteerAck(f.session);
  let finishA: (() => Promise<void>) | undefined;
  let b: Promise<void> | undefined;
  const a = turns.run(A, async () => {
    const original = turns.capture(); finishA = guardedDrain(f.session);
    await f.session.prompt('owned A');
  }, async () => { await finishA?.(); });
  try {
    steerAck.beginTurn();
    await bounded(f.firstRequestIssued.promise);       // request 1 in flight
    await steerAck.handleSteer(ACK_STEER, 's-a');      // queued while the answer streams
    f.releaseFirstStream.resolve();                    // the answer completes
    await bounded(a);
    // The controller closed the gate AT the answer's message_end — before
    // the loop's steering poll — so no invisible continuation round ran and
    // the steer was acked false for a visible replay.
    expect(f.requests).toHaveLength(1);
    expect(acks).toEqual([{ id: 's-a', accepted: false }]);
    expect(f.session.agent.hasQueuedMessages()).toBe(false);
    // The next turn's request does NOT carry the rejected steer — the main
    // process replays it as its own turn instead.
    b = turns.run(B, async () => { const original = turns.capture(); const finishB = guardedDrain(f.session); await f.session.prompt('owned B'); await finishB?.(); });
    await bounded(b);
    expect(f.requests.map(request => request.turnId)).toEqual([A, B]);
    expect(f.requests[1]!.content).not.toContain(ACK_STEER);
  } finally { f.releaseFirstStream.resolve(); await f.cleanup(); await bounded(Promise.allSettled([a, b])); }
});

it('POO-502: an answer WITH tool calls keeps the gate open — the mid-answer steer is taken in-turn and acked delivered', async () => {
  const turns = new PromptTurnContexts(), f = await fixture(turns, { steerOnFirstRequest: false, firstAnswerToolCall: true });
  const { steerAck, acks } = wireSteerAck(f.session);
  let finishA: (() => Promise<void>) | undefined;
  const a = turns.run(A, async () => {
    const original = turns.capture(); finishA = guardedDrain(f.session);
    await f.session.prompt('owned A');
  }, async () => { await finishA?.(); });
  try {
    steerAck.beginTurn();
    await bounded(f.firstRequestIssued.promise);       // request 1 in flight
    await steerAck.handleSteer(ACK_STEER, 's-b');      // queued while the tool runs
    f.releaseFirstStream.resolve();                    // tool result lands → the loop polls steering
    await bounded(a);
    // Consumed INSIDE A's run: request 2 carries the steer (after the tool
    // result), and the delivery acked true.
    expect(f.requests.map(request => request.turnId)).toEqual([A, A]);
    expect(f.requests[1]!.content).toContain(ACK_STEER);
    expect(acks).toEqual([{ id: 's-b', accepted: true }]);
    steerAck.closeTurn();
    expect(acks).toEqual([{ id: 's-b', accepted: true }]);
  } finally { f.releaseFirstStream.resolve(); await f.cleanup(); await bounded(Promise.allSettled([a])); }
});

it('POO-502: a steer still queued at finalize is swept out of the queue and acked NOT accepted', async () => {
  const turns = new PromptTurnContexts(), f = await fixture(turns, { steerOnFirstRequest: false });
  const { steerAck, acks } = wireSteerAck(f.session);
  let finishA: (() => Promise<void>) | undefined;
  const a = turns.run(A, async () => {
    const original = turns.capture(); finishA = guardedDrain(f.session);
    await f.session.prompt('owned A');
  }, async () => { await finishA?.(); });
  try {
    steerAck.beginTurn();
    await bounded(f.firstRequestIssued.promise);
    await steerAck.handleSteer(ACK_STEER, 's3');       // queued while request 1 is in flight
    // The turn dies before any steering poll (production abort sequence) —
    // the steer never reached the model.
    const aborting = turns.abortAndDrain(A, async () => {
      f.session.abortCompaction();
      f.session.clearQueue();
      await f.session.abort();
    });
    f.releaseFirstStream.resolve();
    await bounded(aborting);
    // The finalize sweep: close the gate, clear the (already emptied) base
    // queue and ack the never-delivered entry false — the main process then
    // re-queues it as an ordinary message.
    steerAck.closeTurn();
    expect(acks).toEqual([{ id: 's3', accepted: false }]);
    expect(f.requests).toHaveLength(1);
    expect(f.session.agent.hasQueuedMessages()).toBe(false);
  } finally { f.releaseFirstStream.resolve(); await f.cleanup(); await bounded(Promise.allSettled([a])); }
});
