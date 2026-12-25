/**
 * POO-533 — 花费闸（Plan §3.5；FR-18、R2）。
 */
import { describe, expect, it } from 'bun:test';
import {
  estimateCost,
  getHighestPricing,
  judgeBudgetGate,
  resolveAbsoluteBudgetCap,
  type BudgetGateState,
} from '../delegate/budget.ts';
import { DELEGATE_RUNTIME_DEFAULTS } from '../delegate/runtime-params.ts';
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

function state(partial: Partial<BudgetGateState>): BudgetGateState {
  return {
    mainSpendSoFar: 0,
    delegateSpendSoFar: 0,
    delegateTokensSoFar: 0,
    inFlightCount: 0,
    ...partial,
  };
}

describe('judgeBudgetGate — 按钱计（单价表存在）', () => {
  it('相对上限与地板值：主人还没花钱时地板值防过早触发', () => {
    // 地板 20_000 tokens × (2+8)/1M = 0.2 元；K=3 → 0.6 元。
    const d = judgeBudgetGate({ state: state({ delegateSpendSoFar: 0.3 }), policy: PRICED_POLICY, params: DELEGATE_RUNTIME_DEFAULTS });
    expect(d.allowed).toBe(true);
    const blocked = judgeBudgetGate({ state: state({ delegateSpendSoFar: 5 }), policy: PRICED_POLICY, params: DELEGATE_RUNTIME_DEFAULTS });
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) expect(blocked.reason).toBe('budget_exceeded');
  });

  it('主人花费大时相对上限跟随放大', () => {
    const d = judgeBudgetGate({
      state: state({ mainSpendSoFar: 10, delegateSpendSoFar: 20 }), // 3×10=30 元
      policy: PRICED_POLICY,
      params: DELEGATE_RUNTIME_DEFAULTS,
    });
    expect(d.allowed).toBe(true);
  });

  it('在途预留计入派发前检查', () => {
    // 把关档单价最高（10+40）/M：在途 4 个 × 34_000 tokens × 50/1M = 6.8 元，
    // 超过相对上限 3 × 地板 1.0 = 3.0 元。
    const d = judgeBudgetGate({
      state: state({ inFlightCount: 4 }),
      policy: PRICED_POLICY,
      params: DELEGATE_RUNTIME_DEFAULTS,
      tier: 'gatekeeper',
    });
    expect(d.allowed).toBe(false);
  });

  it('绝对上限：运营配置生效', () => {
    const capped: ResolvedDelegatePolicy = { ...PRICED_POLICY, budget: { perTurnAbsolute: 0.1 } };
    const d = judgeBudgetGate({
      state: state({ delegateSpendSoFar: 0.2 }),
      policy: capped,
      params: DELEGATE_RUNTIME_DEFAULTS,
    });
    expect(d.allowed).toBe(false);
  });

  it('单价缺失的型号按最高价计（偏严）', () => {
    const est = estimateCost({ inputTokens: 1_000_000, outputTokens: 0 }, undefined);
    expect(est.estimated).toBe(true);
    const highest = getHighestPricing(PRICED_POLICY);
    expect(highest).toEqual({ input: 10, output: 40 });
  });

  it('触发后批量拒绝，核对保留（FR-18/R2）', () => {
    const over: BudgetGateState = state({ delegateSpendSoFar: 100 });
    const batch = judgeBudgetGate({ state: over, policy: PRICED_POLICY, params: DELEGATE_RUNTIME_DEFAULTS });
    expect(batch.allowed).toBe(false);
    const check = judgeBudgetGate({ state: over, policy: PRICED_POLICY, params: DELEGATE_RUNTIME_DEFAULTS, isPreDeliverCheck: true });
    // 已有花费已超绝对上限：核对也拒绝。
    expect(check.allowed).toBe(false);
    // 已有花费未超（只在途超）：核对保留。
    const reserveOnly = state({ inFlightCount: 4 });
    const checkKept = judgeBudgetGate({ state: reserveOnly, policy: PRICED_POLICY, params: DELEGATE_RUNTIME_DEFAULTS, isPreDeliverCheck: true });
    expect(checkKept.allowed).toBe(true);
  });
});

describe('judgeBudgetGate — 整张单价表缺失退化为 token 闸', () => {
  const UNPRICED: ResolvedDelegatePolicy = {
    version: 1,
    tiers: { gatekeeper: { defaultModel: 'gk', models: ['gk'] }, runner: { defaultModel: 'run', models: ['run'] } },
  };

  it('绝对 token 上限生效', () => {
    const d = judgeBudgetGate({
      state: state({ delegateTokensSoFar: DELEGATE_RUNTIME_DEFAULTS.absoluteBudgetTokens + 1 }),
      policy: UNPRICED,
      params: DELEGATE_RUNTIME_DEFAULTS,
    });
    expect(d.allowed).toBe(false);
  });

  it('相对 token 上限生效（在途计入）', () => {
    const d = judgeBudgetGate({
      state: state({ inFlightCount: 3 }),
      policy: UNPRICED,
      params: DELEGATE_RUNTIME_DEFAULTS,
    });
    expect(d.allowed).toBe(false);
  });

  it('token 闸内放行', () => {
    const d = judgeBudgetGate({
      state: state({ delegateTokensSoFar: 1000 }),
      policy: UNPRICED,
      params: DELEGATE_RUNTIME_DEFAULTS,
    });
    expect(d.allowed).toBe(true);
  });

  it('无策略时 token 闸仍然兜底', () => {
    const d = judgeBudgetGate({
      state: state({ delegateTokensSoFar: DELEGATE_RUNTIME_DEFAULTS.absoluteBudgetTokens * 2 }),
      policy: undefined,
      params: DELEGATE_RUNTIME_DEFAULTS,
    });
    expect(d.allowed).toBe(false);
  });
});

describe('resolveAbsoluteBudgetCap', () => {
  it('运营配置生效', () => {
    const capped: ResolvedDelegatePolicy = { ...PRICED_POLICY, budget: { perTurnAbsolute: 0.5 } };
    expect(resolveAbsoluteBudgetCap(capped)).toBe(0.5);
  });

  it('运营未配时返回 +∞（钱模式只由相对上限约束）', () => {
    expect(resolveAbsoluteBudgetCap(PRICED_POLICY)).toBe(Number.POSITIVE_INFINITY);
    expect(resolveAbsoluteBudgetCap(undefined)).toBe(Number.POSITIVE_INFINITY);
  });
});
