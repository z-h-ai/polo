/**
 * POO-533 — DELEGATE_RUNTIME 参数表（FR-24、BD-11）。
 */
import { describe, expect, it } from 'bun:test';
import {
  DELEGATE_RUNTIME_DEFAULTS,
  DELEGATE_RUNTIME_ENV,
  PRE_DELIVER_VERIFY_TIMEOUT_DEFAULT_MS,
  resolveDelegateRuntimeParams,
  resetDelegateRuntimeParamsCacheForTests,
} from '../delegate/runtime-params.ts';

describe('DELEGATE_RUNTIME 默认值', () => {
  it('默认值的大小关系自检在加载时成立（FR-24）', () => {
    // 核对脑子的时限 < worker 等核验的期限。
    expect(DELEGATE_RUNTIME_DEFAULTS.preDeliverCheckRunMs).toBeLessThan(PRE_DELIVER_VERIFY_TIMEOUT_DEFAULT_MS);
    expect(DELEGATE_RUNTIME_DEFAULTS.maxRunMs).toBeGreaterThan(DELEGATE_RUNTIME_DEFAULTS.preDeliverCheckRunMs);
    // smoke-1 后 queueWaitMs 联动 maxRunMs（≤），排队者至少等到一个槽位。
    expect(DELEGATE_RUNTIME_DEFAULTS.queueWaitMs).toBeLessThanOrEqual(DELEGATE_RUNTIME_DEFAULTS.maxRunMs);
    // 解析不抛。
    expect(() => resolveDelegateRuntimeParams({})).not.toThrow();
  });

  it('每个限额都有默认值（BD-11）', () => {
    for (const [key, value] of Object.entries(DELEGATE_RUNTIME_DEFAULTS)) {
      expect(typeof value).toBe('number');
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThan(0);
      void key;
    }
    expect(DELEGATE_RUNTIME_DEFAULTS.batchThreshold).toBe(3);
    expect(DELEGATE_RUNTIME_DEFAULTS.maxConcurrent).toBe(4);
    // smoke-1 后上调：600s 对「跑腿档＋max 思考＋工具循环」不够（阻塞 1a）。
    expect(DELEGATE_RUNTIME_DEFAULTS.maxRunMs).toBe(1_200_000);
    expect(DELEGATE_RUNTIME_DEFAULTS.preDeliverCheckRunMs).toBe(240_000);
    // 排队等待联动单槽占用（≤ maxRunMs），批量不再整批缺料。
    expect(DELEGATE_RUNTIME_DEFAULTS.queueWaitMs).toBe(1_200_000);
    expect(DELEGATE_RUNTIME_DEFAULTS.queueWaitMs).toBeLessThanOrEqual(DELEGATE_RUNTIME_DEFAULTS.maxRunMs);
    // 终审 F2（smoke-final 校准）：在途预留 ≥ 实测 gatekeeper max 思考脑子
    // 的真实总消耗 80,541 tok。
    expect(DELEGATE_RUNTIME_DEFAULTS.perBrainReserveTokens).toBe(81_000);
    expect(DELEGATE_RUNTIME_DEFAULTS.perBrainReserveTokens).toBeGreaterThanOrEqual(80_541);
    expect(DELEGATE_RUNTIME_DEFAULTS.resultMaxChars).toBe(12_000);
    expect(DELEGATE_RUNTIME_DEFAULTS.verifyRounds).toBe(2);
    expect(DELEGATE_RUNTIME_DEFAULTS.maxItemsPerBatch).toBe(500);
  });
});

describe('POLO_DELEGATE_RUNTIME_PARAMS 覆盖解析', () => {
  it('按类型校验：合法覆盖生效', () => {
    resetDelegateRuntimeParamsCacheForTests();
    const resolved = resolveDelegateRuntimeParams({
      [DELEGATE_RUNTIME_ENV]: JSON.stringify({ maxConcurrent: 2, queueWaitMs: 5000 }),
    });
    expect(resolved.maxConcurrent).toBe(2);
    expect(resolved.queueWaitMs).toBe(5000);
    expect(resolved.maxRunMs).toBe(DELEGATE_RUNTIME_DEFAULTS.maxRunMs);
    resetDelegateRuntimeParamsCacheForTests();
  });

  it('非法 JSON、未知键、非正数与错类型一律忽略并回落默认值', () => {
    resetDelegateRuntimeParamsCacheForTests();
    const bad = resolveDelegateRuntimeParams({ [DELEGATE_RUNTIME_ENV]: '{not json' });
    expect(bad).toEqual(DELEGATE_RUNTIME_DEFAULTS);
    resetDelegateRuntimeParamsCacheForTests();
    const unknown = resolveDelegateRuntimeParams({
      [DELEGATE_RUNTIME_ENV]: JSON.stringify({ noSuchKey: 1, maxRunMs: -5, resultMaxChars: 'x' }),
    });
    expect(unknown).toEqual(DELEGATE_RUNTIME_DEFAULTS);
    resetDelegateRuntimeParamsCacheForTests();
  });
});
