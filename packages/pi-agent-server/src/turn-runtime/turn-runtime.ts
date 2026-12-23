/**
 * POO-479 unit 3 — the worker turn runtime: ONE owner per user-visible turn.
 *
 * The engine's autonomy is pinned OFF (POO-479 unit 2), so from here on
 * "when to compact / whether to resend" is decided exactly here, in the only
 * place that sees every SDK event and can decide synchronously at agent_end.
 * The loop (plan §4 unit 3):
 *
 *   pre-send compaction (flag + threshold) → session.prompt → drain
 *   loop: judge; terminal → exit; recovering → overflow recovery; drain
 *   finalize: polo_turn_end → the ONE agent_end, exactly once
 *
 * Order contract (plan §8 最易做错 #1): every mid-turn agent_end is HELD
 * (suppressed from forwarding) and exactly ONE final agent_end is released
 * AFTER polo_turn_end. Nothing is forwarded after the terminal. On user or
 * system abort nothing is flushed — the renderer already holds the streamed
 * text. (Merged multi-segment usage arrives with unit 6's continuation
 * paths; unit 3 keeps the per-turn counters on polo_turn_end only.)
 *
 * Overflow verdict = the FINALIZED rule (POO-479 review round), via the
 * shared `isTrueOverflow` (single source of truth): the error matches the SDK
 * overflow word list AND the context occupancy is nearing the window
 * (`contextTokens > contextWindow - reserveTokens`, same formula as the
 * pre-send check). A ladder-exhausted output-limit rejection (usage NOT near
 * the window) surfaces the original error verbatim and NEVER compacts. A
 * true overflow recovers ONCE per turn: session.compact() (it reads the
 * session ENTRIES, which still hold the error) → drop the trailing error
 * assistant from the REBUILT agent state ONCE (without this the resent
 * request would carry the error message; plan §8 最易做错 #3) →
 * session.agent.continue().
 *
 * POO-479 unit 4 review: an overflow-shaped error message_end is HELD from
 * the main process until the recovery verdict is known — the SDK fires it
 * before the loop can judge — and only a SUCCESSFUL recovery discards it
 * (TC-BASE-03: the user never sees the red card for a recovered turn). Every
 * other exit releases it verbatim BEFORE polo_turn_end so the baseline error
 * presentation (and the error-path order) is unchanged.
 *
 * Judgment baseline INVARIANT (POO-479 review B1): 判定集＝本回合 user 消息
 * 之后产生的 assistant，整理重建后重锚 — the verdict set is the assistant
 * messages produced AFTER this turn's user message, anchored by an index
 * into `agent.state.messages` and RE-ANCHORED after every successful
 * compaction (pre-send, and the recovery drop). compact() rebuilds the
 * agent state from the session file, so any index recorded before it can
 * point below/above this turn's reply (long session: array shrinks below the
 * old anchor → the reply is missed → false no_response; short session: array
 * grows and a PREVIOUS turn's assistant lands above the old anchor → with a
 * failed prompt precheck it is misjudged as this turn's completion).
 *
 * Unit 3 deliberately does NOT continue truncated replies: every `length`
 * classification ends the turn as `incomplete` with the classification in
 * `polo_turn_end.reasons` (autoContinue flag preset, path arrives in unit 6/7).
 *
 * Rollback flags (shared/src/turn-runtime-flags.ts): `overflowRecovery:false`
 * = an overflow-shaped error goes straight down the existing error path (no
 * compaction, no resend); `watchdogs:false` = no first-event / stream-idle /
 * post-compaction timers (the compaction OPERATION keeps its own
 * runCompactionWithDeadline deadline — bounded waits are not a watchdog).
 */
import type { AgentSession, AgentSessionEvent } from '@mariozechner/pi-coding-agent';
import { getOverflowPatterns } from '@mariozechner/pi-ai';
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts';
import { CONTINUATION_LIMITS, resolveTurnRuntimeParams, type TurnRuntimeParams } from './params.ts';
import { RATE_LIMIT_ERROR_PATTERNS } from './output-limit.ts';
import {
  createTurnWatchdogs,
  isOverflowShaped,
  isTrueOverflow,
  judgeStep,
  outcomeFor,
  reasonFor,
  type AssistantSnapshot,
  type TurnAutoCounters,
  type TurnClock,
  type TurnOutcome,
  type TurnReason,
  type TurnWatchdogs,
  type StepVerdict,
  realTurnClock,
  zeroAutoCounters,
} from './turn-state-machine.ts';
import {
  dropTrailingErrorAssistant,
  overflowProximity,
  preSendCompactionDue,
  runCompactionWithDeadline,
  type SerializedCompactions,
} from './compaction.ts';
import { createPiPromptEventDrain } from '../prompt-turn-context.ts';

export interface TurnRuntimeDeps {
  session: AgentSession;
  turnId: string;
  userMessage: string;
  images?: Array<{ type: 'image'; data: string; mimeType: string }>;
  /** Emit a worker→main event through the existing `event` envelope (polo_turn_status / polo_turn_end / synthetic agent_end). */
  emitEvent(event: Record<string, unknown>): void;
  /** The per-turn forwarding path (strip snapshots, anchors, prefetch). */
  forwardEvent(event: AgentSessionEvent): void;
  /** The top-level error channel (prompt_error-style failures). */
  emitError(message: string, code: string): void;
  /** Real reserveTokens from Polo's pinned settings manager (16384 default). */
  reserveTokens(): number;
  /** The session's compaction chain (serializes manual + runtime compactions). */
  compactionChain: SerializedCompactions;
  compactionInstructions?: string;
  params?: TurnRuntimeParams;
  clock?: TurnClock;
  debug(message: string): void;
}

export interface TurnRuntime {
  readonly turnId: string;
  /**
   * Subscription gate: true = forward, false = hold (agent_end, and an
   * overflow-shaped error message_end awaiting the recovery verdict) /
   * drop (post-terminal).
   */
  observe(event: AgentSessionEvent): boolean;
  /** Bridge surface for the output-limit streamFn hooks (watchdogs + counters). */
  onRequestIssued(): void;
  onProviderEvent(): void;
  onRequestEnd(): void;
  onLimitChange(): void;
  /** Runs the whole turn loop; resolves once the turn is finalized. */
  run(): Promise<void>;
  /** User/system abort: stop the SDK work and finalize exactly once. */
  requestAbort(): Promise<void>;
  /** Stop the watchdogs (turn loop exited or the server is shutting down). */
  dispose(): void;
}

export function createTurnRuntime(deps: TurnRuntimeDeps): TurnRuntime {
  const params = deps.params ?? resolveTurnRuntimeParams();
  const clock = deps.clock ?? realTurnClock;
  const overflowPatterns: readonly RegExp[] = getOverflowPatterns();
  const counters: TurnAutoCounters = zeroAutoCounters();
  const reasons = new Set<TurnReason>();

  // Judgment baseline (see the header INVARIANT): only assistant messages at
  // or after this index are THIS turn's. Re-anchored after every successful
  // compaction — see reanchorJudgmentBaseline().
  let judgmentBaseline = deps.session.agent.state.messages.length;

  // N5 (review ruling ②, turn-local staleness): whether THIS turn already
  // compacted successfully. It gates the overflow proximity reading for the
  // rest of the turn — a compaction BEFORE this turn (manual /compact, a
  // previous turn's pre-send) no longer freezes the verdict (see
  // overflowProximity).
  let compactedThisTurn = false;

  let finalized = false;
  let finalizedResolve: (() => void) | undefined;
  const finalizedPromise = new Promise<void>(resolve => { finalizedResolve = resolve; });
  let heldAgentEnd: AgentSessionEvent | null = null;
  /**
   * POO-479 unit 4 review: an overflow-SHAPED error message_end, held back
   * from the main process until this turn's recovery verdict is known. The
   * recovery (整理 → drop → continue) only runs AFTER the SDK fired this
   * event, so forwarding it verbatim would draw the error red card for a turn
   * the worker is about to recover silently — the baseline surfaced it first
   * and hid nothing (TC-BASE-03: a successful recovery is invisible to the
   * user). Hold gate = the overflow word list ONLY (the same list the state
   * machine judges with, via isOverflowShaped); the finalized rule's window
   * proximity half is decided in the loop. Released verbatim before the
   * terminal on every non-success exit (recovery failed, abort, watchdog
   * halt, no-recovery verdict — the red card then lands on the baseline error
   * path); DISCARDED forever once the recovery resend is committed (an error
   * the resent request itself produces repopulates the slot fresh and keeps
   * its own red card).
   */
  let heldOverflowError: AgentSessionEvent | null = null;
  let abortRequested = false;
  let pendingFinalOutcome: TurnOutcome | null = null;
  let promptError: string | undefined;
  /**
   * POO-479 unit 4 review (plan §7 ruling ⑦): the worker's authoritative
   * 「已开始」signal. The FIRST model request issue of THIS turn emits
   * `polo_turn_status{phase:'started'}` exactly once — continuation requests
   * (unit 6's resent/recovery requests ride the same turn) do NOT re-emit.
   * The main process permanently disarms its no-motion watchdog on it: from
   * there on, this turn's silence is owned by the worker's first-event
   * watchdog (ruling ①: no resend), and the main 30s only ever guards the
   *「prompt written → request issued」gap.
   */
  let startedSignaled = false;
  /** Watchdog halt's secondary deadline (review I1) — cleared by finalize. */
  let haltBailHandle: unknown;

  const debug = (message: string): void => deps.debug(`[turn ${deps.turnId}] ${message}`);

  /** Every assistant produced after this moment is THIS turn's (B1). */
  function reanchorJudgmentBaseline(): void {
    judgmentBaseline = deps.session.agent.state.messages.length;
    debug(`judgment baseline re-anchored at ${judgmentBaseline}`);
  }

  // POO-479 review B2: the rollback flag removes the three WATCHDOG timers
  // (first event / stream idle / post-compaction resend start). It does NOT
  // remove the compaction operation's own runCompactionWithDeadline deadline
  // — bounded waits are an invariant, not a watchdog.
  const noopWatchdogs: TurnWatchdogs = {
    onRequestIssued() { },
    onProviderEvent() { },
    onRequestEnd() { },
    onCompactionStarted() { },
    onCompactionEnded() { },
    dispose() { },
  };
  const watchdogs = TURN_RUNTIME_FLAGS.watchdogs ? createTurnWatchdogs({
    onFirstEventTimeout: () => {
      // Ruling (plan §7 #1): the request WAS issued — no automatic resend;
      // end the turn as no_response (calibration owns the 30s constant).
      halt('no_response', `no first provider event within ${params.firstEventTimeoutMs}ms of the issued request`);
    },
    onStreamIdleTimeout: () => halt('stalled', `no stream data for ${params.streamIdleTimeoutMs}ms while a request was in flight`),
    // Ruling ③ (plan §7): this timer guards ONLY the Polo-internal gap between
    // "compaction ended" and "the resend REQUEST was issued" — once the request
    // is out, the first-event watchdog owns the silence.
    onResendStartTimeout: () => halt('no_response', `the post-compaction resend request was not issued within ${params.compactResendStartTimeoutMs}ms`),
    onCompactionDeadline: () => {
      // runCompactionWithDeadline rejects at the same moment and owns the
      // caller-visible failure; this callback only keeps the log line.
      debug('compaction deadline reached');
    },
  }, clock, params) : noopWatchdogs;

  function halt(outcome: TurnOutcome, why: string): void {
    if (finalized || abortRequested) return;
    debug(`watchdog: ${why} → ${outcome}`);
    pendingFinalOutcome = outcome;
    void abortSession();
    // Secondary deadline (review I1): the watchdog's own session.abort() can
    // wedge — if the loop has not finalized through the abort's agent_end
    // within drainDeadlineMs, finalize DIRECTLY instead of waiting forever.
    clock.clearTimeout(haltBailHandle);
    haltBailHandle = clock.setTimeout(() => {
      haltBailHandle = undefined;
      if (!finalized) finalize(outcome);
    }, params.drainDeadlineMs);
  }

  async function abortSession(): Promise<void> {
    try {
      await deps.session.abort();
    } catch (error) {
      debug(`session.abort failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function emitPoloTurnEnd(outcome: TurnOutcome): void {
    deps.emitEvent({
      type: 'polo_turn_end',
      outcome,
      auto: { ...counters },
      reasons: [...reasons],
    });
  }

  /** The single exit: polo_turn_end FIRST, then the one final agent_end. */
  function finalize(outcome: TurnOutcome): void {
    if (finalized) return;
    // A held overflow error message_end still here at finalize time means the
    // recovery did NOT complete (compaction failed, continue failed, abort,
    // watchdog halt, or the finalized rule said no recovery): release it
    // BEFORE polo_turn_end so the main process's error presentation (red
    // card) rides this turn's baseline error path, in the same event order
    // the pre-holding worker produced. Only a SUCCESSFUL recovery discards it.
    const heldError = heldOverflowError;
    heldOverflowError = null;
    if (heldError) deps.forwardEvent(heldError);
    finalized = true;
    if (haltBailHandle !== undefined) {
      clock.clearTimeout(haltBailHandle);
      haltBailHandle = undefined;
    }
    watchdogs.dispose();
    const finalOutcome = pendingFinalOutcome ?? outcome;
    emitPoloTurnEnd(finalOutcome);
    const held = heldAgentEnd;
    heldAgentEnd = null;
    if (held) deps.forwardEvent(held);
    else deps.emitEvent({ type: 'agent_end', messages: [] });
    finalizedResolve?.();
  }

  function checkHalted(): boolean {
    return finalized;
  }

  function checkAborted(): boolean {
    if (finalized) return true;
    if (abortRequested) {
      finalize('aborted');
      return true;
    }
    return false;
  }

  async function drainTurnEvents(): Promise<void> {
    const drain = createPiPromptEventDrain(deps.session, { deadlineMs: params.drainDeadlineMs });
    await drain();
  }

  function lastAssistantSnapshot(): AssistantSnapshot | undefined {
    const messages = deps.session.agent.state.messages;
    // B1 invariant: scan only from the judgment baseline — everything at or
    // after it was produced by THIS turn (see the header).
    for (let index = messages.length - 1; index >= judgmentBaseline; index--) {
      const message = messages[index] as { role?: string } | undefined;
      if (message?.role !== 'assistant') continue;
      const shaped = message as unknown as {
        stopReason?: string;
        errorMessage?: string;
        content?: unknown;
      };
      const content = Array.isArray(shaped.content) ? shaped.content as Array<{ type?: string; text?: unknown }> : [];
      return {
        stopReason: (shaped.stopReason as AssistantSnapshot['stopReason']) ?? 'error',
        hasText: content.some(block => block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0),
        hasToolCall: content.some(block => block?.type === 'toolCall'),
        hasThinking: content.some(block => block?.type === 'thinking'),
        errorMessage: shaped.errorMessage,
      };
    }
    return undefined;
  }

  /** Latest THIS-turn assistant snapshot plus its verdict (null = none yet). */
  function judgeCurrentRun(): { verdict: StepVerdict; snapshot: AssistantSnapshot } | null {
    const snapshot = lastAssistantSnapshot();
    if (!snapshot) return null;
    return { verdict: judgeStep(snapshot, overflowPatterns, RATE_LIMIT_ERROR_PATTERNS), snapshot };
  }

  async function runCompactionStep(kind: 'pre-send' | 'overflow-recovery'): Promise<boolean> {
    // User abort wins (review P3): never start a NEW summary request once the
    // turn has been asked to stop. Checked twice — here (fast path, before
    // even queueing) and inside the chain lambda below (an abort that arrives
    // while this step is queued behind a manual compaction must not start a
    // summary request once the slot opens).
    if (checkAborted()) return false;
    debug(`${kind} compaction starting`);
    watchdogs.onCompactionStarted();
    try {
      await deps.compactionChain.run(() => {
        // The chain-slot re-check (review N1): the pre-queue check above may
        // be minutes stale when a manual /compact holds the chain.
        if (checkAborted()) {
          return Promise.reject(new Error('turn aborted before the compaction request could start'));
        }
        return runCompactionWithDeadline(deps.session, {
          customInstructions: deps.compactionInstructions,
          deadlineMs: params.compactionDeadlineMs,
          clock,
          onDeadline: () => debug(`${kind} compaction exceeded its deadline`),
        });
      });
      counters.compactions += 1;
      // N5 (review ruling ②, turn-local scope): the rebuilt state carries the
      // PRE-compaction usage until a fresh reply lands — the overflow
      // proximity reading must not trust it for the REST of this turn.
      compactedThisTurn = true;
      // The reply that follows must START within compactResendStartTimeoutMs
      // (disarmed when the resend request is issued — see createTurnWatchdogs).
      watchdogs.onCompactionEnded(true);
      debug(`${kind} compaction finished`);
      return true;
    } catch (error) {
      watchdogs.onCompactionEnded(false);
      // Review I4 + N2: a genuine failure is recorded on polo_turn_end.reasons
      // (a failed PRE-SEND compaction still ends the turn 'completed' after the
      // reply — the reason is the only trace on the event stream), split per
      // kind (N6). A user abort — or a watchdog/timeout finalize that already
      // closed the turn mid-compaction — is NOT a compaction failure: no reason.
      if (!abortRequested && !finalized) {
        reasons.add(kind === 'pre-send' ? 'compaction_failed_presend' : 'compaction_failed_recovery');
      }
      debug(`${kind} compaction ${abortRequested || finalized ? 'dropped (turn already stopping)' : 'failed'}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  return {
    turnId: deps.turnId,

    observe(event) {
      if (finalized) return false; // 终态之后不再转发任何事件
      if (event.type === 'agent_end') {
        // Hold the latest agent_end; the loop releases exactly ONE final one
        // after polo_turn_end (order contract).
        heldAgentEnd = event;
        return false;
      }
      // POO-479 unit 4 review: hold an overflow-shaped ERROR message_end
      // until the recovery verdict is known (see heldOverflowError). Held
      // events produce no adapter output — in particular NO text_complete —
      // and no pi_turn_anchor, matching the order contract. Released before
      // the terminal unless the recovery succeeds (then never forwarded).
      if (event.type === 'message_end') {
        const msg = (event as { message?: { role?: string; stopReason?: string; errorMessage?: string } }).message;
        if (msg?.role === 'assistant'
          && msg.stopReason === 'error'
          && isOverflowShaped(overflowPatterns, RATE_LIMIT_ERROR_PATTERNS, msg.errorMessage)) {
          heldOverflowError = event;
          return false;
        }
      }
      return true;
    },

    onRequestIssued() {
      // Ruling ⑦ (see startedSignaled above): exactly one `started` per turn,
      // on the first request issue — before any provider event can stream.
      if (!startedSignaled) {
        startedSignaled = true;
        deps.emitEvent({ type: 'polo_turn_status', phase: 'started' });
      }
      watchdogs.onRequestIssued();
    },
    onProviderEvent() { watchdogs.onProviderEvent(); },
    onRequestEnd() { watchdogs.onRequestEnd(); },
    onLimitChange() { counters.limitDowngrades += 1; },

    async run() {
      try {
        // --- pre-send compaction (flag + threshold; failure → send anyway) ---
        if (TURN_RUNTIME_FLAGS.preSendCompaction
          && preSendCompactionDue(deps.session, deps.reserveTokens())) {
          debug('context nearing the window — compacting before send');
          const ok = await runCompactionStep('pre-send');
          if (checkHalted()) return;
          if (!ok) {
            if (checkAborted()) return;
            // Plan Q3: a failed PRE-SEND compaction never ends the turn —
            // record (polo_turn_end.reasons, review I4) and send anyway.
            // `compaction_failed` as an OUTCOME is reserved for a failed
            // RECOVERY compaction on a true overflow.
          } else if (checkAborted()) {
            return;
          } else {
            // B1 re-anchor #1: compact() rebuilt agent.state.messages from
            // the session entries — the old index no longer points past this
            // turn's user message. Everything from HERE on is this turn's.
            reanchorJudgmentBaseline();
          }
        }

        // --- the ONE user prompt of this turn ---
        try {
          await deps.session.prompt(deps.userMessage, {
            images: deps.images && deps.images.length > 0 ? deps.images : undefined,
            streamingBehavior: 'followUp',
          });
        } catch (error) {
          promptError = error instanceof Error ? error.message : String(error);
          debug(`session.prompt failed: ${promptError}`);
        }
        if (checkHalted()) return;

        // --- loop: drain → judge → (recovering) → drain — the user message
        // is NEVER re-sent here; the recovery path continues the transcript
        // with agent.continue() (plan §4: 循环＝判定；终止则退出；
        // recovering 执行动作；drain). ---
        for (;;) {
          await drainTurnEvents();
          if (checkHalted()) return;

          const judged = judgeCurrentRun();
          debug(`verdict: ${judged?.verdict.kind ?? 'none'}${promptError ? ' (prompt failed)' : ''}`);

          if (!judged) {
            if (promptError) deps.emitError(promptError, 'prompt_error');
            finalize(pendingFinalOutcome ?? (promptError ? 'error' : 'no_response'));
            return;
          }

          const { verdict, snapshot } = judged;
          const reason = reasonFor(verdict);
          if (reason) reasons.add(reason);

          if (TURN_RUNTIME_FLAGS.overflowRecovery
            && verdict.kind === 'overflow_error'
            && counters.overflowResends < CONTINUATION_LIMITS.overflowRecoveries
            // Single source of truth for the finalized rule (review P3):
            // word-list match (already established by the verdict) AND the
            // window proximity from the message state.
            && isTrueOverflow(overflowPatterns, RATE_LIMIT_ERROR_PATTERNS, snapshot.errorMessage, overflowProximity(deps.session, deps.reserveTokens(), compactedThisTurn))) {
            // --- recovering: true overflow (word list AND near the window) ---
            counters.overflowResends += 1;
            const compacted = await runCompactionStep('overflow-recovery');
            if (checkHalted()) return;
            if (!compacted) {
              if (checkAborted()) return;
              // 真超窗且恢复整理失败 → compaction_failed (plan Q3).
              finalize('compaction_failed');
              return;
            }
            if (checkAborted()) return;
            // Drop the trailing error assistant from the REBUILT agent state
            // (compact() read the session entries, where the error message is
            // persisted for history — without this the resent request would
            // carry it; plan §8 最易做错 #3).
            dropTrailingErrorAssistant(deps.session);
            // B1 re-anchor #2: the drop itself shortens the rebuilt array, so
            // the resent reply must be scanned from HERE (the old anchor would
            // sit above it and the recovery's outcome would be misjudged).
            reanchorJudgmentBaseline();
            // The recovery resend is COMMITTED: the ORIGINAL overflow error
            // never surfaces now — a successful recovery is invisible to the
            // user (TC-BASE-03). Discard it HERE (not after the await): an
            // error the resent request itself produces fires DURING
            // continue(), repopulates the hold slot fresh, and must survive
            // to finalize for its own red card.
            heldOverflowError = null;
            try {
              await deps.session.agent.continue();
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              debug(`recovery continue failed: ${message}`);
              // Unit 5 review (P3): the ORIGINAL held error died at the
              // discard above (the resend was committed), and a continue()
              // that throws usually never produced a fresh error event to
              // repopulate the slot — finalize alone would end this turn
              // SILENTLY (outcome on polo_turn_end only, no error on the
              // wire). Surface it on the error channel like the outer
              // `turn loop failed` handler, then finalize. (If a fresh error
              // event DID arrive mid-continue, it repopulates the slot and
              // finalize still releases it — both signals describe the same
              // failure.)
              deps.emitError(message, 'prompt_error');
              finalize('error');
              return;
            }
            continue; // drain + judge the resent run
          }

          if (verdict.kind === 'overflow_error') {
            // The finalized rule said NO recovery: the flag is off (rollback
            // B2), the budget is spent, or the usage reading is not near the
            // window — the original error surfaces verbatim, no compaction.
            debug('overflow-shaped error without recovery (flag/budget/proximity) — surfacing as a plain error');
          }

          finalize(outcomeFor(verdict));
          return;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        debug(`turn loop failed: ${message}`);
        // A watchdog/abort finalize may already have closed the turn while an
        // in-flight step rejected — the terminal stays theirs (review P3).
        if (finalized) return;
        deps.emitError(message, 'prompt_error');
        finalize('error');
      }
    },

    async requestAbort() {
      if (finalized) return;
      abortRequested = true;
      // Review I1 — the bound starts BEFORE session.abort() and races the
      // WHOLE abort path: the loop normally finalizes on the abort's
      // agent_end (held → judged → finalized), but a wedged session.abort()
      // must not hang the abort RPC either. On timeout this function
      // finalizes 'aborted' DIRECTLY; an abort that settles later is
      // harmless (post-terminal events are dropped by the observe gate), so
      // it is deliberately not awaited past the race.
      let wake: (() => void) | undefined;
      const timeoutGate = new Promise<void>(resolve => { wake = resolve; });
      const timeoutHandle = clock.setTimeout(() => wake?.(), params.drainDeadlineMs);
      const aborting = abortSession();
      try {
        await Promise.race([finalizedPromise, timeoutGate]);
      } finally {
        clock.clearTimeout(timeoutHandle);
      }
      if (!finalized) finalize('aborted');
      void aborting;
    },

    dispose() {
      watchdogs.dispose();
    },
  };
}
