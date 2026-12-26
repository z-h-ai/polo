/**
 * POO-533 — 注册契约一致性：session-tools-core 的 zod DelegateSchema 与
 * shared 的手写校验器 parseDelegateToolInput 必须接受同一形状（shared 对
 * zod 只有 peerDependency，协调器用 shared 那份校验；SDK 注册用 zod 那份）。
 */
import { describe, expect, it } from 'bun:test';
import { parseDelegateToolInput } from '../delegate/contract.ts';
import { DelegateSchema, DELEGATE_TOOL_NAME, SESSION_TOOL_REGISTRY } from '@polo-ai/session-tools-core';

const VALID = {
  title: '劳动合同-01.pdf',
  task: '找出风险条款并附原文。',
  tier: 'runner',
  item: { batchId: 'b1', index: 1, total: 12 },
  model: 'run-fast',
  reason: '长文档抽取快档就够',
  outputSchema: { type: 'object', properties: {} },
};

describe('delegate 注册契约（zod schema ↔ 手写校验器）', () => {
  it('注册表里有 delegate（backend / safe-allow / readOnly / handler null）', () => {
    const def = SESSION_TOOL_REGISTRY.get(DELEGATE_TOOL_NAME);
    expect(def).toBeDefined();
    expect(def!.executionMode).toBe('backend');
    expect(def!.safeMode).toBe('allow');
    expect(def!.readOnly).toBe(true);
    expect(def!.handler).toBeNull();
  });

  it('合法输入两边都通过', () => {
    expect(DelegateSchema.safeParse(VALID).success).toBe(true);
    expect(parseDelegateToolInput(VALID).ok).toBe(true);
  });

  it('缺 title / 空 task / 坏 tier / 坏 item 两边都拒绝', () => {
    for (const bad of [
      { ...VALID, title: '' },
      { ...VALID, task: '' },
      { ...VALID, tier: 'runner-x' },
      { ...VALID, item: { batchId: '', index: 0, total: 1 } },
    ]) {
      expect(DelegateSchema.safeParse(bad).success).toBe(false);
      expect(parseDelegateToolInput(bad).ok).toBe(false);
    }
  });

  it('不带 model/reason/outputSchema/item 的最小输入两边都通过', () => {
    const minimal = { title: 'x', task: 'y', tier: 'gatekeeper' };
    expect(DelegateSchema.safeParse(minimal).success).toBe(true);
    const parsed = parseDelegateToolInput(minimal);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.input.model).toBeUndefined();
      expect(parsed.input.reason).toBeUndefined();
    }
  });
});
