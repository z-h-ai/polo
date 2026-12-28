/**
 * POO-566 D4 — the request_plan_mode tool.
 *
 * Covers the fail-closed registry gating (allowPlanModeRequest defaults to
 * false), the proxy (JSON Schema) mirror, and the handler contract: the
 * host's U8 confirmation outcome decides the tool result (entered /
 * declined / feedback / timeout), a host without the callback fails closed
 * with plain words, and a blank reason is rejected before anything is sent.
 */

import { describe, expect, it } from 'bun:test';
import {
  SESSION_TOOL_DEFS,
  getSessionToolDefs,
  getSessionToolNames,
  getToolDefsAsJsonSchema,
  handleRequestPlanMode,
  REQUEST_PLAN_MODE_TOOL_NAME,
  type PlanModeRequestOutcome,
  type SessionToolContext,
} from './index.ts';
import {
  REQUEST_PLAN_MODE_ENTERED_RESULT,
  REQUEST_PLAN_MODE_DECLINED_RESULT,
  REQUEST_PLAN_MODE_FEEDBACK_RESULT,
  REQUEST_PLAN_MODE_TIMEOUT_RESULT,
  REQUEST_PLAN_MODE_UNAVAILABLE_RESULT,
} from './handlers/request-plan-mode.ts';

function textOf(result: { content: Array<{ text?: string }>; isError?: boolean }): string {
  return (result.content[0] as { text: string }).text;
}

function makeCtx(onPlanModeRequested?: (request: { requestId: string; reason: string }) => PlanModeRequestOutcome | Promise<PlanModeRequestOutcome>): SessionToolContext {
  return {
    sessionId: 'test-session',
    workspacePath: '/tmp/test-workspace',
    get sourcesPath() { return '/tmp/test-workspace/sources'; },
    get skillsPath() { return '/tmp/test-workspace/skills'; },
    plansFolderPath: '/tmp/test-workspace/plans',
    fs: {
      exists: () => false,
      readFile: () => '',
      readFileBuffer: () => Buffer.alloc(0),
      writeFile: () => {},
      isDirectory: () => false,
      readdir: () => [],
      stat: () => ({ size: 0, isDirectory: () => false }),
    },
    loadSourceConfig: () => null,
    callbacks: {
      onPlanSubmitted: () => {},
      onAuthRequest: () => {},
      ...(onPlanModeRequested ? { onPlanModeRequested } : {}),
    },
  } as SessionToolContext;
}

describe('request_plan_mode gating (POO-566 D4)', () => {
  it('does not register request_plan_mode by default (fail closed)', () => {
    const names = getSessionToolNames();
    expect(names.has(REQUEST_PLAN_MODE_TOOL_NAME)).toBe(false);
  });

  it('does not register request_plan_mode when the flag is off', () => {
    const defs = getSessionToolDefs({ allowPlanModeRequest: false, allowRequestUserInput: true });
    expect(defs.map(d => d.name).includes(REQUEST_PLAN_MODE_TOOL_NAME)).toBe(false);
  });

  it('registers request_plan_mode only when the flag is on', () => {
    const defs = getSessionToolDefs({ allowPlanModeRequest: true });
    const def = defs.find(d => d.name === REQUEST_PLAN_MODE_TOOL_NAME);
    expect(def).toBeDefined();
    expect(def?.executionMode).toBe('registry');
    expect(def?.safeMode).toBe('allow');
    expect(def?.readOnly).toBe(true);
    expect(def?.handler).toBeDefined();
  });

  it('json schema conversion respects the allowPlanModeRequest filter', () => {
    const off = getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(d => d.name);
    expect(off.includes(`mcp__session__${REQUEST_PLAN_MODE_TOOL_NAME}`)).toBe(false);

    const on = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowPlanModeRequest: true }).map(d => d.name);
    expect(on.includes(`mcp__session__${REQUEST_PLAN_MODE_TOOL_NAME}`)).toBe(true);
  });

  it('the canonical def carries the trigger-scenario description (ZCode-aligned)', () => {
    const def = SESSION_TOOL_DEFS.find(d => d.name === REQUEST_PLAN_MODE_TOOL_NAME)!;
    expect(def.description).toContain('When to request plan mode');
    expect(def.description).toContain('When NOT to request plan mode');
    expect(def.description).toContain('REQUIRES user approval');
    expect(def.inputSchema.shape.reason).toBeDefined();
  });
});

describe('request_plan_mode handler outcomes (POO-566 D4)', () => {
  it('entered: reports the approved plan-mode continuation', async () => {
    const seen: Array<{ requestId: string; reason: string }> = [];
    const result = await handleRequestPlanMode(makeCtx((request) => {
      seen.push(request);
      return { outcome: 'entered' };
    }), { reason: 'the task touches many files' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(REQUEST_PLAN_MODE_ENTERED_RESULT);
    // One fresh requestId per call, the reason forwarded verbatim.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.reason).toBe('the task touches many files');
    expect(seen[0]!.requestId).toMatch(/^plan-mode-req-/);
  });

  it('declined: the turn continues under the current permission settings', async () => {
    const result = await handleRequestPlanMode(makeCtx(() => ({ outcome: 'declined' })), { reason: 'ask first' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(REQUEST_PLAN_MODE_DECLINED_RESULT);
  });

  it('feedback: points the model at the arriving user message', async () => {
    const result = await handleRequestPlanMode(makeCtx(() => ({ outcome: 'feedback' })), { reason: 'unsure about scope' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(REQUEST_PLAN_MODE_FEEDBACK_RESULT);
  });

  it('timeout: reports the interrupted handoff (defensive — the turn is already dead)', async () => {
    const result = await handleRequestPlanMode(makeCtx(() => ({ outcome: 'timeout' })), { reason: 'nobody home' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(REQUEST_PLAN_MODE_TIMEOUT_RESULT);
  });

  it('a host without the U8 callback fails closed with plain words', async () => {
    const result = await handleRequestPlanMode(makeCtx(undefined), { reason: 'no surface here' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(REQUEST_PLAN_MODE_UNAVAILABLE_RESULT);
  });

  it('a blank reason is rejected before any host callback fires', async () => {
    let fired = 0;
    const ctx = makeCtx(() => {
      fired += 1;
      return { outcome: 'entered' };
    });
    const empty = await handleRequestPlanMode(ctx, { reason: '   ' });
    expect(empty.isError).toBe(true);
    expect(textOf(empty)).toContain('reason');
    const missing = await handleRequestPlanMode(ctx, undefined as never);
    expect(missing.isError).toBe(true);
    expect(fired).toBe(0);
  });
});
