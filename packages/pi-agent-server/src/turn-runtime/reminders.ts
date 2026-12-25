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
import { BATCH_DELEGATE_NUDGE_TEXT } from '../../../shared/src/agent/delegate/batch-nudge.ts';

/** Fixed customType of every worker-injected reminder entry. */
export const TURN_REMINDER_CUSTOM_TYPE = 'polo.turn-reminder';

/**
 * `details.kind` of a reminder entry — the wire tests assert these verbatim.
 * POO-481 (plan §8) adds the three plan kinds (their texts are BUILT per send
 * below). POO-534 adds the three delegate kinds: `plan-verify-error` (the
 * verification could not run — the self-check reminder replaces the old
 * error-as-passed finalization), `pre-deliver-failed` (the pre-delivery check
 * rejected the work) and `batch-delegate-nudge` (出场① 的系统兜底提示).
 */
export type TurnReminderKind = 'continue' | 'thinking-retry' | 'empty-retry' | 'plan-nudge' | 'plan-verify-failed' | 'plan-split' | 'plan-verify-error' | 'pre-deliver-failed' | 'batch-delegate-nudge';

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

// ---------------------------------------------------------------------------
// POO-534 — the three delegate reminders. Same `<system-reminder>` envelope
// and hidden custom_message channel (`display: false`, NP-21) for the two
// that ride a message; the batch nudge is appended to tool output / injected
// as PreToolUse additionalContext (never a message), and its FIXED text lives
// in shared (both channels consume it) — re-exported here so the reminder
// vocabulary stays in one file.
// ---------------------------------------------------------------------------

/**
 * plan-verify-error (POO-534, plan §3.6 出错按通过的替代): the verification
 * could not produce a verdict (timeout, abort, query failure, unparseable).
 * The OLD behaviour finalized the list as completed (按通过处理); now the
 * runtime sends THIS fixed reminder instead — the model must re-check every
 * step itself and only keep the ones it can confirm. NOT counted into
 * `verificationFailures` (FR-17's counter stays for real rejections).
 */
export const PLAN_VERIFY_ERROR_REMINDER_TEXT = [
  '<system-reminder>',
  'The independent verification of your task list could not run this time (it timed out or failed).',
  'Do NOT treat the list as verified. Check every step yourself against what you actually did and the original material,',
  'and keep a step marked completed only if you have confirmed it is really done; reopen the ones you cannot confirm and finish them.',
  '</system-reminder>',
].join('\n');

/**
 * pre-deliver-failed (POO-534): the pre-delivery check rejected the work.
 * BUILT per send — the issue list rides the reminder (the same shape the
 * plan-verify-failed builder uses). Two issue classes only: not_done
 * (没做到用户要求的) and mismatch (与原始材料不符的), each with its evidence
 * sources; the check's summary rides too (建议 8). `final=true` is the FR-17
 * landing (阻塞 4 裁决): the SECOND round still failed — no third check runs;
 * the model must state IN ITS FINAL REPLY what remains unfixed instead of
 * claiming everything is fine.
 */
export function buildPreDeliverFailedReminder(
  issues: ReadonlyArray<{ kind: 'not_done' | 'mismatch'; detail: string; sources?: readonly string[] }>,
  summary?: string,
  final = false,
): string {
  const lines = [
    '<system-reminder>',
    'A pre-delivery check against the original material found problems with the work:',
    ...issues.map(issue => {
      const sources = issue.sources && issue.sources.length > 0 ? ` (source: ${issue.sources.join('; ')})` : '';
      return `- [${issue.kind}] ${issue.detail}${sources}`;
    }),
    ...(summary !== undefined && summary.length > 0 ? [`Check verdict: ${summary}`] : []),
    ...(final
      ? [
          'This was the second and final check — it will NOT run again.',
          'You MUST now finish the reply and state plainly which of these problems remain unfixed and why; do not claim the work is complete while a problem above is unresolved.',
        ]
      : [
          'Fix these problems now — correct the work against the original material — then finish again.',
          'Do not claim the problems are fixed unless you actually fixed them; after the next check still fails, state plainly what remains unfixed.',
        ]),
    '</system-reminder>',
  ];
  return lines.join('\n');
}

/** 出场① 的系统兜底提示 — the FIXED copy lives in shared (both the Pi tool-wrapper append and the Claude PreToolUse additionalContext consume the same bytes). */
export { BATCH_DELEGATE_NUDGE_TEXT };
