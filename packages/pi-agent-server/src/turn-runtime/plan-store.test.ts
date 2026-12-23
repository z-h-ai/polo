import { describe, expect, it } from 'bun:test';
import { createPlanStore, type PlanRecordUpdate } from './plan-store.ts';
import type { PlanItem, PlanRecord } from '../../../shared/src/protocol/plan.ts';

/**
 * POO-481 U2 review fixes — the worker plan store's turn admission:
 *  - adopting the main process' record must advance the worker's plan id
 *    counter, so a worker restarted mid-list never mints a colliding id and
 *    a zero-overlap replacement cannot end up id === supersededId (review
 *    P1-a; plan §11 同 id 保留 facts makes id reuse destructive);
 *  - a replacement list continues the revision from the record it replaces
 *    instead of restarting at 1 (review P1-a);
 *  - `prompt.plan.record === null` is an EXPLICIT "no live list" and clears
 *    the local copy (continuation stays valid), while a prompt without the
 *    `plan` field keeps the current state (review P1-b; plan §3/§11).
 */

const item = (id: string, content: string, status: PlanItem['status'], credited = status === 'completed'): PlanItem =>
  ({ id, content, status, credited });

interface Harness {
  updates: PlanRecordUpdate[];
  store: ReturnType<typeof createPlanStore>;
}

function makeStore(objective = 'user message of the creating turn'): Harness {
  const updates: PlanRecordUpdate[] = [];
  const store = createPlanStore({
    now: () => 1_000,
    currentUserMessage: () => objective,
    emitUpdate: update => updates.push(update),
  });
  return { updates, store };
}

/** A main-process-shaped record to adopt (facts / writtenPaths are main-owned and never travel). */
function mainRecord(overrides: Partial<PlanRecord> = {}): PlanRecord {
  return {
    id: 'plan-1',
    status: 'active',
    objective: 'build the page',
    items: [item('t1', 'build the page', 'in_progress')],
    noProgressRounds: 0,
    verificationFailures: 0,
    trace: [],
    writtenPaths: [],
    facts: [],
    createdAt: 1,
    updatedAt: 1,
    revision: 7,
    turnId: 'turn-0',
    ...overrides,
  };
}

describe('POO-481 U2 review P1-a — adopted records advance the plan id counter', () => {
  it('after a restart, adopting plan-1 and superseding it mints plan-2 — not a colliding plan-1', () => {
    // First worker lifetime: the model creates plan-1 through the todo tool.
    const first = makeStore();
    first.store.beginTurn(undefined, 'turn-1');
    const created = first.store.applySnapshot([{ content: 'build the page', status: 'in_progress' }], 'turn-1');
    expect(created.ok).toBe(true);
    expect(first.store.getRecord()!.id).toBe('plan-1');

    // Second worker lifetime (restart): the main process hands the persisted
    // record back, then the model lists a zero-overlap replacement.
    const second = makeStore();
    second.store.beginTurn({ record: first.store.getRecord()!, continuation: true }, 'turn-2');
    const replaced = second.store.applySnapshot([{ content: 'a completely different task', status: 'pending' }], 'turn-2');
    expect(replaced.ok).toBe(true);

    const record = second.store.getRecord()!;
    expect(record.id).toBe('plan-2'); // not the adopted plan-1 again
    expect(second.store.getSupersededId()).toBe('plan-1'); // not self-referencing
    expect(second.updates[0]?.supersededId).toBe('plan-1');
    expect(second.updates[0]?.record.id).toBe('plan-2');
  });

  it('the adopted revision continues: updates count past it and a replacement list never restarts at 1', () => {
    const { store } = makeStore();
    store.beginTurn({ record: mainRecord({ revision: 7 }), continuation: true }, 'turn-1');

    // An overlapping update bumps the adopted revision (7 → 8).
    const updated = store.applySnapshot([{ content: 'build the page', status: 'completed' }], 'turn-1');
    expect(updated.ok).toBe(true);
    expect(store.getRecord()!.revision).toBe(8);

    // A zero-overlap replacement keeps counting from there (8 → 9).
    const replaced = store.applySnapshot([{ content: 'a different task', status: 'pending' }], 'turn-2');
    expect(replaced.ok).toBe(true);
    expect(store.getRecord()!.id).toBe('plan-2');
    expect(store.getRecord()!.revision).toBe(9);
  });
});

describe('POO-481 U2 review P1-b — record:null clears, a missing plan field keeps', () => {
  it('record:null drops the stale completed list; a brand-new list reusing an old step name is accepted', () => {
    const { store, updates } = makeStore();
    const stale = mainRecord({
      status: 'completed',
      items: [item('t1', 'build the page', 'completed', true), item('t2', 'review the page', 'completed', true)],
      revision: 4,
    });
    store.beginTurn({ record: stale, continuation: false }, 'turn-1');
    expect(store.getRecord()!.status).toBe('completed');

    // The main process says "no live list" (its copy is completed) while the
    // turn itself is still a continuation turn — a list created now applies
    // at once (plan §3).
    store.beginTurn({ record: null, continuation: true }, 'turn-2');
    expect(store.getRecord()).toBeNull();
    expect(store.continuationActive()).toBe(true);

    // One step whose name matches a completed step of the CLEARED list: with
    // the stale record still held this would be a missing-steps rejection
    // (content hit + dropped sibling); cleared, it is a fresh list.
    const applied = store.applySnapshot([{ content: 'review the page', status: 'in_progress' }], 'turn-2');
    expect(applied.ok).toBe(true);
    const record = store.getRecord()!;
    expect(record.id).toBe('plan-2'); // the counter survives the clear (stale was plan-1)
    expect(record.status).toBe('active');
    expect(record.revision).toBe(1); // a truly new list starts its own revision
    expect(record.items.map(i => [i.id, i.content, i.status])).toEqual([['t1', 'review the page', 'in_progress']]);
    expect(updates.at(-1)?.record.id).toBe('plan-2');
  });

  it('a prompt without the plan field keeps the current record and turns continuation off', () => {
    const { store } = makeStore();
    store.beginTurn({ record: mainRecord({ revision: 3 }), continuation: true }, 'turn-1');
    expect(store.continuationActive()).toBe(true);

    store.beginTurn(undefined, 'turn-2');
    const kept = store.getRecord()!;
    expect(kept.id).toBe('plan-1');
    expect(kept.revision).toBe(3);
    expect(kept.items.map(i => i.id)).toEqual(['t1']);
    // plan §11: a prompt without `plan` never auto-continues.
    expect(store.continuationActive()).toBe(false);
  });
});
