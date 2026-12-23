import { describe, expect, it } from 'bun:test';
import type { PlanRecord, PlanTraceRow } from '../plan.ts';
import type { AgentEvent, PlanMessageSummary } from '@polo-ai/core/types';

/**
 * POO-481 — the core-leaf structural mirror pin (same mechanism as the
 * FileSelectionAnchor mirror): `AgentEvent['plan_update'].snapshot` mirrors
 * the shared PlanRecord authority. If either side drifts (a field added on
 * one side only), the assignments below fail the typecheck — edit both
 * shapes together (core/src/types/message.ts PlanRecordSnapshot).
 */
type Snapshot = Extract<AgentEvent, { type: 'plan_update' }>['snapshot'];

/**
 * U7: the second mirror — a `plan_completed` row's `planSummary.trace`
 * entries mirror the shared PlanTraceRow. Same discipline: a field added on
 * one side only (e.g. a future trace column) fails the assignments below.
 */
type SummaryTraceRow = PlanMessageSummary['trace'][number];

function sampleRecord(): PlanRecord {
  return {
    id: 'plan-1',
    status: 'active',
    objective: 'build the thing',
    items: [
      { id: 't1', content: 'step one', activeForm: 'doing one…', status: 'in_progress', credited: false },
      { id: 't2', content: 'step two', status: 'completed', credited: true },
      { id: 't3', content: 'step three', status: 'awaiting_confirmation', credited: false },
    ],
    noProgressRounds: 1,
    verificationFailures: 0,
    trace: [{ kind: 'continue', done: 1 }, { kind: 'compact', phase: 'pre', done: 1 }],
    writtenPaths: ['a.ts'],
    facts: [{ seq: 1, toolName: 'Write', inputSummary: 'a.ts', resultSummary: 'ok', isError: false }],
    createdAt: 1,
    updatedAt: 2,
    revision: 3,
    turnId: 'turn-1',
  };
}

describe('POO-481 plan protocol mirror (core leaf)', () => {
  it('plan_update.snapshot stays mutually assignable with the shared PlanRecord', () => {
    const record: PlanRecord = sampleRecord();
    // shared authority → core mirror
    const snapshot: Snapshot = record;
    // core mirror → shared authority
    const back: PlanRecord = snapshot;
    expect(snapshot.id).toBe('plan-1');
    expect(snapshot.items[2]!.status).toBe('awaiting_confirmation');
    expect(back.trace[1]!.phase).toBe('pre');
    expect(back.facts[0]!.toolName).toBe('Write');
  });

  it('plan fields stay optional on the wire types (a session without them is an ordinary chat, plan §11)', () => {
    const status: Extract<AgentEvent, { type: 'status' }>['statusType'] = 'verifying';
    expect(status).toBe('verifying');
  });

  it('PlanMessageSummary.trace rows stay mutually assignable with the shared PlanTraceRow (U7 failedCount mirror)', () => {
    // The shared authority (a reopen-time verify_failed row the worker wrote).
    const shared: PlanTraceRow = { kind: 'verify_failed', done: 2, failedCount: 1 };
    const compactShared: PlanTraceRow = { kind: 'compact', phase: 'pre', done: 1 };
    // shared authority → core mirror
    const mirrored: SummaryTraceRow = shared;
    const compactMirrored: SummaryTraceRow = compactShared;
    // core mirror → shared authority
    const back: PlanTraceRow = mirrored;
    const compactBack: PlanTraceRow = compactMirrored;
    expect(mirrored.failedCount).toBe(1);
    expect(back.failedCount).toBe(1);
    expect(compactBack.phase).toBe('pre');
  });
});
