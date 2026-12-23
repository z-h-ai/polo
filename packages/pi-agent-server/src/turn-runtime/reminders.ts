/**
 * POO-480 units 6/7 — the HIDDEN continuation reminders (plan §3 提示词与工具结果).
 *
 * Every auto-continuation injects one reminder through
 * `session.sendCustomMessage(..., { triggerTurn: true })`: it persists as a
 * `custom_message` entry with `display: false` (never a user bubble, never a
 * user message event — the main-process adapter ignores non-assistant message
 * events) and reaches the model converted to a user message (pi-coding-agent
 * messages.js). The texts below are the plan's FIXED copy — verbatim, never
 * re-worded here or at call sites.
 */
import { planItemMarker } from './plan-state.ts';

/** Fixed customType of every worker-injected reminder entry. */
export const TURN_REMINDER_CUSTOM_TYPE = 'polo.turn-reminder';

/** `details.kind` of a reminder entry — the wire tests assert these verbatim. POO-481 (plan §8) adds the three plan kinds (their texts are BUILT per send below). */
export type TurnReminderKind = 'continue' | 'thinking-retry' | 'empty-retry' | 'plan-nudge' | 'plan-verify-failed' | 'plan-split';

/** The three mechanical reminder kinds whose FIXED text lives in this map (plan reminders are built per send — see the plan §8 builders). */
export type MechanicalReminderKind = 'continue' | 'thinking-retry' | 'empty-retry';

/** Unit 6 — the text-continuation reminder (sent before every 续写 request). */
export const CONTINUE_REMINDER_TEXT = [
  '<system-reminder>',
  'Your previous reply reached its output limit and was cut off before it was finished. '
    + 'Resume writing directly from the exact point where it stopped — no apology, no recap of what you were doing. '
    + 'If it stopped mid-sentence, continue that sentence. '
    + 'Break the remaining work into smaller pieces and write them one at a time.',
  '</system-reminder>',
].join('\n');

/** Unit 7 — the thinking-only reminder (升档 + 定向提醒，≤2 次). */
export const THINKING_RETRY_REMINDER_TEXT = [
  '<system-reminder>',
  'Your previous reply spent its entire output allowance on reasoning and produced no answer. '
    + 'Do not repeat that reasoning. Give your conclusion first, then write the remaining work in small pieces, one at a time.',
  '</system-reminder>',
].join('\n');

/** Unit 7 — the empty-reply reminder (重试 1 次). */
export const EMPTY_RETRY_REMINDER_TEXT = [
  '<system-reminder>',
  'Your previous reply was empty. Please answer now, briefly and directly.',
  '</system-reminder>',
].join('\n');

export const TURN_REMINDER_TEXTS: Record<MechanicalReminderKind, string> = {
  continue: CONTINUE_REMINDER_TEXT,
  'thinking-retry': THINKING_RETRY_REMINDER_TEXT,
  'empty-retry': EMPTY_RETRY_REMINDER_TEXT,
};

// ---------------------------------------------------------------------------
// POO-481 (plan §8) — the three PLAN reminders. Fixed English copy, verbatim
// from the plan; the same `<system-reminder>` envelope and hidden
// custom_message channel as the three above. The nudge / verify-failed texts
// carry the still-open steps, so they are BUILT per send (U3 wires the send);
// plan-split is fully static.
// ---------------------------------------------------------------------------

/**
 * plan-nudge (plan §8): the runtime's silent keep-going reminder when the
 * model stopped itself with steps still open. `previousRoundNoProgress`
 * appends the change-approach sentence of the no-progress ruling.
 */
export function buildPlanNudgeReminder(
  remaining: ReadonlyArray<{ id: string; content: string; status: 'pending' | 'in_progress' | 'completed' | 'awaiting_confirmation' }>,
  previousRoundNoProgress: boolean,
): string {
  const lines = [
    '<system-reminder>',
    'You stopped, but the task is not finished. Steps still not done:',
    ...remaining.map(item => `- [${item.id}] ${planItemMarker(item.status)} ${item.content}`),
    'Continue working on them now. Do not ask whether to continue.',
  ];
  if (previousRoundNoProgress) {
    lines.push('The previous round made no progress on the list. Change your approach and try a different way to get these steps done.');
  }
  lines.push('</system-reminder>');
  return lines.join('\n');
}

/**
 * plan-verify-failed (plan §8): the runtime's silent redo reminder after the
 * independent verification rejected the list.
 */
export function buildPlanVerifyFailedReminder(
  failed: ReadonlyArray<{ id: string; content: string; note?: string }>,
): string {
  const lines = [
    '<system-reminder>',
    'An independent check found that these steps were not actually done:',
    ...failed.map(item => `- [${item.id}] ${item.content}${item.note ? ` — ${item.note}` : ''}`),
    'Redo them now so they are really complete, then mark them completed. Do not ask whether to continue.',
    '</system-reminder>',
  ];
  return lines.join('\n');
}

/**
 * plan-split (plan Q5/§8): replaces the THIRD same-reply text continuation —
 * the model must break the remaining work into a list and write it in small
 * parts. Static copy.
 */
export const PLAN_SPLIT_REMINDER_TEXT = [
  '<system-reminder>',
  'Your reply has hit its output limit three times in a row — the remaining content is too long to write in one go. '
    + 'Do not rewrite what you already wrote and do not apologize. '
    + 'Break the remaining work into small steps: list them with the todo tool first, then write them one at a time, each small enough to finish in one reply.',
  '</system-reminder>',
].join('\n');

/**
 * Unit 7 — the FIXED tool result returned for a truncated tool call (plan §3
 * 给模型固定文本). The interception is safety behaviour: the half-generated
 * call never executes (Pi repairs cut JSON args into valid objects), the
 * model is told to resend in smaller pieces.
 */
export const INCOMPLETE_TOOL_ARGS_RESULT = 'Incomplete arguments — this call did not arrive in full and was not run. Please send the content in smaller pieces.';
