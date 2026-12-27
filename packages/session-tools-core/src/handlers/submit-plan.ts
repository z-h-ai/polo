/**
 * SubmitPlan Handler
 *
 * Submits a plan file for user review. This triggers the plan display UI
 * and pauses agent execution until the user responds.
 */

import type { SessionToolContext } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { successResponse, errorResponse } from '../response.ts';

export interface SubmitPlanArgs {
  planPath: string;
}

/**
 * POO-565 U5 (D17): the tool result for an UNATTENDED plan submission. Plain
 * English protocol text (model-facing) — deliberately NOT i18n'd (host
 * protocol constants travel verbatim, same discipline as the other
 * tool-result constants).
 */
export const UNATTENDED_PLAN_RESULT =
  'Plan submitted, but this session is unattended: nobody can review or approve plans here. Do not wait for approval. Continue within the current permission settings, or finish by summarizing the plan and what you need from the user.';

/**
 * Handle the SubmitPlan tool call.
 *
 * 1. Verifies the plan file exists
 * 2. Reads the file to verify it's valid
 * 3. Calls the onPlanSubmitted callback (its outcome is awaited — POO-565 U5)
 * 4. Returns success:
 *    - `{kind:'unattended'}` → the unattended notice; the turn CONTINUES
 *      (D17: nobody can review or approve plans on this session).
 *    - otherwise → the waiting text (agent execution is paused by callback).
 */
export async function handleSubmitPlan(
  ctx: SessionToolContext,
  args: SubmitPlanArgs
): Promise<ToolResult> {
  const { planPath } = args;

  // Verify the file exists
  if (!ctx.fs.exists(planPath)) {
    return errorResponse(
      `Plan file not found at ${planPath}. Please write the plan file first using the Write tool.`
    );
  }

  // Read the plan content to verify it's valid
  try {
    ctx.fs.readFile(planPath);
  } catch (error) {
    return errorResponse(
      `Failed to read plan file: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }

  // Notify via callback and carry its outcome back (POO-565 U5).
  const outcome = await ctx.callbacks.onPlanSubmitted(planPath);
  if (outcome?.kind === 'unattended') {
    return successResponse(UNATTENDED_PLAN_RESULT);
  }

  return successResponse('Plan submitted for review. Waiting for user feedback.');
}
