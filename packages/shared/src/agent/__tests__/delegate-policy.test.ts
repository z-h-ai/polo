/**
 * POO-533 — delegatePolicy 宽松解析与个人连接映射。
 */
import { describe, expect, it } from 'bun:test';
import {
  hasAnyTierConfigured,
  isTierConfigured,
  mapPersonalConnectionToDelegatePolicy,
  parseDelegatePolicy,
} from '../../admin/delegate-policy.ts';

describe('parseDelegatePolicy — 宽松解析', () => {
  const VALID = {
    version: 1,
    tiers: {
      gatekeeper: { defaultModel: 'gk', models: ['gk', 'gk2'] },
      runner: { defaultModel: 'run', models: ['run'] },
    },
    pricing: { gk: { input: 10, output: 40 } },
    budget: { perTurnAbsolute: 5 },
  };

  it('合法策略解析成功', () => {
    const parsed = parseDelegatePolicy(VALID);
    expect(parsed).toBeDefined();
    expect(parsed?.tiers.gatekeeper?.defaultModel).toBe('gk');
    expect(parsed?.pricing?.gk).toEqual({ input: 10, output: 40 });
    expect(parsed?.budget?.perTurnAbsolute).toBe(5);
  });

  it('字段缺失 / 非对象 / 版本不对 / tiers 非对象 → undefined（= 没配置）', () => {
    expect(parseDelegatePolicy(undefined)).toBeUndefined();
    expect(parseDelegatePolicy(null)).toBeUndefined();
    expect(parseDelegatePolicy('x')).toBeUndefined();
    expect(parseDelegatePolicy({})).toBeUndefined();
    expect(parseDelegatePolicy({ version: 2, tiers: {} })).toBeUndefined();
    expect(parseDelegatePolicy({ version: 1 })).toBeUndefined();
    expect(parseDelegatePolicy({ version: 1, tiers: 'x' })).toBeUndefined();
  });

  it('某档形状不合法 → 整体 undefined（不半解析）', () => {
    expect(parseDelegatePolicy({
      version: 1,
      tiers: { gatekeeper: { defaultModel: '', models: ['gk'] } },
    })).toBeUndefined();
    expect(parseDelegatePolicy({
      version: 1,
      tiers: { runner: { defaultModel: 'run', models: 'nope' } },
    })).toBeUndefined();
  });

  it('空清单的档视为未配置；两档都空 → undefined', () => {
    const parsed = parseDelegatePolicy({
      version: 1,
      tiers: { gatekeeper: { defaultModel: 'gk', models: [] }, runner: { defaultModel: 'run', models: ['run'] } },
    });
    expect(parsed?.tiers.gatekeeper).toBeUndefined();
    expect(parsed?.tiers.runner?.models).toEqual(['run']);
    expect(parseDelegatePolicy({ version: 1, tiers: { gatekeeper: { defaultModel: 'gk', models: [] } } })).toBeUndefined();
  });

  it('pricing / budget 形状不合法 → undefined', () => {
    expect(parseDelegatePolicy({ ...VALID, pricing: { gk: { input: 'x', output: 1 } } })).toBeUndefined();
    expect(parseDelegatePolicy({ ...VALID, budget: { perTurnAbsolute: -1 } })).toBeUndefined();
  });

  it('tagCondition 形状（calling payload）按未配置档处理，两档都没有 → undefined', () => {
    expect(parseDelegatePolicy({
      version: 1,
      tiers: { gatekeeper: { tagCondition: 'gatekeeper', defaultModel: 'gk' } },
    })).toBeUndefined();
  });

  it('isTierConfigured / hasAnyTierConfigured', () => {
    const parsed = parseDelegatePolicy(VALID)!;
    expect(isTierConfigured(parsed, 'gatekeeper')).toBe(true);
    expect(hasAnyTierConfigured(parsed)).toBe(true);
    expect(hasAnyTierConfigured(undefined)).toBe(false);
    expect(hasAnyTierConfigured(parseDelegatePolicy({ version: 1, tiers: { runner: { defaultModel: 'r', models: ['r'] } } }))).toBe(true);
  });

  // POO-556 脑库：brainLibrary 沉淀开关（运营不配即关，产品裁决 1）。
  describe('brainLibrary 开关 — 宽松解析', () => {
    it('deposit: true 解析为开', () => {
      const parsed = parseDelegatePolicy({ ...VALID, brainLibrary: { deposit: true } });
      expect(parsed?.brainLibrary).toEqual({ deposit: true });
    });

    it('非 true 即关：false / 缺键 / 字符串 / 数字都不带开关字段', () => {
      expect(parseDelegatePolicy({ ...VALID, brainLibrary: { deposit: false } })?.brainLibrary).toBeUndefined();
      expect(parseDelegatePolicy(VALID)?.brainLibrary).toBeUndefined();
      expect(parseDelegatePolicy({ ...VALID, brainLibrary: { deposit: 'yes' } })?.brainLibrary).toBeUndefined();
      expect(parseDelegatePolicy({ ...VALID, brainLibrary: { deposit: 1 } })?.brainLibrary).toBeUndefined();
      expect(parseDelegatePolicy({ ...VALID, brainLibrary: {} })?.brainLibrary).toBeUndefined();
    });

    it('非法形状当缺失：不拖垮策略其余部分（tiers/pricing/budget 照常解析）', () => {
      for (const badBrainLibrary of ['x', 3, [], null]) {
        const parsed = parseDelegatePolicy({ ...VALID, brainLibrary: badBrainLibrary });
        expect(parsed).toBeDefined();
        expect(parsed?.tiers.gatekeeper?.defaultModel).toBe('gk');
        expect(parsed?.pricing?.gk).toEqual({ input: 10, output: 40 });
        expect(parsed?.budget?.perTurnAbsolute).toBe(5);
      }
      // 对象形状 + deposit === true 才解析为开。
      expect(parseDelegatePolicy({ ...VALID, brainLibrary: { deposit: true } })?.brainLibrary).toEqual({ deposit: true });
    });

    it('卡 B 审查补：对象带多余键时只取 deposit——多余键丢弃、开关照常开、其余策略不拖垮', () => {
      const parsed = parseDelegatePolicy({ ...VALID, brainLibrary: { deposit: true, futureFlag: 'x', nested: { a: 1 } } });
      // 取值断言：投影成精确的 { deposit: true }（多余键不进解析结果）。
      expect(parsed?.brainLibrary).toEqual({ deposit: true });
      expect(parsed?.tiers.gatekeeper?.defaultModel).toBe('gk');
      expect(parsed?.pricing?.gk).toEqual({ input: 10, output: 40 });
      expect(parsed?.budget?.perTurnAbsolute).toBe(5);
      // 多余键 + deposit 非 true 仍是关。
      expect(parseDelegatePolicy({ ...VALID, brainLibrary: { deposit: false, futureFlag: 'x' } })?.brainLibrary).toBeUndefined();
    });
  });
});

describe('个人空间自带连接的映射（不经网关）', () => {
  it('userDefined3Tier：把关=第 1 个，跑腿=第 3 个，清单=全部 models', () => {
    const mapped = mapPersonalConnectionToDelegatePolicy({
      modelSelectionMode: 'userDefined3Tier',
      models: ['best', 'balanced', 'fastest'],
    });
    expect(mapped?.tiers.gatekeeper).toEqual({ defaultModel: 'best', models: ['best', 'balanced', 'fastest'] });
    expect(mapped?.tiers.runner).toEqual({ defaultModel: 'fastest', models: ['best', 'balanced', 'fastest'] });
  });

  it('userDefined3Tier 数组不足三个时跑腿档缺省（R1 升档顶上）', () => {
    const mapped = mapPersonalConnectionToDelegatePolicy({
      modelSelectionMode: 'userDefined3Tier',
      models: ['best', 'balanced'],
    });
    expect(mapped?.tiers.gatekeeper).toBeDefined();
    expect(mapped?.tiers.runner).toBeUndefined();
  });

  it('automaticallySyncedFromProvider：把关=defaultModel，跑腿=miniModel', () => {
    const mapped = mapPersonalConnectionToDelegatePolicy({
      modelSelectionMode: 'automaticallySyncedFromProvider',
      models: ['m1', 'm2'],
      defaultModel: 'm1',
      miniModel: 'm2',
    });
    expect(mapped?.tiers.gatekeeper?.defaultModel).toBe('m1');
    expect(mapped?.tiers.runner?.defaultModel).toBe('m2');
  });

  it('没标注 → undefined（按没配置处理，Q13）', () => {
    expect(mapPersonalConnectionToDelegatePolicy({ models: ['m1'] })).toBeUndefined();
    expect(mapPersonalConnectionToDelegatePolicy({ modelSelectionMode: 'unknown', models: ['m1'] })).toBeUndefined();
    expect(mapPersonalConnectionToDelegatePolicy({ modelSelectionMode: 'userDefined3Tier' })).toBeUndefined();
  });
});
