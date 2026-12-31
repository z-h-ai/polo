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
import { BUILTIN_SUB_AGENT_SCOUT, BUILTIN_SUB_AGENT_GENERAL, BUILTIN_SUB_AGENTS } from '@polo-ai/shared/agent/delegate/library/builtin-agents';
import { capabilityBuiltinTools } from '@polo-ai/shared/agent/delegate/toolset';
import { resolveSubAgentToolKinds, stripDelegateWriteShellTools } from '@polo-ai/shared/agent/delegate/library/normalize';
import type { SubAgentDefinition } from '@polo-ai/shared/agent/delegate/library/types';
import { createBrainLibraryAgentsResolver, resetBrainLibraryServiceForTests } from '../brain-library-service.ts';
import {
  deleteUserSubAgent,
  getUserSubAgentsStorePath,
  listUserSubAgents,
  resetUserSubAgentStoreForTests,
  saveUserSubAgent,
  setUserSubAgentEnabled,
  type SaveUserSubAgentInput,
} from '@polo-ai/shared/agent/delegate/library/user-store';
import { getOfficialSubAgentsCachePath, resetOfficialSubAgentsCacheForTests, writeOfficialSubAgentsCache } from '@polo-ai/shared/admin/official-sub-agents-cache';
type OfficialSubAgentEntry = import('@polo-ai/shared/admin/official-sub-agents').OfficialSubAgentEntry;

/**
 * POO-610（C3）起的**生产注入形状**：resolver 权威清单 = 生效官方在前（未
 * 配置时即内置兜底两条）＋未被遮蔽的启用自建在后。测试注入沉淀/自建条目
 * 时用它包一层——过渡护栏已删（C2 复查移交：C3 落地即删），协调器对注入
 * 清单直接权威，注入形状必须自己带内置条目，「探查」「通用」才可引用。
 */
function withOfficialFirst(entries: readonly SubAgentDefinition[]): SubAgentDefinition[] {
  return [...BUILTIN_SUB_AGENTS, ...entries];
}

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
  const debugNotes: string[] = [];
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
    // POO-609（审查 R4）：出词表 source 条目的丢弃记录（断言用）。
    debug: (message) => {
      debugNotes.push(message);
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
    debugNotes,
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
  // POO-608：新形状必填 tools/source（旧行读入即 deposit、工具面由 capability 展开）。
  tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls'] },
  brief: 'Sub-agent distilled from repeated completed delegations ("核对引用").',
  source: 'deposit',
  layer: 'project',
  createdAt: 1_000,
  key: '核对引用|read|gatekeeper',
};
const DEPOSITED_PERSONAL: SubAgentDefinition = {
  id: 'dep_pers00001',
  name: '整理纪要',
  capability: 'write',
  tier: 'runner',
  tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'edit', 'write'] },
  brief: 'Sub-agent distilled from repeated completed delegations ("整理纪要").',
  source: 'deposit',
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
    expect(request.systemPrompt).toBe(`${buildBrainSystemPrompt(capabilityBuiltinTools('read'))}\n${BUILTIN_SUB_AGENT_SCOUT.brief}`);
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
    const h = makeHarness({ libraryAgents: withOfficialFirst([DEPOSITED_PROJECT, DEPOSITED_PERSONAL]) });
    const coordinator = createDelegateCoordinator(h.deps);
    // 未知名：注入桩按 POO-610（C3）生产形状包「官方在前」（内置兜底两条）
    // ——过渡护栏已删，注入清单直接权威，可用名清单 = 官方两条 + 注入条目。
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
    const p = coordinator.dispatch({ ...baseInput, agent: '通用' }, { ...CTX, permissionMode: 'ask' });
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
    const p = coordinator.dispatch({ ...baseInput, agent: '探查' }, { ...CTX, permissionMode: 'ask' });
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
    // 内置解析不受 resolver 返回坏值影响（非数组＝整体回落兜底两条，R2）。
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
    h.deps.listLibraryAgents = () => withOfficialFirst([...badEntries, DEPOSITED_PROJECT]);
    const coordinator = createDelegateCoordinator(h.deps);
    // 未知名：坏条目丢弃后清单 = 官方两条（注入桩的生产形状包「官方在前」
    // ——POO-610 起护栏已删）+ 合法条目；坏条目的名字（缺brief/缺layer）不出现。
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
    h.deps.listLibraryAgents = () => withOfficialFirst([bogus, DEPOSITED_PROJECT]);
    const coordinator = createDelegateCoordinator(h.deps);
    // 引用坏条目名：未知名拒绝（坏条目不进解析——capability:'exec' 不照常起跑）。
    const bogusRef = await coordinator.dispatch({ ...baseInput, agent: '执行者' }, CTX);
    expect(bogusRef.ok).toBe(false);
    if (!bogusRef.ok) {
      expect(bogusRef.error.code).toBe('invalid_request');
      expect(bogusRef.error.message).toContain('Unknown agent "执行者"');
    }
    // 清单里不含坏条目名（官方两条来自注入桩的生产形状包「官方在前」——
    // POO-610 起护栏已删）。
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

  it('POO-609 审查 R4：source 出词表的条目丢弃且记一眼；合法条目不受影响', async () => {
    const weirdSource = {
      ...DEPOSITED_PROJECT,
      id: 'dep_weird00001',
      name: '怪来源',
      source: 'weird',
    } as unknown as SubAgentDefinition;
    const h = makeHarness();
    h.deps.listLibraryAgents = () => withOfficialFirst([weirdSource, DEPOSITED_PROJECT]);
    const coordinator = createDelegateCoordinator(h.deps);
    // 引用坏条目名：未知名拒绝（形状校验 fail-closed——出词表 source 不进解析）。
    const bogusRef = await coordinator.dispatch({ ...baseInput, agent: '怪来源' }, CTX);
    expect(bogusRef.ok).toBe(false);
    if (!bogusRef.ok) expect(bogusRef.error.message).toContain('Unknown agent "怪来源"');
    // 丢弃前记了一眼（宿主 debug 通道）；其余坏形状维持静默口径。
    expect(h.debugNotes).toHaveLength(1);
    expect(h.debugNotes[0]).toContain('unknown source "weird"');
    expect(h.debugNotes[0]).toContain('怪来源');
    // 合法条目照常可解析。
    const p = coordinator.dispatch({ ...baseInput, agent: '核对引用' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    expect((await p).ok).toBe(true);
    // resolver 每次 dispatch 现读：第二次派发同一坏条目再记一眼（两次都是
    // 同一条），合法条目始终不记。
    expect(h.debugNotes).toHaveLength(2);
    for (const note of h.debugNotes) {
      expect(note).toContain('unknown source "weird"');
      expect(note).toContain('怪来源');
    }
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
  it('同名遮蔽归 resolver（POO-609 C2 断言过时改写）：协调器按清单取首个命中，不再内置恒胜', async () => {
    // 断言依据（POO-610 起仍真）：r1 C2「解析以注入 resolver 返回的清单为准
    // （官方在前、自建在后，同名取首个命中）」——内置是否在清单里、排在哪
    // 位由注入清单决定（本用例只注入两个同名条目、纯测协调器的首中语义，
    // 不依赖内置）；「官方遮自建」的保证由生产 resolver（生效官方在前拼装）
    // 承担。协调器只保证：清单内的首个命中胜出。
    const first = { ...DEPOSITED_PROJECT, name: '同名条目', tier: 'gatekeeper' as const, capability: 'read' as const };
    const second = { ...DEPOSITED_PERSONAL, name: '同名条目', tier: 'runner' as const, capability: 'write' as const };
    const h = makeHarness({ libraryAgents: [first, second] });
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '同名条目' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    // 首个命中（gatekeeper/read）胜出，第二个同名不被采用。
    expect(h.requests[0]!.tier).toBe('gatekeeper');
    expect(h.requests[0]!.modelId).toBe('gk-default');
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p;
    expect(h.logs[0]!.agentLayer).toBe('project');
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
    expect(h.requests[0]!.systemPrompt).toBe(buildBrainSystemPrompt(capabilityBuiltinTools('read')));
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
    expect(h.requests[0]!.systemPrompt).toBe(buildBrainSystemPrompt(capabilityBuiltinTools('read')));
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    expect((await p).ok).toBe(true);
  });
});

// ============================================================
// POO-560 卡 E：resolver 活读接线（真库 store + 真协调器）
// ============================================================

/**
 * POO-610（C3）的端到端最小闭环：listLibraryAgents 不再是测试桩，而是
 * brain-library-service 的**无参**活的读 resolver——生效官方在前（未配置
 * 时即内置兜底两条）＋未被遮蔽的启用自建在后（user-store 设备级文件）。
 * 覆盖（SA-C3-08/10）：
 * - 自建新增/停用/删除：会话进行中改 user-store，**同一个协调器实例**（不
 *   重建）下一次 dispatch 即按新状态解析（活读契约）；
 * - 同名遮蔽：官方清单下发同名条目时自建让位官方；改名后自建恢复；
 * - 无自建时清单只内置：探查/通用照常可引用——POO-609（审查 R2）的过渡
 *   护栏已随 C3 删除（C2 复查移交的删除条件成立），resolver 直接权威；
 * - 结算不再喂引擎：completed 结算后自建存储保持空（SA-C3-05 的协调器
 *   半边；SessionManager 不再接喂入由 sub-agents-service.test.ts 的静态
 *   守卫钉住）。
 * 断言过时改写依据（r2 ③ C3，§5.2）：本 describe 里旧 POO-609 的开关门控
 * 用例（「开关关：resolver 空数组」「沉淀落盘喂引擎活读」）随 C3 resolver
 * 无参化改写为停用/删除语义与「结算不喂引擎」断言——开关已退出 resolver
 * 签名，注入清单直接权威。
 * - 验收 10 的钉法（可变 resolver 闭包）：协调器层用可变闭包证明每次
 *   dispatch 现读清单、实例恒活。
 *
 * 环境闭包（同 brain-library-store.test.ts 纪律）：user-store 按调用时的
 * POLO_AI_CONFIG_DIR 解析文件；泳道 sweep 以 --isolate 逐文件进程执行，
 * describe 级 env 突变不跨文件串味。
 */
describe('resolver 活读接线（C3：官方在前＋自建在后，无参真库）', () => {
  const sandboxConfigDir = mkdtempSync(join(tmpdir(), 'polo-delegate-agent-library-'));
  const previousConfigDir = process.env.POLO_AI_CONFIG_DIR;

  beforeAll(() => {
    process.env.POLO_AI_CONFIG_DIR = sandboxConfigDir;
    mkdirSync(sandboxConfigDir, { recursive: true, mode: 0o700 });
  });

  afterAll(() => {
    if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
    else process.env.POLO_AI_CONFIG_DIR = previousConfigDir;
    resetUserSubAgentStoreForTests();
    resetOfficialSubAgentsCacheForTests();
    rmSync(sandboxConfigDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetBrainLibraryServiceForTests();
    resetUserSubAgentStoreForTests();
    resetOfficialSubAgentsCacheForTests();
    try {
      rmSync(getUserSubAgentsStorePath(), { force: true });
    } catch {}
    try {
      rmSync(getOfficialSubAgentsCachePath(), { force: true });
    } catch {}
  });

  /** 一份合法自建草稿（user-store 的写入侧校验要求全字段）。 */
  function userDraft(overrides: Partial<SaveUserSubAgentInput> = {}): SaveUserSubAgentInput {
    return {
      name: '合同核对员',
      description: '逐条核对合同条款的引用与数字',
      tier: 'gatekeeper',
      tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls'] },
      brief: 'Check every citation and figure in the contract.',
      enabled: true,
      expectedRevision: 0,
      ...overrides,
    };
  }

  /** 一条合法官方下发条目（写缓存走 write 侧同一把尺）。 */
  function deliveredEntry(name: string): OfficialSubAgentEntry {
    return {
      id: `ag-${Math.random().toString(16).slice(2, 12).padEnd(10, '0')}`,
      name,
      description: '官方下发的同名条目',
      tier: 'runner',
      tools: { mode: 'custom', names: ['read'] },
      brief: 'Delivered official entry.',
    };
  }

  it('自建新增后无需重建协调器即可引用：同会话第二次 delegate 命中新条目', async () => {
    const h = makeHarness();
    // SessionManager 的注入形状（C3 起）：无参活的读 resolver。
    h.deps.listLibraryAgents = createBrainLibraryAgentsResolver();
    const coordinator = createDelegateCoordinator(h.deps);

    // 1) 保存前：引用自建名 → 未知名拒绝，清单只有内置两条。
    const before = await coordinator.dispatch({ ...baseInput, agent: '合同核对员' }, CTX);
    expect(before.ok).toBe(false);
    if (!before.ok) {
      expect(before.error.message).toBe('Unknown agent "合同核对员". Available named sub-agents: 探查, 通用.');
    }

    // 2) 内置引用照常（同一协调器、同一 resolver 闭包；护栏已删——resolver
    //    直接权威，官方清单未配置时清单即内置两条）。
    const scout = coordinator.dispatch({ ...baseInput, agent: '探查' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    expect((await scout).ok).toBe(true);

    // 3) 会话进行中保存一条自建（设备级文件）。
    const saved = saveUserSubAgent(userDraft());
    expect(saved.ok).toBe(true);

    // 4) 不重建协调器：同一个实例的下一次 dispatch 命中新条目（活的读）。
    const p = coordinator.dispatch({ ...baseInput, agent: '合同核对员' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(2);
    expect(h.requests[1]!.tier).toBe('gatekeeper'); // 定义装配 tier
    expect(h.requests[1]!.capability).toBe('read'); // 定义装配 capability（tools 派生）
    h.completeRun(h.runIds[1]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    const result = await p;
    expect(result.ok).toBe(true);
    expect(h.logs[1]!.agent).toBe('合同核对员');
    expect(h.logs[1]!.agentLayer).toBe('user');
  });

  it('停用即不可引用，启用恢复；删除后同样按未知名拒绝（下一次 dispatch 按新状态）', async () => {
    // 断言过时改写依据（r2 ③ C3，§5.2）：旧用例「开关关：resolver 空数组
    // ——沉淀名不可引用」随 C3 改写——开关退出 resolver 签名（无参），沉
    // 淀名不可引用的来源换成停用/删除（isSubAgentVisible 同尺）。
    const h = makeHarness();
    h.deps.listLibraryAgents = createBrainLibraryAgentsResolver();
    const coordinator = createDelegateCoordinator(h.deps);
    const saved = saveUserSubAgent(userDraft({ name: '停用条目' }));
    if (!saved.ok) throw new Error('fixture failed');

    // 停用：下一次 dispatch 按未知名拒绝（清单只内置）。
    setUserSubAgentEnabled({ id: saved.agent.id, enabled: false, expectedRevision: 1 });
    const refused = await coordinator.dispatch({ ...baseInput, agent: '停用条目' }, CTX);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.message).toBe('Unknown agent "停用条目". Available named sub-agents: 探查, 通用.');
    }
    expect(h.runIds.length).toBe(0);

    // 重新启用：同一个实例的下一次 dispatch 命中。
    setUserSubAgentEnabled({ id: saved.agent.id, enabled: true, expectedRevision: 2 });
    const p = coordinator.dispatch({ ...baseInput, agent: '停用条目' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    expect((await p).ok).toBe(true);

    // 删除：下一次 dispatch 再按未知名拒绝。
    deleteUserSubAgent({ id: saved.agent.id, expectedRevision: 3 });
    const gone = await coordinator.dispatch({ ...baseInput, agent: '停用条目' }, CTX);
    expect(gone.ok).toBe(false);
    if (!gone.ok) {
      expect(gone.error.message).toBe('Unknown agent "停用条目". Available named sub-agents: 探查, 通用.');
    }
  });

  it('同名遮蔽：官方下发同名条目时自建让位官方（agentLayer 记 builtin）；改名后自建恢复', async () => {
    const h = makeHarness();
    h.deps.listLibraryAgents = createBrainLibraryAgentsResolver();
    const coordinator = createDelegateCoordinator(h.deps);
    const saved = saveUserSubAgent(userDraft({ name: '撞名条目', tier: 'gatekeeper' }));
    if (!saved.ok) throw new Error('fixture failed');

    // 官方清单下发同名条目（下发生效后清单 = 官方条目，自建同名被遮蔽剔除）。
    writeOfficialSubAgentsCache([deliveredEntry('撞名条目')]);
    const p = coordinator.dispatch({ ...baseInput, agent: '撞名条目' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    // 生效的是官方定义（tier runner、四读），不是自建（gatekeeper）。
    expect(h.requests[0]!.tier).toBe('runner');
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p;
    expect(h.logs[0]!.agentLayer).toBe('builtin');

    // 自建改名 → 不再同名：官方清单生效时按新名可引用（定义随自建）。
    const renamed = saveUserSubAgent(userDraft({
      id: saved.agent.id,
      name: '撞名条目（改）',
      tier: 'gatekeeper',
      expectedRevision: 1,
    }));
    expect(renamed.ok).toBe(true);
    const p2 = coordinator.dispatch({ ...baseInput, agent: '撞名条目（改）' }, CTX);
    await waitRunIds(h, 2);
    expect(h.runIds.length).toBe(2);
    expect(h.requests[1]!.tier).toBe('gatekeeper');
    h.completeRun(h.runIds[1]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p2;
    expect(h.logs[1]!.agentLayer).toBe('user');
  });

  it('结算不再喂引擎：completed 结算后自建存储保持空（SA-C3-05 协调器半边）', async () => {
    // 断言过时改写依据（r2 ③ C3，§5.2）：旧用例「appendLog 接
    // observeDelegateSettlement 喂引擎、completed 沉淀落盘后活读」随 C3 改
    // 写——一期整个关掉自动攒，结算只落日志与反馈环，引擎无喂入。
    const h = makeHarness();
    h.deps.listLibraryAgents = createBrainLibraryAgentsResolver();
    const coordinator = createDelegateCoordinator(h.deps);
    // 无具名引用的普通 delegate：completed 结算 → 夹具 appendLog 只落日志。
    // （旧卡在这里把 appendLog 接 observeDelegateSettlement 喂引擎；一期
    // 关掉自动攒后 SessionManager 已不接喂入，引擎无状态、两层库不落盘。）
    const run = coordinator.dispatch({ title: '核对引用', task: 'check citations', tier: 'runner' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    expect((await run).ok).toBe(true);
    expect(h.logs[0]!.status).toBe('completed');
    // 结算后引擎无喂入的可观测面：自建存储空（结算路径不再产生任何条目）。
    expect(listUserSubAgents()).toEqual({ agents: [], revision: 0, storeState: 'ok' });
    expect(h.logs[0]!.agent).toBeUndefined();
    expect(h.logs[0]!.agentLayer).toBeUndefined();
  });

  it('验收 10 钉法（可变 resolver 闭包）：同一协调器实例每次 dispatch 现读清单', async () => {
    const h = makeHarness();
    let current: readonly SubAgentDefinition[] = withOfficialFirst([]);
    h.deps.listLibraryAgents = () => current;
    const coordinator = createDelegateCoordinator(h.deps);

    // 起点：官方两条在清单——探查可引用。
    const scout = coordinator.dispatch({ ...baseInput, agent: '探查' }, CTX);
    await waitRunIds(h);
    expect(h.runIds.length).toBe(1);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    expect((await scout).ok).toBe(true);

    // 闭包换清单（挂入自建条目）：同一实例的下一次 dispatch 命中（活读）。
    current = withOfficialFirst([{ ...DEPOSITED_PROJECT, source: 'user', layer: 'user', name: '闭包条目', key: undefined } as SubAgentDefinition]);
    const p = coordinator.dispatch({ ...baseInput, agent: '闭包条目' }, CTX);
    await waitRunIds(h, 2);
    expect(h.runIds.length).toBe(2);
    h.completeRun(h.runIds[1]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    expect((await p).ok).toBe(true);

    // 闭包再换（清单收回该条目）：下一次 dispatch 按未知名拒绝——清单变化
    // 全程协调器实例没有被删除或重建（map 项不动，见静态守卫）。
    current = withOfficialFirst([]);
    const gone = await coordinator.dispatch({ ...baseInput, agent: '闭包条目' }, CTX);
    expect(gone.ok).toBe(false);
    if (!gone.ok) {
      expect(gone.error.message).toBe('Unknown agent "闭包条目". Available named sub-agents: 探查, 通用.');
    }
    expect(h.runIds.length).toBe(2);
  });
});

// ============================================================
// POO-609（C2）— 生效清单装配（SA-C2-01/02/04/05/06/07/08 协调器层）
// ============================================================

/** 具名「只读加命令」条目（四读＋bash，SA-C2-04 的官方条目形状）。 */
const READ_PLUS_SHELL: SubAgentDefinition = {
  id: 'ag-readshell01',
  name: '只读加命令',
  description: '探查带运行命令',
  capability: 'bash',
  tier: 'runner',
  tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'bash'] },
  brief: 'Inspect-only plus commands: never change files; if a change is needed report exactly what should change.',
  source: 'delivered',
  enabled: true,
  layer: 'builtin',
  createdAt: 0,
};

/** 退化清单条目（SA-C2-02）。 */
const BASH_ONLY: SubAgentDefinition = {
  ...READ_PLUS_SHELL,
  id: 'ag-bashonly01',
  name: '只命令',
  tools: { mode: 'custom', names: ['bash'] },
  brief: 'Commands only.',
};

describe('POO-609 C2 — 生效清单装配（协调器）', () => {
  it('SA-C2-04：具名「只读加命令」→ request.tools 恰 read,grep,find,ls,bash；capability 派生 bash；枚举句带固定尾句', async () => {
    const h = makeHarness({ libraryAgents: [READ_PLUS_SHELL] });
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '只读加命令' }, CTX);
    await waitRunIds(h);
    expect(h.requests[0]!.tier).toBe('runner');
    expect(h.requests[0]!.capability).toBe('bash');
    // 清单恰为定义清单（规范序）。
    expect(h.requests[0]!.tools).toEqual(['read', 'grep', 'find', 'ls', 'bash']);
    const prompt = String(h.requests[0]!.systemPrompt);
    // 枚举句 + 固定尾句（不含 edit/write 授予表述）。
    expect(prompt).toContain('Use ONLY the tools you were given (read files, search, list directories, shell commands, read connected data sources). Not available here: edit, write.');
    expect(prompt).toContain('NO file-editing tools');
    expect(prompt.endsWith(READ_PLUS_SHELL.brief)).toBe(true);
    expect(prompt.includes(NARROWED_TOOL_SURFACE_NOTE)).toBe(false); // 未收窄不追加
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p;
    // SA-C2-07：日志带来源/id/清单。
    expect(h.logs[0]!.agentSource).toBe('delivered');
    expect(h.logs[0]!.agentId).toBe('ag-readshell01');
    expect(h.logs[0]!.tools).toEqual(['read', 'grep', 'find', 'ls', 'bash']);
    expect(h.logs[0]!.capability).toBe('bash');
  });

  it('SA-C2-02：具名 [bash] 普通 → request.tools 恰 [bash]；受限模式 → 剥空（无内建工具）+ NARROWED 尾注', async () => {
    const h = makeHarness({ libraryAgents: [BASH_ONLY] });
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '只命令' }, CTX);
    await waitRunIds(h);
    expect(h.requests[0]!.tools).toEqual(['bash']);
    expect(String(h.requests[0]!.systemPrompt)).toContain('Use ONLY the shell and the data-source tools you were given');
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p;
    // 受限模式：剥空（结果可以为空——只紧不松）。
    const h2 = makeHarness({ libraryAgents: [BASH_ONLY] });
    const coordinator2 = createDelegateCoordinator(h2.deps);
    const p2 = coordinator2.dispatch({ ...baseInput, agent: '只命令' }, { ...CTX, permissionMode: 'ask' });
    await waitRunIds(h2);
    expect(h2.requests[0]!.tools).toEqual([]);
    expect(h2.requests[0]!.capability).toBe('read'); // 剥空清单派生 read（保守标签）
    const prompt2 = String(h2.requests[0]!.systemPrompt);
    expect(prompt2).toContain('You have NO file tools in this environment');
    expect(prompt2.endsWith(NARROWED_TOOL_SURFACE_NOTE)).toBe(true);
    h2.completeRun(h2.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p2;
    expect(h2.logs[0]!.tools).toEqual([]);
    expect(h2.logs[0]!.agentSource).toBe('delivered');
  });

  it('SA-C2-05：逐次复判按本 run 生效清单——清单内放行、清单外拒且理由带工具名', async () => {
    const h = makeHarness({ libraryAgents: [READ_PLUS_SHELL] });
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '只读加命令' }, CTX);
    await waitRunIds(h);
    const ctx = { ...CTX, sessionId: 'sess' };
    // 清单内：bash 放行。
    const bash = await coordinator.handleToolRequest({ delegateId: h.runIds[0]!, requestId: 'r1', toolName: 'bash', args: { command: 'echo hi' } }, ctx);
    expect(bash.isError).toBe(false);
    // 清单外：edit 拒，理由带工具名。
    const edit = await coordinator.handleToolRequest({ delegateId: h.runIds[0]!, requestId: 'r2', toolName: 'edit', args: {} }, ctx);
    expect(edit.isError).toBe(true);
    expect(edit.content).toContain('tool edit is not in the allowed delegate tool set for this run');
    // delegate_proxy_* 之外的名字（写工具代理形）同样拒。
    const proxyWrite = await coordinator.handleToolRequest({ delegateId: h.runIds[0]!, requestId: 'r3', toolName: 'delegate_proxy_bash', args: {} }, ctx);
    expect(proxyWrite.isError).toBe(true);
    expect(proxyWrite.content).toContain('bash');
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p;
  });

  it('SA-C2-03：匿名派发的 request.tools 与 capabilityBuiltinTools(capability) 相等（三档）', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    for (const capability of ['read', 'write', 'bash'] as const) {
      const p = coordinator.dispatch({ ...baseInput, tier: 'runner', capability }, CTX);
      await waitRunIds(h, h.runIds.length + 1);
      expect(h.requests[h.requests.length - 1]!.tools).toEqual(capabilityBuiltinTools(capability));
      h.completeRun(h.runIds[h.runIds.length - 1]!, { status: 'completed', text: '{"conclusion":"ok"}' });
      await p;
    }
  });

  it('SA-C2-06：核对脑子（出场②）恒四读——不受清单影响', async () => {
    const h = makeHarness();
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, tier: 'runner', capability: 'bash' }, { ...CTX, logKind: 'pre_deliver_check' as const });
    await waitRunIds(h);
    expect(h.requests[0]!.tools).toEqual(['read', 'grep', 'find', 'ls']);
    expect(h.requests[0]!.capability).toBe('read');
    // systemPrompt 与金样逐字节相等（四读只读句）。
    expect(h.requests[0]!.systemPrompt).toBe(buildBrainSystemPrompt(capabilityBuiltinTools('read')));
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p;
    expect(h.logs[0]!.tools).toEqual(['read', 'grep', 'find', 'ls']);
  });

  it('形状校验：tools 缺失/custom 空清单/未知名条目被丢弃 → 未知名拒绝（fail-closed）', async () => {
    const bad = [
      { ...READ_PLUS_SHELL, id: 'ag-notools001', name: '缺清单', tools: undefined },
      { ...READ_PLUS_SHELL, id: 'ag-emptytoo01', name: '空清单', tools: { mode: 'custom', names: [] } },
      { ...READ_PLUS_SHELL, id: 'ag-unknown001', name: '未知名单', tools: { mode: 'custom', names: ['read', 'exec'] } },
    ] as unknown as readonly SubAgentDefinition[];
    const h = makeHarness({ libraryAgents: bad });
    const coordinator = createDelegateCoordinator(h.deps);
    const result = await coordinator.dispatch({ ...baseInput, agent: '缺清单' }, CTX);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('Unknown agent "缺清单"');
    const result2 = await coordinator.dispatch({ ...baseInput, agent: '未知名单' }, CTX);
    expect(result2.ok).toBe(false);
    if (!result2.ok) expect(result2.error.message).toContain('Unknown agent "未知名单"');
    // 合法条目仍可解析。
    const h2 = makeHarness({ libraryAgents: bad });
    h2.deps.listLibraryAgents = () => [...bad, READ_PLUS_SHELL];
    const coordinator2 = createDelegateCoordinator(h2.deps);
    const p = coordinator2.dispatch({ ...baseInput, agent: '只读加命令' }, CTX);
    await waitRunIds(h2);
    expect(h2.requests[0]!.tools).toEqual(['read', 'grep', 'find', 'ls', 'bash']);
    h2.completeRun(h2.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p;
  });

  it('SA-C2-08：worker 的 toolCalls 经 settleRun 落日志；recordLateResult 修正行同样带上', async () => {
    const h = makeHarness({ libraryAgents: [READ_PLUS_SHELL] });
    h.deps.runBrain = async (input) => {
      h.runIds.push(input.runId);
      h.requests.push(input.request as unknown as Record<string, unknown>);
      return { status: 'completed', text: '{"conclusion":"done"}', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, toolCalls: { bash: 1 } };
    };
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '只读加命令' }, CTX);
    await waitRunIds(h);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"done"}' });
    const result = await p as Extract<DelegateToolResult, { ok: true }>;
    expect(result.result.status).toBe('completed');
    expect(h.logs[0]!.toolCalls).toEqual({ bash: 1 });
    // 迟到用量：关联修正行复制整条记录——agentSource/agentId/tools/toolCalls 都在。
    coordinator.recordLateResult(h.runIds[0]!, { usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 }, model: 'actual-model' });
    const correction = h.logs[1]!;
    expect(correction.correction).toBe(true);
    expect(correction.toolCalls).toEqual({ bash: 1 });
    expect(correction.agentSource).toBe('delivered');
    expect(correction.agentId).toBe('ag-readshell01');
    expect(correction.tools).toEqual(['read', 'grep', 'find', 'ls', 'bash']);
    expect(correction.modelActual).toBe('actual-model');
  });

  // POO-609（审查 R1，回炉口径）：生产到得了的真实迟到路径——先取消结算
  // （settleCancelled 带主进程本地已代执行的部分计数；生产里只有代理工具
  // 经主进程，本地通常只有 proxy 桶），worker 的 delegate_result 随后带
  // toolCalls 迟到，recordLateResult 与原行**逐桶取较大值**合并成修正行
  // （同一次代理尝试两侧各计一次，相加会翻倍——worker 计数是累计的）。
  it('SA-C2-08（审查 R1）：取消结算带本地部分计数；迟到 toolCalls 逐桶取较大值合并成修正行', async () => {
    const h = makeHarness({ libraryAgents: [READ_PLUS_SHELL] });
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '只读加命令' }, CTX);
    await waitRunIds(h);
    // 取消前主进程代执行过一次代理数据源工具（本地 proxy 1；内建不经主进程）。
    const ctx = { sessionId: CTX.sessionId, turnId: h.runIds[0]!, parentToolUseId: CTX.parentToolUseId };
    const proxy = await coordinator.handleToolRequest({ delegateId: h.runIds[0]!, requestId: 'r1', toolName: 'delegate_proxy_project_context_search', args: {} }, ctx);
    expect(proxy.isError).toBe(false);
    // 先取消结算：落行带本地部分计数（proxy 1）。
    coordinator.cancel(h.runIds[0]!, 'user stop');
    await p;
    expect(h.logs[0]!.status).toBe('cancelled');
    expect(h.logs[0]!.toolCalls).toEqual({ proxy: 1 });
    // worker 迟到带 toolCalls（无用量）：修正行逐桶取较大值——proxy 取
    // max(1,1)=1（同一尝试两侧各计一次，不再相加翻倍）、bash/read 取迟到
    // 值；usage 不造（迟到没带就没有）。
    coordinator.recordLateResult(h.runIds[0]!, { toolCalls: { proxy: 1, bash: 2, read: 2 } });
    const correction = h.logs[1]!;
    expect(correction.correction).toBe(true);
    expect(correction.toolCalls).toEqual({ proxy: 1, bash: 2, read: 2 });
    expect(correction.usage).toBeUndefined();
    // 迟到只带用量：修正行原样保留计数（worker 计数是累计的）。
    coordinator.recordLateResult(h.runIds[0]!, { usage: { inputTokens: 3, outputTokens: 3, totalTokens: 6 } });
    const usageCorrection = h.logs[2]!;
    expect(usageCorrection.correction).toBe(true);
    expect(usageCorrection.toolCalls).toEqual({ proxy: 1, bash: 2, read: 2 });
    expect(usageCorrection.usage?.totalTokens).toBe(6);
    // usage 与 toolCalls 都没有：不写修正行（空记账是噪音）。
    coordinator.recordLateResult(h.runIds[0]!, {});
    expect(h.logs).toHaveLength(3);
  });

  // POO-609（审查 R1 回炉补）：worker 崩溃的两条本地失败结算路径同样带本
  // 地部分计数（崩溃时恰最需要留痕；通道抛错路径共用同一助手）。
  it('SA-C2-08（审查 R1 回炉）：failAllQueuedAndRunning 失败结算带本地部分计数', async () => {
    const h = makeHarness({ libraryAgents: [READ_PLUS_SHELL] });
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '只读加命令' }, CTX);
    await waitRunIds(h);
    const ctx = { sessionId: CTX.sessionId, turnId: h.runIds[0]!, parentToolUseId: CTX.parentToolUseId };
    const proxy = await coordinator.handleToolRequest({ delegateId: h.runIds[0]!, requestId: 'r1', toolName: 'delegate_proxy_project_context_search', args: {} }, ctx);
    expect(proxy.isError).toBe(false);
    coordinator.failAllQueuedAndRunning('worker crashed');
    await p;
    expect(h.logs[0]!.status).toBe('failed');
    expect(h.logs[0]!.failure?.code).toBe('model_error');
    expect(h.logs[0]!.toolCalls).toEqual({ proxy: 1 });
  });
});

describe('POO-609 C2 — SA-C2-07：user 来源条目（agentLayer 可取 user）', () => {
  it('自建条目解析：日志 agentLayer user、agentSource user、agentId/ tools 与派发一致', async () => {
    const userEntry: SubAgentDefinition = {
      ...READ_PLUS_SHELL,
      id: 'usr_c0ffee0001',
      name: '自建探查',
      source: 'user',
      enabled: true,
      layer: 'user',
    };
    const h = makeHarness({ libraryAgents: [userEntry] });
    const coordinator = createDelegateCoordinator(h.deps);
    const p = coordinator.dispatch({ ...baseInput, agent: '自建探查' }, CTX);
    await waitRunIds(h);
    expect(h.requests[0]!.tools).toEqual(['read', 'grep', 'find', 'ls', 'bash']);
    h.completeRun(h.runIds[0]!, { status: 'completed', text: '{"conclusion":"ok"}' });
    await p;
    expect(h.logs[0]!.agent).toBe('自建探查');
    expect(h.logs[0]!.agentLayer).toBe('user');
    expect(h.logs[0]!.agentSource).toBe('user');
    expect(h.logs[0]!.agentId).toBe('usr_c0ffee0001');
    expect(h.logs[0]!.tools).toEqual(['read', 'grep', 'find', 'ls', 'bash']);
  });
});
