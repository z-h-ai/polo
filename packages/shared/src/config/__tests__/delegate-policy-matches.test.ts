/**
 * POO-563 复查 P1 — delegatePolicyMatches（delegate 策略按值比较）的语义钉。
 *
 * 背景：getAdminDelegatePolicy() 每次调用都从磁盘重解析 config（readJsonFileSync）
 * 返回新对象——任何身份比较（`===`）对它必然失配。SessionManager 的三处
 * 「协调器创建时存下的策略 vs 现读策略」对齐判断（协调器复用分支 / 交付前
 * 核对可用性 gate / runCheckBrainForSession 的重核）同源走本 helper；这里钉
 * helper 本身的语义（三处调用点因此行为一致），生产路径的正向钉见
 * server-core 的 pre-deliver-session.test.ts（POO-563 正向钉用例）。
 */
import { describe, expect, it } from 'bun:test';
import { delegatePolicyMatches } from '../storage.ts';
import type { ResolvedDelegatePolicy } from '../../admin/delegate-policy.ts';

function makePolicy(gatekeeperDefaultModel = 'gk-default'): ResolvedDelegatePolicy {
  return {
    version: 1,
    tiers: {
      gatekeeper: { defaultModel: gatekeeperDefaultModel, models: [gatekeeperDefaultModel] },
      runner: { defaultModel: 'run-default', models: ['run-default'] },
    },
    pricing: { 'gk-default': { input: 10, output: 40 } },
    budget: { perTurnAbsolute: 5 },
    brainLibrary: { deposit: true },
  };
}

describe('delegatePolicyMatches — 策略按值比较（POO-563 复查 P1）', () => {
  it('两侧同为 undefined（都没配置）算同值——stringify(undefined) === undefined', () => {
    expect(delegatePolicyMatches(undefined, undefined)).toBe(true);
  });

  it('一侧 undefined 一侧有值必然失配（配置出现 / 清除都是变更）', () => {
    expect(delegatePolicyMatches(makePolicy(), undefined)).toBe(false);
    expect(delegatePolicyMatches(undefined, makePolicy())).toBe(false);
  });

  it('同值不同身份 → 同值（生产 bug 形状：现读每次重解析返回新对象）', () => {
    const stored = makePolicy();
    // 模拟 getAdminDelegatePolicy 的现读：JSON 往返 = 同值、新身份、键序不变。
    const fresh = JSON.parse(JSON.stringify(stored)) as ResolvedDelegatePolicy;
    expect(fresh).not.toBe(stored);
    expect(delegatePolicyMatches(fresh, stored)).toBe(true);
    // 共享同一引用（恒等）当然也同值。
    expect(delegatePolicyMatches(stored, stored)).toBe(true);
  });

  it('任一档位的值不同 → 失配（defaultModel / models 清单 / 新增档）', () => {
    const stored = makePolicy();
    expect(delegatePolicyMatches(makePolicy('gk-updated'), stored)).toBe(false);
    const differentModels = JSON.parse(JSON.stringify(stored)) as ResolvedDelegatePolicy;
    differentModels.tiers.runner!.models = ['run-default', 'run-alt'];
    expect(delegatePolicyMatches(differentModels, stored)).toBe(false);
    const onlyGatekeeper = JSON.parse(JSON.stringify(stored)) as ResolvedDelegatePolicy;
    delete onlyGatekeeper.tiers.runner;
    expect(delegatePolicyMatches(onlyGatekeeper, stored)).toBe(false);
  });

  it('pricing / budget / brainLibrary 差异同样失配（策略整体按值）', () => {
    const stored = makePolicy();
    const differentPricing = JSON.parse(JSON.stringify(stored)) as ResolvedDelegatePolicy;
    const gkPricing = differentPricing.pricing!['gk-default']!;
    gkPricing.input = 11;
    expect(delegatePolicyMatches(differentPricing, stored)).toBe(false);
    const noBudget = JSON.parse(JSON.stringify(stored)) as ResolvedDelegatePolicy;
    delete noBudget.budget;
    expect(delegatePolicyMatches(noBudget, stored)).toBe(false);
    const noDeposit = JSON.parse(JSON.stringify(stored)) as ResolvedDelegatePolicy;
    delete noDeposit.brainLibrary;
    expect(delegatePolicyMatches(noDeposit, stored)).toBe(false);
  });
});
