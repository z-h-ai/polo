/**
 * POO-533 — 协调器单测：批次与派发被拒、重复交回（FR-15）、交回超长截断、
 * 清单外工具请求被拒（FR-19/BD-05 防御纵深）、脑子 402 不出 typed_error
 * （L4/FR-10）、NP-21（不产生会话面消息——本测试钉「协调器只发
 * tool_start/tool_result 子活动事件」）。
 *
 * POO-553（2026-12-26 用户裁定）：并发上限与排队（原 maxConcurrent=4、
 * queue_timeout）、单脑墙钟定时器（maxRunMs）、花费闸（budget_exceeded）
 * 全部撤除——每个脑子派发即直接起跑，无排队、无超时截断、无花费拒绝；
 * 原验证被撤机制的用例（排队超时结算、排队者不提前唤醒、槽后复判）已删。
 */
import { describe, expect, it } from 'bun:test';
import { createDelegateCoordinator, type DelegateCoordinatorDeps, type WorkerRunOutcome } from '../delegate-coordinator.ts';
// POO-609（C2）：buildBrainSystemPrompt 输入改收生效清单（机械换参）。
import { capabilityBuiltinTools } from '@polo-ai/shared/agent/delegate/toolset';
import type { DelegateLogEntry } from '@polo-ai/shared/agent/delegate/log';
import { DELEGATE_RUNTIME_DEFAULTS, type DelegateRuntimeParams } from '@polo-ai/shared/agent/delegate/runtime-params';
import type { DelegateStatus, DelegateToolResult } from '@polo-ai/shared/agent/delegate/contract';
import type { ResolvedDelegatePolicy } from '@polo-ai/shared/admin/delegate-policy';

function makeHarness(overrides?: {
  params?: Partial<DelegateRuntimeParams>;
  runBrain?: DelegateCoordinatorDeps['runBrain'];
  /**
   * 默认假执行器什么都成功——真实的执行入口（SessionManager 的
   * executeDelegateProxyTool → executeSessionTool）对**裸内建名**（read/
   * edit/write/bash——worker 侧执行，不在主进程工具面）报 unknown tool。
   * 需要「放行≠代执行」语义的测试传 strict: true。
   */
  strictExecutor?: boolean;
}) {
  const logs: DelegateLogEntry[] = [];
  const events: Array<Record<string, unknown>> = [];
  const diagEvents: Array<Record<string, unknown>> = [];
  const runIds: string[] = [];
  type HarnessOutcome = { status: DelegateStatus; text?: string; failure?: { code: string; message: string }; usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; totalTokens?: number }; model?: string };
  const completers = new Map<string, (outcome: HarnessOutcome) => void>();

  const requests: Array<Record<string, unknown>> = [];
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
      requests.push(input.request as unknown as Record<string, unknown>);
      void input.onToolRequest;
      return await new Promise<WorkerRunOutcome>((resolve) => {
        completers.set(input.runId, resolve as (outcome: HarnessOutcome) => void);
      });
    },
    executeBrainTool: overrides?.strictExecutor
      ? async (logicalName) => (
          // 真实执行入口的语义镜像：裸内建名不在主进程工具面 → unknown tool。
          logicalName.startsWith('delegate_proxy_')
            ? { content: `executed:${logicalName}`, isError: false }
            : { content: `Unknown proxy tool: ${logicalName}`, isError: true }
        )
      : async (logicalName) => ({ content: `executed:${logicalName}`, isError: false }),
    appendLog: (entry) => {
      logs.push(entry);
    },
    emitDiagEvent: (fields) => {
      diagEvents.push(fields as unknown as Record<string, unknown>);
    },
  };

  const harness = {
    deps,
    logs,
    events,
    diagEvents,
    runIds,
    requests,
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
// 缺省 CTX 走 allow-all（不受钉档影响）；受限模式（safe/ask）的钉档语义
// 由九格矩阵与 pinDelegateCapabilityToMode 的用例显式覆盖。
const CTX = { sessionId: 'sess', turnId: 'turn', parentToolUseId: 'parent', permissionMode: 'allow-all' as const };
// POO-565 review P2-3: ctx 完全不带权限态——合同层缺省语义「照请求」。
const CTX_NO_MODE = { sessionId: 'sess', turnId: 'turn', parentToolUseId: 'parent' };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

describe('并发无上限（POO-553：RML-02）', () => {
  it('一次派发 6 个脑子全部立即起跑、并行交回（原上限 4，超限不再排队）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const promises = Array.from({ length: 6 }, (_, i) => coordinator.dispatch(input({ title: `p${i}` }), CTX));
    await sleep(20);
    // 全部起跑（原语义：4 个在途、后 2 个排队等待）。
    expect(h.runIds.length).toBe(6);
    expect(coordinator.inFlightCount()).toBe(6);
    for (const runId of h.runIds) h.completeRun(runId, { status: 'completed', text: '{"conclusion":"done"}' });
    const results = await Promise.all(promises);
    for (const result of results) expect(result.ok).toBe(true);
    expect(h.logs).toHaveLength(6);
  }, 10_000);

  it('互不阻塞：先交回的不影响其余在途（无排队补位语义）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const a = coordinator.dispatch(input({ title: 'a' }), CTX);
    const b = coordinator.dispatch(input({ title: 'b' }), CTX);
    await sleep(20);
    expect(h.runIds.length).toBe(2);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"a done"}' });
    expect((await a).ok).toBe(true);
    // b 仍在途且未被扰动。
    expect(coordinator.inFlightCount()).toBe(1);
    h.completeRun(h.runIds[1]!, { status: 'completed', text: '{"conclusion":"b done"}' });
    expect((await b).ok).toBe(true);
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

  it('POO-553：花费超限不再拒绝——高花费状态下照常加派起跑（RML-03）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    // 先交回一笔天量用量（原语义会打满相对/绝对花费闸）。
    const first = coordinator.dispatch(input({ title: 'spend' }), CTX);
    await sleep(10);
    h.completeRun(h.runIds[0]!, {
      status: 'completed',
      text: '{"conclusion":"done"}',
      usage: { inputTokens: 30_000_000, outputTokens: 0, totalTokens: 30_000_000 },
    });
    expect((await first).ok).toBe(true);
    // 花费远超原上限（原绝对闸 ≈ 地板 48.6 元；30M tok × 50/M = 1500 元），
    // 第二份派发照常起跑。
    const second = coordinator.dispatch(input(), CTX);
    await sleep(10);
    expect(h.runIds.length).toBe(2);
    h.completeRun(h.runIds[1]!, { status: 'completed', text: '{"conclusion":"done"}' });
    expect((await second).ok).toBe(true);
  });

  it('批次超上限 → invalid_request（BD-12；保留的唯一数量上限）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const result = await coordinator.dispatch(input({ item: { batchId: 'b', index: 1, total: 501 } }), CTX);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('invalid_request');
  });

  it('POO-556 卡 B：未知名 agent → invalid_request 并列可用名清单（内置名可解析——装配行为在 delegate-coordinator-agent.test）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    // 卡 A 的 fail-closed 全拒守卫已被卡 B 的真解析替换：内置名不再在此
    // 拒（探查/通用的装配主形状见 delegate-coordinator-agent.test.ts），
    // 本用例只钉未知名路径——消息带可用名清单。
    const result = await coordinator.dispatch(input({ agent: '不存在的名字' }), CTX);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invalid_request');
      expect(result.error.message).toContain('Unknown agent "不存在的名字"');
      expect(result.error.message).toContain('探查');
      expect(result.error.message).toContain('通用');
    }
    // 带未知名引用的派发不启动脑子、不落记录。
    expect(h.runIds.length).toBe(0);
    expect(h.logs.length).toBe(0);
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
// 协调器自身路径（审查阻塞 3/7/8、中项 13/14 补测；POO-553 修订语义）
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

describe('取消与迟到记账（阻塞 8；POO-553 后由显式取消驱动）', () => {
  it('超长脑子跑满不被截断（RML-01）：注入遗留 maxRunMs:20 也无墙钟定时器，完成时照常 completed', async () => {
    // P2-10（审查：空断言改可区分）：把**已撤除的** maxRunMs=20 注入 params
    // （POO-553 后协调器不再读它）——若存在任何按该值的墙钟定时器，100ms
    // 内必然把 run 截断结算；断言「仍在途、无日志」即可区分「没定时器」与
    // 「定时器还没响」。
    const h = makeHarness({ params: { maxRunMs: 20 } as unknown as Partial<DelegateRuntimeParams> });
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(input(), CTX);
    await sleep(100); // > 任何遗留 maxRunMs 可能设下的截断点
    expect(h.logs).toHaveLength(0);
    expect(coordinator.inFlightCount()).toBe(1);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"finished at leisure"}' });
    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.status).toBe('completed');
      expect(result.result.failure).toBeUndefined();
    }
    expect(h.logs[0]!.status).toBe('completed');
  });

  it('迟到的 delegate_result 补记账（阻塞 8：recordLateResult，取消结算后回写）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(input(), CTX);
    for (let i = 0; i < 50 && h.runIds.length === 0; i++) await sleep(1);
    // 用户取消结算（原用例靠 maxRunMs 定时器，POO-553 后由显式取消驱动）。
    coordinator.cancel(h.runIds[0]!, 'user stop');
    const result = await p;
    expect(result.ok).toBe(true);
    // 迟到的用量（取消结算后上游才回）。
    coordinator.recordLateResult(h.runIds[0]!, {
      usage: { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 },
      model: 'run-default',
    });
    // 终审 4：迟到用量回写日志——同 delegateId 的关联修正记录，usage/cost
    // 齐（RC-01 的取消条目不再空计量）。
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

describe('在途脑子取消与崩溃（阻塞 7；POO-553：不再有 queued 态）', () => {
  it('cancelAll 把全部在途脑子结算为 cancelled（RML-05 结算回归）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const promises = Array.from({ length: 3 }, (_, i) => coordinator.dispatch(input({ title: `c${i}` }), CTX));
    await sleep(20);
    expect(h.runIds.length).toBe(3);
    coordinator.cancelAll('user stop');
    const results = await Promise.all(promises);
    for (const result of results) {
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.result.status).toBe('cancelled');
        expect(result.result.failure?.code).toBe('cancelled_by_user');
      }
    }
    expect(h.logs).toHaveLength(3);
    expect(coordinator.inFlightCount()).toBe(0);
  }, 10_000);

  it('失效回合里 cancelAll 之后的新派发直接按取消结算（不启动脑子）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const first = coordinator.dispatch(input({ title: 'a' }), CTX);
    await sleep(10);
    coordinator.cancelAll('user stop');
    await first;
    // 新派发（同一失效回合）：直接 cancelled 交回，脑子不启动。
    const after = await coordinator.dispatch(input({ title: 'b' }), CTX);
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.result.status).toBe('cancelled');
      expect(after.result.failure?.code).toBe('cancelled_by_user');
    }
    expect(h.runIds.length).toBe(1);
    // 新回合（resetTurnBudget）解除失效：派发照常起跑。
    coordinator.resetTurnBudget(() => 0);
    const fresh = coordinator.dispatch(input({ title: 'c' }), CTX);
    for (let i = 0; i < 50 && h.runIds.length < 2; i++) await sleep(1);
    expect(h.runIds.length).toBe(2);
    h.completeRun(h.runIds[1]!, { status: 'completed', text: '{"conclusion":"done"}' });
    const freshResult = await fresh;
    expect(freshResult.ok).toBe(true);
  }, 10_000);

  it('worker 崩溃：failAllQueuedAndRunning 对全部在途脑子按失败结算（model_error）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const promises = Array.from({ length: 3 }, (_, i) => coordinator.dispatch(input({ title: `f${i}` }), CTX));
    await sleep(20);
    coordinator.failAllQueuedAndRunning('Pi worker exited unexpectedly');
    const results = await Promise.all(promises);
    for (const result of results) {
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.result.status).toBe('failed');
        expect(result.result.failure?.code).toBe('model_error');
      }
    }
    expect(h.logs).toHaveLength(3);
  }, 10_000);
});

describe('无花费闸（POO-553：审查阻塞 3 / P4 的撤除）', () => {
  it('resetTurnBudget 保持回合级状态复位；派发不再受任何预算判定', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    coordinator.resetTurnBudget(() => 200_000);
    const p = coordinator.dispatch(input({ title: 'a' }), CTX);
    for (let i = 0; i < 50 && h.runIds.length === 0; i++) await sleep(1);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    expect((await p).ok).toBe(true);
    // POO-553 审查修复（P3-11）：checkBudgetGate 死接口已删（协调器无任何
    // 花费判定出口）；派发即起跑本身证明无预算拦截。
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

// ---------------------------------------------------------------------------
// POO-553 第二裁定：工具面档位（capability）——父智能体按任务类型选，
// 缺省 read；核对脑子强制 read（裁判无笔，覆盖调用方值）；复判与内部
// 记录随档位。
// ---------------------------------------------------------------------------

describe('capability：请求装配、复判档位与内部记录（POO-553 第二裁定：RML-06）', () => {
  it('缺省 read：request.capability 与系统提示词都是只读档', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(input(), CTX);
    await sleep(10);
    expect(h.requests[0]!.capability).toBe('read');
    expect(String(h.requests[0]!.systemPrompt)).toContain('ONLY use the read-only tools');
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    await p;
    expect(h.logs[0]!.capability).toBe('read');
  });

  it('write / bash 档透传：request 带档位、系统提示词随档位、记录落 capability', async () => {
    for (const capability of ['write', 'bash'] as const) {
      const h = makeHarness();
      const coordinator = createDelegateCoordinator(h.deps);
      const p = coordinator.dispatch(input({ capability }), CTX);
      await sleep(10);
      expect(h.requests[0]!.capability).toBe(capability);
      const prompt = String(h.requests[0]!.systemPrompt);
      expect(prompt).toContain('fenced to the working directory');
      if (capability === 'bash') expect(prompt).toContain('Shell commands run with the working directory as their cwd');
      h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
      await p;
      expect(h.logs[0]!.capability).toBe(capability);
    }
  });

  it('核对脑子强制 read（RML-06）：logKind pre_deliver_check 覆盖调用方传的 write（裁判无笔）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(
      input({ capability: 'write' }),
      { ...CTX, logKind: 'pre_deliver_check' as const, runId: 'pre-deliver-check-force-read' },
    );
    await sleep(10);
    expect(h.requests[0]!.capability).toBe('read');
    expect(String(h.requests[0]!.systemPrompt)).toContain('ONLY use the read-only tools');
    h.completeRun('pre-deliver-check-force-read', { status: 'completed', text: '{"conclusion":"passed"}' });
    await p;
    expect(h.logs[0]!.capability).toBe('read');
  });

  // POO-565 review P2-3：计划叠加开关也钉档，且 ctx 缺权限态时恢复 contract
  // 文档语义「缺省照请求」（原先 `?? 'ask'` 把缺省格错钉成 read）。
  it('ctx.planMode=true 钉 read：allow-all 基础档也被计划开关钳住；ask 基础档同样钉 read', async () => {
    for (const ctx of [
      { ...CTX, planMode: true },
      { sessionId: 'sess', turnId: 'turn', parentToolUseId: 'parent', permissionMode: 'ask' as const },
    ]) {
      const h = makeHarness();
      const coordinator = createDelegateCoordinator(h.deps);
      const p = coordinator.dispatch(input({ capability: 'write' }), ctx);
      await sleep(10);
      expect(h.requests[0]!.capability).toBe('read');
      h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
      await p;
    }
  });

  it('ctx 不带权限态（permissionMode/planMode 都缺）→ 照请求不钉档（contract 缺省语义）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(input({ capability: 'write' }), CTX_NO_MODE);
    await sleep(10);
    expect(h.requests[0]!.capability).toBe('write');
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    await p;
    expect(h.logs[0]!.capability).toBe('write');
  });

  it('复判按档位：read 档的 write 请求被拒；write/bash 档放行对应裸名——但放行≠代执行（P3-11：裸内建名应报 unknown tool）', async () => {
    // read 档（缺省）：edit 请求拒绝（不存在该工具）。
    const hRead = makeHarness();
    const readCoordinator = createDelegateCoordinator(hRead.deps);
    const pRead = readCoordinator.dispatch(input(), CTX);
    for (let i = 0; i < 50 && hRead.runIds.length === 0; i++) await sleep(1);
    const denied = await readCoordinator.handleToolRequest(
      { delegateId: hRead.runIds[0]!, requestId: 'r1', toolName: 'write', args: { path: 'a.md', content: 'x' } },
      CTX,
    );
    expect(denied.isError).toBe(true);
    // POO-608：judge 第二参改收允许的内建名集合（本卡按档位展开，放行/拒
    // 语义不变），拒句从「for capability "read"」改为集合口径。
    expect(denied.content).toContain('not in the allowed delegate tool set for this run');
    hRead.completeRun(hRead.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    await pRead;

    // write 档：edit **复判放行**（tool_start 照发），但裸内建名不在主进程
    // 工具面——真实执行入口报 unknown tool（放行≠代执行；内建工具是 worker
    // 侧执行的，正常路径根本不会发 delegate_tool_request 到主进程）。
    const hWrite = makeHarness({ strictExecutor: true });
    const writeCoordinator = createDelegateCoordinator(hWrite.deps);
    const pWrite = writeCoordinator.dispatch(input({ capability: 'write' }), CTX);
    for (let i = 0; i < 50 && hWrite.runIds.length === 0; i++) await sleep(1);
    const allowed = await writeCoordinator.handleToolRequest(
      { delegateId: hWrite.runIds[0]!, requestId: 'r2', toolName: 'edit', args: { path: 'a.md', edits: [] } },
      CTX,
    );
    expect(allowed.isError).toBe(true);
    expect(allowed.content).toContain('Unknown proxy tool: edit');
    const editStart = hWrite.events.find(e => (e as { type?: string }).type === 'tool_start') as Record<string, unknown> | undefined;
    expect(editStart!['toolName']).toBe('edit'); // 复判放行（事件照发）
    const deniedBash = await writeCoordinator.handleToolRequest(
      { delegateId: hWrite.runIds[0]!, requestId: 'r3', toolName: 'bash', args: { command: 'ls' } },
      CTX,
    );
    expect(deniedBash.isError).toBe(true);
    expect(deniedBash.content).toContain('not in the allowed delegate tool set for this run');
    hWrite.completeRun(hWrite.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    await pWrite;

    // bash 档：bash 复判放行（同样报 unknown tool——代执行在 worker 侧）。
    const hBash = makeHarness({ strictExecutor: true });
    const bashCoordinator = createDelegateCoordinator(hBash.deps);
    const pBash = bashCoordinator.dispatch(input({ capability: 'bash' }), CTX);
    for (let i = 0; i < 50 && hBash.runIds.length === 0; i++) await sleep(1);
    const bashAllowed = await bashCoordinator.handleToolRequest(
      { delegateId: hBash.runIds[0]!, requestId: 'r4', toolName: 'bash', args: { command: 'ls' } },
      CTX,
    );
    expect(bashAllowed.isError).toBe(true);
    expect(bashAllowed.content).toContain('Unknown proxy tool: bash');
    hBash.completeRun(hBash.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    await pBash;
  }, 15_000);

  it('系统提示词导出形状：BRAIN_SYSTEM_PROMPT 是 read 档（纪律条目在位）', () => {
    const { BRAIN_SYSTEM_PROMPT, buildBrainSystemPrompt } = require('../delegate-coordinator.ts');
    expect(BRAIN_SYSTEM_PROMPT).toContain('ONE pass');
    expect(BRAIN_SYSTEM_PROMPT).toContain('FAILED run');
    expect(buildBrainSystemPrompt(capabilityBuiltinTools('write'))).not.toBe(BRAIN_SYSTEM_PROMPT);
    expect(buildBrainSystemPrompt(capabilityBuiltinTools('bash'))).not.toBe(BRAIN_SYSTEM_PROMPT);
  });

  it('bash 档提示词姿态（owner 裁决）：声明命令不受文件围栏、可联网', () => {
    const { buildBrainSystemPrompt } = require('../delegate-coordinator.ts');
    const bashPrompt = String(buildBrainSystemPrompt(capabilityBuiltinTools('bash')));
    expect(bashPrompt).toContain('the file fence binds the FILE tools only');
    expect(bashPrompt).toContain('including the network');
    // write 档没有 shell 宣称。
    const writePrompt = String(buildBrainSystemPrompt(capabilityBuiltinTools('write')));
    expect(writePrompt).not.toContain('shell commands');
  });

  it('受限权限模式钉档（P0-1，owner 裁决）：permissionMode × capability 九格', async () => {
    // safe → read、ask → read（只紧不松）；allow-all 与缺省 → 照请求。
    // POO-565: the legacy 'safe' restricted mode behaves like 'ask' here.
    for (const mode of ['ask'] as const) {
      for (const requested of ['read', 'write', 'bash'] as const) {
        const h = makeHarness();
        const coordinator = createDelegateCoordinator(h.deps);
        const p = coordinator.dispatch(input({ capability: requested }), { ...CTX, permissionMode: mode });
        await sleep(10);
        expect(h.requests[0]!.capability).toBe('read');
        expect(String(h.requests[0]!.systemPrompt)).toContain('ONLY use the read-only tools');
        h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
        await p;
        expect(h.logs[0]!.capability).toBe('read');
      }
    }
    for (const mode of ['allow-all', undefined] as const) {
      for (const requested of ['read', 'write', 'bash'] as const) {
        const h = makeHarness();
        const coordinator = createDelegateCoordinator(h.deps);
        const p = coordinator.dispatch(input({ capability: requested }), { ...CTX, ...(mode !== undefined ? { permissionMode: mode } : {}) });
        await sleep(10);
        expect(h.requests[0]!.capability).toBe(requested);
        h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
        await p;
        expect(h.logs[0]!.capability).toBe(requested);
      }
    }
  }, 15_000);

  it('在途上限 409 → failed / in_flight_limit 可辨识交回（P2-6）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(input(), CTX);
    await sleep(10);
    h.completeRun(h.runIds[0]!, {
      status: 'failed',
      failure: { code: 'in_flight_limit', message: 'HTTP 409 in_flight_limit: the gateway in-flight ceiling refused this start' },
    });
    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.status).toBe('failed');
      expect(result.result.failure?.code).toBe('in_flight_limit');
    }
    expect(h.logs[0]!.failure?.code).toBe('in_flight_limit');
  });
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
    await sleep(20); // 等三个并行派发都登记完 runIds（runBrain 在 dispatch 的异步段里被调）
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
