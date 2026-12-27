/**
 * SubmitPlan handler tests — POO-565 U5 (D17).
 *
 * The callback outcome decides the tool result:
 *   - `{kind:'unattended'}` (sync or async) → the unattended notice, turn
 *     continues;
 *   - `{kind:'awaiting_review'}` / void → the waiting text (the turn is
 *     paused by the host callback).
 * The unattended text is a plain-English protocol constant (NOT i18n).
 */

import { describe, expect, it } from 'bun:test';
import { handleSubmitPlan, UNATTENDED_PLAN_RESULT } from './submit-plan.ts';
import type { SessionToolContext } from '../index.ts';

function makeCtx(onPlanSubmitted: SessionToolContext['callbacks']['onPlanSubmitted']): SessionToolContext {
  return {
    sessionId: 'test-session',
    workspacePath: '/tmp/test-workspace',
    get sourcesPath() { return '/tmp/test-workspace/sources'; },
    get skillsPath() { return '/tmp/test-workspace/skills'; },
    plansFolderPath: '/tmp/test-workspace/plans',
    fs: {
      exists: () => true,
      readFile: () => '# The Plan',
      readFileBuffer: () => Buffer.alloc(0),
      writeFile: () => {},
      isDirectory: () => false,
      readdir: () => [],
      stat: () => ({ size: 8, isDirectory: () => false }),
    },
    loadSourceConfig: () => null,
    callbacks: {
      onPlanSubmitted,
      onAuthRequest: () => {},
    },
  } as SessionToolContext;
}

describe('SubmitPlan handler — POO-565 U5 unattended outcome', () => {
  it('unattended (sync outcome) returns the UNATTENDED_PLAN_RESULT constant verbatim', async () => {
    const ctx = makeCtx(() => ({ kind: 'unattended' }));
    const result = await handleSubmitPlan(ctx, { planPath: '/tmp/plans/plan.md' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toBe(UNATTENDED_PLAN_RESULT);
    // Protocol text — deliberately not localized.
    expect(UNATTENDED_PLAN_RESULT).toContain('nobody can review or approve plans here');
    expect(UNATTENDED_PLAN_RESULT).toContain('Do not wait for approval');
  });

  it('unattended (async outcome) is awaited and returns the unattended notice', async () => {
    const ctx = makeCtx(async () => ({ kind: 'unattended' }));
    const result = await handleSubmitPlan(ctx, { planPath: '/tmp/plans/plan.md' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toBe(UNATTENDED_PLAN_RESULT);
  });

  it('awaiting_review (and void) keeps the waiting text', async () => {
    const awaiting = await handleSubmitPlan(
      makeCtx(() => ({ kind: 'awaiting_review' })),
      { planPath: '/tmp/plans/plan.md' },
    );
    expect(awaiting.isError).toBeFalsy();
    expect(awaiting.content[0]?.text).toBe('Plan submitted for review. Waiting for user feedback.');

    const voidOutcome = await handleSubmitPlan(
      makeCtx(() => {}),
      { planPath: '/tmp/plans/plan.md' },
    );
    expect(voidOutcome.content[0]?.text).toBe('Plan submitted for review. Waiting for user feedback.');
  });
});
