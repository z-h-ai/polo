/**
 * POO-563 P1 — 「同会话第 2 回合 delegate 全拒（delegate is not available
 * in this session）」回归钉（脑库 v1 真机首验缺陷 #2）。
 *
 * 失效机制：SessionManager.ensureDelegateCoordinator 只在**创建**协调器时把
 * 执行钩子（runDelegate / onDelegateToolRequest / onDelegateLateResult）盖章
 * 到当时的 agent 实例上。回合间后端重建（runtime refresh / turn-failure
 * recovery / viewing hand-back 换实例）后，协调器 map 项存活、策略按值相等
 * → 走复用分支直接 return——新 agent 实例拿不到盖章，pi-agent 的未武装门
 * （`!this.allowDelegate || !this.runDelegate）在 runDelegate 一侧拒绝一切
 * delegate 调用（真机实证：Registered … allowDelegate=true 仍在、0 个
 * delegate_run 落地）。协调器的脑子通道闭包（runBrain / executeBrainTool /
 * enqueueSubactivityEvent）同样钉死在创建时实例上——重建后即便重新盖章，
 * 派发也会打在已处置的旧实例上。两处都要活。
 *
 * 本文件钉两层：
 * 1. 盖章面：第 2 回合（新 agent 实例）的 ensureDelegateCoordinator 必须把
 *    三个钩子重新盖章到新实例上；策略未变时协调器仍是同一实例（不无谓重建，
 *    F2'' 语义保持）；策略变更时换协调器并照常盖章（既有行为）。
 * 2. 活引用面：协调器的脑子通道闭包在**调用时**解析当前 managed.agent——
 *    重建后 dispatch 经新实例的 sendDelegateRun 起脑子、工具代执行与子活动
 *    事件经新实例的 executeDelegateProxyTool / emitDelegateSubactivity，
 *    绝不打在创建时实例上（真协调器端到端：dispatch → runBrain →
 *    onToolRequest 代执行 → completed 交回 ok）。
 *
 * 环境闭包同 brain-library-service.test.ts：泳道 sweep 以 --isolate 逐文件
 * 进程执行，模块顶部的 env 突变（POLO_AI_CONFIG_DIR → 沙箱）不跨文件串味；
 * adminDelegatePolicy 写进沙箱 config，绝不碰真实档案。
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sandboxConfigDir = mkdtempSync(join(tmpdir(), 'polo-delegate-stamp-rebuild-'));
const sandboxWorkspaceRoot = mkdtempSync(join(tmpdir(), 'polo-delegate-stamp-rebuild-ws-'));
const previousConfigDir = process.env.POLO_AI_CONFIG_DIR;
process.env.POLO_AI_CONFIG_DIR = sandboxConfigDir;
// 种子一份最小合法 config.json：updateStoredConfig 对缺 workspaces 数组的
// 配置一律 no-op（loadStoredConfigFromDisk 拒读）——没有这份种子，
// setAdminDelegatePolicy 会静默不生效。
writeFileSync(join(sandboxConfigDir, 'config.json'), JSON.stringify({ version: 1, workspaces: [] }), 'utf-8');

const { SessionManager, createManagedSession } = await import('../SessionManager.ts');
const { setAdminDelegatePolicy } = await import('@polo-ai/shared/config/storage.ts');
type ResolvedDelegatePolicy = import('@polo-ai/shared/admin/delegate-policy').ResolvedDelegatePolicy;

afterAll(() => {
  if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
  else process.env.POLO_AI_CONFIG_DIR = previousConfigDir;
  rmSync(sandboxConfigDir, { recursive: true, force: true });
  rmSync(sandboxWorkspaceRoot, { recursive: true, force: true });
});

/** 两档测试策略（沙箱 config 用；afterEach 清除）。gatekeeper 默认档可变——策略变更路径用。 */
function makePolicy(gatekeeperDefaultModel = 'gk-default'): ResolvedDelegatePolicy {
  return {
    version: 1,
    tiers: {
      gatekeeper: { defaultModel: gatekeeperDefaultModel, models: [gatekeeperDefaultModel] },
      runner: { defaultModel: 'run-default', models: ['run-default'] },
    } as ResolvedDelegatePolicy['tiers'],
  } as ResolvedDelegatePolicy;
}

/**
 * 假后端实例：只有协调器闭包消费的三个接缝成员（真实 PiAgent 的子集）。
 * sendDelegateRun 挂起等待 completeRun；runId 由协调器生成、经入参传入。
 */
function makeFakeAgent(tag: string) {
  const calls = { runBrain: 0, proxyTool: [] as string[], subactivity: 0 };
  let lastRunId = '';
  const completers = new Map<string, (outcome: unknown) => void>();
  const agent: Record<string, unknown> = {
    name: `fake-agent-${tag}`,
    sendDelegateRun: (input: {
      runId: string;
      onToolRequest: (req: { delegateId: string; requestId: string; toolName: string; args: Record<string, unknown> }) => Promise<{ content: string; isError: boolean }>;
    }) => {
      calls.runBrain++;
      lastRunId = input.runId;
      // 脑子发一个数据源工具请求（前缀名——生产 worker 的 delegate_tool_request
      // 形状）：经 runBrain 入参的 onToolRequest 回调进协调器复判与代执行。
      void input.onToolRequest({
        delegateId: input.runId,
        requestId: 'raw-call-1',
        toolName: 'delegate_proxy_project_context_search',
        args: { query: 'risk clauses' },
      }).then((result) => {
        if (!result.isError) calls.proxyTool.push(result.content);
      }).catch(() => { /* 由断言覆盖 */ });
      return new Promise((resolve) => {
        completers.set(input.runId, resolve);
      });
    },
    executeDelegateProxyTool: async (logicalName: string) => {
      return { content: `executed:${logicalName}`, isError: false };
    },
    emitDelegateSubactivity: () => {
      calls.subactivity++;
    },
  };
  return {
    agent,
    calls,
    lastRunId: () => lastRunId,
    completeRun: (outcome: Record<string, unknown>) => {
      const complete = completers.get(lastRunId);
      expect(complete).toBeDefined();
      completers.delete(lastRunId);
      complete!(outcome);
    },
  };
}

const COMPLETED_OUTCOME = {
  status: 'completed',
  text: JSON.stringify({ status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'done', evidence: [], uncertain: [] }),
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  model: 'run-default',
};

describe('POO-563 P1：后端重建后 delegate 仍可用（盖章 + 活引用）', () => {
  const sm = new SessionManager() as unknown as Record<string, any>;
  const SID = 'sess-delegate-stamp-rebuild';
  let managed: Record<string, any>;
  const ensure = sm.ensureDelegateCoordinator.bind(sm) as (m: unknown, a: unknown) => unknown;

  afterEach(() => {
    sm.delegateCoordinators?.delete?.(SID);
    sm.delegateCheckRuntimes?.delete?.(SID);
    setAdminDelegatePolicy(undefined);
  });

  function freshManaged(id: string): Record<string, any> {
    const m = createManagedSession(
      { id, name: 'stamp rebuild session', createdAt: Date.now() },
      { id: `ws-${id}`, name: 'Stamp Rebuild Workspace', rootPath: sandboxWorkspaceRoot, createdAt: Date.now() } as never,
      { productSpaceId: 'ps-stamp-rebuild', accountId: 'acc-stamp-rebuild' },
    ) as unknown as Record<string, any>;
    sm.sessions.set(id, m);
    // 会话目录（appendLog 落 delegate-log.jsonl 的位置；真实目录在真机由
    // 会话创建——测试里补齐避免 append 警告噪音）。
    mkdirSync(join(sandboxWorkspaceRoot, 'sessions', id), { recursive: true });
    return m;
  }

  it('第 2 回合（新 agent 实例）的 ensureDelegateCoordinator 重新盖章三个执行钩子；策略未变协调器不无谓重建', () => {
    setAdminDelegatePolicy(makePolicy());
    managed = freshManaged(SID);

    // 第 1 回合：agent1 创建协调器并拿到盖章。
    const turn1 = makeFakeAgent('t1');
    managed.agent = turn1.agent;
    const coordinator1 = ensure(managed, turn1.agent);
    expect(turn1.agent.runDelegate).toBeFunction();
    expect(turn1.agent.onDelegateToolRequest).toBeFunction();
    expect(turn1.agent.onDelegateLateResult).toBeFunction();

    // 回合间后端重建：managed.agent 换成全新实例（无任何钩子）。
    const turn2 = makeFakeAgent('t2');
    expect(turn2.agent.runDelegate).toBeUndefined();
    expect(turn2.agent.onDelegateToolRequest).toBeUndefined();
    expect(turn2.agent.onDelegateLateResult).toBeUndefined();
    managed.agent = turn2.agent;

    // 第 2 回合：策略未变 → 同一协调器复用（F2'' 语义），但新实例必须拿到盖章。
    const coordinator2 = ensure(managed, turn2.agent);
    expect(coordinator2).toBe(coordinator1);
    expect(turn2.agent.runDelegate).toBeFunction();
    expect(turn2.agent.onDelegateToolRequest).toBeFunction();
    expect(turn2.agent.onDelegateLateResult).toBeFunction();

    // 策略变更路径：换协调器 + 当前实例照常盖章（既有行为不回归）。
    setAdminDelegatePolicy(makePolicy('gk-updated'));
    const coordinator3 = ensure(managed, turn2.agent);
    expect(coordinator3).not.toBe(coordinator1);
    expect(turn2.agent.runDelegate).toBeFunction();
    expect(turn2.agent.onDelegateToolRequest).toBeFunction();
    expect(turn2.agent.onDelegateLateResult).toBeFunction();
  });

  it('重建后 dispatch 经**当前**实例起脑子：代执行与子活动事件不打在创建时实例上', async () => {
    setAdminDelegatePolicy(makePolicy());
    managed = freshManaged(`${SID}-live`);

    // 第 1 回合：协调器在旧实例上创建（闭包随之诞生）。
    const turn1 = makeFakeAgent('t1');
    managed.agent = turn1.agent;
    ensure(managed, turn1.agent);

    // 回合间重建 → 第 2 回合盖章到新实例并从新实例派发（匿名 runner 档）。
    const turn2 = makeFakeAgent('t2');
    managed.agent = turn2.agent;
    ensure(managed, turn2.agent);

    const dispatchPromise = (turn2.agent.runDelegate as (input: unknown, ctx: unknown) => Promise<{ ok: boolean; result?: { status: string } }>)(
      { title: '目录盘点', task: 'list the directory', tier: 'runner' },
      { sessionId: managed.id, turnId: 'turn-2', parentToolUseId: 'parent-2', permissionMode: 'allow-all' },
    );

    // 脑子通道走**新实例**：旧实例的 sendDelegateRun 一次都不许被调。
    for (let i = 0; i < 300 && turn2.calls.runBrain < 1; i++) await new Promise(r => setTimeout(r, 1));
    expect(turn2.calls.runBrain).toBe(1);
    expect(turn1.calls.runBrain).toBe(0);

    // 脑子的工具请求由当前实例的 executeDelegateProxyTool 代执行（活动引用），
    // 子活动事件经当前实例的 emitDelegateSubactivity 发出。
    for (let i = 0; i < 300 && turn2.calls.subactivity < 1; i++) await new Promise(r => setTimeout(r, 1));
    expect(turn1.calls.subactivity).toBe(0);
    expect(turn2.calls.subactivity).toBeGreaterThanOrEqual(1);

    // 完成脑子：交回 completed → dispatch ok:true、代执行结果从新实例返回。
    turn2.completeRun(COMPLETED_OUTCOME);
    for (let i = 0; i < 300 && turn2.calls.proxyTool.length < 1; i++) await new Promise(r => setTimeout(r, 1));
    expect(turn2.calls.proxyTool).toEqual(['executed:project_context_search']);
    const settled = await dispatchPromise;
    expect(settled.ok).toBe(true);
    expect(settled.result?.status).toBe('completed');
    // 旧实例全程零参与。
    expect(turn1.calls.proxyTool).toEqual([]);
  });
});
