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
 * text. Usage of multiple segments merges via the state machine's mergeUsage
 * rules (input/cacheRead/cacheWrite/totalTokens from the last segment;
 * output and cost summed) once unit 6 wires continuations.
 *
 * Overflow verdict = the FINALIZED rule (POO-479 review round): the error
 * matches the SDK overflow word list AND the context occupancy is nearing
 * the window (`contextTokens > contextWindow - reserveTokens`, same formula
 * as the pre-send check). A ladder-exhausted output-limit rejection
 * (limitDowngrades > 0, usage NOT near the window) surfaces the original
 * error verbatim and NEVER compacts. A true overflow recovers ONCE per turn:
 * drop the trailing error assistant → session.compact() → drop the trailing
 * error assistant again (compact rebuilt agent state from the session file
 * where the error persists) → session.agent.continue().
 *
 * Unit 3 deliberately does NOT continue truncated replies: every `length`
 * classification ends the turn as `incomplete` with the classification in
 * `polo_turn_end.reasons` (autoContinue flag preset, path arrives in unit 6/7).
 */
import type { AgentSession, AgentSessionEvent } from '@mariozechner/pi-coding-agent';
import { getOverflowPatterns } from '@mariozechner/pi-ai';
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts';
import { CONTINUATION_LIMITS, resolveTurnRuntimeParams, type TurnRuntimeParams } from './params.ts';
import { RATE_LIMIT_ERROR_PATTERNS } from './output-limit.ts';
import {
  createTurnWatchdogs,
  judgeStep,
  outcomeFor,
  reasonFor,
  type AssistantSnapshot,
  type TurnAutoCounters,
  type TurnClock,
  type TurnOutcome,
  type TurnReason,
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
  /** Subscription gate: true = forward, false = hold (agent_end) / drop (post-terminal). */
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

  // Baseline so judging only ever sees messages THIS turn produced.
  const baselineMessageCount = deps.session.agent.state.messages.length;

  let finalized = false;
  let finalizedResolve: (() => void) | undefined;
  const finalizedPromise = new Promise<void>(resolve => { finalizedResolve = resolve; });
  let heldAgentEnd: AgentSessionEvent | null = null;
  let abortRequested = false;
  let pendingFinalOutcome: TurnOutcome | null = null;
  let promptError: string | undefined;

  const debug = (message: string): void => deps.debug(`[turn ${deps.turnId}] ${message}`);

  const watchdogs = createTurnWatchdogs({
    onFirstEventTimeout: () => {
      // Ruling (plan §7 #1): the request WAS issued — no automatic resend;
      // end the turn as no_response (calibration owns the 30s constant).
      halt('no_response', `no first provider event within ${params.firstEventTimeoutMs}ms of the issued request`);
    },
    onStreamIdleTimeout: () => halt('stalled', `no stream data for ${params.streamIdleTimeoutMs}ms while a request was in flight`),
    onResendStartTimeout: () => halt('no_response', `the post-compaction reply did not start within ${params.compactResendStartTimeoutMs}ms`),
    onCompactionDeadline: () => {
      // runCompactionWithDeadline rejects at the same moment and owns the
      // caller-visible failure; this callback only keeps the log line.
      debug('compaction deadline reached');
    },
  }, clock, params);

  function halt(outcome: TurnOutcome, why: string): void {
    if (finalized || abortRequested) return;
    debug(`watchdog: ${why} → ${outcome}`);
    pendingFinalOutcome = outcome;
    void abortSession();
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
    finalized = true;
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
    for (let index = messages.length - 1; index >= baselineMessageCount; index--) {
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

  function judgeCurrentRun(): StepVerdict | null {
    const snapshot = lastAssistantSnapshot();
    if (!snapshot) return null;
    return judgeStep(snapshot, overflowPatterns, RATE_LIMIT_ERROR_PATTERNS);
  }

  async function runCompactionStep(kind: 'pre-send' | 'overflow-recovery'): Promise<boolean> {
    debug(`${kind} compaction starting`);
    watchdogs.onCompactionStarted();
    try {
      await deps.compactionChain.run(() => runCompactionWithDeadline(deps.session, {
        customInstructions: deps.compactionInstructions,
        deadlineMs: params.compactionDeadlineMs,
        clock,
        onDeadline: () => debug(`${kind} compaction exceeded its deadline`),
      }));
      counters.compactions += 1;
      // The reply that follows must START within compactResendStartTimeoutMs
      // (disarmed by its first provider event — see createTurnWatchdogs).
      watchdogs.onCompactionEnded(true);
      debug(`${kind} compaction finished`);
      return true;
    } catch (error) {
      watchdogs.onCompactionEnded(false);
      debug(`${kind} compaction failed: ${error instanceof Error ? error.message : String(error)}`);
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
      return true;
    },

    onRequestIssued() { watchdogs.onRequestIssued(); },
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
            // record and send anyway. `compaction_failed` is reserved for a
            // failed RECOVERY compaction on a true overflow.
          } else if (checkAborted()) {
            return;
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

          const verdict = judgeCurrentRun();
          debug(`verdict: ${verdict?.kind ?? 'none'}${promptError ? ' (prompt failed)' : ''}`);

          if (!verdict) {
            if (promptError) deps.emitError(promptError, 'prompt_error');
            finalize(pendingFinalOutcome ?? (promptError ? 'error' : 'no_response'));
            return;
          }

          const reason = reasonFor(verdict);
          if (reason) reasons.add(reason);

          if (verdict.kind === 'overflow_error'
            && counters.overflowResends < CONTINUATION_LIMITS.overflowRecoveries
            && overflowProximity(deps.session, deps.reserveTokens())) {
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
            // Drop the trailing error assistant AGAIN: compact() rebuilt the
            // agent state from the session file, where the error message was
            // persisted for history (plan §8 最易做错 #3).
            dropTrailingErrorAssistant(deps.session);
            try {
              await deps.session.agent.continue();
            } catch (error) {
              debug(`recovery continue failed: ${error instanceof Error ? error.message : String(error)}`);
              finalize('error');
              return;
            }
            continue; // drain + judge the resent run
          }

          if (verdict.kind === 'overflow_error') {
            // Word-list match WITHOUT window proximity → the finalized rule
            // calls it an output-limit rejection: the original error surfaces
            // verbatim, no compaction (limits also land here once exhausted).
            debug('overflow-shaped error without window proximity (or recovery budget spent) — surfacing as a plain error');
          }

          finalize(outcomeFor(verdict));
          return;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        debug(`turn loop failed: ${message}`);
        deps.emitError(message, 'prompt_error');
        finalize('error');
      }
    },

    async requestAbort() {
      if (finalized) return;
      abortRequested = true;
      await abortSession();
      // The loop finalizes on the abort's agent_end (held → judged →
      // finalized); bound that wait so a wedged SDK cannot hang the abort
      // RPC either.
      let wake: (() => void) | undefined;
      const timeoutGate = new Promise<void>(resolve => { wake = resolve; });
      const timeoutHandle = clock.setTimeout(() => wake?.(), params.drainDeadlineMs);
      try {
        await Promise.race([finalizedPromise, timeoutGate]);
      } finally {
        clock.clearTimeout(timeoutHandle);
      }
      if (!finalized) finalize('aborted');
    },

    dispose() {
      watchdogs.dispose();
    },
  };
}
