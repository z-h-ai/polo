import { describe, expect, it } from 'bun:test';
import { buildPlanNudgeReminder, buildPlanVerifyFailedReminder, PLAN_SPLIT_REMINDER_TEXT } from './reminders.ts';

/**
 * POO-481 review P3 — the three PLAN reminders are FIXED copy (plan §8):
 * these assertions pin them verbatim so neither a refactor nor a call site
 * can re-word them. The fixed sentences match plan §8 word for word; each
 * step line carries `- [<id>]` followed by the step (the nudge additionally
 * shows the step's status marker, the verify-failed list its note).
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
