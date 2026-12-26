/**
 * POO-533 — 档位解析（Plan §3.3 解析顺序；BD-08、BD-15～20、R1、Q13、Q14）。
 */
import { describe, expect, it } from 'bun:test';
import { resolveDelegateModel } from '../delegate/tier-resolution.ts';
import type { ResolvedDelegatePolicy } from '../../admin/delegate-policy.ts';

function policy(partial: {
  gatekeeper?: { defaultModel: string; models: string[] };
  runner?: { defaultModel: string; models: string[] };
  pricing?: ResolvedDelegatePolicy['pricing'];
}): ResolvedDelegatePolicy {
  return {
    version: 1,
    tiers: {
      ...(partial.gatekeeper ? { gatekeeper: partial.gatekeeper } : {}),
      ...(partial.runner ? { runner: partial.runner } : {}),
    },
    ...(partial.pricing ? { pricing: partial.pricing } : {}),
  };
}

const BOTH_TIERS = policy({
  gatekeeper: { defaultModel: 'gk-default', models: ['gk-default', 'gk-strong'] },
  runner: { defaultModel: 'run-default', models: ['run-default', 'run-fast'] },
});

describe('resolveDelegateModel — 点名（Q14）', () => {
  it('点名命中本档清单 → 用点名型号，不升级', () => {
    const r = resolveDelegateModel({ policy: BOTH_TIERS, input: { tier: 'runner', model: 'run-fast', reason: '快就够' } });
    expect(r).toEqual({ ok: true, tier: 'runner', modelId: 'run-fast', upgrade: false });
  });

  it('点名清单外 → model_not_allowed，回可选项，不静默替换（BD-16）', () => {
    const r = resolveDelegateModel({ policy: BOTH_TIERS, input: { tier: 'runner', model: 'not-in-list', reason: '理由' } });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('model_not_allowed');
      expect(r.options.models).toContain('run-default');
      expect(r.options.models).toContain('gk-default');
    }
  });

  it('点名另一档清单里的型号 → tier_mismatch（BD-15）', () => {
    const r = resolveDelegateModel({ policy: BOTH_TIERS, input: { tier: 'runner', model: 'gk-strong', reason: '理由' } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('tier_mismatch');
  });

  it('点名但缺理由 → reason_required', () => {
    const r = resolveDelegateModel({ policy: BOTH_TIERS, input: { tier: 'runner', model: 'run-fast' } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('reason_required');
  });

  it('点名的型号不支持工具调用 → tier_mismatch 并回可选项（BD-08）', () => {
    const r = resolveDelegateModel({
      policy: BOTH_TIERS,
      input: { tier: 'runner', model: 'run-fast', reason: '理由' },
      supportsToolCalls: (m) => m === 'run-fast' ? false : true,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('tier_mismatch');
      expect(r.options.models.length).toBeGreaterThan(0);
    }
  });

  it('能力未知（supportsToolCalls 返回 undefined）不拦', () => {
    const r = resolveDelegateModel({
      policy: BOTH_TIERS,
      input: { tier: 'runner', model: 'run-fast', reason: '理由' },
      supportsToolCalls: () => undefined,
    });
    expect(r.ok).toBe(true);
  });
});

describe('resolveDelegateModel — 档位默认', () => {
  it('没点名 → 该档 defaultModel', () => {
    const r = resolveDelegateModel({ policy: BOTH_TIERS, input: { tier: 'gatekeeper' } });
    expect(r).toEqual({ ok: true, tier: 'gatekeeper', modelId: 'gk-default', upgrade: false });
  });

  it('缺跑腿档（只配把关档）→ 把关档顶上，upgrade: true（BD-18/R1）', () => {
    const onlyGk = policy({ gatekeeper: { defaultModel: 'gk-default', models: ['gk-default'] } });
    const r = resolveDelegateModel({ policy: onlyGk, input: { tier: 'runner' } });
    expect(r).toEqual({ ok: true, tier: 'gatekeeper', modelId: 'gk-default', upgrade: true });
  });

  it('缺把关档（只配跑腿档）→ tier_unavailable，不降档（BD-19/R1）', () => {
    const onlyRunner = policy({ runner: { defaultModel: 'run-default', models: ['run-default'] } });
    const r = resolveDelegateModel({ policy: onlyRunner, input: { tier: 'gatekeeper' } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('tier_unavailable');
  });

  it('两档都没配 → unavailable（Q13；竞态下的兜底）', () => {
    const r = resolveDelegateModel({ policy: undefined, input: { tier: 'runner' } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('unavailable');
  });

  it('档默认不支持工具调用 → tier_mismatch', () => {
    const r = resolveDelegateModel({
      policy: BOTH_TIERS,
      input: { tier: 'gatekeeper' },
      supportsToolCalls: (m) => m === 'gk-default' ? false : true,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('tier_mismatch');
  });
});
