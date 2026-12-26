import { describe, expect, it } from 'bun:test';
import { createSteerAckController, type SteerAckSession } from './steer-ack.ts';

/**
 * POO-502 — the steer-ack controller's own contract, driven directly (the
 * session-server wiring is asserted structurally in steer-ack-protocol.test.ts
 * because session-server.ts runs main() at module load and cannot be imported).
 *
 * Base facts mirrored here (pi-coding-agent 0.73.1):
 *  - `steer(text)` appends the text to the session's pending list;
 *  - when the loop hands a message to the model it removes the text from the
 *    pending list BEFORE emitting the user message_start — the controller's
 *    delivery proof is "text absent from getSteeringMessages()";
 *  - `clearQueue()` empties the pending list (the finalize sweep).
 */

interface FakeSession extends SteerAckSession {
  /** Simulate the base handing one queued message to the model. */
  deliver(text: string): void;
  clearQueueCalls(): number;
}

function fakeSession(options: { steerError?: Error } = {}): { session: FakeSession; steered: string[] } {
  const remaining: string[] = [];
  const steered: string[] = [];
  let clearQueueCalls = 0;
  const session: FakeSession = {
    async steer(text: string) {
      if (options.steerError) throw options.steerError;
      remaining.push(text);
      steered.push(text);
    },
    getSteeringMessages() {
      return [...remaining];
    },
    clearQueue() {
      clearQueueCalls += 1;
      remaining.length = 0;
    },
    deliver(text: string) {
      const index = remaining.indexOf(text);
      if (index !== -1) remaining.splice(index, 1);
    },
    clearQueueCalls() {
      return clearQueueCalls;
    },
  };
  return { session, steered };
}

interface Harness {
  acks: Array<{ id: string; accepted: boolean }>;
  beginTurn(): void;
  closeTurn(): void;
  handleSteer(message: string, id?: string): Promise<void>;
  observeSdkEvent(event: { type?: unknown; message?: unknown }): void;
  reset(): void;
}

function createHarness(host?: { getSession(): FakeSession | null }): { harness: Harness; acks: Array<{ id: string; accepted: boolean }> } {
  const acks: Array<{ id: string; accepted: boolean }> = [];
  const controller = createSteerAckController({
    getSession: () => host?.getSession() ?? null,
    reply: (id, accepted) => acks.push({ id, accepted }),
  });
  return { harness: controller as unknown as Harness, acks };
}

describe('steer-ack controller (POO-502)', () => {
  it('rejects an id steer immediately when no turn is open — the session is never touched, no init wait', async () => {
    const { session, steered } = fakeSession();
    const { harness, acks } = createHarness({ getSession: () => session });

    await harness.handleSteer('second message', 's1');

    expect(steered).toEqual([]);
    expect(acks).toEqual([{ id: 's1', accepted: false }]);
  });

  it('rejects an id steer once the turn closed (finalize window) — even with a live session', async () => {
    const { session, steered } = fakeSession();
    const { harness, acks } = createHarness({ getSession: () => session });
    harness.beginTurn();
    harness.closeTurn();

    await harness.handleSteer('just missed it', 's2');

    expect(steered).toEqual([]);
    expect(acks).toEqual([{ id: 's2', accepted: false }]);
  });

  it('rejects an id steer while the turn is open but the session does not exist yet (cold start)', async () => {
    // This is the ORIGINAL defect branch: the worker's session creation
    // (100ms+) has not finished when the second message arrives — the old
    // code dropped it with "Steer ignored — no active session". The ack must
    // go out immediately and nothing may be queued as pending.
    let session: FakeSession | null = null;
    const { harness, acks } = createHarness({ getSession: () => session });
    harness.beginTurn();

    await harness.handleSteer('second message in the cold-start window', 's-cold');

    expect(acks).toEqual([{ id: 's-cold', accepted: false }]);
    // Nothing was recorded pending either: the finalize sweep has nothing
    // left to ack for this turn.
    harness.closeTurn();
    expect(acks).toEqual([{ id: 's-cold', accepted: false }]);
  });

  it('queues an id steer into the session while the turn is open and records it pending', async () => {
    const { session, steered } = fakeSession();
    const { harness, acks } = createHarness({ getSession: () => session });
    harness.beginTurn();

    await harness.handleSteer('supplement while running', 's3');

    expect(steered).toEqual(['supplement while running']);
    expect(acks).toEqual([]);
    // No false ack on the open turn: the sweep only fires at finalize.
    harness.closeTurn();
    expect(acks).toEqual([{ id: 's3', accepted: false }]);
  });

  it('acks true when the base hands the queued text to the model (text gone from the pending list)', async () => {
    const { session, steered } = fakeSession();
    const { harness, acks } = createHarness({ getSession: () => session });
    harness.beginTurn();
    await harness.handleSteer('delivered steer', 's4');

    // The base removes the text BEFORE emitting the user message_start.
    session.deliver('delivered steer');
    harness.observeSdkEvent({ type: 'message_start', message: { role: 'user' } });

    expect(steered).toEqual(['delivered steer']);
    expect(acks).toEqual([{ id: 's4', accepted: true }]);
    // Delivered items are retired — the finalize sweep has nothing to reject.
    harness.closeTurn();
    expect(acks).toEqual([{ id: 's4', accepted: true }]);
  });

  it('pairs same-text pending entries first-come-first-served, by count', async () => {
    const { session } = fakeSession();
    const { harness, acks } = createHarness({ getSession: () => session });
    harness.beginTurn();
    await harness.handleSteer('same text', 'a');
    await harness.handleSteer('same text', 'b');
    await harness.handleSteer('same text', 'c');

    // One copy delivered: the FIRST pending entry with that text is the one
    // the base consumed (its queue is FIFO in the same order).
    session.deliver('same text');
    harness.observeSdkEvent({ type: 'message_start', message: { role: 'user' } });

    expect(acks).toEqual([{ id: 'a', accepted: true }]);
    harness.closeTurn();
    // The two still-queued entries are rejected at finalize, in FIFO order.
    expect(acks).toEqual([
      { id: 'a', accepted: true },
      { id: 'b', accepted: false },
      { id: 'c', accepted: false },
    ]);
  });

  it('ignores non-user message_start events and user messages that match nothing', async () => {
    const { session } = fakeSession();
    const { harness, acks } = createHarness({ getSession: () => session });
    harness.beginTurn();
    await harness.handleSteer('queued steer', 's5');

    harness.observeSdkEvent({ type: 'message_start', message: { role: 'assistant' } });
    harness.observeSdkEvent({ type: 'message_end', message: { role: 'user' } });
    // The turn's OWN user message also fires message_start — the steer is
    // still in the pending list, so nothing is acked.
    harness.observeSdkEvent({ type: 'message_start', message: { role: 'user' } });

    expect(acks).toEqual([]);
  });

  it('a broken reply channel inside the delivery reconcile never throws into the SDK event dispatch', async () => {
    // The reconcile runs inside the SDK's event dispatch (the per-turn
    // subscription): a throw here would break the turn's event forwarding.
    const { session } = fakeSession();
    let replies = 0;
    const controller = createSteerAckController({
      getSession: () => session,
      reply: () => {
        replies += 1;
        throw new Error('stdout broken');
      },
    });
    controller.beginTurn();
    await controller.handleSteer('delivered steer', 's13');
    session.deliver('delivered steer');

    expect(() => controller.observeSdkEvent({ type: 'message_start', message: { role: 'user' } })).not.toThrow();
    expect(replies).toBe(1);
    // The reconcile still retired the entry (best-effort retire happens
    // before the reply), so the finalize sweep adds nothing.
    controller.closeTurn();
    expect(replies).toBe(1);
  });

  it('acks false when session.steer throws — the failure never propagates to the caller', async () => {
    const { session, steered } = fakeSession({ steerError: new Error('extension command') });
    const { harness, acks } = createHarness({ getSession: () => session });
    harness.beginTurn();

    await harness.handleSteer('/skill:boom', 's6');

    expect(steered).toEqual([]);
    expect(acks).toEqual([{ id: 's6', accepted: false }]);
  });

  it('acks false when the reply channel itself is broken — still no throw', async () => {
    let replyCalls = 0;
    const controller = createSteerAckController({
      getSession: () => null,
      reply: () => {
        replyCalls += 1;
        throw new Error('stdout broken');
      },
    });
    // No open turn → the rejection path replies → the broken reply must not
    // escape handleSteer.
    await controller.handleSteer('msg', 's7');
    expect(replyCalls).toBe(1);
  });

  it('closeTurn sweeps the still-queued entries out of the base queue before acking false', async () => {
    const { session, steered } = fakeSession();
    const { harness, acks } = createHarness({ getSession: () => session });
    harness.beginTurn();
    await harness.handleSteer('left in queue', 's8');

    harness.closeTurn();

    expect(session.clearQueueCalls()).toBe(1);
    expect(session.getSteeringMessages()).toEqual([]);
    expect(steered).toEqual(['left in queue']);
    expect(acks).toEqual([{ id: 's8', accepted: false }]);
  });

  it('closeTurn is idempotent and leaves nothing for the next turn', async () => {
    const { session } = fakeSession();
    const { harness, acks } = createHarness({ getSession: () => session });
    harness.beginTurn();
    await harness.handleSteer('first turn steer', 's9');
    harness.closeTurn();
    harness.closeTurn();
    expect(acks).toEqual([{ id: 's9', accepted: false }]);

    // A fresh turn accepts again; its sweep only acks its own entries.
    harness.beginTurn();
    await harness.handleSteer('second turn steer', 's10');
    harness.closeTurn();
    expect(acks).toEqual([
      { id: 's9', accepted: false },
      { id: 's10', accepted: false },
    ]);
  });

  it('a legacy id-less steer keeps today\'s behaviour: queued, no ack, no gate', async () => {
    const { session, steered } = fakeSession();
    const { harness, acks } = createHarness({ getSession: () => session });

    // No open turn — the legacy wire never had a gate.
    await harness.handleSteer('old main process steer');

    expect(steered).toEqual(['old main process steer']);
    expect(acks).toEqual([]);
  });

  it('a legacy id-less steer with no session is dropped silently (no ack, no throw)', async () => {
    const { harness, acks } = createHarness({ getSession: () => null });
    await harness.handleSteer('lost legacy steer');
    expect(acks).toEqual([]);
  });

  it('closes the turn when the model answers WITHOUT tool calls — still-pending entries acked false on the spot (third loss window)', async () => {
    // The base loop's order: message_end → tools → turn_end → poll the
    // steering queue. Without this close, a steer queued while the answer
    // streamed is taken by that poll into an invisible continuation round
    // whose text the one-final-reply adapter contract drops — the third loss
    // window (real device: the steer acked true, the second model request
    // ran, but no reply ever reached the UI).
    const { session, steered } = fakeSession();
    const { harness, acks } = createHarness({ getSession: () => session });
    harness.beginTurn();
    await harness.handleSteer('queued during the answer', 's15');

    // The model's answer ends without toolCall blocks → the gate closes
    // BEFORE the loop's steering poll.
    harness.observeSdkEvent({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] },
    });

    expect(acks).toEqual([{ id: 's15', accepted: false }]);
    expect(session.getSteeringMessages()).toEqual([]);
    expect(steered).toEqual(['queued during the answer']);
    // The gate is closed: a steer arriving after the answer is rejected too.
    await harness.handleSteer('too late', 's16');
    expect(acks).toEqual([
      { id: 's15', accepted: false },
      { id: 's16', accepted: false },
    ]);
  });

  it('an assistant answer WITH tool calls keeps the gate open — the steer is taken in-turn and acked true', async () => {
    const { session, steered } = fakeSession();
    const { harness, acks } = createHarness({ getSession: () => session });
    harness.beginTurn();
    await harness.handleSteer('between tool calls', 's17');

    harness.observeSdkEvent({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'running a tool' }, { type: 'toolCall', id: 't1', name: 'Read' }] },
    });
    expect(acks).toEqual([]);

    // The loop takes the steer between tool calls → user message_start with
    // the text gone from the pending list.
    session.deliver('between tool calls');
    harness.observeSdkEvent({ type: 'message_start', message: { role: 'user' } });
    expect(acks).toEqual([{ id: 's17', accepted: true }]);
  });

  it('pairs delivery by the EXPANDED text the base queued: expanded taken → true, raw taken → nothing', async () => {
    // session.steer() expands /skill: commands BEFORE queueing, and the
    // controller's queuedText is the entry the base actually holds — so only
    // the EXPANDED text being taken acks true; a raw-text delivery matches
    // nothing (and the finalize sweep would then ack it false).
    const remaining: string[] = [];
    const expandingSession = {
      async steer(text: string) {
        remaining.push(text.startsWith('/skill:') ? `<skill>${text.slice(7)}</skill>` : text);
      },
      getSteeringMessages() {
        return [...remaining];
      },
      clearQueue() {
        remaining.length = 0;
      },
      deliver(text: string) {
        const index = remaining.indexOf(text);
        if (index !== -1) remaining.splice(index, 1);
      },
    };
    const { harness, acks } = createHarness({ getSession: () => expandingSession });
    harness.beginTurn();
    await harness.handleSteer('/skill:alpha do it', 's18');

    // The RAW text being taken (as if the expansion had not happened) matches
    // nothing — the recorded text is the expanded one.
    expandingSession.deliver('/skill:alpha do it');
    harness.observeSdkEvent({ type: 'message_start', message: { role: 'user' } });
    expect(acks).toEqual([]);
    // The EXPANDED text (what the base really queued) being taken acks true.
    remaining.push('/skill:alpha do it');
    expandingSession.deliver('<skill>alpha do it</skill>');
    harness.observeSdkEvent({ type: 'message_start', message: { role: 'user' } });
    expect(acks).toEqual([{ id: 's18', accepted: true }]);
  });

  it('a queueing rejection after registration removes the entry — the sweep does not ack a steer that never entered the base queue', async () => {
    // The registration happens in the sync section; a rejection at the await
    // must roll it back (the round-3 review P2 fix). The fixture mirrors the
    // REAL base: an extension command throws BEFORE anything is queued
    // (steer() checks the command first, then queues) — so after the rollback
    // neither the pending list nor the base queue may hold a residue.
    const remaining: string[] = [];
    const rejectingSession = {
      async steer(text: string) {
        // Mirror the base: the extension-command check rejects BEFORE the
        // queue push (steer() → _throwIfExtensionCommand → _queueSteer).
        if (text.startsWith('/boom')) throw new Error('extension command');
        remaining.push(text);
      },
      getSteeringMessages() {
        return [...remaining];
      },
      clearQueue() {
        remaining.length = 0;
      },
    };
    const { harness, acks } = createHarness({ getSession: () => rejectingSession });
    harness.beginTurn();

    await harness.handleSteer('/boom', 's20');

    expect(acks).toEqual([{ id: 's20', accepted: false }]);
    // No residue anywhere: the base queue never received the text (the throw
    // preceded the push) and the pending entry was rolled back — the finalize
    // sweep acks nothing.
    expect(remaining).toEqual([]);
    harness.closeTurn();
    expect(acks).toEqual([{ id: 's20', accepted: false }]);
    expect(remaining).toEqual([]);
  });

  it('reset drops the gate and the pending entries', async () => {
    const { session } = fakeSession();
    const { harness, acks } = createHarness({ getSession: () => session });
    harness.beginTurn();
    await harness.handleSteer('pre-reset steer', 's11');
    harness.reset();

    // After reset no turn is open → reject; the pending entry is gone.
    await harness.handleSteer('post-reset steer', 's12');
    harness.closeTurn();
    expect(acks).toEqual([{ id: 's12', accepted: false }]);
  });
});
