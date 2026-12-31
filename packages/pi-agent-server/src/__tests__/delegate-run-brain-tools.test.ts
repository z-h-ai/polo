/**
 * POO-553 审查修复（P2-8）——写档脑子的产出接回合观测（worker 侧单测）。
 *
 * 脑子 edit/write 成功后经 DelegateRunnerDeps.onBrainWriteObservation 把
 * 路径与参数交给 session-server 的回合记账（turn-output 口径）——
 * 「全部由写档脑子产出的交付物」也能触发出场② 够分量门槛。这里钉：
 *  - 成功的 write 观测为 ('Write', args)，喂进 noteSuccessfulWrite 后
 *    substantialOutputMet 过门槛；
 *  - 围栏拒绝（throw）的写入不产生观测（失败写入不计——turn-output 口径）；
 *  - 未接线的老形状（onBrainWriteObservation 缺省）不观测、不炸。
 *
 * POO-609（C2）追加（SA-C2-02/08/09）：内建工具面按 `request.tools` 清单
 * 装配（规范序、缺省按 capabilityBuiltinTools 展开）；bash 同时受文件工
 * 具门与 bash 门；toolCalls 按尝试计数（被拒也计一）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBrainTools, type DelegateProxyToolSpec } from '../delegate-run.ts';
import { createTurnOutputState, noteSuccessfulWrite, substantialOutputMet } from '../../../shared/src/agent/delegate/turn-output.ts';
import type { DelegateToolCallCounts } from '../../../shared/src/agent/delegate/contract.ts';

const proxySpecs: DelegateProxyToolSpec[] = [];

const runMsg = (capability: string, id = 'd1') => ({
  type: 'delegate_run' as const,
  id,
  parentToolUseId: 'p',
  canonicalTurnId: 't',
  request: { prompt: 'p', systemPrompt: 'b', tier: 'runner' as const, modelId: 'm', capability },
});

function brainTools(cwd: string, capability: string, onBrainWriteObservation?: (toolName: 'Write' | 'Edit', args: Record<string, unknown>) => void) {
  return buildBrainTools(runMsg(capability), proxySpecs, {
    debug: () => {},
    cwd,
    sendToolRequest: () => {},
    registerPending: () => {},
    isCancelled: () => false,
    includeBuiltins: true,
    includeBashTools: false,
    sanitizeBrainBash: false,
    ...(onBrainWriteObservation ? { onBrainWriteObservation } : {}),
  });
}

describe('P2-8: 写档脑子的产出接回合观测', () => {
  it('成功的 write 观测为 (Write, args)；喂回合记账后过够分量门槛', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'poo553-p2-8-'));
    try {
      const observed: Array<['Write' | 'Edit', Record<string, unknown>]> = [];
      const tools = brainTools(cwd, 'write', (name, args) => observed.push([name, args]));
      const write = tools.find(t => t.name === 'write');
      expect(write).toBeDefined();
      const args = { path: 'out.md', content: 'x'.repeat(5000) };
      await write!.execute('call-1', args, undefined, undefined, undefined);
      expect(observed).toEqual([['Write', args]]);
      // 与 session-server 接线同一句：noteSuccessfulWrite(turnTracking, ...)。
      const tracking = createTurnOutputState();
      noteSuccessfulWrite(tracking, observed[0]![0], observed[0]![1]);
      expect(tracking.writtenPaths.has('out.md')).toBe(true);
      expect(substantialOutputMet(tracking, 4096)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('围栏拒绝（界外 throw）的写入不产生观测；未接线的老形状不观测', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'poo553-p2-8-'));
    try {
      const observed: Array<['Write' | 'Edit', Record<string, unknown>]> = [];
      const tools = brainTools(cwd, 'write', (name, args) => observed.push([name, args]));
      const write = tools.find(t => t.name === 'write')!;
      await expect(
        write.execute('call-2', { path: '/tmp/poo553-outside-fence.txt', content: 'nope' }, undefined, undefined, undefined),
      ).rejects.toThrow(/DELEGATE_PATH_OUTSIDE_BOUNDARY/);
      expect(observed).toHaveLength(0);

      // 老形状（不接 onBrainWriteObservation）：工具照常执行，不炸。
      const plain = brainTools(cwd, 'write');
      const writePlain = plain.find(t => t.name === 'write')!;
      await writePlain.execute('call-3', { path: 'plain.md', content: 'ok' }, undefined, undefined, undefined);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// ============================================================
// POO-609（C2）— 装配按 request.tools 清单 + toolCalls 按尝试计数
// ============================================================

/** 带 tools（或缺省）的运行请求。 */
const runMsgWithTools = (tools: readonly string[] | undefined, capability: string, id = 'd1') => ({
  type: 'delegate_run' as const,
  id,
  parentToolUseId: 'p',
  canonicalTurnId: 't',
  request: {
    prompt: 'p', systemPrompt: 'b', tier: 'runner' as const, modelId: 'm', capability,
    ...(tools !== undefined ? { tools } : {}),
  },
});

function brainToolsWith(opts: {
  cwd: string;
  tools?: readonly string[];
  capability?: string;
  includeBuiltins?: boolean;
  includeBashTools?: boolean;
  counts?: DelegateToolCallCounts;
  proxySpecs?: DelegateProxyToolSpec[];
}) {
  const counts = opts.counts ?? {};
  const tools = buildBrainTools(runMsgWithTools(opts.tools, opts.capability ?? 'bash', 'd-c2'), opts.proxySpecs ?? [], {
    debug: () => {},
    cwd: opts.cwd,
    sendToolRequest: () => {},
    registerPending: () => {},
    isCancelled: () => false,
    includeBuiltins: opts.includeBuiltins ?? true,
    includeBashTools: opts.includeBashTools ?? true,
    sanitizeBrainBash: false,
    countToolCall: (kind) => { counts[kind] = (counts[kind] ?? 0) + 1; },
  });
  return { tools, counts };
}

describe('POO-609 C2 — 内建工具面按 request.tools 清单装配（SA-C2-02/09）', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'poo609-assembly-'));
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

  it('退化子集 [bash]：实际工具恰为 bash（无文件工具族）', () => {
    const { tools } = brainToolsWith({ cwd, tools: ['bash'] });
    expect(tools.map(t => t.name)).toEqual(['bash']);
  });

  it('退化子集 [edit]：实际工具恰为 edit', () => {
    const { tools } = brainToolsWith({ cwd, tools: ['edit'] });
    expect(tools.map(t => t.name)).toEqual(['edit']);
  });

  it('乱序清单按规范序装配；未知名剔除不抛错（fail-closed）', () => {
    const { tools } = brainToolsWith({ cwd, tools: ['bash', 'not_a_tool', 'ls', 'read', 'bash'] });
    expect(tools.map(t => t.name)).toEqual(['read', 'ls', 'bash']);
  });

  it('缺省 tools 按 capabilityBuiltinTools(capability) 展开（旧主进程配新 worker 照旧）', () => {
    const read = brainToolsWith({ cwd, tools: undefined, capability: 'read' });
    expect(read.tools.map(t => t.name)).toEqual(['read', 'grep', 'find', 'ls']);
    const bash = brainToolsWith({ cwd, tools: undefined, capability: 'bash' });
    expect(bash.tools.map(t => t.name)).toEqual(['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash']);
  });

  it('bash 同时受文件工具门与 bash 门约束（两道门语义原样保留）', () => {
    const bashOnlyFileGateClosed = brainToolsWith({ cwd, tools: ['bash'], includeBuiltins: false });
    expect(bashOnlyFileGateClosed.tools).toEqual([]);
    const bashOnlyBashGateClosed = brainToolsWith({ cwd, tools: ['bash'], includeBashTools: false });
    expect(bashOnlyBashGateClosed.tools).toEqual([]);
    const allGatesClosed = brainToolsWith({ cwd, tools: undefined, capability: 'bash', includeBuiltins: false, includeBashTools: false });
    expect(allGatesClosed.tools).toEqual([]);
    // 文件工具族只受文件工具门约束（bash 门关不掉 edit）。
    const editKept = brainToolsWith({ cwd, tools: ['edit', 'bash'], includeBashTools: false });
    expect(editKept.tools.map(t => t.name)).toEqual(['edit']);
  });
});

describe('POO-609 C2 — toolCalls 按尝试计数（SA-C2-08）', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'poo609-counts-'));
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

  it('界外 write 被围栏拒仍计 1；界内 write 计 1', async () => {
    const counts: DelegateToolCallCounts = {};
    const { tools } = brainToolsWith({ cwd, tools: ['write'], counts });
    const write = tools.find(t => t.name === 'write')!;
    await expect(write.execute('c-out', { path: '/tmp/poo609-outside.txt', content: 'x' }, undefined, undefined, undefined)).rejects.toThrow(/DELEGATE_PATH_OUTSIDE_BOUNDARY/);
    expect(counts).toEqual({ write: 1 });
    await write.execute('c-in', { path: 'inside.md', content: 'ok' }, undefined, undefined, undefined);
    expect(counts).toEqual({ write: 2 });
  });

  it('bash 灾难命令被拒仍计 1（执行或拒绝前加一）', async () => {
    const counts: DelegateToolCallCounts = {};
    const { tools } = brainToolsWith({ cwd, tools: ['bash'], counts });
    const bash = tools.find(t => t.name === 'bash')!;
    await expect(bash.execute('c-rm', { command: 'rm -rf ~' }, undefined, undefined, undefined)).rejects.toThrow(/DELEGATE_BASH_CATASTROPHIC_DENIED/);
    expect(counts).toEqual({ bash: 1 });
    await bash.execute('c-echo', { command: 'echo hi' }, undefined, undefined, undefined);
    expect(counts).toEqual({ bash: 2 });
  });

  it('proxy 聚合桶：每次代执行尝试计 1（跨逻辑名累计，不分桶）', async () => {
    const counts: DelegateToolCallCounts = {};
    const spec: DelegateProxyToolSpec = { logicalName: 'project_context_search', description: 'search', inputSchema: { type: 'object', properties: {} } };
    let resolvePending: ((r: { content: string; isError: boolean }) => void) | undefined;
    const replaced = buildBrainTools(runMsgWithTools([], 'read', 'd-c2-proxy'), [spec], {
      debug: () => {},
      cwd,
      sendToolRequest: () => {},
      registerPending: (_id, resolver) => { resolvePending = resolver.resolve; },
      isCancelled: () => false,
      includeBuiltins: true,
      includeBashTools: true,
      sanitizeBrainBash: false,
      countToolCall: (kind) => { counts[kind] = (counts[kind] ?? 0) + 1; },
    });
    const proxyTool = replaced.find(t => t.name === 'delegate_proxy_project_context_search')!;
    const inFlight = proxyTool.execute('c-proxy', { query: 'x' }, undefined, undefined, undefined);
    await new Promise(r => setTimeout(r, 5));
    resolvePending?.({ content: 'ok', isError: false });
    await inFlight;
    expect(counts).toEqual({ proxy: 1 });
    // 已取消：短路径同样先计数（尝试已发生）。
    const cancelledCounts: DelegateToolCallCounts = {};
    const cancelled = buildBrainTools(runMsgWithTools([], 'read', 'd-c2-cancelled'), [spec], {
      debug: () => {},
      cwd,
      sendToolRequest: () => { throw new Error('must not route after cancellation'); },
      registerPending: () => {},
      isCancelled: () => true,
      includeBuiltins: true,
      includeBashTools: true,
      sanitizeBrainBash: false,
      countToolCall: (kind) => { cancelledCounts[kind] = (cancelledCounts[kind] ?? 0) + 1; },
    });
    const cancelledProxy = cancelled.find(t => t.name === 'delegate_proxy_project_context_search')!;
    await expect(cancelledProxy.execute('c-proxy-2', { query: 'x' }, undefined, undefined, undefined)).rejects.toThrow(/Delegate cancelled/);
    expect(cancelledCounts).toEqual({ proxy: 1 });
  });
});
