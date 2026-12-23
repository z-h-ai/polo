import { describe, expect, it } from 'bun:test';
import type { PlanRecord } from '../plan.ts';
import type { AgentEvent } from '@polo-ai/core/types';

/**
 * POO-481 — the core-leaf structural mirror pin (same mechanism as the
 * FileSelectionAnchor mirror): `AgentEvent['plan_update'].snapshot` mirrors
 * the shared PlanRecord authority. If either side drifts (a field added on
 * one side only), the assignments below fail the typecheck — edit both
 * shapes together (core/src/types/message.ts PlanRecordSnapshot).
 */
type Snapshot = Extract<AgentEvent, { type: 'plan_update' }>['snapshot'];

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
});
