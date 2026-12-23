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
 *
 * POO-481 id format (main-session ruling): plan ids are RESTART-SAFE
 * `plan-<base36 ms>-<n>` — the timestamp segment separates worker lifetimes,
 * the in-process `n` separates same-millisecond records. All id assertions
 * below derive from the injected clock (now: () => 1_000) via `mintedId`.
 */

const item = (id: string, content: string, status: PlanItem['status'], credited = status === 'completed'): PlanItem =>
  ({ id, content, status, credited });

interface Harness {
  updates: PlanRecordUpdate[];
  store: ReturnType<typeof createPlanStore>;
}

const STORE_NOW = 1_000;
/** The id the store mints for the n-th record at the injected clock's time. */
const mintedId = (n: number): string => `plan-${STORE_NOW.toString(36)}-${n}`;
const NEW_LIST_OBJECTIVE = 'a completely different task';

function makeStore(objective = 'user message of the creating turn'): Harness {
  const updates: PlanRecordUpdate[] = [];
  const store = createPlanStore({
    now: () => STORE_NOW,
    currentUserMessage: () => objective,
    emitUpdate: update => updates.push(update),
  });
  return { updates, store };
}

/** A main-process-shaped record to adopt (facts / writtenPaths are main-owned and never travel). */
function mainRecord(overrides: Partial<PlanRecord> = {}): PlanRecord {
  return {
    id: 'plan-legacy-1',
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
  it('after a restart, adopting a record and superseding it mints the NEXT seq — never the adopted id again', () => {
    // First worker lifetime: the model creates a list through the todo tool.
    const first = makeStore();
    first.store.beginTurn(undefined, 'turn-1');
    const created = first.store.applySnapshot([{ content: 'build the page', status: 'in_progress' }], 'turn-1');
    expect(created.ok).toBe(true);
    expect(first.store.getRecord()!.id).toBe(mintedId(1));
    expect(first.store.getRecord()!.id).toMatch(/^plan-[a-z0-9]+-\d+$/);
    expect(first.store.getRecord()!.id.length).toBeLessThanOrEqual(32);

    // Second worker lifetime (restart): the main process hands the persisted
    // record back, then the model lists a zero-overlap replacement.
    const second = makeStore();
    second.store.beginTurn({ record: first.store.getRecord()!, continuation: true }, 'turn-2');
    const replaced = second.store.applySnapshot([{ content: NEW_LIST_OBJECTIVE, status: 'pending' }], 'turn-2');
    expect(replaced.ok).toBe(true);

    const record = second.store.getRecord()!;
    expect(record.id).toBe(mintedId(2)); // not the adopted plan record again
    expect(second.store.getSupersededId()).toBe(mintedId(1)); // not self-referencing
    expect(second.updates[0]?.supersededId).toBe(mintedId(1));
    expect(second.updates[0]?.record.id).toBe(mintedId(2));
  });

  it('the adopted revision continues: updates count past it and a replacement list never restarts at 1', () => {
    const { store } = makeStore();
    store.beginTurn({ record: mainRecord({ revision: 7 }), continuation: true }, 'turn-1');

    // An overlapping update bumps the adopted revision (7 → 8).
    const updated = store.applySnapshot([{ content: 'build the page', status: 'completed' }], 'turn-1');
    expect(updated.ok).toBe(true);
    expect(store.getRecord()!.revision).toBe(8);

    // A zero-overlap replacement keeps counting from there (8 → 9).
    const replaced = store.applySnapshot([{ content: NEW_LIST_OBJECTIVE, status: 'pending' }], 'turn-2');
    expect(replaced.ok).toBe(true);
    expect(store.getRecord()!.id).toBe(mintedId(2));
    expect(store.getRecord()!.revision).toBe(9);
  });
});

describe('POO-481 — restart-safe plan ids (main-session ruling)', () => {
  it('a fresh worker lifetime at a later clock mints a timestamp-distinct id even though its counter restarts at 1', () => {
    // The pre-ruling bug: worker-lifetime counters restarted at 1 after a
    // restart and re-minted plan-1, colliding with the main process'
    // persisted record (and turns WITHOUT the plan field minted ids too).
    // With the millisecond segment in the id, a restarted lifetime's first
    // mint (same trailing seq 1) can never equal an earlier lifetime's mint.
    const earlierLifetime = makeStore();
    earlierLifetime.store.beginTurn(undefined, 'turn-1');
    earlierLifetime.store.applySnapshot([{ content: 'build the page', status: 'pending' }], 'turn-1');
    const earlierId = earlierLifetime.store.getRecord()!.id;
    expect(earlierId).toBe(mintedId(1));

    // A restart = a later wall clock with a fresh in-process counter.
    const restartedStore = createPlanStore({
      now: () => 2_000,
      currentUserMessage: () => 'build the page',
      emitUpdate: () => { },
    });
    restartedStore.beginTurn(undefined, 'turn-1'); // no adopted record — counter at 0
    restartedStore.applySnapshot([{ content: 'build the page', status: 'pending' }], 'turn-1');
    const restartedId = restartedStore.getRecord()!.id;
    expect(restartedId).toBe(`plan-${(2_000).toString(36)}-1`); // trailing seq 1 again...
    expect(restartedId).not.toBe(earlierId); // ...but the millisecond segment keeps it distinct
    expect(restartedId.length).toBeLessThanOrEqual(32);
  });

  it('records minted within one lifetime carry distinct in-process seq numbers', () => {
    const { store } = makeStore();
    store.beginTurn(undefined, 'turn-1');
    store.applySnapshot([{ content: 'first list', status: 'pending' }], 'turn-1');
    store.applySnapshot([{ content: NEW_LIST_OBJECTIVE, status: 'pending' }], 'turn-1'); // zero overlap → supersede
    expect(store.getSupersededId()).toBe(mintedId(1));
    expect(store.getRecord()!.id).toBe(mintedId(2));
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
    expect(record.id).toBe(mintedId(2)); // the counter survives the clear (the stale list was seq 1)
    expect(record.status).toBe('active');
    expect(record.revision).toBe(1); // a truly new list starts its own revision
    expect(record.items.map(i => [i.id, i.content, i.status])).toEqual([['t1', 'review the page', 'in_progress']]);
    expect(updates.at(-1)?.record.id).toBe(mintedId(2));
  });

  it('a prompt without the plan field keeps the current record and turns continuation off', () => {
    const { store } = makeStore();
    store.beginTurn({ record: mainRecord({ revision: 3 }), continuation: true }, 'turn-1');
    expect(store.continuationActive()).toBe(true);

    store.beginTurn(undefined, 'turn-2');
    const kept = store.getRecord()!;
    expect(kept.id).toBe('plan-legacy-1');
    expect(kept.revision).toBe(3);
    expect(kept.items.map(i => i.id)).toEqual(['t1']);
    // plan §11: a prompt without `plan` never auto-continues.
    expect(store.continuationActive()).toBe(false);
  });
});
