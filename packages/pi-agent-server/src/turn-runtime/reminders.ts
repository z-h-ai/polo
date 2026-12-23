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

/** Fixed customType of every worker-injected reminder entry. */
export const TURN_REMINDER_CUSTOM_TYPE = 'polo.turn-reminder';

/** `details.kind` of a reminder entry — the wire tests assert these verbatim. */
export type TurnReminderKind = 'continue' | 'thinking-retry' | 'empty-retry';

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

export const TURN_REMINDER_TEXTS: Record<TurnReminderKind, string> = {
  continue: CONTINUE_REMINDER_TEXT,
  'thinking-retry': THINKING_RETRY_REMINDER_TEXT,
  'empty-retry': EMPTY_RETRY_REMINDER_TEXT,
};

/**
 * Unit 7 — the FIXED tool result returned for a truncated tool call (plan §3
 * 给模型固定文本). The interception is safety behaviour: the half-generated
 * call never executes (Pi repairs cut JSON args into valid objects), the
 * model is told to resend in smaller pieces.
 */
export const INCOMPLETE_TOOL_ARGS_RESULT = 'Incomplete arguments — this call did not arrive in full and was not run. Please send the content in smaller pieces.';
