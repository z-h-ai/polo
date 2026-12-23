/**
 * POO-480 unit 7 — the truncated-tool-call interception gate (plan Q5 /
 * §4 单元 7, TC-AUTO-05).
 *
 * A `length`-stopped assistant whose LAST content block is a toolCall had its
 * JSON arguments cut mid-stream; Pi repairs the cut JSON into a VALID object
 * (openai-completions.js parseStreamingJson) and the agent loop would execute
 * it — a half-generated file write, a half-specified command. The turn
 * runtime records those ids at message_end (LIVE, before the tool batch
 * runs); the Polo-side execution chain consults this gate:
 *
 *  - `wrapSingleTool` (built-in tools) and the proxy tools THROW the FIXED
 *    `INCOMPLETE_TOOL_ARGS_RESULT` error WITHOUT executing — and without the
 *    permission handshake (the user is never asked to approve a call that
 *    will not run); the throw is what makes pi-agent-core mark the tool
 *    result `isError: true` (POO-480 review P2-1 — a returned error result
 *    reads as a success on the wire); earlier COMPLETE tool calls of the same
 *    message execute normally;
 *  - the speculative prefetch skips recorded ids (a prefetch EXECUTES the
 *    tool through the main process — it must never fire for a truncated id);
 *
 * Counting: each intercepted execution is one block; the budget is
 * `CONTINUATION_LIMITS.toolTruncationBlocks` (3). Blocks 1-3 are returned to
 * the model as the error result (the SDK's own loop retries); on the block
 * AFTER the budget the gate also fires `onBudgetExceeded` — the runtime halts
 * the turn (`session.agent.abort()`, terminal `incomplete`), so no further
 * request is issued. The interception itself is SAFETY behaviour: it is NOT
 * gated by `autoContinue` and runs identically on the rollback path.
 */
import { CONTINUATION_LIMITS } from './params.ts';

export interface ToolTruncationGate {
  /** Record the truncated tool-call ids (runtime, at the length-stopped message_end). */
  recordTruncatedToolCallIds(ids: readonly (string | undefined)[]): void;
  /** Prefetch/inspection check — does NOT count a block. */
  isTruncated(toolCallId: string | undefined): boolean;
  /**
   * Tool-execution gate. true = this call is truncated → do NOT execute.
   * Counts one block and fires `onBudgetExceeded` once, on the first block
   * past the budget.
   *
   * POO-480 review P3-5: `liveTruncated` is the AUTHORITATIVE execute-time
   * determination (the caller reads the last assistant message straight from
   * `agent.state.messages`, removing the microtask-order dependency on the
   * message_end-time record); the recorded set stays a fallback (and the
   * prefetch-skip surface). One block per tool call: the SDK executes each
   * id once.
   */
  intercept(toolCallId: string | undefined, liveTruncated?: boolean): boolean;
  /** Blocks counted THIS turn (the runtime reads it for polo_turn_end.auto). */
  blockedCount(): number;
  /** Reset per turn (the runtime's own state must not leak across turns). */
  beginTurn(): void;
}

export function createToolTruncationGate(options: {
  blockLimit?: number;
  onBudgetExceeded(): void;
  debug(message: string): void;
}): ToolTruncationGate {
  const blockLimit = options.blockLimit ?? CONTINUATION_LIMITS.toolTruncationBlocks;
  const ids = new Set<string>();
  let blocks = 0;
  let budgetExceeded = false;
  return {
    recordTruncatedToolCallIds(recorded) {
      for (const id of recorded) {
        if (id) ids.add(id);
      }
    },
    isTruncated(toolCallId) {
      return toolCallId !== undefined && ids.has(toolCallId);
    },
    intercept(toolCallId, liveTruncated = false) {
      const truncated = liveTruncated || (toolCallId !== undefined && ids.has(toolCallId));
      if (!truncated || toolCallId === undefined) return false;
      ids.delete(toolCallId); // one block per tool call: the SDK executes each id once
      blocks += 1;
      options.debug(`truncated tool call blocked (#${blocks}): ${toolCallId}`);
      if (!budgetExceeded && blocks > blockLimit) {
        budgetExceeded = true;
        options.debug(`truncation block budget (${blockLimit}) exceeded — halting the turn`);
        options.onBudgetExceeded();
      }
      return true;
    },
    blockedCount() {
      return blocks;
    },
    beginTurn() {
      ids.clear();
      blocks = 0;
      budgetExceeded = false;
    },
  };
}
