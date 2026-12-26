/**
 * POO-533 — 花费闸（Plan §3.5；FR-18、R2；审查阻塞 3 修订后的语义）。
 *
 * 修订语义：地板值至少容下 maxConcurrent 个在途预留（回合初满并发同时
 * 通过，P9/P10）；单消息大批量靠「拿到槽位后复判」拦截（P4，协调器测试
 * 钉）；钱模式绝对上限 = min(工程默认, 运营值)（高 12）。
 */
import { describe, expect, it } from 'bun:test';
import {
  estimateCost,
  getHighestPricing,
  judgeBudgetGate,
  resolveAbsoluteBudgetCap,
  resolveFloorTokens,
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

describe('地板值与预留量关系（阻塞 3 / P9 / P10）', () => {
  it('地板至少容下 maxConcurrent 个在途预留', () => {
    expect(resolveFloorTokens(DELEGATE_RUNTIME_DEFAULTS)).toBeGreaterThanOrEqual(
      DELEGATE_RUNTIME_DEFAULTS.maxConcurrent * DELEGATE_RUNTIME_DEFAULTS.perBrainReserveTokens,
    );
  });

  it('回合初 maxConcurrent 个并发（只有预留、没有已结算）全部通过（P9/P10）', () => {
    for (const inFlight of [1, 2, 3, DELEGATE_RUNTIME_DEFAULTS.maxConcurrent]) {
      const d = judgeBudgetGate({
        state: state({ inFlightCount: inFlight }),
        policy: PRICED_POLICY,
        params: DELEGATE_RUNTIME_DEFAULTS,
        tier: 'runner',
      });
      expect(d.allowed).toBe(true);
    }
  });

  it('主人已有花费时相对上限跟随放大', () => {
    const d = judgeBudgetGate({
      state: state({ mainSpendSoFar: 10, delegateSpendSoFar: 20 }),
      policy: PRICED_POLICY,
      params: DELEGATE_RUNTIME_DEFAULTS,
    });
    expect(d.allowed).toBe(true);
  });

  it('真实用量累积超过 K × 地板后拒绝（P4 的闸门收紧路径）', () => {
    // 地板按最高单价（10+40）/M 计：324_000 × 50/1M = 16.2 元；K=3 → 48.6 元。
    const d = judgeBudgetGate({
      state: state({ delegateSpendSoFar: 49 }),
      policy: PRICED_POLICY,
      params: DELEGATE_RUNTIME_DEFAULTS,
    });
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.reason).toBe('budget_exceeded');
  });

  it('在途预留与已结算花费合并投影后超限拒绝', () => {
    // 已结算 48 + 在途 4 × 81_000 × (2+8)/1M = 3.24 → 51.24 > 48.6。
    const d = judgeBudgetGate({
      state: state({ delegateSpendSoFar: 48, inFlightCount: 4 }),
      policy: PRICED_POLICY,
      params: DELEGATE_RUNTIME_DEFAULTS,
    });
    expect(d.allowed).toBe(false);
  });
});

describe('绝对上限（高 12：min(工程默认, 运营值)）', () => {
  it('运营配置生效', () => {
    const capped: ResolvedDelegatePolicy = { ...PRICED_POLICY, budget: { perTurnAbsolute: 0.5 } };
    expect(resolveAbsoluteBudgetCap(capped, DELEGATE_RUNTIME_DEFAULTS)).toBe(0.5);
  });

  it('运营未配时用工程默认量级（地板成本 × K）', () => {
    const cap = resolveAbsoluteBudgetCap(PRICED_POLICY, DELEGATE_RUNTIME_DEFAULTS);
    expect(Number.isFinite(cap)).toBe(true);
    expect(cap).toBeCloseTo(resolveFloorTokens(DELEGATE_RUNTIME_DEFAULTS) * (10 + 40) / 1_000_000 * DELEGATE_RUNTIME_DEFAULTS.relativeBudgetK, 8);
  });

  it('绝对上限独立拦截', () => {
    const capped: ResolvedDelegatePolicy = { ...PRICED_POLICY, budget: { perTurnAbsolute: 0.1 } };
    const d = judgeBudgetGate({
      state: state({ delegateSpendSoFar: 0.2 }),
      policy: capped,
      params: DELEGATE_RUNTIME_DEFAULTS,
    });
    expect(d.allowed).toBe(false);
  });
});

describe('单价缺失按最高价（偏严）', () => {
  it('estimateCost 标 estimated；getHighestPricing 取最贵档', () => {
    const est = estimateCost({ inputTokens: 1_000_000, outputTokens: 0 }, undefined);
    expect(est.estimated).toBe(true);
    expect(getHighestPricing(PRICED_POLICY)).toEqual({ input: 10, output: 40 });
  });
});

describe('触发后批量拒绝，核对保留（FR-18/R2）', () => {
  it('批量拒绝；已有花费仍在限内时核对保留一次', () => {
    const over: BudgetGateState = state({ delegateSpendSoFar: 100 });
    const batch = judgeBudgetGate({ state: over, policy: PRICED_POLICY, params: DELEGATE_RUNTIME_DEFAULTS });
    expect(batch.allowed).toBe(false);
    // 已有花费 100 已超绝对上限：核对也拒绝。
    const check = judgeBudgetGate({ state: over, policy: PRICED_POLICY, params: DELEGATE_RUNTIME_DEFAULTS, isPreDeliverCheck: true });
    expect(check.allowed).toBe(false);
    // 只在途超（已有花费仍在限内）：核对保留。
    const reserveOnly = state({ inFlightCount: 4 });
    const checkKept = judgeBudgetGate({ state: reserveOnly, policy: PRICED_POLICY, params: DELEGATE_RUNTIME_DEFAULTS, isPreDeliverCheck: true });
    expect(checkKept.allowed).toBe(true);
  });
});

describe('整张单价表缺失退化为 token 闸', () => {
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

  it('相对 token 上限（地板含并发预留）生效', () => {
    const d = judgeBudgetGate({
      state: state({ delegateTokensSoFar: resolveFloorTokens(DELEGATE_RUNTIME_DEFAULTS) * DELEGATE_RUNTIME_DEFAULTS.relativeBudgetK + 1 }),
      policy: UNPRICED,
      params: DELEGATE_RUNTIME_DEFAULTS,
    });
    expect(d.allowed).toBe(false);
  });

  it('回合初满并发在 token 闸下同样通过（P9/P10）', () => {
    const d = judgeBudgetGate({
      state: state({ inFlightCount: DELEGATE_RUNTIME_DEFAULTS.maxConcurrent }),
      policy: UNPRICED,
      params: DELEGATE_RUNTIME_DEFAULTS,
    });
    expect(d.allowed).toBe(true);
  });

  it('token 闸内放行；无策略时 token 闸仍然兜底', () => {
    expect(judgeBudgetGate({ state: state({ delegateTokensSoFar: 1000 }), policy: UNPRICED, params: DELEGATE_RUNTIME_DEFAULTS }).allowed).toBe(true);
    const d = judgeBudgetGate({
      state: state({ delegateTokensSoFar: DELEGATE_RUNTIME_DEFAULTS.absoluteBudgetTokens * 2 }),
      policy: undefined,
      params: DELEGATE_RUNTIME_DEFAULTS,
    });
    expect(d.allowed).toBe(false);
  });
});
