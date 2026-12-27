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
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBrainTools, type DelegateProxyToolSpec } from '../delegate-run.ts';
import { createTurnOutputState, noteSuccessfulWrite, substantialOutputMet } from '../../../shared/src/agent/delegate/turn-output.ts';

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
