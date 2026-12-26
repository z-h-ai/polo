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
import type { DelegateStatus, DelegateToolResult } from '@polo-ai/shared/agent/delegate/contract';
import type { ResolvedDelegatePolicy } from '@polo-ai/shared/admin/delegate-policy';

function makeHarness(overrides?: {
  params?: Partial<DelegateRuntimeParams>;
  runBrain?: DelegateCoordinatorDeps['runBrain'];
}) {
  const logs: DelegateLogEntry[] = [];
  const events: Array<Record<string, unknown>> = [];
  const diagEvents: Array<Record<string, unknown>> = [];
  const runIds: string[] = [];
  type HarnessOutcome = { status: DelegateStatus; text?: string; failure?: { code: string; message: string }; usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; totalTokens?: number }; model?: string };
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
    // 中项（审查 14）：先起一个真实在途 run，再路由工具请求。
    const p = coordinator.dispatch(input(), CTX);
    for (let i = 0; i < 50 && h.runIds.length === 0; i++) await sleep(1);
    const runId = h.runIds[0]!;
    const ok = await coordinator.handleToolRequest(
      { delegateId: runId, requestId: 'raw-call-1', toolName: 'delegate_proxy_project_context_search', args: { query: 'x' } },
      CTX,
    );
    expect(ok.isError).toBe(false);
    const start = h.events.find(e => (e as { type?: string }).type === 'tool_start') as Record<string, unknown> | undefined;
    const resultEvt = h.events.find(e => (e as { type?: string }).type === 'tool_result') as Record<string, unknown> | undefined;
    expect(start).toBeDefined();
    expect(resultEvt).toBeDefined();
    expect(start!['toolUseId']).toBe(`parent::${runId}::raw-call-1`);
    expect(start!['parentToolUseId']).toBe('parent');
    expect(start!['toolName']).toBe('project_context_search');
    expect(resultEvt!['toolUseId']).toBe(`parent::${runId}::raw-call-1`);
    h.completeRun(runId, { status: 'completed', text: '{"conclusion":"done"}' });
    await p;
  });

  it('中项（审查 14）：不存在/已结算 delegate 的工具请求直接拒', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const unknown = await coordinator.handleToolRequest(
      { delegateId: 'no-such-delegate', requestId: 'r1', toolName: 'delegate_proxy_project_context_search', args: {} },
      CTX,
    );
    expect(unknown.isError).toBe(true);
    expect(unknown.content).toContain('no active delegate run');
    // 已结算的 run 同样拒。
    const p = coordinator.dispatch(input(), CTX);
    for (let i = 0; i < 50 && h.runIds.length === 0; i++) await sleep(1);
    const runId = h.runIds[0]!;
    h.completeRun(runId, { status: 'completed', text: '{"conclusion":"done"}' });
    await p;
    const settled = await coordinator.handleToolRequest(
      { delegateId: runId, requestId: 'r2', toolName: 'delegate_proxy_project_context_search', args: {} },
      CTX,
    );
    expect(settled.isError).toBe(true);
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

// ============================================================================
// 协调器自身路径（审查阻塞 3/7/8、中项 13/14 补测）
// ============================================================================

describe('脑子提示词纪律（终审 F2，smoke-final 实证）', () => {
  it('系统提示词含一次成型/范围纪律/空收尾即失败条目', () => {
    const { BRAIN_SYSTEM_PROMPT } = require('../delegate-coordinator.ts');
    expect(BRAIN_SYSTEM_PROMPT).toContain('ONE pass');
    expect(BRAIN_SYSTEM_PROMPT).toContain('Do NOT draft-then-polish');
    expect(BRAIN_SYSTEM_PROMPT).toContain('1-2 sample files');
    expect(BRAIN_SYSTEM_PROMPT).toContain('FAILED run');
  });
});

describe('超时计时器（阻塞 8：超时结算发 delegate_cancel）', () => {
  it('maxRunMs 到点 → timed_out，controller.abort 已触发（signal 通道发取消）', async () => {
    const h = makeHarness({ params: { maxRunMs: 40 } });
    const coordinator = createDelegateCoordinator(h.deps);
    const signals: string[] = [];
    const originalRunBrain = h.deps.runBrain;
    h.deps.runBrain = async (input) => {
      input.signal.addEventListener('abort', () => signals.push(input.runId));
      return originalRunBrain(input);
    };
    const p = coordinator.dispatch(input(), CTX);
    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.status).toBe('timed_out');
      expect(result.result.failure?.code).toBe('run_timeout');
    }
    expect(signals).toEqual(h.runIds); // cancel 经 signal 通道发出
    expect(h.logs[0]!.status).toBe('timed_out');
  }, 10_000);

  it('迟到的 delegate_result 补记账（阻塞 8：recordLateResult）', async () => {
    const h = makeHarness({ params: { maxRunMs: 40 } });
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(input(), CTX);
    const result = await p;
    expect(result.ok).toBe(true);
    const spendBefore = h.deps.budget.delegateSpendSoFar;
    // 迟到的用量（超时结算后上游才回）。
    coordinator.recordLateResult(h.runIds[0]!, {
      usage: { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 },
      model: 'run-default',
    });
    expect(h.deps.budget.delegateSpendSoFar).toBeGreaterThan(spendBefore);
    // 终审 4：迟到用量回写日志——同 delegateId 的关联修正记录，usage/cost
    // 齐（RC-01 的超时/取消条目不再空计量）。
    const corrections = h.logs.filter(e => e.delegateId === h.runIds[0]! && e.correction === true);
    expect(corrections).toHaveLength(1);
    expect(corrections[0]!.usage?.totalTokens).toBe(1_000_000);
    expect(corrections[0]!.cost?.total).toBeGreaterThan(0);
    expect(corrections[0]!.modelActual).toBe('run-default');
    expect(corrections[0]!.sessionId).toBe(CTX.sessionId);
  }, 10_000);

  it('终审 3：worker 主动终止（未取消）的失败码是 cancelled_by_user', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(input(), CTX);
    for (let i = 0; i < 50 && h.runIds.length === 0; i++) await sleep(1);
    // worker 主动终止：runBrain 以 status 'cancelled' 结算（重初始化/关闭
    // 场景），主进程没有先发 cancel。
    h.completeRun(h.runIds[0]!, { status: 'cancelled', text: '' });
    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.status).toBe('cancelled');
      expect(result.result.failure?.code).toBe('cancelled_by_user');
    }
    expect(h.logs[0]!.status).toBe('cancelled');
    expect(h.logs[0]!.failure?.code).toBe('cancelled_by_user');
  }, 10_000);
});

describe('排队者取消与崩溃（阻塞 7）', () => {
  it('cancelAll 把排队中的派发直接结算为 cancelled，不链式启动', async () => {
    const h = makeHarness({ params: { maxConcurrent: 1, queueWaitMs: 60_000 } });
    const coordinator = createDelegateCoordinator(h.deps);
    const first = coordinator.dispatch(input({ title: 'a' }), CTX);
    const second = coordinator.dispatch(input({ title: 'b' }), CTX);
    await sleep(20);
    expect(h.runIds.length).toBe(1); // 第二份排队中
    coordinator.cancelAll('user stop');
    const secondResult = await second;
    expect(secondResult.ok).toBe(true);
    if (secondResult.ok) {
      expect(secondResult.result.status).toBe('cancelled');
      expect(secondResult.result.failure?.code).toBe('cancelled_by_user');
    }
    expect(h.runIds.length).toBe(1); // 排队者从未启动
    // 第一个照常完成。
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    expect((await first).ok).toBe(true);
  }, 10_000);

  it('worker 崩溃：failAllQueuedAndRunning 把排队者结算为 failed、在途者按失败结算', async () => {
    const h = makeHarness({ params: { maxConcurrent: 1, queueWaitMs: 60_000 } });
    const coordinator = createDelegateCoordinator(h.deps);
    const first = coordinator.dispatch(input({ title: 'a' }), CTX);
    const second = coordinator.dispatch(input({ title: 'b' }), CTX);
    await sleep(20);
    coordinator.failAllQueuedAndRunning('Pi worker exited unexpectedly');
    const secondResult = await second;
    expect(secondResult.ok).toBe(true);
    if (secondResult.ok) {
      expect(secondResult.result.status).toBe('failed');
      expect(secondResult.result.failure?.code).toBe('model_error');
    }
    const firstResult = await first;
    expect(firstResult.ok).toBe(true);
    if (firstResult.ok) expect(firstResult.result.status).toBe('failed');
    // 排队者从未启动。
    expect(h.runIds.length).toBe(1);
  }, 10_000);
});

describe('槽后复判（阻塞 3 / P4：单消息批量被闸）', () => {
  it('预算耗尽后拿到槽位的批量派发被拒回 budget_exceeded', async () => {
    const h = makeHarness({ params: { maxConcurrent: 1, queueWaitMs: 60_000 } });
    const coordinator = createDelegateCoordinator(h.deps);
    const first = coordinator.dispatch(input({ title: 'a' }), CTX);
    const second = coordinator.dispatch(input({ title: 'b' }), CTX);
    await sleep(20);
    // 第一份交回真实用量，把回合预算打满（地板 136_000 tokens × 50/1M × K3
    // = 20.4 元；交回 30 元的用量）。
    h.completeRun(h.runIds[0]!, {
      status: 'completed',
      text: '{"conclusion":"done"}',
      usage: { inputTokens: 3_000_000, outputTokens: 0, totalTokens: 3_000_000 },
    });
    expect((await first).ok).toBe(true);
    // 第二份拿到槽位后复判：预算耗尽 → budget_exceeded（脑子没启动）。
    const secondResult = await second;
    expect(secondResult.ok).toBe(false);
    if (!secondResult.ok) expect(secondResult.error.code).toBe('budget_exceeded');
    expect(h.runIds.length).toBe(1); // 第二份从未起脑子
  }, 10_000);

  it('resetTurnBudget 注入主人本轮 token 增量，按策略单价折算积分（审查中 4）', async () => {
    const h = makeHarness({ params: { queueWaitMs: 60_000 } });
    const coordinator = createDelegateCoordinator(h.deps);
    let mainTokens = 200_000;
    coordinator.resetTurnBudget(() => mainTokens);
    const p = coordinator.dispatch(input({ title: 'a' }), CTX);
    for (let i = 0; i < 50 && h.runIds.length === 0; i++) await sleep(1);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    expect((await p).ok).toBe(true);
    // 主人 token 用量涨到 3_000_000：下一次派发的 judge 读到增量
    // 2_800_000 × 最高单价 50/M = 140 积分。
    mainTokens = 3_000_000;
    const p2 = coordinator.dispatch(input({ title: 'b' }), CTX);
    for (let i = 0; i < 50 && h.runIds.length < 2; i++) await sleep(1);
    expect(h.deps.budget.mainSpendSoFar).toBeCloseTo(140, 5);
    h.completeRun(h.runIds[1]!, { status: 'completed', text: '{"conclusion":"done"}' });
    expect((await p2).ok).toBe(true);
  }, 10_000);

  it('中 5：半截 JSON（解析失败）的交回降级 partial，绝不 completed', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(input(), CTX);
    await sleep(10);
    // SDK 流中途截断：stopReason 仍是 stop，worker 无从得知——交回半截 JSON。
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"前半段结论","evidence":[{"source":"a.md","qu' });
    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.status).toBe('partial');
      expect(result.result.failure?.code).toBe('no_progress');
      // 结论本身保留（不丢弃脑子的产出）。
      expect(result.result.conclusion).toContain('前半段结论');
    }
  }, 10_000);
});

describe('排队超时不提前唤醒（中项 13 / P6）', () => {
  it('第一个排队者超时结算后，第二个排队者的等待继续（不被提前放行）', async () => {
    const h = makeHarness({ params: { maxConcurrent: 1, queueWaitMs: 400 } });
    const coordinator = createDelegateCoordinator(h.deps);
    const running = coordinator.dispatch(input({ title: 'run' }), CTX);
    const q1 = coordinator.dispatch(input({ title: 'q1' }), CTX);
    await sleep(10);
    // q2 在 t≈10+275=285 发出：q1 计时器 t≈410 到期时 q2 还有 ~125ms。
    await sleep(275);
    const q2 = coordinator.dispatch(input({ title: 'q2' }), CTX);
    await sleep(160); // t≈445：q1 已超时（q2 计时器还剩 ~240ms）
    const q1Result = await q1;
    expect(q1Result.ok).toBe(true);
    if (q1Result.ok) expect(q1Result.result.failure?.code).toBe('queue_timeout');
    // q2 仍在排队（未启动、未结算）——q1 的超时没有提前唤醒它（探针 P6）。
    expect(h.runIds.length).toBe(1);
    // 在途完成后 q2 立刻拿到槽位正常启动（其自身计时器未到）。
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    await running;
    for (let i = 0; i < 100 && h.runIds.length < 2; i++) await sleep(2);
    expect(h.runIds.length).toBe(2);
    h.completeRun(h.runIds[1]!, { status: 'completed', text: '{"conclusion":"q2 done"}' });
    const q2Result = await q2;
    expect(q2Result.ok).toBe(true);
    if (q2Result.ok) expect(q2Result.result.status).toBe('completed');
  }, 15_000);
});

// ---------------------------------------------------------------------------
// POO-534（FR-16，三轮顺手 2）：批次数量核对提示——
//  - 全交回（全部 completed）→ 无提示（冗余总结是噪音）;
//  - 缺 1 份（只派了 2/3）→ 提示**列出缺哪份**＋补派尾句;
//  - 部分交回部分在途（无缺失无未完成）→ 措辞不带补派尾句（与
//    "still running" 不矛盾）。
// ---------------------------------------------------------------------------

describe('FR-16 批次数量核对提示（三轮）', () => {
  const BATCH_CTX = { ...CTX, batchId: 'batch-fr16' };

  it('全交回：三份全部 completed → 交回 notes 不带批次提示', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const first = coordinator.dispatch(input({ item: { batchId: 'b1', index: 1, total: 3 } }), BATCH_CTX);
    const second = coordinator.dispatch(input({ item: { batchId: 'b1', index: 2, total: 3 } }), BATCH_CTX);
    const third = coordinator.dispatch(input({ item: { batchId: 'b1', index: 3, total: 3 } }), BATCH_CTX);
    await sleep(20); // runIds land on a microtask after dispatch's first await
    for (const runId of h.runIds) h.completeRun(runId, { status: 'completed', text: 'done' });
    const result1 = await first as Extract<DelegateToolResult, { ok: true }>;
    const result2 = await second as Extract<DelegateToolResult, { ok: true }>;
    const result3 = await third as Extract<DelegateToolResult, { ok: true }>;
    // 中间结算（2、3 尚未落账的时刻）允许带 progress 注记——但**绝不带补派
    // 尾句**（无缺失无未完成，"still running" 与补派指引矛盾就是本轮修的）。
    for (const result of [result1, result2, result3]) {
      expect(result.result.notes ?? '').not.toContain('Dispatch the missing/not-completed items');
    }
    // 全部结算完的**最后一次**交回不再追加（无提示口径）。
    expect(result3.result.notes ?? '').not.toContain('completeness check');
  });

  it('缺 1 份：只派 2/3 → 提示列出 never dispatched 的那份＋补派尾句', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const first = coordinator.dispatch(input({ item: { batchId: 'b2', index: 1, total: 3 } }), BATCH_CTX);
    const second = coordinator.dispatch(input({ item: { batchId: 'b2', index: 2, total: 3 } }), BATCH_CTX);
    await sleep(20);
    expect(h.runIds.length).toBe(2);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: 'done 1' });
    h.completeRun(h.runIds[1]!, { status: 'completed', text: 'done 2' });
    const result2 = await second as Extract<DelegateToolResult, { ok: true }>;
    const note = result2.result.notes ?? '';
    expect(note).toContain('completeness check');
    expect(note).toContain('2 of 3 items completed');
    expect(note).toContain('never dispatched: 3');
    expect(note).toContain('Dispatch the missing/not-completed items');
  });

  it('部分交回部分在途：无缺失无未完成 → 提及 still running 但不带补派尾句（措辞不矛盾）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const first = coordinator.dispatch(input({ item: { batchId: 'b3', index: 1, total: 3 } }), BATCH_CTX);
    const second = coordinator.dispatch(input({ item: { batchId: 'b3', index: 2, total: 3 } }), BATCH_CTX);
    const third = coordinator.dispatch(input({ item: { batchId: 'b3', index: 3, total: 3 } }), BATCH_CTX);
    await sleep(20);
    expect(h.runIds.length).toBe(3);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: 'done 1' });
    const result1 = await first as Extract<DelegateToolResult, { ok: true }>;
    expect(result1.result.notes ?? '').toContain('completeness check');
    expect(result1.result.notes).toContain('1 of 3 items completed');
    expect(result1.result.notes).toContain('still running');
    expect(result1.result.notes ?? '').not.toContain('never dispatched');
    expect(result1.result.notes ?? '').not.toContain('Dispatch the missing/not-completed items');
    h.completeRun(h.runIds[1]!, { status: 'completed', text: 'done 2' });
    h.completeRun(h.runIds[2]!, { status: 'completed', text: 'done 3' });
    const result2 = await second as Extract<DelegateToolResult, { ok: true }>;
    const result3 = await third as Extract<DelegateToolResult, { ok: true }>;
    // 中间结算可带 progress 注记，但绝不带补派尾句（无缺失无未完成）。
    expect(result2.result.notes ?? '').not.toContain('Dispatch the missing/not-completed items');
    // 最后一份的结算不再追加（无提示口径）。
    expect(result3.result.notes ?? '').not.toContain('completeness check');
  });
})
