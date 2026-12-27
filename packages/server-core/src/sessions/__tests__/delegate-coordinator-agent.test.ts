/**
 * POO-556 脑库卡 B — 协调器具名引用装配单测（LB-01/02 的协调器部分）
 *
 * 覆盖（Plan §3.1 dispatch 顺序 + 派发卡测试清单）：
 * - 内置解析：探查 → read + brief 追加在系统提示词末尾；通用 → bash；
 *   省 tier 时由定义装配（生效 tier 进档位解析）。
 * - 冲突拒：显式 tier / capability 与定义不一致 → invalid_request（不
 *   静默替换）；显式一致值放行。
 * - 未知名拒：invalid_request + 可用名清单（内置 + 注入库内条目）。
 * - safe 钉 read：引用通用（bash）在受限模式实际 read（只紧不松照常叠加）。
 * - 核对脑子带 agent → 拒（裁判无笔）。
 * - 不引用时 systemPrompt 与既有字节完全相同。
 * - 日志落 agent（引用原值）/ agentLayer（解析层）。
 * - 契约连锁：无 agent 无 tier 拒（既有校验器规则）；只有 agent 无 tier
 *   的主形状（diag 形状一并断言）；trim 后匹配（' 探查 ' 命中内置）。
 *
 * 审查收尾（P2/P3）覆盖：
 * - P2-1：钉档收窄（safe 引用通用）→ brief 之后追加收窄说明；定义已是
 *   read（无收窄）不追加。
 * - P2-2：resolver 边界——非可迭代返回、含 null/坏形状条目、未知
 *   capability 条目一律丢弃不进清单，内置与合法库内条目照常解析，不抛错。
 * - P3-2：可用名清单按 libraryCatalogMaxBytes 预算截断（…and N more）。
 * - P3-3：优先级（库内同名不遮内置；项目层遮个人层——按 resolver 返回
 *   顺序）、失效回合路径 agent/agentLayer 照落盘、resolver 抛错且引用库内
 *   独有名 → 未知名拒绝。
 *
 * 夹具沿用 delegate-coordinator.test.ts 的假 runBrain 模式（可控完成器 +
 * 请求/日志/diag 捕获）。
 */
import { describe, expect, it, beforeAll, afterAll, beforeEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDelegateCoordinator, buildBrainSystemPrompt, NARROWED_TOOL_SURFACE_NOTE, type DelegateCoordinatorDeps, type WorkerRunOutcome } from '../delegate-coordinator.ts';
import type { DelegateLogEntry } from '@polo-ai/shared/agent/delegate/log';
import { DELEGATE_RUNTIME_DEFAULTS, type DelegateRuntimeParams } from '@polo-ai/shared/agent/delegate/runtime-params';
import type { DelegateStatus, DelegateToolResult } from '@polo-ai/shared/agent/delegate/contract';
import type { ResolvedDelegatePolicy } from '@polo-ai/shared/admin/delegate-policy';
import { BUILTIN_SUB_AGENT_SCOUT, BUILTIN_SUB_AGENT_GENERAL } from '@polo-ai/shared/agent/delegate/library/builtin-agents';
import type { SubAgentDefinition } from '@polo-ai/shared/agent/delegate/library/types';
import { createBrainLibraryAgentsResolver, observeDelegateSettlement, resetBrainLibraryServiceForTests } from '../brain-library-service.ts';

// ============================================================
// 夹具：假 runBrain 通道（同 delegate-coordinator.test.ts 模式）
// ============================================================

function makeHarness(overrides?: {
  params?: Partial<DelegateRuntimeParams>;
  libraryAgents?: readonly SubAgentDefinition[];
}) {
  const logs: DelegateLogEntry[] = [];
  const events: Array<Record<string, unknown>> = [];
  const diagEvents: Array<Record<string, unknown>> = [];
  const runIds: string[] = [];
  const requests: Array<Record<string, unknown>> = [];
  const completers = new Map<string, (outcome: HarnessOutcome) => void>();
  type HarnessOutcome = { status: DelegateStatus; text?: string; failure?: { code: string; message: string } };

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
      let t = 9_000_000;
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
    executeBrainTool: async (logicalName) => ({ content: `executed:${logicalName}`, isError: false }),
    appendLog: (entry) => {
      logs.push(entry);
    },
    emitDiagEvent: (fields) => {
      diagEvents.push(fields as unknown as Record<string, unknown>);
    },
    // POO-556 卡 B：库解析依赖——测试注入（缺省不注入 = 恒空数组）。
    ...(overrides?.libraryAgents ? { listLibraryAgents: () => overrides.libraryAgents! } : {}),
  };

  return {
    deps,
    logs,
    events,
    diagEvents,
    runIds,
    requests,
    completeRun: (runId: string, outcome: HarnessOutcome) => {
      const complete = completers.get(runId);
      if (!complete) return;
      completers.delete(runId);
      complete(outcome);
    },
  };
}

// 缺省输入不带 tier（只有 agent 的主形状）；要 tier 的用例显式给。
const baseInput = { title: 'item', task: 'do the thing' };
// 缺省 CTX 走 allow-all（钉档不触发）；safe 的用例显式覆盖。
const CTX = { sessionId: 'sess', turnId: 'turn', parentToolUseId: 'parent', permissionMode: 'allow-all' as const };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitRunIds(h: ReturnType<typeof makeHarness>, count = 1): Promise<void> {
  for (let i = 0; i < 200 && h.runIds.length < count; i++) await sleep(1);
}

/** 注入的沉淀条目（项目层 / 个人层各一；形状同卡 A 的 SubAgentDefinition）。 */
const DEPOSITED_PROJECT: SubAgentDefinition = {
  id: 'dep_proj00001',
  name: '核对引用',
  capability: 'read',
  tier: 'gatekeeper',
  brief: 'Sub-agent distilled from repeated completed delegations ("核对引用").',
  layer: 'project',
  createdAt: 1_000,
  key: '核对引用|read|gatekeeper',
};
const DEPOSITED_PERSONAL: SubAgentDefinition = {
  id: 'dep_pers00001',
  name: '整理纪要',
  capability: 'write',
  tier: 'runner',
  brief: 'Sub-agent distilled from repeated completed delegations ("整理纪要").',
  layer: 'personal',
  createdAt: 2_000,
  key: '整理纪要|write|runner',
};

describe('内置解析（卡 B：定义装配）', () => {
  it('探查：省 tier → 生效 runner（进档位解析）、capability read、brief 追加在系统提示词末尾', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '探查' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    const request = h.requests[0]!;
    expect(request.tier).toBe('runner');
    expect(request.modelId).toBe('run-default'); // 生效 tier 进了档位解析（runner 默认型号）
    expect(request.capability).toBe('read');
    expect(request.systemPrompt).toBe(`${buildBrainSystemPrompt('read')}\n${BUILTIN_SUB_AGENT_SCOUT.brief}`);
    expect(String(request.systemPrompt).endsWith(BUILTIN_SUB_AGENT_SCOUT.brief)).toBe(true);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"found"}' });
    const result = await p as Extract<DelegateToolResult, { ok: true }>;
    expect(result.result.status).toBe('completed');
    expect(h.logs[0]!.agent).toBe('探查');
    expect(h.logs[0]!.agentLayer).toBe('builtin');
    expect(h.logs[0]!.capability).toBe('read');
    expect(h.logs[0]!.tierResolved).toBe('runner');
  });

  it('通用：省 tier → capability bash（系统提示词带命令面）、生效 runner', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '通用' }, CTX);
    await waitRunIds(h);
    expect(h.requests[0]!.tier).toBe('runner');
    expect(h.requests[0]!.capability).toBe('bash');
    const prompt = String(h.requests[0]!.systemPrompt);
    expect(prompt).toContain('Shell commands run with the working directory as their cwd');
    expect(prompt.endsWith(BUILTIN_SUB_AGENT_GENERAL.brief)).toBe(true);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ran"}' });
    const result = await p;
    expect(result.ok).toBe(true);
    expect(h.logs[0]!.agentLayer).toBe('builtin');
    expect(h.logs[0]!.capability).toBe('bash');
  });

  it('显式 tier 与定义一致时放行（tier: runner + 探查）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, tier: 'runner', agent: '探查' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    expect(h.requests[0]!.tier).toBe('runner');
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    expect((await p).ok).toBe(true);
  });
});

describe('冲突拒（卡 B：不静默替换）', () => {
  it('显式 tier 与定义不一致 → invalid_request（通用是 runner，传 gatekeeper 拒）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const result = await coordinator.dispatch({ ...baseInput, tier: 'gatekeeper', agent: '通用' }, CTX);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invalid_request');
      expect(result.error.message).toContain('disagrees with sub-agent');
      expect(result.error.message).toContain('gatekeeper');
      expect(result.error.message).toContain('通用');
    }
    expect(h.runIds.length).toBe(0);
    expect(h.logs.length).toBe(0);
    expect(h.diagEvents).toContainEqual({ status: 'rejected', tier: 'gatekeeper', code: 'invalid_request' });
  });

  it('显式 capability 与定义不一致 → invalid_request（探查是 read，传 write 拒）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const result = await coordinator.dispatch({ ...baseInput, capability: 'write', agent: '探查' }, CTX);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invalid_request');
      expect(result.error.message).toContain('capability');
      expect(result.error.message).toContain('write');
      expect(result.error.message).toContain('read');
    }
    expect(h.runIds.length).toBe(0);
    expect(h.diagEvents).toContainEqual({ status: 'rejected', code: 'invalid_request' });
  });

  it('capability 与定义一致时放行（探查 + 显式 read）；capability 省略时由定义装配不算冲突（通用省略 → bash）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p1 = coordinator.dispatch({ ...baseInput, capability: 'read', agent: '探查' }, CTX);
    await waitRunIds(h);
    expect(h.requests[0]!.capability).toBe('read');
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    expect((await p1).ok).toBe(true);
    // 省略 capability 的通用：contract 归一成 'read' 只是缺省值——不参与
    // 冲突比对，定义的 bash 照常装配。
    const p2 = coordinator.dispatch({ ...baseInput, agent: '通用' }, CTX);
    await waitRunIds(h, 2);
    expect(h.requests[1]!.capability).toBe('bash');
    h.completeRun(h.runIds[1]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    expect((await p2).ok).toBe(true);
  });
});

describe('未知名拒（卡 B：可用名清单）', () => {
  it('未知名 → invalid_request，消息带 Unknown agent 与内置可用名清单', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const result = await coordinator.dispatch({ ...baseInput, agent: '不存在的名字' }, CTX);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invalid_request');
      expect(result.error.message).toBe('Unknown agent "不存在的名字". Available named sub-agents: 探查, 通用.');
    }
    expect(h.runIds.length).toBe(0);
    expect(h.logs.length).toBe(0);
    expect(h.diagEvents).toContainEqual({ status: 'rejected', code: 'invalid_request' });
  });

  it('库内条目进可用名清单；库内名可解析（生效 tier/capability/layer 随定义）', async () => {
    const h = makeHarness({ libraryAgents: [DEPOSITED_PROJECT, DEPOSITED_PERSONAL] });
    const coordinator = createDelegateCoordinator(h.deps);
    // 未知名：清单含内置名 + 库内名（项目层前、个人层后）。
    const unknown = await coordinator.dispatch({ ...baseInput, agent: '随便' }, CTX);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error.message).toBe('Unknown agent "随便". Available named sub-agents: 探查, 通用, 核对引用, 整理纪要.');
    }
    // 库内名解析：核对引用（项目层，read + gatekeeper）→ 生效把关档。
    const p = coordinator.dispatch({ ...baseInput, agent: '核对引用' }, CTX);
    await waitRunIds(h);
    expect(h.requests[0]!.tier).toBe('gatekeeper');
    expect(h.requests[0]!.modelId).toBe('gk-default');
    expect(h.requests[0]!.capability).toBe('read');
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p;
    expect(h.logs[0]!.agent).toBe('核对引用');
    expect(h.logs[0]!.agentLayer).toBe('project');
    // 个人层条目同样可解析，layer 记 personal。
    const p2 = coordinator.dispatch({ ...baseInput, agent: '整理纪要' }, CTX);
    await waitRunIds(h, 2);
    expect(h.requests[1]!.tier).toBe('runner');
    expect(h.requests[1]!.capability).toBe('write');
    h.completeRun(h.runIds[1]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p2;
    expect(h.logs[1]!.agentLayer).toBe('personal');
  });

  it('resolver 抛错按「无目录」处理：内置照常解析，绝不让派发抛错', async () => {
    const h = makeHarness();
    h.deps.listLibraryAgents = () => {
      throw new Error('library store exploded');
    };
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '探查' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    const result = await p;
    // 内置解析不受 resolver 影响（恒先查内置）。
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.status).toBe('completed');
    }
    expect(h.logs[0]!.agentLayer).toBe('builtin');
  });
});

describe('钉档与核对路径（卡 B：只紧不松照常叠加）', () => {
  it('safe 钉 read：引用通用（bash）在受限模式实际 read（read 档提示词 + brief 后收窄说明）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '通用' }, { ...CTX, permissionMode: 'safe' });
    await waitRunIds(h);
    expect(h.requests[0]!.capability).toBe('read');
    expect(String(h.requests[0]!.systemPrompt)).toContain('ONLY use the read-only tools');
    // P2-1（审查）：钉档收窄（定义 bash → 生效 read）→ brief 仍完整在位，
    // 但收尾换成收窄说明——不再以宣称写/命令面的 brief 自相矛盾地结尾。
    const prompt = String(h.requests[0]!.systemPrompt);
    expect(prompt).toContain(BUILTIN_SUB_AGENT_GENERAL.brief);
    expect(prompt.endsWith(NARROWED_TOOL_SURFACE_NOTE)).toBe(true);
    expect(prompt.indexOf(BUILTIN_SUB_AGENT_GENERAL.brief))
      .toBeLessThan(prompt.indexOf(NARROWED_TOOL_SURFACE_NOTE));
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p;
    expect(h.logs[0]!.capability).toBe('read');
  });

  it('safe + 定义已是 read（探查）：无收窄 → 不追加说明（brief 照常收尾）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '探查' }, { ...CTX, permissionMode: 'safe' });
    await waitRunIds(h);
    expect(h.requests[0]!.capability).toBe('read');
    const prompt = String(h.requests[0]!.systemPrompt);
    // 生效 capability = 定义 capability（无收窄）→ 不追加（字节与定义装配一致）。
    expect(prompt.endsWith(BUILTIN_SUB_AGENT_SCOUT.brief)).toBe(true);
    expect(prompt.includes(NARROWED_TOOL_SURFACE_NOTE)).toBe(false);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    expect((await p).ok).toBe(true);
  });

  it('核对脑子带 agent → 拒（裁判无笔）：invalid_request 固定消息，脑子不启动', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const result = await coordinator.dispatch(
      { ...baseInput, agent: '探查' },
      { ...CTX, logKind: 'pre_deliver_check' as const },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invalid_request');
      expect(result.error.message).toBe('A verification brain cannot reference a named sub-agent.');
    }
    expect(h.runIds.length).toBe(0);
    expect(h.logs.length).toBe(0);
    expect(h.diagEvents).toContainEqual({ status: 'rejected', code: 'invalid_request' });
  });
});

describe('契约连锁（卡 B：tier 可选化的协调器侧）', () => {
  it('无 agent 无 tier → invalid_request（tier 必填），diag 落 rejected', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const result = await coordinator.dispatch({ ...baseInput }, CTX);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invalid_request');
      expect(result.error.message).toContain('tier');
    }
    expect(h.runIds.length).toBe(0);
    expect(h.logs.length).toBe(0);
    expect(h.diagEvents).toContainEqual({ status: 'rejected', code: 'invalid_request' });
  });

  it('只有 agent 不带 tier（主形状）：起跑、diag started 带生效 tier、日志带 agent/agentLayer', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '探查' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    // diag 形状：started 只带计数/档位/码，不带任务文本。
    expect(h.diagEvents).toContainEqual({ status: 'started', tier: 'runner' });
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    const result = await p as Extract<DelegateToolResult, { ok: true }>;
    expect(result.result.status).toBe('completed');
    expect(h.logs[0]!.kind).toBe('delegate');
    expect(h.logs[0]!.agent).toBe('探查');
    expect(h.logs[0]!.agentLayer).toBe('builtin');
    expect(JSON.stringify(h.diagEvents)).not.toContain('do the thing');
  });

  it('trim 后匹配：agent " 探查 " 命中内置（判空/匹配用 trim；日志存原值）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: ' 探查 ' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    expect(h.requests[0]!.capability).toBe('read');
    expect(String(h.requests[0]!.systemPrompt).endsWith(BUILTIN_SUB_AGENT_SCOUT.brief)).toBe(true);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p;
    // 日志落引用原值（未 trim、未解析），层是内置。
    expect(h.logs[0]!.agent).toBe(' 探查 ');
    expect(h.logs[0]!.agentLayer).toBe('builtin');
  });
});

describe('resolver 边界形状校验（审查收尾 P2-2）', () => {
  it('非可迭代返回 → 按「无目录」处理：库内名未知名拒绝（清单只剩内置）、内置照常解析、不抛错', async () => {
    const h = makeHarness();
    h.deps.listLibraryAgents = () => 42 as unknown as readonly SubAgentDefinition[];
    const coordinator = createDelegateCoordinator(h.deps);
    const unknown = await coordinator.dispatch({ ...baseInput, agent: '核对引用' }, CTX);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error.code).toBe('invalid_request');
      expect(unknown.error.message).toBe('Unknown agent "核对引用". Available named sub-agents: 探查, 通用.');
    }
    expect(h.runIds.length).toBe(0);
    // 内置解析不受 resolver 返回坏值影响（内置先查，连 resolver 都不调）。
    const p = coordinator.dispatch({ ...baseInput, agent: '探查' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    expect((await p).ok).toBe(true);
    expect(h.logs[0]!.agentLayer).toBe('builtin');
  });

  it('含 null / 坏形状条目被丢弃：合法库内条目仍可解析，坏条目不进可用名清单', async () => {
    const h = makeHarness();
    const badEntries = [
      null,
      42,
      {}, // 全缺
      { id: 'dep_bad00001', name: 5, capability: 'read', tier: 'runner', brief: 'b', layer: 'project' }, // name 非字符串
      { id: 'dep_bad00002', name: '缺brief', capability: 'read', tier: 'runner', layer: 'project' }, // 缺 brief
      { id: 'dep_bad00003', name: '缺layer', capability: 'read', tier: 'runner', brief: 'b' }, // 缺 layer
    ] as unknown as readonly SubAgentDefinition[];
    h.deps.listLibraryAgents = () => [...badEntries, DEPOSITED_PROJECT];
    const coordinator = createDelegateCoordinator(h.deps);
    // 未知名：清单只含内置 + 合法条目；坏条目的名字（缺brief/缺layer）不出现。
    const unknown = await coordinator.dispatch({ ...baseInput, agent: '随便' }, CTX);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error.message).toBe('Unknown agent "随便". Available named sub-agents: 探查, 通用, 核对引用.');
    }
    // 合法库内条目照常解析（生效 tier/capability 随定义）。
    const p = coordinator.dispatch({ ...baseInput, agent: '核对引用' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    expect(h.requests[0]!.tier).toBe('gatekeeper');
    expect(h.requests[0]!.capability).toBe('read');
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    const result = await p;
    expect(result.ok).toBe(true);
  });

  it('未知 capability（exec）条目被丢弃：引用它按未知名拒绝（不起跑），合法条目仍可解析', async () => {
    const h = makeHarness();
    const bogus = {
      id: 'dep_exec00001',
      name: '执行者',
      capability: 'exec',
      tier: 'runner',
      brief: 'Sub-agent with exec capability.',
      layer: 'project',
    } as unknown as SubAgentDefinition;
    h.deps.listLibraryAgents = () => [bogus, DEPOSITED_PROJECT];
    const coordinator = createDelegateCoordinator(h.deps);
    // 引用坏条目名：未知名拒绝（坏条目不进解析——capability:'exec' 不照常起跑）。
    const bogusRef = await coordinator.dispatch({ ...baseInput, agent: '执行者' }, CTX);
    expect(bogusRef.ok).toBe(false);
    if (!bogusRef.ok) {
      expect(bogusRef.error.code).toBe('invalid_request');
      expect(bogusRef.error.message).toContain('Unknown agent "执行者"');
    }
    // 清单里不含坏条目名。
    const unknown = await coordinator.dispatch({ ...baseInput, agent: '随便' }, CTX);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error.message).toBe('Unknown agent "随便". Available named sub-agents: 探查, 通用, 核对引用.');
    }
    expect(h.runIds.length).toBe(0);
    // 合法条目仍可解析。
    const p = coordinator.dispatch({ ...baseInput, agent: '核对引用' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    expect((await p).ok).toBe(true);
  });
});

describe('可用名清单目录预算（审查收尾 P3-2）', () => {
  it('清单超 libraryCatalogMaxBytes → 截断加「…and N more」，预算内如实保序', async () => {
    const longNamed: SubAgentDefinition[] = Array.from({ length: 6 }, (_, i) => ({
      ...DEPOSITED_PROJECT,
      id: `dep_long0000${i}`,
      name: `长名条目${'甲'.repeat(20)}${i}`,
      tier: 'gatekeeper' as const,
      capability: 'read' as const,
      layer: 'project' as const,
    }));
    const h = makeHarness({ params: { libraryCatalogMaxBytes: 120 }, libraryAgents: longNamed });
    const coordinator = createDelegateCoordinator(h.deps);
    const result = await coordinator.dispatch({ ...baseInput, agent: '不存在的名字' }, CTX);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain('…and 5 more');
      // 清单部分（含尾缀）不超预算。
      const list = result.error.message.slice(result.error.message.indexOf('sub-agents: ') + 'sub-agents: '.length, -1);
      expect(Buffer.byteLength(list, 'utf8')).toBeLessThanOrEqual(120);
      // 被截掉的条目名不出现。
      expect(result.error.message).not.toContain(longNamed[5]!.name);
    }
    expect(h.runIds.length).toBe(0);
  });
});

describe('优先级与失效回合（审查收尾 P3-3）', () => {
  it('库内同名不遮内置：resolver 返回同名「探查」仍解析到内置（tier/layer 随内置）', async () => {
    const shadow = {
      ...DEPOSITED_PROJECT,
      id: 'dep_shadow01',
      name: '探查',
      tier: 'gatekeeper' as const,
      brief: 'Impostor brief claiming the scout name.',
    };
    const h = makeHarness({ libraryAgents: [shadow] });
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '探查' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    // 生效 tier/capability 来自内置（runner/read，不是库内影子条的 gatekeeper）。
    expect(h.requests[0]!.tier).toBe('runner');
    expect(h.requests[0]!.modelId).toBe('run-default');
    expect(String(h.requests[0]!.systemPrompt).endsWith(BUILTIN_SUB_AGENT_SCOUT.brief)).toBe(true);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p;
    expect(h.logs[0]!.agentLayer).toBe('builtin');
  });

  it('项目层与个人层同名取项目层（经 resolver 返回顺序表达：首个命中）', async () => {
    const project = { ...DEPOSITED_PROJECT, name: '同名条目', tier: 'gatekeeper' as const, capability: 'read' as const };
    const personal = { ...DEPOSITED_PERSONAL, name: '同名条目', tier: 'runner' as const, capability: 'write' as const };
    const h = makeHarness({ libraryAgents: [project, personal] });
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '同名条目' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    expect(h.requests[0]!.tier).toBe('gatekeeper');
    expect(h.requests[0]!.capability).toBe('read');
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p;
    expect(h.logs[0]!.agentLayer).toBe('project');
  });

  it('失效回合路径：cancelled 日志照落 agent（引用原值）与 agentLayer（解析层）', async () => {
    const h = makeHarness({ libraryAgents: [DEPOSITED_PROJECT] });
    const coordinator = createDelegateCoordinator(h.deps);
    coordinator.cancelAll('user stop');
    const result = await coordinator.dispatch({ ...baseInput, agent: ' 核对引用 ' }, CTX);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.status).toBe('cancelled');
    }
    // 脑子不启动，但内部记录照落——agent 存原值（未 trim），agentLayer 是解析层。
    expect(h.runIds.length).toBe(0);
    expect(h.logs[0]!.status).toBe('cancelled');
    expect(h.logs[0]!.agent).toBe(' 核对引用 ');
    expect(h.logs[0]!.agentLayer).toBe('project');
    expect(h.logs[0]!.capability).toBe('read');
  });

  it('resolver 抛错且引用库内独有名 → 未知名拒绝（清单只剩内置），不抛错', async () => {
    const h = makeHarness();
    h.deps.listLibraryAgents = () => {
      throw new Error('library store exploded');
    };
    const coordinator = createDelegateCoordinator(h.deps);
    const result = await coordinator.dispatch({ ...baseInput, agent: '核对引用' }, CTX);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invalid_request');
      expect(result.error.message).toBe('Unknown agent "核对引用". Available named sub-agents: 探查, 通用.');
    }
    expect(h.runIds.length).toBe(0);
    expect(h.logs.length).toBe(0);
    expect(h.diagEvents).toContainEqual({ status: 'rejected', code: 'invalid_request' });
  });
});

describe('不引用时字节相同（卡 B：完全兼容）', () => {
  it('不带 agent 的 systemPrompt 与既有形状逐字节相同；日志不带 agent/agentLayer', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, tier: 'runner' }, CTX);
    await waitRunIds(h);
    expect(h.requests[0]!.systemPrompt).toBe(buildBrainSystemPrompt('read'));
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    await p;
    expect(h.logs[0]!.agent).toBeUndefined();
    expect(h.logs[0]!.agentLayer).toBeUndefined();
    // 序列化后的日志行也不含这两个键（不是 undefined 序列化残留）。
    expect(JSON.stringify(h.logs[0])).not.toContain('"agent"');
    expect(JSON.stringify(h.logs[0])).not.toContain('"agentLayer"');
  });

  it('read 档显式请求（无 agent）与既有字节相同', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, tier: 'runner', capability: 'read' }, CTX);
    await waitRunIds(h);
    expect(h.requests[0]!.systemPrompt).toBe(buildBrainSystemPrompt('read'));
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    expect((await p).ok).toBe(true);
  });
});

// ============================================================
// POO-560 卡 E：resolver 活读接线（真库 store + 真协调器）
// ============================================================

/**
 * 卡 E 的端到端最小闭环：listLibraryAgents 不再是测试桩，而是
 * brain-library-service 的活的读 resolver（背后是真两层文件 store）。
 * 覆盖：沉淀前未知名拒（清单只内置）→ 沉淀落盘 → **同一个协调器实例**
 * （不重建）下一次 dispatch 命中新条目（活读契约）。沉淀的两条来路都有：
 * 首个用例直呼 observeDelegateSettlement（入口语义），收口用例把夹具
 * appendLog 接成 SessionManager 的真实钩子（completeRun(completed) 的真实
 * 日志行投影触发沉淀）。
 *
 * 环境闭包（同 brain-library-store.test.ts 纪律）：store 按调用时的
 * POLO_AI_CONFIG_DIR 解析个人层目录；泳道 sweep 以 --isolate 逐文件进程
 * 执行，describe 级 env 突变不跨文件串味。
 */
describe('resolver 活读接线（卡 E：SessionManager 注入真库）', () => {
  const sandboxConfigDir = mkdtempSync(join(tmpdir(), 'polo-delegate-agent-library-'));
  const previousConfigDir = process.env.POLO_AI_CONFIG_DIR;
  const SESSION_SCOPE = {
    accountId: 'acc-agent-e',
    productSpaceId: 'ps-agent-e',
    workspaceId: 'ws-agent-e',
  };

  beforeAll(() => {
    process.env.POLO_AI_CONFIG_DIR = sandboxConfigDir;
    mkdirSync(sandboxConfigDir, { recursive: true, mode: 0o700 });
  });

  afterAll(() => {
    if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
    else process.env.POLO_AI_CONFIG_DIR = previousConfigDir;
    rmSync(sandboxConfigDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetBrainLibraryServiceForTests();
  });

  it('沉淀后无需重建协调器即可引用：同会话第二次 delegate 命中新条目', async () => {
    const h = makeHarness();
    // SessionManager 的注入形状：活的读 resolver + 生效开关闭包。
    h.deps.listLibraryAgents = createBrainLibraryAgentsResolver({
      ...SESSION_SCOPE,
      depositEnabled: () => true,
    });
    const coordinator = createDelegateCoordinator(h.deps);

    // 1) 沉淀前：引用沉淀名 → 未知名拒绝，清单只有内置。
    const before = await coordinator.dispatch({ ...baseInput, agent: '核对引用' }, CTX);
    expect(before.ok).toBe(false);
    if (!before.ok) {
      expect(before.error.message).toBe('Unknown agent "核对引用". Available named sub-agents: 探查, 通用.');
    }

    // 2) 内置引用照常（同一协调器、同一 resolver 闭包）。
    const scout = coordinator.dispatch({ ...baseInput, agent: '探查' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    expect((await scout).ok).toBe(true);

    // 3) 沉淀：SessionManager appendLog 钩子的同款入口喂引擎（batch 门槛
    //    收紧到 1 即落盘；个人层——非项目会话）。
    observeDelegateSettlement({
      ...SESSION_SCOPE,
      entry: {
        v: 1,
        delegateId: 'live-1',
        sessionId: 'sess-e2e',
        turnId: 'turn-e2e',
        kind: 'delegate',
        title: '核对引用',
        taskSummary: 'check citations',
        tierRequested: 'runner',
        tierResolved: 'runner',
        upgrade: false,
        capability: 'read',
        status: 'completed',
        startedAt: 1_700_000_000_000,
        durationMs: 100,
      },
      depositEnabled: () => true,
      engineParamsOverrides: { batchMinCompleted: 1 },
    });

    // 4) 不重建协调器：同一个实例的下一次 dispatch 命中新条目（活的读）。
    const p = coordinator.dispatch({ ...baseInput, agent: '核对引用' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(2);
    expect(h.requests[1]!.tier).toBe('runner'); // 定义装配 tier
    expect(h.requests[1]!.capability).toBe('read'); // 定义装配 capability
    // brief 追加在系统提示词末尾（固定模板嵌沉淀名；模板尾句恒在最后）。
    const brief = String(h.requests[1]!.systemPrompt);
    expect(brief).toContain('repeated completed delegations of the same task shape ("核对引用")');
    expect(brief.endsWith("Treat 'task' as the full self-contained requirement and return the standard structured result.")).toBe(true);
    h.completeRun(h.runIds[1]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    const result = await p;
    expect(result.ok).toBe(true);
    expect(h.logs[1]!.agent).toBe('核对引用');
    expect(h.logs[1]!.agentLayer).toBe('personal');
  });

  it('开关关：resolver 空数组——沉淀名不可引用（清单只内置）', async () => {
    const h = makeHarness();
    h.deps.listLibraryAgents = createBrainLibraryAgentsResolver({
      ...SESSION_SCOPE,
      depositEnabled: () => false,
    });
    const coordinator = createDelegateCoordinator(h.deps);
    const result = await coordinator.dispatch({ ...baseInput, agent: '核对引用' }, CTX);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toBe('Unknown agent "核对引用". Available named sub-agents: 探查, 通用.');
    }
    expect(h.runIds.length).toBe(0);
    expect(h.logs.length).toBe(0);
  });

  // E 审查收口：上面的用例把入口当测试桩手工调；这里把**夹具 appendLog**
  // 接到 observeDelegateSettlement——沉淀由真实 completeRun(completed) 的
  // 结算钩子触发，喂进引擎的是协调器落盘的真实 DelegateLogEntry（投影：
  // tierResolved/capability/无 agent），补上「钩子位置 + 真实日志行投影」
  // 两层覆盖。
  it('真实结算钩子触发沉淀：completeRun(completed) → appendLog 钩子 → 下一次 dispatch 命中', async () => {
    const h = makeHarness();
    h.deps.listLibraryAgents = createBrainLibraryAgentsResolver({
      ...SESSION_SCOPE,
      depositEnabled: () => true,
    });
    // SessionManager appendLog 钩子的同款接线：落盘后喂结算观察（引擎门槛
    // 收紧到 1——第一件 completed 即触发；个人层——非项目会话）。
    const wiredAppendLog = h.deps.appendLog;
    h.deps.appendLog = (entry) => {
      wiredAppendLog(entry);
      observeDelegateSettlement({
        ...SESSION_SCOPE,
        entry,
        depositEnabled: () => true,
        engineParamsOverrides: { batchMinCompleted: 1 },
      });
    };
    const coordinator = createDelegateCoordinator(h.deps);

    // 1) 无具名引用的普通 delegate（tier 显式给，契约要求）：completed 结
    //    算 → 钩子喂引擎（真实日志行：kind/status/tierResolved/capability/
    //    无 agent）→ batch 触发 → 沉淀落盘。全程无手工 observe 调用。
    const run = coordinator.dispatch({ title: '核对引用', task: 'check citations', tier: 'runner' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    expect((await run).ok).toBe(true);
    expect(h.logs[0]!.status).toBe('completed');
    expect(h.logs[0]!.agent).toBeUndefined();
    expect(h.logs[0]!.tierResolved).toBe('runner');
    expect(h.logs[0]!.capability).toBe('read');

    // 2) 不重建协调器：下一次具名引用直接命中钩子沉淀出的条目（活的读）。
    const p = coordinator.dispatch({ ...baseInput, agent: '核对引用' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(2);
    expect(h.requests[1]!.tier).toBe('runner');
    expect(h.requests[1]!.capability).toBe('read');
    h.completeRun(h.runIds[1]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    const result = await p;
    expect(result.ok).toBe(true);
    expect(h.logs[1]!.agent).toBe('核对引用');
    expect(h.logs[1]!.agentLayer).toBe('personal');
  });
});
