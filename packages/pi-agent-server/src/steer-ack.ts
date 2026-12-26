/**
 * POO-502 — steer acknowledgement bookkeeping for the Pi worker.
 *
 * The worker previously accepted every inbound `steer` unconditionally
 * (`session.steer()` queues it) and the main process recorded the message as
 * "handed off". Three windows then lost the message for good:
 *   1. cold start — the turn is running but the worker's session does not
 *      exist yet (session creation takes 100ms+): the SDK path dropped the
 *      steer with "no active session";
 *   2. turn just finished, main process not yet idle (tens of ms): the steer
 *      entered the base queue with no next loop turn to pick it up;
 *   3. the steer queued while the model streamed a tool-free answer: the
 *      loop's next steering poll took it into an invisible continuation
 *      round whose text the one-final-reply adapter contract drops — the
 *      model saw and answered it, but no reply ever reached the UI (the
 *      real-device hot-session run lost every such steer).
 *
 * The fix mirrors the Claude channel's `steer_undelivered` mechanism: every
 * id-bearing steer is acknowledged (`steer_ack`) either `accepted:true` (the
 * base really handed it to the model) or `accepted:false` (rejected at
 * admission, queueing threw, still queued when the turn finalized, or left
 * queued when the model wrote a tool-free answer — the main process then
 * re-queues it as an ordinary message).
 *
 * This module is deliberately pure — all side effects ride the injected host
 * — so tests can import it directly (session-server.ts runs main() at module
 * load and cannot be imported).
 *
 * Base facts the reconcile relies on (pi-coding-agent 0.73.1):
 *   - `session.steer(text)` appends the (possibly expanded) text to the
 *     session's pending list synchronously and enqueues into the agent's
 *     steering queue;
 *   - the agent loop polls that queue at loop start and after every answered
 *     round, and when a taken message is emitted as `message_start` (role
 *     user) the session removes its text from the pending list BEFORE the
 *     event reaches subscribers — so "text absent from
 *     `session.getSteeringMessages()`" is the delivery proof;
 *   - the loop's order is message_end → execute tools → turn_end → poll the
 *     steering queue, which is why a tool-free answer's message_end is the
 *     latest safe close point ahead of that poll.
 */

/** The slice of the SDK session the controller touches. */
export interface SteerAckSession {
  /** Queue one steering message. Throws on extension commands. */
  steer(text: string): Promise<unknown>;
  /** The session's REMAINING (undelivered) steering texts, in FIFO order. */
  getSteeringMessages(): readonly string[];
  /** Clear every queued steering/follow-up message (answer-time and finalize sweeps). */
  clearQueue(): unknown;
}

export interface SteerAckHost {
  /** The live SDK session, or null before it exists (cold start). */
  getSession(): SteerAckSession | null;
  /** Write one `steer_ack` line to the main process. */
  reply(id: string, accepted: boolean): void;
  debug?(message: string): void;
}

interface PendingSteer {
  id: string;
  /** The text AS QUEUED (the base may expand `/skill:` commands). */
  text: string;
}

export interface SteerAckController {
  /**
   * A turn was admitted — the gate opens and steers may be queued.
   * Also drops any stale state a previous turn failed to settle.
   */
  beginTurn(): void;
  /**
   * Close the gate (later steers are rejected immediately), sweep the
   * still-queued pending items out of the base queue and ack each
   * `accepted:false`. Called from BOTH closure points: the turn finalize
   * (polo_turn_end / agent_end interception and the legacy exits — the last
   * line of defense) and the moment the model writes a tool-free answer
   * (POO-502 r3's third loss window — before the loop's next steering poll).
   * Idempotent within a turn.
   */
  closeTurn(): void;
  /**
   * Inbound `steer`. With an id: acknowledge (never throws — a failure here
   * must not reach the read loop's error fallback, which would pollute the
   * running turn). Without an id: legacy pass-through, unchanged behaviour,
   * no acknowledgement.
   */
  handleSteer(message: string, id?: string): Promise<void>;
  /**
   * SDK event hook: on a user `message_start`, ack the pending items the base
   * just handed to the model (`accepted:true`). Same-text entries are paired
   * first-come-first-served, by count. On an assistant `message_end` whose
   * content carries NO toolCall block (the model wrote its answer), the turn
   * is closed on the spot — before the loop's next steering poll — so a
   * mid-answer steer cannot vanish into an invisible continuation round
   * (POO-502 r3, the third loss window).
   */
  observeSdkEvent(event: { type?: unknown; message?: unknown }): void;
  /**
   * The message_end handler behind `observeSdkEvent` (kept a named surface
   * for direct tests): close the turn when the assistant message ends
   * without toolCall blocks, whatever the stopReason.
   */
  onAssistantAnswer(message: unknown): void;
  /** Re-init / shutdown: drop all state. */
  reset(): void;
}

export function createSteerAckController(host: SteerAckHost): SteerAckController {
  /** FIFO of steers queued into the base during the OPEN turn. */
  let pending: PendingSteer[] = [];
  /** True only while a turn owns the worker and has not finalized. */
  let turnOpen = false;

  function debug(message: string): void {
    host.debug?.(`[steer-ack] ${message}`);
  }

  /** Exactly one reply attempt per entry — a broken reply channel never throws. */
  function safeReply(id: string, accepted: boolean): void {
    try {
      host.reply(id, accepted);
    } catch (error) {
      debug(`reply failed for ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    beginTurn(): void {
      // A previous turn that never reached closeTurn (hard crash between) can
      // only leave entries that its own terminal will never ack — the main
      // process' turn-end fallback already reported them undelivered.
      pending = [];
      turnOpen = true;
    },

    closeTurn(): void {
      if (!turnOpen) return;
      turnOpen = false;
      if (pending.length === 0) return;
      const session = host.getSession();
      if (session) {
        try {
          // Sweep BEFORE acking: an entry left in the base queue would be
          // resurrected by the user's next message and duplicate the replay.
          session.clearQueue();
        } catch (error) {
          debug(`clearQueue failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const undelivered = pending;
      pending = [];
      for (const item of undelivered) {
        debug(`steer ${item.id} never delivered — acking false`);
        safeReply(item.id, false);
      }
    },

    async handleSteer(message: string, id?: string): Promise<void> {
      // Legacy wire (no id): today's behaviour verbatim — no gate, no ack.
      if (id === undefined) {
        const session = host.getSession();
        if (session) {
          debug(`legacy steer (no id): "${message.slice(0, 100)}"`);
          try {
            await session.steer(message);
          } catch (error) {
            debug(`legacy steer failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        } else {
          debug('Steer ignored — no active session');
        }
        return;
      }

      try {
        // No running turn, or the turn already finalized → reject immediately.
        // NEVER wait for session initialization: an init failure would push the
        // ack behind the turn's end, where the main process no longer consumes.
        if (!turnOpen) {
          debug(`steer ${id} rejected — no open turn`);
          safeReply(id, false);
          return;
        }
        const session = host.getSession();
        if (!session) {
          debug(`steer ${id} rejected — no session`);
          safeReply(id, false);
          return;
        }
        // The whole queue push happens synchronously inside the steer() call
        // (before its first await), so the no-await window between the two
        // reads isolates THIS call's appended entry — interleaved steers can
        // only run at our await points.
        const before = session.getSteeringMessages().length;
        const steering = session.steer(message);
        const remaining = session.getSteeringMessages();
        const queuedText = remaining.length > before ? remaining[remaining.length - 1]! : message;
        // Register INSIDE the same synchronous section: from this instant the
        // queued entry is observable by the base loop, so a delivery (user
        // message_start) could reconcile before our await settles — the
        // pending bookkeeping must already exist or the ack would be missed
        // and the turn-end sweep would wrongly report it undelivered.
        const entry: PendingSteer = { id, text: queuedText };
        pending.push(entry);
        try {
          await steering;
          debug(`steer ${id} queued (${pending.length} pending)`);
        } catch (error) {
          // Queueing rejected (e.g. an extension command): remove the entry so
          // no sweep acks a steer that never entered the base queue.
          const index = pending.indexOf(entry);
          if (index !== -1) pending.splice(index, 1);
          debug(`steer ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
          safeReply(id, false);
        }
      } catch (error) {
        debug(`steer ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
        safeReply(id, false);
      }
    },

    observeSdkEvent(event: { type?: unknown; message?: unknown }): void {
      // This reconcile runs INSIDE the SDK's event dispatch (the per-turn
      // subscription): a throw here would break the turn's event forwarding.
      // Best-effort only — the ack rides the safe reply wrapper and the whole
      // body is contained; a failure retires nothing and the finalize sweep
      // still acks the entry at turn end.
      try {
        if (event?.type === 'message_end') {
          this.onAssistantAnswer(event.message);
          return;
        }
        if (event?.type !== 'message_start') return;
        const role = (event.message as { role?: unknown } | undefined)?.role;
        if (role !== 'user') return;
        if (pending.length === 0) return;
        const session = host.getSession();
        if (!session) return;
        // delivered copies per text = pending copies − remaining copies. The
        // base removes the FIRST matching copy of a text, and the pending list
        // is FIFO in the same order — so the FRONT entries with that text are
        // the delivered ones (先来先到，按数量算).
        const remainingCounts = new Map<string, number>();
        for (const text of session.getSteeringMessages()) {
          remainingCounts.set(text, (remainingCounts.get(text) ?? 0) + 1);
        }
        const pendingCounts = new Map<string, number>();
        for (const item of pending) {
          pendingCounts.set(item.text, (pendingCounts.get(item.text) ?? 0) + 1);
        }
        const unackedDelivered = new Map<string, number>();
        for (const [text, count] of pendingCounts) {
          unackedDelivered.set(text, Math.max(0, count - (remainingCounts.get(text) ?? 0)));
        }
        const stillPending: PendingSteer[] = [];
        const delivered: string[] = [];
        for (const item of pending) {
          const left = unackedDelivered.get(item.text) ?? 0;
          if (left > 0) {
            unackedDelivered.set(item.text, left - 1);
            delivered.push(item.id);
          } else {
            stillPending.push(item);
          }
        }
        if (delivered.length === 0) return;
        pending = stillPending;
        for (const id of delivered) {
          debug(`steer ${id} delivered to the model — acking true`);
          safeReply(id, true);
        }
      } catch (error) {
        debug(`delivery reconcile failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },

    /**
     * POO-502 r3 — the THIRD loss window. The base loop's order is
     * message_end → execute tools → turn_end → poll the steering queue. When
     * the model writes an answer WITHOUT tool calls, its next action is that
     * poll: a steer queued while the answer streamed would be taken into an
     * invisible continuation round whose text the one-final-reply contract
     * drops (the adapter emits only the FIRST final answer per turn), and the
     * ack-true we would then send stops the main process from replaying —
     * message lost. Closing the turn at the answer's message_end happens
     * BEFORE the poll: still-pending entries are swept out of the queue and
     * acked false, the main process replays them as a visible turn. Steers
     * landing BETWEEN tool calls are unaffected (the answer ends with
     * toolCall blocks → no close here → the loop takes them in-turn as
     * before). The finalize-time sweep below stays as the last line of
     * defense.
     */
    onAssistantAnswer(message: unknown): void {
      const msg = message as { role?: unknown; content?: unknown } | undefined;
      if (msg?.role !== 'assistant') return;
      const content = Array.isArray(msg.content) ? msg.content : [];
      const hasToolCall = content.some(block => (block as { type?: unknown } | undefined)?.type === 'toolCall');
      if (hasToolCall) return;
      if (pending.length === 0 && !turnOpen) return;
      debug(`assistant answer without tool calls — closing the turn to pending steers (${pending.length})`);
      this.closeTurn();
    },

    reset(): void {
      pending = [];
      turnOpen = false;
    },
  };
}