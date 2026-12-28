/**
 * Request Plan Mode Handler (POO-566 D4)
 *
 * The model's proactive "may I enter plan mode?" request. The handler only
 * transports the request to the host's confirmation state machine (POO-565
 * U8) and reports the outcome back to the model:
 *
 * - `entered`:  plan mode is ON — continue read-only toward SubmitPlan.
 * - `declined`: the user chose to execute directly (or the entry point is
 *   not desktop-eligible) — continue under the current permission settings.
 * - `feedback`: the user replied with a message instead of clicking — that
 *   message rides the normal send path and IS the decision; the tool result
 *   only tells the model to follow it.
 * - `timeout`:  the wait window closed; the host interrupts the turn for the
 *   handoff, so this result cannot reach the model in the current turn. It
 *   becomes visible at the head of the new turn after a restart/recovery,
 *   followed by the continuation message.
 *
 * The VISIBILITY gate lives at registration (allowPlanModeRequest — desktop
 * attended sessions on a plan-capable backend only); a host without the U8
 * callback fails closed with plain words, like every other optional callback.
 */

import { z } from 'zod';
import type { SessionToolContext } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { successResponse, errorResponse } from '../response.ts';

/** Canonical bare tool name (NO `mcp__session__` prefix). */
export const REQUEST_PLAN_MODE_TOOL_NAME = 'request_plan_mode';

export const RequestPlanModeArgsSchema = z.object({
  reason: z
    .string()
    .min(1)
    .describe('One sentence for the user, saying why entering plan mode would help this task.'),
});

export interface RequestPlanModeArgs {
  reason: string;
}

/**
 * Model-facing result texts. Plain English protocol text — deliberately NOT
 * i18n'd (host protocol text travels verbatim, same discipline as
 * UNATTENDED_PLAN_RESULT in submit-plan.ts).
 */
export const REQUEST_PLAN_MODE_ENTERED_RESULT =
  'The user approved entering plan mode. The session is now read-only: explore and research as needed, ask about anything unclear, then write the plan (goal, step list, the exact locations you will touch, how completion will be verified) to plansFolderPath and submit it via SubmitPlan.';

export const REQUEST_PLAN_MODE_DECLINED_RESULT =
  'The user chose to continue without plan mode. Proceed with the task under the current permission settings.';

export const REQUEST_PLAN_MODE_FEEDBACK_RESULT =
  'The user answered the plan-mode request with a message instead of a click: the user\'s message has been queued for the next turn or delivered mid-turn, and it IS the decision. Follow it — if the user agreed in text to enter plan mode, call request_plan_mode again to confirm (a text reply cannot switch the session into plan mode); otherwise continue under the current permission settings. If you cannot see the new user message in the conversation, it was queued: end this turn immediately without calling more tools — it will open the next turn.';

export const REQUEST_PLAN_MODE_TIMEOUT_RESULT =
  'Nobody responded to the plan-mode request within the wait window; the turn was interrupted so the user can decide later. Do not continue executing.';

/** The callback is absent — this host cannot host the confirmation capsule. */
export const REQUEST_PLAN_MODE_UNAVAILABLE_RESULT =
  'request_plan_mode is not available in this session: there is no plan-mode confirmation surface here. Continue with the task under the current permission settings.';

/** Mint a request id for one tool call (unique per call, like other ids). */
function mintRequestPlanModeRequestId(): string {
  return `plan-mode-req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Handle the request_plan_mode tool call.
 *
 * 1. Validates the reason (one sentence for the user's capsule).
 * 2. Awaits the host's onPlanModeRequested callback (the U8 state machine:
 *    the 60s window, a capsule click, a new user message, or the timeout).
 * 3. Maps the outcome to the model-facing result.
 */
export async function handleRequestPlanMode(
  ctx: SessionToolContext,
  args: RequestPlanModeArgs
): Promise<ToolResult> {
  const reason = typeof args?.reason === 'string' ? args.reason.trim() : '';
  if (!reason) {
    return errorResponse(
      'A short reason is required: one sentence telling the user why entering plan mode would help (e.g. "the task touches many files and deserves a plan first").'
    );
  }

  const onRequest = ctx.callbacks.onPlanModeRequested;
  if (!onRequest) {
    return successResponse(REQUEST_PLAN_MODE_UNAVAILABLE_RESULT);
  }

  const outcome = await onRequest({ requestId: mintRequestPlanModeRequestId(), reason });
  switch (outcome.outcome) {
    case 'entered':
      return successResponse(REQUEST_PLAN_MODE_ENTERED_RESULT);
    case 'declined':
      return successResponse(REQUEST_PLAN_MODE_DECLINED_RESULT);
    case 'feedback':
      return successResponse(REQUEST_PLAN_MODE_FEEDBACK_RESULT);
    case 'timeout':
      return successResponse(REQUEST_PLAN_MODE_TIMEOUT_RESULT);
  }
}
