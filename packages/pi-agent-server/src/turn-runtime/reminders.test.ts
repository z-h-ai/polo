import { describe, expect, it } from 'bun:test';
import {
  BATCH_DELEGATE_NUDGE_TEXT,
  PLAN_VERIFY_ERROR_REMINDER_TEXT,
  buildPlanNudgeReminder,
  buildPlanVerifyFailedReminder,
  buildPreDeliverFailedReminder,
  PLAN_SPLIT_REMINDER_TEXT,
  TURN_REMINDER_CUSTOM_TYPE,
} from './reminders.ts';

/**
 * POO-481 review P3 — the three PLAN reminders are FIXED copy (plan §8):
 * these assertions pin them verbatim so neither a refactor nor a call site
 * can re-word them. The fixed sentences match plan §8 word for word; each
 * step line carries `- [<id>]` followed by the step (the nudge additionally
 * shows the step's status marker, the verify-failed list its note).
 *
 * POO-534 — the three DELEGATE reminders: `plan-verify-error` (the
 * verification could not run — the self-check reminder replaces the old
 * error-as-passed finalization), `pre-deliver-failed` (BUILT per send with
 * the two issue classes) and `batch-delegate-nudge` (出场① 的兜底提示，
 * shared bytes with the Claude channel). The two message-channel reminders
 * ride `sendCustomMessage` with `display: false` (NP-21) — pinned by the
 * runtime tests; this file pins the copy verbatim.
 */

describe('POO-481 — plan reminder copy (plan §8)', () => {
  it('plan-nudge: open steps, keep-going sentence, <system-reminder> envelope', () => {
    const text = buildPlanNudgeReminder([
      { id: 't4', content: 'write the report', status: 'pending' },
      { id: 't5', content: 'review the diff', status: 'in_progress' },
    ], false);
    expect(text).toBe([
      '<system-reminder>',
      'You stopped, but the task is not finished. Steps still not done:',
      '- [t4] [ ] write the report',
      '- [t5] [~] review the diff',
      'Continue working on them now. Do not ask whether to continue.',
      '</system-reminder>',
    ].join('\n'));
  });

  it('plan-nudge after a no-progress round appends the plan §8 change-approach sentence', () => {
    const text = buildPlanNudgeReminder([{ id: 't2', content: 'fix the flake', status: 'pending' }], true);
    expect(text).toBe([
      '<system-reminder>',
      'You stopped, but the task is not finished. Steps still not done:',
      '- [t2] [ ] fix the flake',
      'Continue working on them now. Do not ask whether to continue.',
      'The previous round made no progress on the list. Change your approach and try a different way to get these steps done.',
      '</system-reminder>',
    ].join('\n'));
  });

  it('plan-verify-failed: failed steps with their notes, redo sentence', () => {
    const text = buildPlanVerifyFailedReminder([
      { id: 't3', content: 'migrate the schema', note: 'the users table still uses the old columns' },
      { id: 't4', content: 'update the docs' },
    ]);
    expect(text).toBe([
      '<system-reminder>',
      'An independent check found that these steps were not actually done:',
      '- [t3] migrate the schema — the users table still uses the old columns',
      '- [t4] update the docs',
      'Redo them now so they are really complete, then mark them completed. Do not ask whether to continue.',
      '</system-reminder>',
    ].join('\n'));
  });

  it('plan-split: the static plan §8 text, envelope included', () => {
    expect(PLAN_SPLIT_REMINDER_TEXT).toBe([
      '<system-reminder>',
      'Your reply has hit its output limit three times in a row — the remaining content is too long to write in one go. '
        + 'Do not rewrite what you already wrote and do not apologize. '
        + 'Break the remaining work into small steps: list them with the todo tool first, then write them one at a time, each small enough to finish in one reply.',
      '</system-reminder>',
    ].join('\n'));
  });
});

describe('POO-534 — the delegate reminder copy (fixed, hidden channel)', () => {
  it('plan-verify-error: the fixed self-check copy, envelope included (replaces 出错按通过)', () => {
    expect(PLAN_VERIFY_ERROR_REMINDER_TEXT).toBe([
      '<system-reminder>',
      'The independent verification of your task list could not run this time (it timed out or failed).',
      'Do NOT treat the list as verified. Check every step yourself against what you actually did and the original material,',
      'and keep a step marked completed only if you have confirmed it is really done; reopen the ones you cannot confirm and finish them.',
      '</system-reminder>',
    ].join('\n'));
  });

  it('pre-deliver-failed: built per send from the two issue classes, sources cited', () => {
    const text = buildPreDeliverFailedReminder([
      { kind: 'not_done', detail: 'the second section is missing', sources: ['report.md'] },
      { kind: 'mismatch', detail: 'the total contradicts the spreadsheet', sources: ['data.xlsx', '合同原文.pdf'] },
      { kind: 'not_done', detail: 'no sources given' },
    ]);
    expect(text).toBe([
      '<system-reminder>',
      'A pre-delivery check against the original material found problems with the work:',
      '- [not_done] the second section is missing (source: report.md)',
      '- [mismatch] the total contradicts the spreadsheet (source: data.xlsx; 合同原文.pdf)',
      '- [not_done] no sources given',
      'Fix these problems now — correct the work against the original material — then finish again.',
      'Do not claim the problems are fixed unless you actually fixed them; after the next check still fails, state plainly what remains unfixed.',
      '</system-reminder>',
    ].join('\n'));
  });

  it('batch-delegate-nudge: the fixed 出场① copy, shared bytes for both channels', () => {
    expect(BATCH_DELEGATE_NUDGE_TEXT).toContain('<system-reminder>');
    expect(BATCH_DELEGATE_NUDGE_TEXT).toContain('`delegate`');
    expect(BATCH_DELEGATE_NUDGE_TEXT).toContain('tier "gatekeeper"');
    expect(BATCH_DELEGATE_NUDGE_TEXT).toContain('tier "runner"');
    expect(BATCH_DELEGATE_NUDGE_TEXT).toContain('</system-reminder>');
    // Deterministic copy: no timestamps, no counts, no session state.
    expect(BATCH_DELEGATE_NUDGE_TEXT).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});
