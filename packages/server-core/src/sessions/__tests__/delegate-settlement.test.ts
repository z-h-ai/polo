/**
 * POO-533 — 「出口 × 结算」矩阵测试（FR-01～24、SL-01～05、FR-22、FR-23）
 *
 * 卡 3 必须交付的证据（Plan §3.8.4）：对脑子的每个出口
 * （completed / partial / no_output / timed_out / failed / cancelled）
 * × 每种取消原因，断言：
 *   1. 结算恰好一次（日志恰好一条、dispatch 恰好 resolve 一次）；
 *   2. 占用释放（并发槽回到空，下一个派发立即可用）；
 *   3. 记录落终态（delegate-log 条目的 status 与出口一致）；
 *   4. 代理工具的等待结束（主 agent 的 delegate 调用拿到结构化交回，
 *      不挂死）；
 *   5. 主人这一轮照常结束（ok 形态的工具结果，永不抛错）。
 *
 * 取消原因 → 出口的映射：用户停止 / 改向 / 关窗 / 退出登录 / 切换账号
 * 或空间 / 断网 → cancelled；额度耗尽（402）→ failed insufficient_credit；
 * 5xx → failed model_error；被安全策略拦 → failed policy_blocked。
 * 同一工作区内切换会话**不**取消（FR-09）。
 *
 * POO-553（2026-12-26 用户裁定）：并发上限与排队、单脑墙钟、花费闸已撤
 * ——「占用释放」退化为平凡断言（下一个派发永远立即可用），矩阵出口与
 * 结算恰好一次的语义不变。
 */
import { describe, expect, it } from 'bun:test';
import { createDelegateCoordinator, type DelegateCoordinatorDeps, type WorkerRunOutcome } from '../delegate-coordinator.ts';
import type { DelegateLogEntry } from '@polo-ai/shared/agent/delegate/log';
import type { DelegateStatus, DelegateToolResult } from '@polo-ai/shared/agent/delegate/contract';
import { DELEGATE_RUNTIME_DEFAULTS } from '@polo-ai/shared/agent/delegate/runtime-params';
import type { ResolvedDelegatePolicy } from '@polo-ai/shared/admin/delegate-policy';

// ============================================================
// 夹具：可控的 fake 脑子通道
// ============================================================

interface Harness {
  deps: DelegateCoordinatorDeps;
  logs: DelegateLogEntry[];
  events: Array<Record<string, unknown>>;
  /** 让在途脑子按给定出口交回。 */
  completeRun: (runId: string, outcome: { status: DelegateStatus; text?: string; failure?: { code: string; message: string } }) => void;
  /** 驱动一个工具请求（脑子 → 主进程代执行）。 */
  pendingToolRequests: Array<{ delegateId: string; requestId: string; toolName: string; args: Record<string, unknown>; resolve: (r: { content: string; isError: boolean }) => void }>;
  runIds: string[];
}

type HarnessRunOutcome = Parameters<Harness['completeRun']>[1];

function makeHarness(overrides?: Partial<DelegateCoordinatorDeps>): Harness {
  const logs: DelegateLogEntry[] = [];
  const events: Array<Record<string, unknown>> = [];
  const pendingToolRequests: Harness['pendingToolRequests'] = [];
  const runIds: string[] = [];
  const completers = new Map<string, (outcome: HarnessRunOutcome) => void>();

  const deps: DelegateCoordinatorDeps = {
    params: { ...DELEGATE_RUNTIME_DEFAULTS },
    policy: {
      version: 1,
      tiers: {
        gatekeeper: { defaultModel: 'gk-default', models: ['gk-default'] },
        runner: { defaultModel: 'run-default', models: ['run-default'] },
      } as ResolvedDelegatePolicy['tiers'],
    },
    now: (() => {
      let t = 1_000_000;
      return () => (t += 100);
    })(),
    enqueueSubactivityEvent: (event) => {
      events.push(event as unknown as Record<string, unknown>);
    },
    runBrain: async ({ runId, onToolRequest }) => {
      runIds.push(runId);
      return await new Promise<WorkerRunOutcome>((resolve) => {
        completers.set(runId, resolve as (outcome: HarnessRunOutcome) => void);
        void onToolRequest;
      });
    },
    executeBrainTool: async (logicalName) => {
      return { content: `executed:${logicalName}`, isError: false };
    },
    appendLog: (entry) => {
      logs.push(entry);
    },
    ...overrides,
  };

  const harness: Harness = {
    deps,
    logs,
    events,
    pendingToolRequests,
    runIds,
    completeRun: (runId, outcome) => {
      const complete = completers.get(runId);
      expect(complete).toBeDefined();
      completers.delete(runId);
      complete!({
        status: outcome.status === 'cancelled' ? 'failed' : outcome.status,
        text: outcome.text ?? 'conclusion text',
        failure: outcome.failure,
      } as WorkerRunOutcome);
    },
  };
  return harness;
}

function dispatchInput(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    title: '劳动合同-01.pdf',
    task: '找出这份合同里的风险条款并附原文。',
    tier: 'runner',
    ...overrides,
  };
}

const CTX = { sessionId: 'sess-1', turnId: 'turn-1', parentToolUseId: 'tool-1', permissionMode: 'ask' as const };

/** 六个出口的驱动方式。 */
const EXITS: Array<{
  status: DelegateStatus;
  drive: (h: Harness, runId: string) => void;
  workerStatus?: string;
  failureCode?: string;
}> = [
  {
    status: 'completed',
    drive: (h, runId) => h.completeRun(runId, { status: 'completed', text: '风险条款共 3 条：…' }),
  },
  {
    status: 'partial',
    drive: (h, runId) => h.completeRun(runId, { status: 'partial', text: '{"conclusion":"前半完成","progress":{"done":3,"total":7}}' }),
  },
  {
    status: 'no_output',
    drive: (h, runId) => h.completeRun(runId, { status: 'no_output', text: '' }),
  },
  {
    status: 'timed_out',
    drive: (h, runId) => h.completeRun(runId, { status: 'timed_out', failure: { code: 'run_timeout', message: 'exceeded maxRunMs' } }),
  },
  {
    status: 'failed',
    drive: (h, runId) => h.completeRun(runId, { status: 'failed', failure: { code: 'model_error', message: 'upstream 500' } }),
  },
  // cancelled 由协调器本地结算（worker 不发 delegate_result）。
  {
    status: 'cancelled',
    drive: (h, runId) => { void h; void runId; },
  },
];

// ============================================================
// 矩阵：每个出口 × 五条结算断言
// ============================================================

describe('出口 × 结算矩阵（FR-22 / FR-23 / SL-05）', () => {
  for (const exit of EXITS) {
    it(`出口 ${exit.status}：结算恰好一次、占用释放、记录落终态、等待结束、主人这轮照常结束`, async () => {
      const h = makeHarness();
      const coordinator = createDelegateCoordinator(h.deps);
      const dispatchPromise = coordinator.dispatch(dispatchInput(), CTX);

      // cancelled：派发后立刻取消。
      if (exit.status === 'cancelled') {
        await Promise.race([Promise.resolve(), new Promise(r => setTimeout(r, 0))]);
        const runId = h.runIds[0];
        expect(runId).toBeDefined();
        coordinator.cancel(runId!, 'cancelled_by_user');
      } else {
        // 等到脑子启动。
        for (let i = 0; i < 50 && h.runIds.length === 0; i++) {
          await new Promise(r => setTimeout(r, 1));
        }
        expect(h.runIds.length).toBe(1);
        exit.drive(h, h.runIds[0]);
      }

      // 断言 4/5：代理工具的等待结束、主人这一轮照常结束（拿到结构化交回，
      // ok 形态，不抛错）。
      const result: DelegateToolResult = await Promise.race([
        dispatchPromise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('dispatch hung — 主人这一轮挂死')), 2000)),
      ]);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.result.status).toBe(exit.status);
      }

      // 断言 1：结算恰好一次（日志恰好一条）。
      const entries = h.logs.filter(e => e.delegateId === h.runIds[0] || exit.status === 'cancelled');
      expect(entries.length).toBe(1);

      // 断言 3：记录落终态。
      expect(entries[0]!.status).toBe(exit.status);
      expect(entries[0]!.durationMs).toBeGreaterThan(0);

      // 断言 2：占用释放——下一个派发立即可用（不排队等待）。
      const next = coordinator.dispatch(dispatchInput({ title: '劳动合同-02.pdf' }), CTX);
      for (let i = 0; i < 50 && h.runIds.length < 2; i++) {
        await new Promise(r => setTimeout(r, 1));
      }
      expect(h.runIds.length).toBe(2);
      h.completeRun(h.runIds[1], { status: 'completed', text: 'done' });
      const nextResult = await Promise.race([
        next,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('second dispatch hung')), 2000)),
      ]);
      expect(nextResult.ok).toBe(true);
    });
  }
});

// ============================================================
// 取消原因 × 出口的映射
// ============================================================

describe('取消原因映射（FR-05～08、FR-10～12、SL-01～03）', () => {
  const CASES: Array<{
    name: string;
    cause: 'user_stop' | 'redirect' | 'window_close' | 'logout' | 'account_or_space_switch' | 'network_down';
    expected: DelegateStatus;
    failureCode?: string;
  }> = [
    { name: '用户按停止（FR-05）', cause: 'user_stop', expected: 'cancelled' },
    { name: '改向（IR-02）', cause: 'redirect', expected: 'cancelled' },
    { name: '关窗（FR-06）', cause: 'window_close', expected: 'cancelled' },
    { name: '退出登录（FR-07）', cause: 'logout', expected: 'cancelled' },
    { name: '切换账号或空间（FR-07/SL-02/SL-03）', cause: 'account_or_space_switch', expected: 'cancelled' },
    { name: '断网（FR-08）', cause: 'network_down', expected: 'cancelled' },
  ];

  for (const c of CASES) {
    it(`${c.name} → cancelled，结算恰好一次`, async () => {
      const h = makeHarness();
      const coordinator = createDelegateCoordinator(h.deps);
      const p = coordinator.dispatch(dispatchInput(), CTX);
      for (let i = 0; i < 50 && h.runIds.length === 0; i++) await new Promise(r => setTimeout(r, 1));
      coordinator.cancel(h.runIds[0]!, c.cause);
      const result = await p;
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.result.status).toBe(c.expected);
        expect(result.result.failure?.code).toBe('cancelled_by_user');
      }
      expect(h.logs.length).toBe(1);
      expect(h.logs[0]!.status).toBe('cancelled');
    });
  }

  it('额度耗尽（402）→ failed / insufficient_credit，不发 typed_error（L4/FR-10）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(dispatchInput(), CTX);
    for (let i = 0; i < 50 && h.runIds.length === 0; i++) await new Promise(r => setTimeout(r, 1));
    h.completeRun(h.runIds[0]!, { status: 'failed', failure: { code: 'insufficient_credit', message: 'POLO_INSUFFICIENT_CREDIT' } });
    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.status).toBe('failed');
      expect(result.result.failure?.code).toBe('insufficient_credit');
    }
    // L4：脑子的 402 不触发通用错误事件。
    expect(h.events.filter(e => (e as { type?: string }).type === 'typed_error')).toHaveLength(0);
    expect(h.logs[0]!.status).toBe('failed');
  });

  it('模型 5xx → failed / model_error（FR-11）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(dispatchInput(), CTX);
    for (let i = 0; i < 50 && h.runIds.length === 0; i++) await new Promise(r => setTimeout(r, 1));
    h.completeRun(h.runIds[0]!, { status: 'failed', failure: { code: 'model_error', message: 'upstream 5xx' } });
    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result.failure?.code).toBe('model_error');
    expect(h.logs[0]!.status).toBe('failed');
  });

  it('被安全策略拦下 → failed / policy_blocked，内部记录原因（FR-12）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(dispatchInput(), CTX);
    for (let i = 0; i < 50 && h.runIds.length === 0; i++) await new Promise(r => setTimeout(r, 1));
    h.completeRun(h.runIds[0]!, { status: 'failed', failure: { code: 'policy_blocked', message: 'blocked by safety policy' } });
    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result.failure?.code).toBe('policy_blocked');
    expect(h.logs[0]!.status).toBe('failed');
    expect(h.logs[0]!.failure?.code).toBe('policy_blocked');
  });
});

// ============================================================
// FR-09：同一工作区内切换会话**不**取消
// ============================================================

describe('FR-09 — 同工作区切会话不取消', () => {
  it('协调器没有「切会话即取消」的入口；显式 cancelAll 才生效', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch(dispatchInput(), CTX);
    for (let i = 0; i < 50 && h.runIds.length === 0; i++) await new Promise(r => setTimeout(r, 1));
    // 模拟「切换会话」——不调用任何取消 API，脑子继续跑。
    await new Promise(r => setTimeout(r, 5));
    expect(h.logs.length).toBe(0); // 未被取消、未结算
    h.completeRun(h.runIds[0]!, { status: 'completed', text: 'done after switch' });
    const result = await p;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result.status).toBe('completed');
  });
});
