import { describe, expect, it } from 'bun:test';
import {
  PLAN_TOOL_DESCRIPTION,
  applyTodoSnapshot,
  buildTodoToolResultText,
  countDone,
  countRemaining,
  planItemMarker,
  predictPlanAction,
  reopenFailedPlanItems,
  renderPlanItemLines,
  resolveVerificationOutcome,
  type PlanStateInput,
} from './plan-state.ts';
// TS2459 fix (review): plan-state.ts only IMPORTS PlanItem (from the protocol
// module) — the type must come from its owner, like plan-store.test.ts:3.
import type { PlanItem } from '../../../shared/src/protocol/plan.ts';
import { PLAN_LIMITS } from './params.ts';

/**
 * POO-481 unit U1 — the pure plan state: snapshot matching (id / content /
 * new), rename & reorder, rejection semantics (missing steps + validation),
 * the new-list supersede rule, the four-state action prediction, progress
 * (credited) counting, the verification reopen reset and the render lines
 * (plan §1/§3; card PLAN-01/13 contract side).
 */

const empty: PlanStateInput = { items: [], nextSeq: 1 };

const todo = (content: string, status: string, extra: Record<string, unknown> = {}) => ({ content, status, ...extra });

function item(id: string, content: string, status: PlanItem['status'], credited?: boolean): PlanItem {
  return { id, content, status, credited: credited ?? status === 'completed' };
}

describe('POO-481 U1 — snapshot matching (plan §1)', () => {
  it('fresh list: every entry becomes a new t<seq> item in snapshot order', () => {
    const result = applyTodoSnapshot(empty, [
      todo('write the plan', 'in_progress', { activeForm: 'Writing the plan…' }),
      todo('write the code', 'pending'),
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.superseded).toBe(false);
    expect(result.items.map(i => [i.id, i.content, i.status, i.credited])).toEqual([
      ['t1', 'write the plan', 'in_progress', false],
      ['t2', 'write the code', 'pending', false],
    ]);
    expect(result.nextSeq).toBe(3);
    expect(result.newlyCompleted).toBe(0);
    expect(result.doneCount).toBe(0);
    expect(result.totalCount).toBe(2);
    expect(result.items[0]!.activeForm).toBe('Writing the plan…');
  });

  it('id hit reuses the server id even when the content was renamed', () => {
    const state: PlanStateInput = { items: [item('t1', 'step one', 'completed'), item('t2', 'step two', 'pending')], nextSeq: 3 };
    const result = applyTodoSnapshot(state, [
      todo('step one RENAMED', 'completed', { id: 't1' }),
      todo('step two', 'in_progress', { id: 't2' }),
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.items.map(i => [i.id, i.content, i.status])).toEqual([
      ['t1', 'step one RENAMED', 'completed'],
      ['t2', 'step two', 'in_progress'],
    ]);
    expect(result.superseded).toBe(false);
    expect(result.nextSeq).toBe(3); // no new steps → seq unchanged
  });

  it('content hit reuses the server id when no id is given (trim-normalized)', () => {
    const state: PlanStateInput = { items: [item('t1', 'step one', 'pending')], nextSeq: 2 };
    const result = applyTodoSnapshot(state, [todo('  step one  ', 'completed')]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.items[0]!.id).toBe('t1');
    expect(result.items[0]!.content).toBe('step one'); // stored trimmed
    expect(result.items[0]!.credited).toBe(true);
    expect(result.newlyCompleted).toBe(1);
  });

  it('reorder works through ids: the snapshot order becomes the list order', () => {
    const state: PlanStateInput = { items: [item('t1', 'first', 'pending'), item('t2', 'second', 'pending')], nextSeq: 3 };
    const result = applyTodoSnapshot(state, [
      todo('second', 'pending', { id: 't2' }),
      todo('first', 'pending', { id: 't1' }),
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.items.map(i => i.id)).toEqual(['t2', 't1']);
    expect(result.lines).toEqual(['[t2] [ ] second', '[t1] [ ] first']);
  });

  it('mixed: matched steps update in place, unmatched entries append with fresh ids', () => {
    const state: PlanStateInput = { items: [item('t1', 'step one', 'completed')], nextSeq: 2 };
    const result = applyTodoSnapshot(state, [
      todo('step one', 'completed', { id: 't1' }),
      todo('step two', 'pending'),
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.items.map(i => i.id)).toEqual(['t1', 't2']);
    expect(result.nextSeq).toBe(3);
    expect(result.superseded).toBe(false);
  });

  it('an entry with an id that matches nothing falls back to content matching', () => {
    const state: PlanStateInput = { items: [item('t1', 'step one', 'pending')], nextSeq: 2 };
    const result = applyTodoSnapshot(state, [todo('step one', 'completed', { id: 't99' })]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The content hit keeps the server id — no supersede, no duplicate item.
    expect(result.superseded).toBe(false);
    expect(result.items.map(i => i.id)).toEqual(['t1']);
    expect(result.items[0]!.credited).toBe(true);
    expect(result.newlyCompleted).toBe(1);
  });

  it('omitting activeForm keeps the previous label', () => {
    const state: PlanStateInput = {
      items: [{ id: 't1', content: 'write the plan', status: 'in_progress', credited: false, activeForm: 'Writing the plan…' }],
      nextSeq: 2,
    };
    const result = applyTodoSnapshot(state, [todo('write the plan', 'in_progress')]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.items[0]!.activeForm).toBe('Writing the plan…');
  });
});

describe('POO-481 U1 — rejection semantics (plan §1 拒绝，状态不变)', () => {
  it('a snapshot missing an existing step is rejected, listing the missing steps and the full table', () => {
    const state: PlanStateInput = {
      items: [item('t1', 'step one', 'completed'), item('t2', 'step two', 'pending'), item('t3', 'step three', 'pending')],
      nextSeq: 4,
    };
    const result = applyTodoSnapshot(state, [
      todo('step one', 'completed', { id: 't1' }),
      todo('step three', 'pending', { id: 't3' }),
    ]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('[t2] step two');
    expect(result.error).toContain('[t1] [x] step one');
    expect(result.error).toContain('[t2] [ ] step two');
    expect(result.error).toContain('[t3] [ ] step three');
  });

  it('a snapshot missing ALL steps of a non-empty list is a supersede, not a rejection', () => {
    const state: PlanStateInput = { items: [item('t1', 'old step', 'pending')], nextSeq: 2 };
    const result = applyTodoSnapshot(state, [todo('brand new task', 'pending')]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.superseded).toBe(true);
    expect(result.items.map(i => i.id)).toEqual(['t1']); // fresh numbering restarts at t1
  });

  it('validation failures are rejected with a reason and leave the list unchanged', () => {
    const state: PlanStateInput = { items: [item('t1', 'keep', 'pending')], nextSeq: 2 };
    const cases: Array<[unknown[], string]> = [
      [[], 'non-empty'],
      [[todo('', 'pending')], 'non-empty content'],
      [[todo('x'.repeat(201), 'pending')], '200 characters'],
      [[todo('ok', 'done')], 'invalid status'],
      [[todo('ok', 'pending', { activeForm: 'x'.repeat(81) })], '80 characters'],
      [[todo('ok', 'pending', { id: 'x'.repeat(65) })], '64 characters'],
      [['not an object'], 'must be an object'],
      [[todo('ok', 'pending'), todo('ok2', 'pending'), todo('ok3', 'pending'), todo('ok4', 'pending'), todo('ok5', 'pending'), todo('ok6', 'pending')].slice(0, 0).concat(Array.from({ length: 51 }, (_, i) => todo(`s${i}`, 'pending'))), 'at most 50'],
    ];
    for (const [entries, needle] of cases) {
      const result = applyTodoSnapshot(state, entries);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error).toContain('Rejected');
      expect(result.error).toContain(needle);
    }
    // The input state was never mutated by any rejected apply.
    expect(state.items).toHaveLength(1);
    expect(state.nextSeq).toBe(2);
  });
});

describe('POO-481 U1 — new-list supersede (plan §1)', () => {
  it('zero overlap (no id, no content) on a non-empty list → superseded, fresh ids', () => {
    const state: PlanStateInput = {
      items: [item('t1', 'old a', 'completed', true), item('t2', 'old b', 'in_progress')],
      nextSeq: 3,
    };
    const result = applyTodoSnapshot(state, [
      todo('new a', 'pending'),
      todo('new b', 'completed'),
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.superseded).toBe(true);
    expect(result.items.map(i => [i.id, i.content, i.credited])).toEqual([
      ['t1', 'new a', false],
      ['t2', 'new b', true],
    ]);
    expect(result.nextSeq).toBe(3);
  });

  it('an id-only hit prevents the supersede (the list continues)', () => {
    const state: PlanStateInput = { items: [item('t7', 'old a', 'pending')], nextSeq: 8 };
    const result = applyTodoSnapshot(state, [todo('completely different words', 'pending', { id: 't7' })]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.superseded).toBe(false);
    expect(result.items[0]!.id).toBe('t7');
  });

  it('an empty current list never sets superseded', () => {
    const result = applyTodoSnapshot(empty, [todo('first ever', 'pending')]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.superseded).toBe(false);
  });
});

describe('POO-481 U1 — progress counting (plan §3 credited)', () => {
  it('first completion credits; moving back and re-completing does not double count', () => {
    const state: PlanStateInput = { items: [item('t1', 'step', 'in_progress')], nextSeq: 2 };
    const done = applyTodoSnapshot(state, [todo('step', 'completed', { id: 't1' })]);
    expect(done.ok).toBe(true);
    if (!done.ok) return;
    expect(done.newlyCompleted).toBe(1);
    const back = applyTodoSnapshot({ items: done.items, nextSeq: done.nextSeq }, [todo('step', 'pending', { id: 't1' })]);
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    expect(back.items[0]!.credited).toBe(true); // credit stays
    expect(back.newlyCompleted).toBe(0);
    const again = applyTodoSnapshot({ items: back.items, nextSeq: back.nextSeq }, [todo('step', 'completed', { id: 't1' })]);
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.newlyCompleted).toBe(0); // no second credit
  });

  it('a brand-new step born completed counts as credited', () => {
    const result = applyTodoSnapshot(empty, [todo('already done', 'completed')]);
    expect(result.ok && result.newlyCompleted).toBe(1);
    expect(result.ok && result.items[0]!.credited).toBe(true);
  });
});

describe('POO-481 U1 — four-state action prediction (plan §3)', () => {
  const base = [
    item('t1', 'one', 'completed'),
    item('t2', 'two', 'in_progress'),
    item('t3', 'three', 'pending'),
  ];

  it('any awaiting_confirmation step wins: no nudge, the round just ends', () => {
    expect(predictPlanAction([...base, item('t4', 'ask', 'awaiting_confirmation')], 0, { verificationEnabled: true }))
      .toEqual({ kind: 'awaiting' });
  });

  it('open steps + rounds < 2 → nudge', () => {
    expect(predictPlanAction(base, 0, { verificationEnabled: true })).toEqual({ kind: 'nudge' });
    expect(predictPlanAction(base, 1, { verificationEnabled: true })).toEqual({ kind: 'nudge' });
  });

  it('open steps + rounds ≥ PLAN_LIMITS.noProgressRounds → stop_no_progress', () => {
    expect(predictPlanAction(base, PLAN_LIMITS.noProgressRounds, { verificationEnabled: true })).toEqual({ kind: 'stop_no_progress' });
    expect(predictPlanAction(base, 5, { verificationEnabled: true })).toEqual({ kind: 'stop_no_progress' });
  });

  it('all completed → verify (or direct complete when verification is disabled)', () => {
    const allDone = [item('t1', 'one', 'completed'), item('t2', 'two', 'completed')];
    expect(predictPlanAction(allDone, 0, { verificationEnabled: true })).toEqual({ kind: 'verify' });
    expect(predictPlanAction(allDone, 3, { verificationEnabled: false })).toEqual({ kind: 'complete' });
  });

  it('an empty list predicts complete', () => {
    expect(predictPlanAction([], 2, { verificationEnabled: true })).toEqual({ kind: 'complete' });
  });
});

describe('POO-481 U1 — verification reopen (plan §3)', () => {
  it('failed steps reopen to pending and lose their credit; passed steps keep everything', () => {
    const items = [
      item('t1', 'passed', 'completed', true),
      item('t2', 'failed a', 'completed', true),
      item('t3', 'failed b', 'completed', true),
      item('t4', 'open', 'pending', false),
    ];
    const result = reopenFailedPlanItems(items, new Set(['t2', 't3']));
    expect(result.reopened).toBe(2);
    expect(result.items[0]).toEqual(item('t1', 'passed', 'completed', true));
    expect(result.items[1]).toEqual(item('t2', 'failed a', 'pending', false));
    expect(result.items[2]).toEqual(item('t3', 'failed b', 'pending', false));
    expect(result.items[3]).toEqual(item('t4', 'open', 'pending', false));
  });

  it('redoing a reopened step counts as new progress', () => {
    const opened = reopenFailedPlanItems([item('t1', 'redo me', 'completed', true)], new Set(['t1']));
    const redone = applyTodoSnapshot({ items: opened.items, nextSeq: 2 }, [todo('redo me', 'completed', { id: 't1' })]);
    expect(redone.ok && redone.newlyCompleted).toBe(1);
  });
});

describe('POO-481 U3 — verification verdict strict parse (plan §3 核验)', () => {
  const items = [item('t1', 'done a', 'completed'), item('t2', 'done b', 'completed')];

  it('overall passed + every list id exactly once with passed → passed', () => {
    expect(resolveVerificationOutcome(
      { overall: 'passed', items: [{ id: 't1', passed: true }, { id: 't2', passed: true }], summary: 'ok' },
      items,
    )).toEqual({ kind: 'passed' });
  });

  it('an item with passed:false fails, carrying its note; passed ids stay out', () => {
    const outcome = resolveVerificationOutcome(
      { overall: 'failed', items: [{ id: 't1', passed: true }, { id: 't2', passed: false, note: 'file missing' }] },
      items,
    );
    expect(outcome).toEqual({
      kind: 'failed',
      failedIds: ['t2'],
      failed: [{ id: 't2', content: 'done b', note: 'file missing' }],
    });
  });

  it('overall failed with no failed entry → error (treated as passed per plan §3)', () => {
    expect(resolveVerificationOutcome(
      { overall: 'failed', items: [{ id: 't1', passed: true }, { id: 't2', passed: true }] },
      items,
    )).toEqual({ kind: 'error' });
  });

  it('a missing or duplicated list id breaks the strict structure', () => {
    // Missing t2: not passed; no failed entry → error.
    expect(resolveVerificationOutcome({ overall: 'passed', items: [{ id: 't1', passed: true }] }, items))
      .toEqual({ kind: 'error' });
    // Duplicate t1: not passed; but t2 passed:false is still the failed item.
    expect(resolveVerificationOutcome(
      { overall: 'passed', items: [{ id: 't1', passed: true }, { id: 't1', passed: true }, { id: 't2', passed: false }] },
      items,
    )).toEqual({ kind: 'failed', failedIds: ['t2'], failed: [{ id: 't2', content: 'done b' }] });
    // Extra unknown id → structure broken, no failed entry → error.
    expect(resolveVerificationOutcome(
      { overall: 'passed', items: [{ id: 't1', passed: true }, { id: 't2', passed: true }, { id: 't9', passed: true }] },
      items,
    )).toEqual({ kind: 'error' });
  });

  it('malformed verdicts are errors: non-object, missing items array, bad entry shapes', () => {
    expect(resolveVerificationOutcome(null, items)).toEqual({ kind: 'error' });
    expect(resolveVerificationOutcome('passed', items)).toEqual({ kind: 'error' });
    expect(resolveVerificationOutcome({ overall: 'passed' }, items)).toEqual({ kind: 'error' });
    expect(resolveVerificationOutcome({ overall: 'passed', items: ['nope'] }, items)).toEqual({ kind: 'error' });
    expect(resolveVerificationOutcome({ overall: 'passed', items: [{ id: 't1' }] }, items)).toEqual({ kind: 'error' });
    expect(resolveVerificationOutcome({ overall: 'passed', items: [{ id: 't1', passed: 'yes' }] }, items)).toEqual({ kind: 'error' });
  });
});

describe('POO-481 U1 — render lines & tool result text (plan §1)', () => {
  it('markers: completed [x], in_progress [~], pending [ ], awaiting_confirmation [!]', () => {
    expect(planItemMarker('completed')).toBe('[x]');
    expect(planItemMarker('in_progress')).toBe('[~]');
    expect(planItemMarker('pending')).toBe('[ ]');
    expect(planItemMarker('awaiting_confirmation')).toBe('[!]');
  });

  it('render lines are `[t3] [~] content`', () => {
    const lines = renderPlanItemLines([
      item('t1', 'done step', 'completed'),
      item('t2', 'running step', 'in_progress'),
      item('t3', 'queued step', 'pending'),
      item('t4', 'asking step', 'awaiting_confirmation'),
    ]);
    expect(lines).toEqual([
      '[t1] [x] done step',
      '[t2] [~] running step',
      '[t3] [ ] queued step',
      '[t4] [!] asking step',
    ]);
  });

  it('tool result text: first line is the done/total sentence; a new list appends the follow-through sentence', () => {
    const items = [item('t1', 'a', 'completed'), item('t2', 'b', 'in_progress'), item('t3', 'c', 'pending')];
    const update = buildTodoToolResultText(items, false);
    expect(update.split('\n')[0]).toBe('Task list updated — 1 of 3 done.');
    expect(update).not.toContain('Follow-through');
    expect(update).toContain('[t2] [~] b');

    const fresh = buildTodoToolResultText([item('t1', 'only', 'pending')], true);
    expect(fresh.split('\n')[0]).toBe('Task list updated — 0 of 1 done.');
    expect(fresh.split('\n')[1]).toBe('Follow-through is on: keep working until every step is completed; do not stop to ask whether to continue.');
    expect(fresh.split('\n')[2]).toBe('[t1] [ ] only');
  });

  it('the tool description is the plan §1 verbatim contract', () => {
    // Pinned by FULL string equality (review): the description is the model's
    // whole contract for the tool — any wording drift anywhere in it is a
    // protocol change and must be caught verbatim, not by substring probes.
    expect(PLAN_TOOL_DESCRIPTION).toBe(
      'Create or update the task\'s step list. Send the COMPLETE list every time. '
        + 'Use it for tasks with 3 or more steps: list the steps first, set one to in_progress when you start it, '
        + 'completed as soon as it is done. '
        + 'status: pending | in_progress | completed | awaiting_confirmation '
        + '(only when a step needs the user\'s decision, approval or answer — then ask and stop). '
        + 'activeForm: optional present-progressive label for the user while in_progress, in the user\'s language, ending with … '
        + '(e.g. 正在写患者建档页…). Existing steps cannot be removed; to rename or reorder one, pass its id. Max 50 steps.',
    );
  });

  it('count helpers agree with the item statuses', () => {
    const items = [item('t1', 'a', 'completed'), item('t2', 'b', 'pending'), item('t3', 'c', 'awaiting_confirmation')];
    expect(countDone(items)).toBe(1);
    expect(countRemaining(items)).toBe(2);
  });
});
