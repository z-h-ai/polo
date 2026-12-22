/**
 * POO-480 units 6/7 — the HIDDEN continuation reminders (plan §3 提示词与工具结果).
 *
 * Every auto-continuation injects one reminder through
 * `session.sendCustomMessage(..., { triggerTurn: true })`: it persists as a
 * `custom_message` entry with `display: false` (never a user bubble, never a
 * user message event — the main-process adapter ignores non-assistant message
 * events) and reaches the model converted to a user message (pi-coding-agent
 * messages.js). The texts below are the plan's FIXED copy — verbatim, never
 * re-worded here or at call sites. (Unit 7 adds the thinking-retry and
 * empty-retry texts beside this one.)
 */

/** Fixed customType of every worker-injected reminder entry. */
export const TURN_REMINDER_CUSTOM_TYPE = 'polo.turn-reminder';

/** `details.kind` of a reminder entry — the wire tests assert these verbatim. */
export type TurnReminderKind = 'continue';

/** Unit 6 — the text-continuation reminder (sent before every 续写 request). */
export const CONTINUE_REMINDER_TEXT = [
  '<system-reminder>',
  'Your previous reply reached its output limit and was cut off before it was finished. '
    + 'Resume writing directly from the exact point where it stopped — no apology, no recap of what you were doing. '
    + 'If it stopped mid-sentence, continue that sentence. '
    + 'Break the remaining work into smaller pieces and write them one at a time.',
  '</system-reminder>',
].join('\n');
