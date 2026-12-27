/**
 * POO-533 — DELEGATE_RUNTIME 参数表（FR-24、BD-11）。
 *
 * POO-553（2026-12-26 用户裁定）：四类硬限制（并发/排队、单脑墙钟、
 * 花费闸、自动化并发上限）已撤——原七个限额键（maxConcurrent、maxRunMs、
 * queueWaitMs、relativeBudgetK、relativeBudgetFloorTokens、
 * absoluteBudgetTokens、perBrainReserveTokens）不再存在，覆盖解析把它们
 * 按未知键忽略；本测试钉住「撤除后不可经环境复活」。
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
  it('默认值的大小关系自检在加载时成立（FR-24：核对时限 < worker 核验期限）', () => {
    // 核对脑子的时限 < worker 等核验的期限。
    expect(DELEGATE_RUNTIME_DEFAULTS.preDeliverCheckRunMs).toBeLessThan(PRE_DELIVER_VERIFY_TIMEOUT_DEFAULT_MS);
    // 解析不抛。
    expect(() => resolveDelegateRuntimeParams({})).not.toThrow();
  });

  it('保留参数都有默认值（BD-11）；限额键已不存在（POO-553）', () => {
    for (const [key, value] of Object.entries(DELEGATE_RUNTIME_DEFAULTS)) {
      expect(typeof value).toBe('number');
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThan(0);
      void key;
    }
    expect(DELEGATE_RUNTIME_DEFAULTS.batchThreshold).toBe(3);
    expect(DELEGATE_RUNTIME_DEFAULTS.preDeliverCheckRunMs).toBe(240_000);
    expect(DELEGATE_RUNTIME_DEFAULTS.resultMaxChars).toBe(12_000);
    expect(DELEGATE_RUNTIME_DEFAULTS.verifyRounds).toBe(2);
    expect(DELEGATE_RUNTIME_DEFAULTS.maxItemsPerBatch).toBe(500);
    // POO-556 脑库（POO-554）：沉淀触发器与目录预算的默认值（Plan §2.2/§3）。
    expect(DELEGATE_RUNTIME_DEFAULTS.libraryBatchMinCompleted).toBe(5);
    expect(DELEGATE_RUNTIME_DEFAULTS.libraryRepeatMinSessions).toBe(3);
    expect(DELEGATE_RUNTIME_DEFAULTS.libraryRepeatMinCompleted).toBe(6);
    expect(DELEGATE_RUNTIME_DEFAULTS.libraryWindowDays).toBe(30);
    expect(DELEGATE_RUNTIME_DEFAULTS.libraryCatalogMaxBytes).toBe(2048);
    // POO-553：四类硬限制的键已从表里撤除。
    const keys = Object.keys(DELEGATE_RUNTIME_DEFAULTS);
    for (const removed of ['maxConcurrent', 'maxRunMs', 'queueWaitMs', 'relativeBudgetK', 'relativeBudgetFloorTokens', 'absoluteBudgetTokens', 'perBrainReserveTokens']) {
      expect(keys).not.toContain(removed);
    }
  });
});

describe('POLO_DELEGATE_RUNTIME_PARAMS 覆盖解析', () => {
  it('按类型校验：合法覆盖生效', () => {
    resetDelegateRuntimeParamsCacheForTests();
    const resolved = resolveDelegateRuntimeParams({
      [DELEGATE_RUNTIME_ENV]: JSON.stringify({ preDeliverCheckRunMs: 120_000 }),
    });
    expect(resolved.preDeliverCheckRunMs).toBe(120_000);
    resetDelegateRuntimeParamsCacheForTests();
  });

  it('非法 JSON、未知键、非正数与错类型一律忽略并回落默认值', () => {
    resetDelegateRuntimeParamsCacheForTests();
    const bad = resolveDelegateRuntimeParams({ [DELEGATE_RUNTIME_ENV]: '{not json' });
    expect(bad).toEqual(DELEGATE_RUNTIME_DEFAULTS);
    resetDelegateRuntimeParamsCacheForTests();
    const unknown = resolveDelegateRuntimeParams({
      [DELEGATE_RUNTIME_ENV]: JSON.stringify({ noSuchKey: 1, resultMaxChars: -5, preDeliverCheckRunMs: 'x' }),
    });
    expect(unknown).toEqual(DELEGATE_RUNTIME_DEFAULTS);
    resetDelegateRuntimeParamsCacheForTests();
  });

  it('POO-553：已撤限额键按未知键忽略——不可经环境复活', () => {
    resetDelegateRuntimeParamsCacheForTests();
    const resolved = resolveDelegateRuntimeParams({
      [DELEGATE_RUNTIME_ENV]: JSON.stringify({
        maxConcurrent: 2,
        maxRunMs: 5000,
        queueWaitMs: 5000,
        relativeBudgetK: 99,
        relativeBudgetFloorTokens: 9,
        absoluteBudgetTokens: 9,
        perBrainReserveTokens: 9,
      }),
    });
    expect(resolved).toEqual(DELEGATE_RUNTIME_DEFAULTS);
    resetDelegateRuntimeParamsCacheForTests();
  });

  it('POO-556：脑库 5 键可经环境覆盖（同类型校验）', () => {
    resetDelegateRuntimeParamsCacheForTests();
    const resolved = resolveDelegateRuntimeParams({
      [DELEGATE_RUNTIME_ENV]: JSON.stringify({
        libraryBatchMinCompleted: 4,
        libraryRepeatMinSessions: 2,
        libraryRepeatMinCompleted: 5,
        libraryWindowDays: 14,
        libraryCatalogMaxBytes: 1024,
      }),
    });
    expect(resolved.libraryBatchMinCompleted).toBe(4);
    expect(resolved.libraryRepeatMinSessions).toBe(2);
    expect(resolved.libraryRepeatMinCompleted).toBe(5);
    expect(resolved.libraryWindowDays).toBe(14);
    expect(resolved.libraryCatalogMaxBytes).toBe(1024);
    resetDelegateRuntimeParamsCacheForTests();
    // 非正数与错类型照常忽略回落默认值。
    const bad = resolveDelegateRuntimeParams({
      [DELEGATE_RUNTIME_ENV]: JSON.stringify({ libraryBatchMinCompleted: 0, libraryWindowDays: 'x' }),
    });
    expect(bad).toEqual(DELEGATE_RUNTIME_DEFAULTS);
    resetDelegateRuntimeParamsCacheForTests();
  });
});
