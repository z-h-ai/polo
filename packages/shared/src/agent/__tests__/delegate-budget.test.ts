/**
 * POO-533 — 脑子用量的计价纯函数（POO-553 后 budget.ts 的保留面）。
 *
 * POO-553（2026-12-26 用户裁定）：一轮花费闸已撤——judgeBudgetGate 与其
 * 相对/绝对/token 上限、地板值、在途预留、核对保留语义全部删除；本文件
 * 只钉内部记录仍在用的计价口径（单价缺失按最高价、标 estimated）。
 */
import { describe, expect, it } from 'bun:test';
import {
  estimateCost,
  getHighestPricing,
} from '../delegate/budget.ts';
import type { ResolvedDelegatePolicy } from '../../admin/delegate-policy.ts';

const PRICED_POLICY: ResolvedDelegatePolicy = {
  version: 1,
  tiers: {
    gatekeeper: { defaultModel: 'gk', models: ['gk'] },
    runner: { defaultModel: 'run', models: ['run'] },
  },
  pricing: {
    gk: { input: 10, output: 40 },
    run: { input: 2, output: 8 },
  },
};

describe('计价纯函数（POO-553 后的保留面）', () => {
  it('estimateCost 按四类 token 计花费；单价缺失标 estimated 且计 0', () => {
    const priced = estimateCost(
      { inputTokens: 100, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 5 },
      { input: 2, output: 8 },
    );
    expect(priced.estimated).toBe(false);
    // (100×2 + 10×8 + 5×2 + 5×2) / 1M = 300/1M。
    expect(priced.cost).toBeCloseTo(300 / 1_000_000, 12);
    expect(priced.totalTokens).toBe(120);

    const est = estimateCost({ inputTokens: 1_000_000, outputTokens: 0 }, undefined);
    expect(est.estimated).toBe(true);
    expect(est.cost).toBe(0);
    expect(est.totalTokens).toBe(1_000_000);
  });

  it('getHighestPricing 取最贵档；无单价表返回 undefined', () => {
    expect(getHighestPricing(PRICED_POLICY)).toEqual({ input: 10, output: 40 });
    expect(getHighestPricing(undefined)).toBeUndefined();
    expect(getHighestPricing({ version: 1, tiers: PRICED_POLICY.tiers })).toBeUndefined();
  });
});
