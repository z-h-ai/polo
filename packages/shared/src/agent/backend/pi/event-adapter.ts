/**
 * Pi SDK Event Adapter
 *
 * Maps Pi Agent Core events (AgentEvent / AgentSessionEvent) to
 * Polo AI's AgentEvent format for UI compatibility.
 *
 * Pi emits fine-grained lifecycle events. We translate them into
 * the same event vocabulary the renderer already understands from
 * Claude / Codex / Copilot backends.
 *
 * POO-479 unit 4: the main-process overflow-recovery state machine and its
 * three fallback timers are DELETED (plan §3.4 删除清单). Since POO-479
 * unit 3 the pi worker owns the whole turn — its turn runtime decides when
 * to compact and whether to resend, and every turn ends with exactly one
 * `polo_turn_end` → `agent_end` pair (the legacy exits included). The queue
 * therefore always completes on `agent_end` and the adapter never holds it
 * open; the worker's `polo_turn_status` / `polo_turn_end` map through here
 * to `status`(statusType) / `turn_outcome` for the SessionManager.
 */

import type { AgentEvent as PoloAiEvent } from '@polo-ai/core/types';
import type {
  AgentEvent as PiAgentEvent,
} from '@mariozechner/pi-agent-core';
import type {
  AgentSessionEvent,
} from '@mariozechner/pi-coding-agent';
import type { AssistantMessageEvent } from '@mariozechner/pi-ai';
import { BaseEventAdapter } from '../base-event-adapter.ts';
import { PI_TOOL_NAME_MAP } from './constants.ts';
import { toolMetadataStore } from '../../../interceptor-common.ts';
import { parseError } from '../../errors.ts';
// POO-356 Plan A Step 3a: unwrap a use_tool dispatch so the UI sees the REAL
// inner tool, exactly like a native call.
import {
  DELEGATE_TOOL_NAME,
  SESSION_TOOL_NAMES,
  SESSION_TOOL_NAME_PREFIX,
  USE_TOOL_TOOL_NAME_PREFIXED,
  unwrapUseToolInvocation,
} from '@polo-ai/session-tools-core';

/**
 * The pi worker's POO-479 turn-contract events (plan §3 worker→main). They
 * ride the same `event` envelope as the SDK session events and are mapped
 * by this adapter — they are Polo's own vocabulary, not the SDK's.
 */
type PoloWorkerTurnEvent =
  | { type: 'polo_turn_status'; phase?: string; reason?: string; attempt?: number }
  | { type: 'polo_turn_end'; outcome?: string; auto?: Record<string, number>; reasons?: string[] }
  | { type: 'polo_plan_update'; supersededId?: string; snapshot?: unknown }
  | { type: 'polo_plan_verify'; requestId?: string; replyExcerpt?: string }
  | { type: 'polo_pre_deliver_verify'; requestId?: string; writtenPaths?: string[]; replyExcerpt?: string; waitMs?: number };

/**
 * Combined event type the adapter can handle.
 * AgentSessionEvent is a superset of PiAgentEvent (adds compaction_*, auto_retry_*, queue_update).
 */
type PiEvent = PiAgentEvent | AgentSessionEvent | PoloWorkerTurnEvent;

/**
 * POO-479 unit 4 review (P3): the plan §3 回合终态 vocabulary — the ONLY
 * outcome values the SessionManager terminal table knows. A
 * `polo_turn_end.outcome` outside this set degrades to 'error' (a malformed
 * or newer-vocabulary worker must never read as a completion). Elements are
 * type-checked against the `turn_outcome` AgentEvent union: a typo here
 * fails the typecheck.
 */
const TURN_OUTCOME_VOCABULARY: ReadonlySet<Extract<PoloAiEvent, { type: 'turn_outcome' }>['outcome']> = new Set([
  'completed',
  'aborted',
  'error',
  'incomplete',
  'thinking_only',
  'empty_response',
  'stalled',
  'no_response',
  'compaction_failed',
]);

/**
 * Maps Pi SDK events to Polo AIEvents for UI compatibility.
 *
 * Event mapping:
 * - message_update (text_delta in assistantMessageEvent) → text_delta
 * - message_end → text_complete
 * - tool_execution_start → tool_start
 * - tool_execution_end → tool_result
 * - agent_end → complete
 * - compaction_start → status (statusType 'compacting')
 * - compaction_end → info (success) / nothing (failure — the worker's
 *   polo_turn_end outcome owns the terminal presentation; POO-479 unit 4
 *   review P2-3 removed the duplicate user-visible error row)
 * - polo_turn_status (worker) → status (statusType 'continuing' for the
 *   continuing phase; the admitted phase yields nothing — 受理 itself has no
 *   user-visible line, and it must NOT count as "已开始" for the no-motion
 *   resend watchdog); the started phase (plan §7 ruling ⑦) maps to the
 *   non-UI `turn_started` liveness event, also re-emitted idempotently on
 *   the turn's first producing event
 * - polo_turn_end (worker) → turn_outcome (unknown outcomes degrade to
 *   'error', never silently to a completion)
 * - auto_retry_* → explicit no-op (the engine's autonomy is pinned off since
 *   unit 2; an unexpected one stays silent — no event, no warn)
 * - queue_update → ignored (no current UI consumer)
 */
export class PiEventAdapter extends BaseEventAdapter {
  // Track tool names from execution_start for proper tool_result correlation
  private toolNames: Map<string, string> = new Map();

  // Track whether streaming deltas have been received for the current message
  private hasStreamedDeltas: boolean = false;

  // Track whether a final (non-intermediate) text_complete has been emitted this turn
  private hasEmittedFinalText: boolean = false;

  // POO-479 unit 4 review (plan §7 ruling ⑦): whether this turn already
  // emitted the `turn_started` liveness signal — set by the worker's
  // `polo_turn_status{phase:'started'}` (request issued) OR by the turn's
  // first producing message_update (belt-and-suspenders), whichever comes
  // first. Exactly one emission per turn; reset at the turn boundaries.
  private turnStartedSignaled: boolean = false;

  // POO-436: whether a thinking stretch is currently open. `thinking_start`
  // opens it, `thinking_end` / `text_start` / the first `toolcall_start` /
  // `toolcall_delta` / message end / abort / error close it — exactly one
  // `end` per open stretch, and `thinking_delta` never produces any event
  // (its text must never leave the adapter).
  private thinkingActive: boolean = false;

  // Sub-turnId isolation for tool calls within a single Pi turn
  private subTurnCounter: number = 0;
  private messageSubTurnId: string | null = null;

  // Model context window for usage_update events
  private contextWindow: number | undefined;

  // Mini model ID for call_llm display default (#596).
  // Used when the caller didn't specify an explicit model — we fill args.model
  // on the tool_start event so the UI shows the effective default instead of
  // leaving the badge blank.
  private miniModel: string | undefined;

  // Track last usage for emitting with complete event
  private lastUsage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { total: number } } | undefined;

  constructor() {
    super('pi-event');
  }

  /**
   * Set the model's context window size for usage reporting.
   */
  setContextWindow(cw: number): void {
    this.contextWindow = cw;
  }

  /**
   * Set the mini model ID for call_llm badge default.
   * When the agent's call_llm invocation omits `args.model`, we fill it with
   * this so the UI badge shows the effective default instead of nothing.
   * Explicit `args.model` values from the agent are always preserved.
   */
  setMiniModel(model: string | undefined): void {
    this.miniModel = model;
  }

  /**
   * Generate a unique sub-turnId for a text block within the current turn.
   */
  private nextSubTurnId(prefix: string): string {
    const base = this.currentTurnId || 'unknown';
    return `${base}__${prefix}${this.subTurnCounter++}`;
  }

  /**
   * POO-436: close the open thinking stretch with exactly one content-free
   * `thinking_activity:end`. No-op when no stretch is open. The event carries
   * only the phase and the turn correlation id — never thinking text.
   */
  private* endThinkingActivity(): Generator<PoloAiEvent> {
    if (!this.thinkingActive) return;
    this.thinkingActive = false;
    yield {
      type: 'thinking_activity',
      phase: 'end',
      turnId: this.currentTurnId ?? undefined,
    };
  }

  protected onTurnStart(): void {
    this.toolNames.clear();
    this.hasStreamedDeltas = false;
    this.hasEmittedFinalText = false;
    this.turnStartedSignaled = false;
    this.subTurnCounter = 0;
    this.messageSubTurnId = null;
    // POO-436: a turn interrupted mid-thinking leaves the stretch latched —
    // the abort path's own `end` (message_end / agent_end) or the renderer's
    // turn-end clears already cover the UI; here we just make sure a stale
    // open stretch cannot leak into the new turn as a duplicate `end`.
    this.thinkingActive = false;
    this.log.debug('Turn started', { turnIndex: this.turnIndex });
  }

  /**
   * Adapt a Pi SDK event to zero or more Polo AIEvents.
   */
  *adaptEvent(event: PiEvent): Generator<PoloAiEvent> {
    // Polo AI-injected event from pi-agent-server (not part of the Pi SDK).
    // The subprocess emits this immediately after each `message_end` to deliver
    // the correct `sdkTurnAnchor` (the leaf id AFTER the SDK has appended the
    // assistant entry). We forward it through as-is — SessionManager correlates
    // it to a Polo AI assistant message via `sdkMessageId`. See polo-ai-oss#782.
    if ((event as { type?: string }).type === 'pi_turn_anchor') {
      const e = event as unknown as { sdkMessageId?: string; sdkTurnAnchor?: string };
      if (e.sdkMessageId && e.sdkTurnAnchor) {
        yield {
          type: 'pi_turn_anchor',
          sdkMessageId: e.sdkMessageId,
          sdkTurnAnchor: e.sdkTurnAnchor,
        };
      }
      return;
    }

    switch (event.type) {
      // ============================================================
      // Agent lifecycle events
      // ============================================================

      case 'agent_start':
        // Internal — agent run has started
        break;

      case 'agent_end':
        // POO-436: agent run ended (normal completion, abort or error) —
        // close any open thinking stretch so the UI timer never dangles.
        yield* this.endThinkingActivity();
        // POO-479 unit 4: the worker's turn runtime released its ONE final
        // agent_end (after polo_turn_end) — nothing to hold open anymore.
        if (this.lastUsage) {
          const inputTokens = this.lastUsage.input + (this.lastUsage.cacheRead || 0);
          yield {
            type: 'complete',
            usage: {
              inputTokens,
              outputTokens: this.lastUsage.output,
              cacheReadTokens: this.lastUsage.cacheRead,
              cacheCreationTokens: this.lastUsage.cacheWrite,
              costUsd: this.lastUsage.cost.total,
              contextWindow: this.contextWindow,
            },
          };
        } else {
          yield { type: 'complete' };
        }
        break;

      // ============================================================
      // Turn events
      // ============================================================

      case 'turn_start':
        // Pi SDK turn_start has no ID, so generate one for event correlation
        this.currentTurnId = `pi-turn-${this.turnIndex}`;
        break;

      case 'turn_end':
        // Don't emit 'complete' here — agent_end handles it.
        // Emitting from both causes duplicate messages in session persistence.
        // POO-436: defensive thinking-stretch close at the turn boundary.
        yield* this.endThinkingActivity();
        this.currentTurnId = null;
        this.hasStreamedDeltas = false;
        this.hasEmittedFinalText = false;
        this.turnStartedSignaled = false;
        this.subTurnCounter = 0;
        this.messageSubTurnId = null;
        break;

      // ============================================================
      // Message events (text streaming)
      // ============================================================

      case 'message_start':
        // Pi SDK emits message_start for user messages too — skip non-assistant
        break;

      case 'message_update': {
        // Pi SDK emits message_update only for assistant messages (streaming deltas)
        const amEvent: AssistantMessageEvent = event.assistantMessageEvent;
        // POO-479 unit 4 review (plan §7 ruling ⑦, belt-and-suspenders): the
        // turn's FIRST producing event — text, thinking or tool-call args —
        // re-emits the `started` liveness signal even if the worker's own
        // hook-fired signal was lost or never sent (older worker). Idempotent:
        // once per SDK turn (turn_end clears the flag); the main process
        // keeps its own per-turn latch on top, so a redundant re-emission
        // inside one turn is harmless. Covers the pure tool-call-args case
        // where NO other adapted event would reach the SessionManager (a
        // >30s parameter stream must not look like a dead turn).
        if (!this.turnStartedSignaled) {
          this.turnStartedSignaled = true;
          yield { type: 'turn_started' };
        }
        // POO-436: thinking lifecycle → content-free progress events. Only the
        // event TYPE is inspected; `thinking_delta`'s text and
        // `thinking_end`'s accumulated content are never read or forwarded.
        if (amEvent.type === 'thinking_start') {
          if (!this.thinkingActive) {
            this.thinkingActive = true;
            yield {
              type: 'thinking_activity',
              phase: 'start',
              turnId: this.currentTurnId ?? undefined,
            };
          }
        } else if (amEvent.type === 'thinking_end') {
          yield* this.endThinkingActivity();
        } else if (amEvent.type === 'text_start') {
          // Text starting means the model left the thinking block — close the
          // stretch even if a `thinking_end` was dropped by the provider.
          yield* this.endThinkingActivity();
        } else if (amEvent.type === 'toolcall_start' || amEvent.type === 'toolcall_delta') {
          // POO-436 (review): pi-ai's openai-completions stream only emits
          // `thinking_end` when the WHOLE stream finishes. A stretch followed
          // directly by tool-call argument generation (no text in between)
          // would otherwise keep the timer running while the model writes
          // tool args — tens of seconds of over-counted thinking on large
          // Write/Edit calls. Close on the first toolcall event; later
          // deltas are no-ops.
          yield* this.endThinkingActivity();
        }
        if (amEvent.type === 'text_delta' && amEvent.delta) {
          this.hasStreamedDeltas = true;
          if (!this.messageSubTurnId) {
            this.messageSubTurnId = this.nextSubTurnId('m');
          }
          yield {
            type: 'text_delta',
            text: amEvent.delta,
            turnId: this.messageSubTurnId,
          };
        }
        break;
      }

      case 'message_end': {
        // Pi SDK emits message_end for ALL messages (user, assistant, toolResult).
        // Only process assistant messages — skip user prompts and tool results.
        const msg = event.message as { role?: string; stopReason?: string; errorMessage?: string; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { total: number } }; id?: string } | undefined;
        // SDK message id, set by pi-agent-server when forwarding the event.
        // SessionManager uses this to correlate the follow-up `pi_turn_anchor`
        // event to the Polo AI assistant message created here (#782).
        const sdkMessageId = (event as { sdkMessageId?: string }).sdkMessageId ?? msg?.id;
        if (msg?.role !== 'assistant') break;

        // POO-436: message end covers every terminal shape — normal end,
        // stopReason 'aborted' (user Stop) and stopReason 'error' — so close
        // the open thinking stretch exactly once before anything else.
        yield* this.endThinkingActivity();

        // Surface API errors — Pi SDK sets stopReason: 'error' and errorMessage on failures
        if (msg.stopReason === 'error' && msg.errorMessage) {
          // POO-479 unit 4: no overflow interception here anymore — the
          // worker's turn runtime owns overflow recovery (word-list match +
          // window proximity, one recovery per turn); the adapter surfaces
          // the error verbatim either way. The adapter keeps deliberately
          // NOT reading `messages` — an abort's agent_end may carry the
          // aborted assistant (worker contract).
          // Classify the error — auth/billing errors should be typed so SessionManager
          // can trigger its auth-retry pipeline (refresh token + resend).
          const parsed = parseError(new Error(msg.errorMessage));
          const isClassified = parsed.code !== 'unknown_error';
          if (isClassified) {
            yield { type: 'typed_error', error: parsed };
          } else {
            yield { type: 'error', message: msg.errorMessage };
          }
          break;
        }

        // Extract text content from the final assistant message
        const textContent = this.extractTextFromMessage(event.message);
        // Pi SDK stopReason: 'toolUse' means the model will call tools next (intermediate commentary),
        // 'stop'/'end_turn' means final response. Same logic as Claude's stop_reason === 'tool_use'.
        // POO-480 unit 6: a `length` stop whose message also carries tool calls
        // is the SAME shape — the SDK executes those tools and the run
        // continues, so the body text is commentary, not the turn's final
        // reply. Marking it intermediate keeps hasEmittedFinalText open for
        // the real final segment (worker-side continuations merge into one).
        const hasToolCallBlock = Array.isArray((event.message as { content?: unknown } | undefined)?.content)
          && ((event.message as { content?: unknown }).content as Array<{ type?: string }>).some(block => block?.type === 'toolCall');
        const isIntermediate = msg.stopReason === 'toolUse'
          || (msg.stopReason === 'length' && hasToolCallBlock);
        if (textContent && (isIntermediate || !this.hasEmittedFinalText)) {
          if (!isIntermediate) this.hasEmittedFinalText = true;

          const mTurnId = this.messageSubTurnId || this.nextSubTurnId('m');
          this.messageSubTurnId = null;

          yield {
            type: 'text_complete',
            text: textContent,
            isIntermediate,
            turnId: mTurnId,
            sdkMessageId,
          };
          this.hasStreamedDeltas = false;
        }

        // Emit usage_update if the assistant message includes token usage
        if (msg.usage && typeof msg.usage.input === 'number') {
          this.lastUsage = msg.usage;
          const inputTokens = msg.usage.input + (msg.usage.cacheRead || 0);
          yield {
            type: 'usage_update',
            usage: {
              inputTokens,
              contextWindow: this.contextWindow,
            },
          };
        }
        break;
      }

      // ============================================================
      // Tool events
      // ============================================================

      case 'tool_execution_start': {
        const toolCallId = event.toolCallId;
        let toolName = this.resolveToolName(event.toolName);

        // POO-356 Plan A Step 3a: a use_tool dispatch surfaces its INNER tool
        // name + arguments to the UI (toolNames map → matching end event,
        // normalizeToolInput, titles) so Turn Cards render identically to a
        // native call of that tool. If the envelope cannot be unwrapped
        // (malformed / unknown inner name), keep showing use_tool as-is — the
        // executor reports the rejection separately.
        let rawArgs = (event.args ?? {}) as Record<string, unknown>;
        if (toolName === USE_TOOL_TOOL_NAME_PREFIXED) {
          const unwrapped = unwrapUseToolInvocation(rawArgs, bare => SESSION_TOOL_NAMES.has(bare));
          if (unwrapped.ok) {
            toolName = `${SESSION_TOOL_NAME_PREFIX}${unwrapped.bareName}`;
            rawArgs = unwrapped.args;
          }
        }

        this.toolNames.set(toolCallId, toolName);

        // Normalize Pi field names to Claude Code format for UI compatibility
        // (diff stats, diff overlay, document routing all expect Claude Code format)
        const args = this.normalizeToolInput(toolName, rawArgs);

        // POO-534/POO-536 契约修补: `kind` is the main-process-written
        // SYNTHETIC parent-entry marker (toolInput.kind = 'pre_deliver_check'
        // → the「核对」badge). DelegateSchema is non-strict, so a model-sourced
        // (or injected) delegate call could carry `kind` and paint the 核对
        // badge without any check having run (W4: 没核对时不提) — strip it on
        // the delegate record path. The main process writes its own synthetic
        // entries directly (SessionManager runCheckBrainForSession) and never
        // passes through this adapter, so genuine checks keep their marker.
        if (toolName === DELEGATE_TOOL_NAME || toolName === `${SESSION_TOOL_NAME_PREFIX}${DELEGATE_TOOL_NAME}`) {
          delete args.kind;
        }

        // For call_llm, fill in the default display model when the caller didn't
        // specify one — Pi's call_llm defaults to miniModel. We only fill the gap;
        // we never overwrite an explicit agent-provided model (that was the #596 bug).
        if (toolName.includes('call_llm') && this.miniModel && !args.model) {
          args.model = this.miniModel;
        }

        // Canonical metadata from subprocess event payload (interceptor/bridge-authoritative path).
        const eventMeta = this.extractToolMetadataFromEvent(event);

        // Backward-compatibility fallback: shared store (legacy side-channel),
        // with id canonicalization fallback for mixed call-id formats.
        const { meta: storedMeta, keyTried } = this.resolveStoredMetadata(toolCallId);

        // Last-resort fallback: args metadata if present.
        const argsIntent = typeof args._intent === 'string' ? args._intent : undefined;
        const argsDisplayName = typeof args._displayName === 'string' ? args._displayName : undefined;

        const intent = eventMeta?.intent
          || storedMeta?.intent
          || argsIntent
          || (typeof args.description === 'string' ? args.description : undefined);

        const displayName = eventMeta?.displayName
          || storedMeta?.displayName
          || argsDisplayName
          || this.getToolDisplayName(toolName);

        const metadataSource = eventMeta
          ? 'event'
          : storedMeta
            ? `store(${keyTried})`
            : (argsIntent || argsDisplayName)
              ? 'args'
              : (typeof args.description === 'string')
                ? 'description'
                : 'fallback';

        this.log.debug('Tool metadata resolution', {
          toolName,
          toolCallId,
          metadataSource,
          hasIntent: !!intent,
          hasDisplayName: !!displayName,
        });

        // Classify bash commands that are actually file reads
        if (toolName === 'Bash' && typeof args.command === 'string') {
          const readInfo = this.classifyReadCommand(toolCallId, args.command);
          if (readInfo) {
            yield this.createReadToolStart(
              toolCallId,
              readInfo,
              intent,
              'Read File',
            );
            break;
          }
        }

        yield this.createToolStart(
          toolCallId,
          toolName,
          args,
          intent,
          displayName,
        );
        break;
      }

      case 'tool_execution_update': {
        // Accumulate partial output for streaming tool results
        const partialResult = event.partialResult;
        if (partialResult && typeof partialResult === 'object') {
          const content = (partialResult as { content?: Array<{ type: string; text?: string }> }).content;
          if (Array.isArray(content)) {
            for (const part of content) {
              if (part.type === 'text' && part.text) {
                this.accumulateOutput(event.toolCallId, part.text);
              }
            }
          }
        }
        break;
      }

      case 'tool_execution_end': {
        const toolCallId = event.toolCallId;
        const resolvedToolName = this.toolNames.get(toolCallId) || 'tool';
        this.toolNames.delete(toolCallId);

        // Check for block reason
        const blockReason = this.consumeBlockReason(toolCallId, resolvedToolName);

        // Use accumulated output from partial results if available
        const accumulatedOutput = this.consumeOutput(toolCallId);

        const isError = event.isError;
        let result: string;

        if (accumulatedOutput) {
          result = accumulatedOutput;
        } else if (blockReason) {
          result = blockReason;
        } else {
          result = this.extractToolResult(event.result, isError);
        }

        // After tool completion, the assistant may generate new text
        this.hasEmittedFinalText = false;
        this.messageSubTurnId = null;

        // Check if this was classified as a file read
        const readInfo = this.consumeReadCommand(toolCallId);
        if (readInfo) {
          yield this.createToolResult(toolCallId, 'Read', result, isError);
          break;
        }

        yield this.createToolResult(toolCallId, resolvedToolName, result, isError);
        break;
      }

      // ============================================================
      // Session-level events (AgentSessionEvent extensions)
      // ============================================================

      // ============================================================
      // Worker turn contract (POO-479 unit 3) — mapped for the main process
      // ============================================================

      case 'polo_turn_status': {
        // plan §3 worker→main: {phase:'admitted'} at handlePrompt entry,
        // {phase:'started'} when the turn's first model request was issued
        // (plan §7 ruling ⑦), {phase:'continuing', reason, attempt} on the
        // first continuation.
        // admitted yields NOTHING: 受理 has no user-visible line, and the
        // no-motion resend watchdog must NOT count it as 已开始 (plan Q6:
        // resend fires when admitted but nothing started). started maps to
        // the NON-UI `turn_started` liveness event — the SessionManager
        // permanently disarms its no-motion watchdog on it. continuing maps
        // to the 接着写 status the renderer localizes via statusType.
        // POO-481: verifying maps to statusType 'verifying' (正在核对是否都
        // 做到了) — like continuing, the message text is a fallback; the
        // renderer localizes from statusType (plan §4 新 statusType).
        const statusEvent = event as unknown as { phase?: string };
        if (statusEvent.phase === 'started') {
          if (!this.turnStartedSignaled) {
            this.turnStartedSignaled = true;
            yield { type: 'turn_started' };
          }
        } else if (statusEvent.phase === 'continuing') {
          yield { type: 'status', message: 'Continuing where it left off...', statusType: 'continuing' };
        } else if (statusEvent.phase === 'verifying') {
          yield { type: 'status', message: 'Verifying that everything was done...', statusType: 'verifying' };
        }
        break;
      }

      case 'polo_turn_end': {
        // The worker's ONE per-turn terminal — every exit (normal, error,
        // abort, watchdog, legacy FIFO/setup failure) sends exactly one, in
        // front of the final agent_end. Maps to `turn_outcome` for the
        // SessionManager's terminal table (plan §3 终态 → 主进程处理).
        // POO-479 unit 4 review (P3): an outcome outside the plan §3
        // vocabulary degrades to 'error' — never silently to a completion.
        const endEvent = event as unknown as { outcome?: string; auto?: Record<string, number>; reasons?: unknown };
        const rawOutcome = endEvent.outcome;
        const outcome = TURN_OUTCOME_VOCABULARY.has(rawOutcome as never)
          ? (rawOutcome as Extract<PoloAiEvent, { type: 'turn_outcome' }>['outcome'])
          : 'error';
        yield {
          type: 'turn_outcome',
          outcome,
          auto: {
            continuations: endEvent.auto?.continuations ?? 0,
            thinkingRetries: endEvent.auto?.thinkingRetries ?? 0,
            emptyRetries: endEvent.auto?.emptyRetries ?? 0,
            toolBlocks: endEvent.auto?.toolBlocks ?? 0,
            limitDowngrades: endEvent.auto?.limitDowngrades ?? 0,
            overflowResends: endEvent.auto?.overflowResends ?? 0,
            compactions: endEvent.auto?.compactions ?? 0,
            segments: endEvent.auto?.segments ?? 0,
            // POO-481 (plan §4): the plan continuation loop's hidden
            // keep-going reminders this turn. The main process' aggregation
            // (turnTimingRetries) picks it up from here.
            planNudges: endEvent.auto?.planNudges ?? 0,
          },
          reasons: Array.isArray(endEvent.reasons) ? endEvent.reasons.map(String) : [],
        };
        break;
      }

      case 'polo_plan_update': {
        // POO-481 (plan §4): the worker's task-list state after an accepted
        // `todo` call or a worker-side status transition. Internal AgentEvent
        // (`plan_update`) for the SessionManager's persisted copy — never a
        // renderer event. A snapshot-less envelope is dropped (nothing to
        // apply), like the pi_turn_anchor guard above.
        const planEvent = event as unknown as { supersededId?: unknown; snapshot?: unknown };
        if (planEvent.snapshot && typeof planEvent.snapshot === 'object') {
          yield {
            type: 'plan_update',
            ...(typeof planEvent.supersededId === 'string' ? { supersededId: planEvent.supersededId } : {}),
            snapshot: planEvent.snapshot as Extract<PoloAiEvent, { type: 'plan_update' }>['snapshot'],
          };
        }
        break;
      }

      case 'polo_plan_verify': {
        // POO-481 (plan §4): the worker asks the main process to run the
        // independent plan verification. Internal AgentEvent
        // (`plan_verify_request`) — the chat loop answers with
        // `plan_verify_response`; never forwarded to the renderer.
        // replyExcerpt (U5 review 必修2): the held merged reply's first
        // 2 000 chars ride through — the transcript has no final text yet
        // while the verification waits. Optional: an older worker without
        // the field maps to a request without it (the material marks the
        // gap; no session-level fallback).
        const verifyEvent = event as unknown as { requestId?: unknown; replyExcerpt?: unknown };
        if (typeof verifyEvent.requestId === 'string') {
          yield {
            type: 'plan_verify_request',
            requestId: verifyEvent.requestId,
            ...(typeof verifyEvent.replyExcerpt === 'string' && verifyEvent.replyExcerpt.length > 0
              ? { replyExcerpt: verifyEvent.replyExcerpt }
              : {}),
          };
        }
        break;
      }

      case 'polo_pre_deliver_verify': {
        // POO-534 (plan §3.6): the worker parks the turn on the pre-delivery
        // check (出场② 的新停泊点 — no live list, substantial output). The
        // internal `pre_deliver_verify_request` rides the same chat-loop
        // answer pattern (`pre_deliver_verify_response`); never forwarded to
        // the renderer. writtenPaths / replyExcerpt / waitMs ride through;
        // an older worker without them maps to a request without them.
        const preDeliverEvent = event as unknown as { requestId?: unknown; writtenPaths?: unknown; replyExcerpt?: unknown; waitMs?: unknown };
        if (typeof preDeliverEvent.requestId === 'string') {
          yield {
            type: 'pre_deliver_verify_request',
            requestId: preDeliverEvent.requestId,
            ...(Array.isArray(preDeliverEvent.writtenPaths)
              ? { writtenPaths: preDeliverEvent.writtenPaths.filter((p): p is string => typeof p === 'string') }
              : {}),
            ...(typeof preDeliverEvent.replyExcerpt === 'string' && preDeliverEvent.replyExcerpt.length > 0
              ? { replyExcerpt: preDeliverEvent.replyExcerpt }
              : {}),
            ...(typeof preDeliverEvent.waitMs === 'number' && Number.isFinite(preDeliverEvent.waitMs) && preDeliverEvent.waitMs > 0
              ? { waitMs: preDeliverEvent.waitMs }
              : {}),
          };
        }
        break;
      }

      case 'compaction_start':
        // POO-479 unit 4: compaction is an explicit worker-owned operation
        // now (pre-send, overflow recovery, manual /compact). statusType
        // carries the phase — the renderer localizes from it; the reason
        // field is ignored (it is always 'manual' through Polo's chain;
        // statusType is the判断依据). No queue games: the worker's runtime
        // owns the turn and always releases the final agent_end.
        yield { type: 'status', message: 'Compacting context...', statusType: 'compacting' };
        break;

      case 'compaction_end': {
        const compactionEvent = event as Extract<AgentSessionEvent, { type: 'compaction_end' }>;
        if (compactionEvent.result && !compactionEvent.aborted) {
          // Success. "Compacted" prefix: the session handler persists this as
          // the compaction_complete marker and resets the prerequisite state.
          yield { type: 'info', message: 'Compacted context to fit within limits' };
        } else if (compactionEvent.errorMessage) {
          // POO-479 unit 4 review (P2-3): NO user-visible error row anymore.
          // A failed turn-critical compaction ends the turn as the
          // `compaction_failed` terminal, and the SessionManager writes the
          // localized chat.turnStop.compactionFailed note (+ the resend
          // affordance) — a second red error bubble here was a double
          // presentation of the same failure. A failed PRE-SEND compaction
          // never ends the turn; its trace rides polo_turn_end.reasons.
          // The failure is still recorded internally (diag channel).
          this.log.debug(`Context compaction failed: ${compactionEvent.errorMessage}`);
        }
        // Neutral payload (aborted or silent preparation failure): the abort
        // path closes the queue; a silent failure still ends through the
        // worker's agent_end. Nothing to add.
        break;
      }

      case 'auto_retry_start':
      case 'auto_retry_end':
        // POO-479 unit 4 review (P3): the engine's autonomy has been pinned
        // off since unit 2 (the worker's turn runtime owns every resend), so
        // these can no longer occur. An EXPLICIT no-op keeps an unexpected
        // one silent — no event forwarded, no "Unknown Pi event" warn —
        // instead of relying on the default case's warning.
        break;

      case 'queue_update':
        // Queue contents are currently reflected by existing session/message state.
        // Ignore the event explicitly so newer Pi SDK sessions don't log noisy
        // "Unknown Pi event" warnings until we add a dedicated UI consumer.
        break;

      default:
        this.log.warn(`Unknown Pi event type: ${(event as { type: string }).type}`);
        break;
    }
  }

  // ============================================================
  // Helpers
  // ============================================================

  /**
   * Extract canonical tool metadata from enriched tool_execution_start events.
   * This is the interceptor-authoritative path emitted by pi-agent-server.
   */
  private extractToolMetadataFromEvent(event: PiEvent): { intent?: string; displayName?: string } | undefined {
    const metadata = (event as {
      toolMetadata?: { intent?: unknown; displayName?: unknown };
    }).toolMetadata;

    if (!metadata) return undefined;

    const intent = typeof metadata.intent === 'string' ? metadata.intent : undefined;
    const displayName = typeof metadata.displayName === 'string' ? metadata.displayName : undefined;

    if (!intent && !displayName) return undefined;
    return { intent, displayName };
  }

  /**
   * Resolve stored metadata by tool call id with fallback variants.
   * Handles mixed id forms like `call_xxx|fc_yyy` by trying the base id.
   */
  private resolveStoredMetadata(toolCallId: string): { meta?: { intent?: string; displayName?: string }; keyTried?: string } {
    const candidates = new Set<string>([toolCallId]);
    if (toolCallId.includes('|')) {
      const [base] = toolCallId.split('|');
      if (base) candidates.add(base);
    }

    for (const candidate of candidates) {
      const meta = toolMetadataStore.get(candidate, this.sessionDir);
      if (meta) return { meta, keyTried: candidate };
    }

    return { meta: undefined, keyTried: Array.from(candidates).join(' -> ') };
  }

  /**
   * Normalize Pi SDK tool input field names to Claude Code format.
   * Pi uses camelCase (oldText, newText, path) while Claude Code uses
   * snake_case (old_string, new_string, file_path). The UI pipeline expects
   * Claude Code format for diff computation, overlay rendering, and
   * document type detection.
   */
  private normalizeToolInput(
    toolName: string,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    if (toolName === 'Edit') {
      const normalized = { ...args };
      if ('path' in normalized && !('file_path' in normalized)) {
        normalized.file_path = normalized.path;
        delete normalized.path;
      }

      // Pi SDK >= 0.63.2 uses edits[] array instead of top-level oldText/newText.
      // Preserve the full edits[] payload so the renderer can expand and display
      // every replacement block. Also derive the first edit into flat old/new
      // fields as a compatibility bridge for UI paths that still expect them.
      const edits = normalized.edits as Array<{ oldText?: string; newText?: string }> | undefined;
      if (Array.isArray(edits) && edits.length > 0 && edits[0]) {
        const first = edits[0];
        if (first.oldText != null && !('old_string' in normalized)) {
          normalized.old_string = first.oldText;
        }
        if (first.newText != null && !('new_string' in normalized)) {
          normalized.new_string = first.newText;
        }
      }

      // Legacy path: top-level oldText/newText (Pi SDK < 0.63.2 or resumed sessions)
      if ('oldText' in normalized && !('old_string' in normalized)) {
        normalized.old_string = normalized.oldText;
        delete normalized.oldText;
      }
      if ('newText' in normalized && !('new_string' in normalized)) {
        normalized.new_string = normalized.newText;
        delete normalized.newText;
      }
      return normalized;
    }

    if (toolName === 'Write') {
      const normalized = { ...args };
      if ('path' in normalized && !('file_path' in normalized)) {
        normalized.file_path = normalized.path;
        delete normalized.path;
      }
      return normalized;
    }

    if (toolName === 'Read' || toolName === 'Glob' || toolName === 'Grep') {
      const normalized = { ...args };
      if ('path' in normalized && !('file_path' in normalized)) {
        normalized.file_path = normalized.path;
        delete normalized.path;
      }
      return normalized;
    }

    return args;
  }

  /**
   * Resolve Pi tool name to PascalCase for UI consistency.
   * Pi tools use lowercase names (read, write, edit, bash, grep, find, ls).
   */
  private resolveToolName(rawName: string): string {
    return PI_TOOL_NAME_MAP[rawName] || rawName;
  }

  /**
   * Extract text content from a Pi AgentMessage.
   * Pi messages use the pi-ai Message format with content arrays.
   */
  private extractTextFromMessage(message: unknown): string | null {
    if (!message || typeof message !== 'object') return null;

    const msg = message as {
      role?: string;
      content?: string | Array<{ type: string; text?: string }>;
    };

    if (typeof msg.content === 'string') {
      return msg.content || null;
    }

    if (Array.isArray(msg.content)) {
      const textParts = msg.content
        .filter((c) => c.type === 'text' && c.text)
        .map((c) => c.text!);
      return textParts.length > 0 ? textParts.join('') : null;
    }

    return null;
  }

  /**
   * Extract a string result from Pi tool execution result.
   */
  private extractToolResult(result: unknown, isError: boolean): string {
    if (!result) {
      return isError ? 'Tool execution failed' : 'Success';
    }

    if (typeof result === 'string') return result;

    // Pi tool results follow the AgentToolResult shape: { content: [...], details: ... }
    const typed = result as {
      content?: Array<{ type: string; text?: string }>;
      details?: unknown;
    };

    if (Array.isArray(typed.content)) {
      const texts = typed.content
        .filter((c) => c.type === 'text' && c.text)
        .map((c) => c.text!);
      if (texts.length > 0) return texts.join('\n');
    }

    // Fall back to JSON
    try {
      return JSON.stringify(result);
    } catch {
      return String(result);
    }
  }

  /**
   * Get a human-readable display name for a tool.
   */
  private getToolDisplayName(toolName: string): string | undefined {
    switch (toolName) {
      case 'Bash':
        return 'Run Command';
      case 'Read':
        return 'Read File';
      case 'Write':
        return 'Write File';
      case 'Edit':
        return 'Edit File';
      case 'Glob':
      case 'Find':
        return 'Search Files';
      case 'Grep':
        return 'Search Content';
      case 'Ls':
        return 'List Directory';
      default:
        return undefined;
    }
  }
}
