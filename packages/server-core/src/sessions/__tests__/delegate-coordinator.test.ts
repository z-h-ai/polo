/**
 * POO-533 — 协调器单测：并发上限与排队（FR-21、BD-09）、批次与派发被拒、
 * 重复交回（FR-15）、交回超长截断、清单外工具请求被拒（FR-19/BD-05 防
 * 御纵深）、脑子 402 不出 typed_error（L4/FR-10）、NP-21（不产生会话面
 * 消息——本测试钉「协调器只发 tool_start/tool_result 子活动事件」）。
 */
import { describe, expect, it } from 'bun:test';
import { createDelegateCoordinator, type DelegateCoordinatorDeps, type WorkerRunOutcome } from '../delegate-coordinator.ts';
import type { DelegateLogEntry } from '@polo-ai/shared/agent/delegate/log';
import { DELEGATE_RUNTIME_DEFAULTS, type DelegateRuntimeParams } from '@polo-ai/shared/agent/delegate/runtime-params';
import type { DelegateStatus } from '@polo-ai/shared/agent/delegate/contract';
import type { ResolvedDelegatePolicy } from '@polo-ai/shared/admin/delegate-policy';

function makeHarness(overrides?: {
  params?: Partial<DelegateRuntimeParams>;
  runBrain?: DelegateCoordinatorDeps['runBrain'];
}) {
  const logs: DelegateLogEntry[] = [];
  const events: Array<Record<string, unknown>> = [];
  const diagEvents: Array<Record<string, unknown>> = [];
  const runIds: string[] = [];
  type HarnessOutcome = { status: DelegateStatus; text?: string; failure?: { code: string; message: string } };
  const completers = new Map<string, (outcome: HarnessOutcome) => void>();
  const toolRequests: Array<{ delegateId: string; requestId: string; toolName: string; args: Record<string, unknown> }> = [];

  const deps: DelegateCoordinatorDeps = {
    params: { ...DELEGATE_RUNTIME_DEFAULTS, ...overrides?.params },
    policy: {
      version: 1,
      tiers: {
        gatekeeper: { defaultModel: 'gk-default', models: ['gk-default'] },
        runner: { defaultModel: 'run-default', models: ['run-default'] },
      } as ResolvedDelegatePolicy['tiers'],
      pricing: {
        'gk-default': { input: 10, output: 40 },
        'run-default': { input: 2, output: 8 },
      },
    },
    now: (() => {
      let t = 5_000_000;
      return () => (t += 50);
    })(),
    enqueueSubactivityEvent: (event) => {
      events.push(event as unknown as Record<string, unknown>);
    },
    runBrain: async (input) => {
      runIds.push(input.runId);
      void input.onToolRequest;
      return await new Promise<WorkerRunOutcome>((resolve) => {
        completers.set(input.runId, resolve as (outcome: HarnessOutcome) => void);
      });
    },
    executeBrainTool: async (logicalName) => ({ content: `executed:${logicalName}`, isError: false }),
    appendLog: (entry) => {
      logs.push(entry);
    },
    emitDiagEvent: (fields) => {
      diagEvents.push(fields as unknown as Record<string, unknown>);
    },
    budget: { mainSpendSoFar: 0, delegateSpendSoFar: 0, delegateTokensSoFar: 0, inFlightCount: 0 },
  };

  const harness = {
    deps,
    logs,
    events,
    diagEvents,
    runIds,
    toolRequests,
    completeRun: (runId: string, outcome: HarnessOutcome) => {
      const complete = completers.get(runId);
      if (!complete) return; // already completed (idempotent cleanup)
      completers.delete(runId);
      complete(outcome);
    },
  };
  return harness;
}

const input = (overrides?: Record<string, unknown>) => ({
  title: 'item',
  task: 'do the thing',
  tier: 'runner',
  ...overrides,
});
const CTX = { sessionId: 'sess', turnId: 'turn', parentToolUseId: 'parent', permissionMode: 'ask' as const };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

describe('并发上限与排队（FR-21、BD-09）', () => {
  it('maxConcurrent=2：第三份排队，完成后按序补位', async () => {
    const h = makeHarness({ params: { maxConcurrent: 2 } });
    const coordinator = createDelegateCoordinator(h.deps);
    const a = coordinator.dispatch(input({ title: 'a' }), CTX);
    const b = coordinator.dispatch(input({ title: 'b' }), CTX);
    const c = coordinator.dispatch(input({ title: 'c' }), CTX);
    await sleep(20);
    expect(h.runIds.length).toBe(2);
    expect(coordinator.inFlightCount()).toBe(2);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"a done"}' });
    await sleep(20);
    expect(h.runIds.length).toBe(3);
    for (const runId of h.runIds) h.completeRun(runId, { status: 'completed', text: '{"conclusion":"done"}' });
    expect((await a).ok).toBe(true);
    expect((await b).ok).toBe(true);
    expect((await c).ok).toBe(true);
  });

  it('排队超时 → timed_out / queue_timeout，脑子没启动', async () => {
    const h = makeHarness({ params: { maxConcurrent: 1, queueWaitMs: 30 } });
    const coordinator = createDelegateCoordinator(h.deps);
    const first = coordinator.dispatch(input(), CTX);
    const second = coordinator.dispatch(input(), CTX);
    const secondResult = await second;
    expect(secondResult.ok).toBe(true);
    if (secondResult.ok) {
      expect(secondResult.result.status).toBe('timed_out');
      expect(secondResult.result.failure?.code).toBe('queue_timeout');
    }
    expect(h.runIds.length).toBe(1);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    await first;
  });
});

describe('派发被拒（Q14 两形态）', () => {
  it('清单外点名 → model_not_allowed（不静默替换）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const result = await coordinator.dispatch(input({ model: 'not-in-list', reason: 'r' }), CTX);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('model_not_allowed');
      expect(result.error.options?.models.length).toBeGreaterThan(0);
    }
    expect(h.runIds.length).toBe(0);
    expect(h.logs.length).toBe(0);
  });

  it('花费闸触发 → budget_exceeded', async () => {
    const h = makeHarness();
    h.deps.budget.delegateSpendSoFar = 10_000; // 远超任何相对上限
    const coordinator = createDelegateCoordinator(h.deps);
    const result = await coordinator.dispatch(input(), CTX);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('budget_exceeded');
  });

  it('批次超上限 → invalid_request（BD-12）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const result = await coordinator.dispatch(input({ item: { batchId: 'b', index: 1, total: 501 } }), CTX);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('invalid_request');
  });
});

describe('交回处理（FR-15、FR-16、截断）', () => {
  it('交回超长截断并标记', async () => {
    const h = makeHarness({ params: { resultMaxChars: 100 } });
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(input(), CTX);
    await sleep(10);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: JSON.stringify({ conclusion: 'x'.repeat(500) }) });
    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.conclusion.length).toBeLessThanOrEqual(101);
      expect(result.result.notes).toContain('truncated');
    }
  });

  it('partial 交回透传 progress（FR-16）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(input({ item: { batchId: 'b', index: 3, total: 12 } }), CTX);
    await sleep(10);
    h.completeRun(h.runIds[0]!, {
      status: 'partial',
      text: JSON.stringify({ conclusion: '前 3 份完成', progress: { done: 3, total: 12, lastItem: 'contract-03' } }),
    });
    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.status).toBe('partial');
      expect(result.result.progress).toEqual({ done: 3, total: 12, lastItem: 'contract-03' });
    }
  });

  it('批次核对字段进内部记录（出场① 数量核对的数据源）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(input({ item: { batchId: 'batch-9', index: 2, total: 12, label: 'contract-02' } }), CTX);
    await sleep(10);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p;
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]!.batchId).toBe('batch-9');
    expect(h.logs[0]!.item).toEqual({ index: 2, total: 12, label: 'contract-02' });
  });
});

describe('工具代执行复判（FR-19、防御纵深）', () => {
  it('清单外工具请求被拒并回报为 isError 子活动', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const denied = await coordinator.handleToolRequest(
      { delegateId: 'any', requestId: 'r1', toolName: 'bash', args: { command: 'rm -rf /' } },
      CTX,
    );
    expect(denied.isError).toBe(true);
    const delegate = await coordinator.handleToolRequest(
      { delegateId: 'any', requestId: 'r2', toolName: 'mcp__session__delegate', args: {} },
      CTX,
    );
    expect(delegate.isError).toBe(true);
    const toolStarts = h.events.filter(e => (e as { type?: string }).type === 'tool_start');
    // 被拒的请求连 tool_start 都不发（直接落 tool_result 错误回报）。
    expect(toolStarts).toHaveLength(0);
  });

  it('白名单内请求发规范化 toolUseId 的 tool_start/tool_result（B1 数据形状）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const ok = await coordinator.handleToolRequest(
      { delegateId: 'dlg-1', requestId: 'raw-call-1', toolName: 'delegate_proxy_project_context_search', args: { query: 'x' } },
      CTX,
    );
    expect(ok.isError).toBe(false);
    const start = h.events.find(e => (e as { type?: string }).type === 'tool_start') as Record<string, unknown> | undefined;
    const resultEvt = h.events.find(e => (e as { type?: string }).type === 'tool_result') as Record<string, unknown> | undefined;
    expect(start).toBeDefined();
    expect(resultEvt).toBeDefined();
    expect(start!['toolUseId']).toBe('parent::dlg-1::raw-call-1');
    expect(start!['parentToolUseId']).toBe('parent');
    expect(start!['toolName']).toBe('project_context_search');
    expect(resultEvt!['toolUseId']).toBe('parent::dlg-1::raw-call-1');
  });
});

describe('L4/FR-10 与 NP-21', () => {
  it('脑子 402 → failed / insufficient_credit，全程无 typed_error / 无 error 事件', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(input(), CTX);
    await sleep(10);
    h.completeRun(h.runIds[0]!, { status: 'failed', failure: { code: 'insufficient_credit', message: 'POLO_INSUFFICIENT_CREDIT' } });
    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result.failure?.code).toBe('insufficient_credit');
    expect(h.events.filter(e => (e as { type?: string }).type === 'typed_error')).toHaveLength(0);
    expect(h.events.filter(e => (e as { type?: string }).type === 'error')).toHaveLength(0);
  });

  it('协调器只发 tool_start/tool_result（NP-21：不产生 assistant/user 消息面）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(input(), CTX);
    await sleep(10);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done","evidence":[{"source":"a"}],"uncertain":["b"]}' });
    await p;
    for (const event of h.events) {
      expect(['tool_start', 'tool_result']).toContain(String((event as { type?: string }).type));
    }
    // RC-01: the internal log's request side carries the bounded task
    // summary; the DIAG event carries counts/tier/codes only — never task
    // text, model, or cost.
    expect(JSON.stringify(h.diagEvents)).not.toContain('do the thing');
    expect(JSON.stringify(h.diagEvents)).not.toContain('run-default');
    expect(JSON.stringify(h.logs)).toContain('taskSummary');
  });
});
