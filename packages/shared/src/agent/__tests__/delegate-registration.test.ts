/**
 * POO-533 — 注册契约一致性：session-tools-core 的 zod DelegateSchema 与
 * shared 的手写校验器 parseDelegateToolInput 必须接受同一形状（shared 对
 * zod 只有 peerDependency，协调器用 shared 那份校验；SDK 注册用 zod 那份）。
 * POO-553 第二裁定：capability 三档（read/write/bash，缺省 read）同钉。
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

  it('POO-553 第二裁定：capability 缺省归一 read；三档两边都接受；错档两边都拒', () => {
    // 缺省：手写校验器归一化输出 'read'（zod schema 里是 optional，缺省
    // 表达在解析层——注册面接受不带 capability 的输入）。
    const parsedMinimal = parseDelegateToolInput({ title: 'x', task: 'y', tier: 'runner' });
    expect(parsedMinimal.ok).toBe(true);
    if (parsedMinimal.ok) expect(parsedMinimal.input.capability).toBe('read');
    // 三档两边都通过。
    for (const capability of ['read', 'write', 'bash'] as const) {
      expect(DelegateSchema.safeParse({ ...VALID, capability }).success).toBe(true);
      const parsed = parseDelegateToolInput({ ...VALID, capability });
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.input.capability).toBe(capability);
    }
    // 错档两边都拒绝。
    expect(DelegateSchema.safeParse({ ...VALID, capability: 'admin' }).success).toBe(false);
    expect(parseDelegateToolInput({ ...VALID, capability: 'admin' }).ok).toBe(false);
  });

  // POO-556 脑库：agent 具名引用（tier 可选化）的注册契约同钉。
  describe('POO-556 脑库：agent 引用与 tier 可选化', () => {
    it('合法 agent 省 tier 两边都通过；解析输出带 agent 不带 tier', () => {
      const withAgent = { title: 'x', task: 'y', agent: '探查' };
      expect(DelegateSchema.safeParse(withAgent).success).toBe(true);
      const parsed = parseDelegateToolInput(withAgent);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.input.agent).toBe('探查');
        expect(parsed.input.tier).toBeUndefined();
      }
      // 带 agent 同时显式给 tier 也合法（冲突判定在协调器，卡 B）。
      const withBoth = { title: 'x', task: 'y', tier: 'gatekeeper', agent: '通用' };
      expect(DelegateSchema.safeParse(withBoth).success).toBe(true);
      expect(parseDelegateToolInput(withBoth).ok).toBe(true);
    });

    it('空 agent / 超长 agent（61 字）两边都拒；空白-only 只由手写校验器拒（trim 语义，同 title 先例）', () => {
      for (const bad of [
        { title: 'x', task: 'y', agent: '' },
        { title: 'x', task: 'y', agent: 'a'.repeat(61) },
        { ...VALID, agent: 'a'.repeat(61) },
      ]) {
        expect(DelegateSchema.safeParse(bad).success).toBe(false);
        expect(parseDelegateToolInput(bad).ok).toBe(false);
      }
      // zod 的 min(1) 不 trim（同 title 的注册面形状）；空白-only 在协调器
      // 用的手写校验器处被拒——运行时路径没有放行口子。
      const whitespaceOnly = { title: 'x', task: 'y', tier: 'runner', agent: '   ' };
      expect(DelegateSchema.safeParse(whitespaceOnly).success).toBe(true);
      expect(parseDelegateToolInput(whitespaceOnly).ok).toBe(false);
    });

    it('无 agent 又无 tier：手写校验器拒（协调器路径）；zod 注册面不做跨字段（reason_required 先例）', () => {
      // 运行时唯一校验路径是手写校验器——它拒无 agent 无 tier 的输入。
      expect(parseDelegateToolInput({ title: 'x', task: 'y' }).ok).toBe(false);
      expect(parseDelegateToolInput({ ...VALID, tier: undefined }).ok).toBe(false);
      // zod 注册面只做形状校验：跨字段规则沿用 reason_required 先例不进
      // zod（model 存在 reason 必填同样只在解析层表达）。真值由协调器侧
      // 的 invalid_request 兜底（delegate-coordinator 测试钉住）。
      expect(DelegateSchema.safeParse({ title: 'x', task: 'y' }).success).toBe(true);
    });

    it('agent 非法但 tier 缺省 → 拒（agent 合法才豁免 tier）；60 字 agent 两边都过', () => {
      // agent 超长且无 tier：只报 agent 也算拒（两边都拒即可）。
      const badAgentNoTier = { title: 'x', task: 'y', agent: 'a'.repeat(61) };
      expect(DelegateSchema.safeParse(badAgentNoTier).success).toBe(false);
      expect(parseDelegateToolInput(badAgentNoTier).ok).toBe(false);
      // 60 字恰好在界内。
      const edge = { title: 'x', task: 'y', agent: 'a'.repeat(60) };
      expect(DelegateSchema.safeParse(edge).success).toBe(true);
      expect(parseDelegateToolInput(edge).ok).toBe(true);
    });
  });
});
