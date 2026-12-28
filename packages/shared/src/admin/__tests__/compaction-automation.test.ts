/**
 * POO-568 A0 — compactionAutomation 宽松解析（运营不配即关）。
 */
import { describe, expect, it } from 'bun:test';
import { parseCompactionAutomation } from '../compaction-automation.ts';

describe('parseCompactionAutomation — 只有 === true 才算开', () => {
  it('四种基本输入：true 开；false / 缺失 / 类型错全关', () => {
    expect(parseCompactionAutomation(true)).toBe(true);
    expect(parseCompactionAutomation(false)).toBe(false);
    expect(parseCompactionAutomation(undefined)).toBe(false);
    expect(parseCompactionAutomation('true')).toBe(false);
  });

  it('其余形状一律关：数字 / 对象 / 数组 / null', () => {
    expect(parseCompactionAutomation(1)).toBe(false);
    expect(parseCompactionAutomation({ enabled: true })).toBe(false);
    expect(parseCompactionAutomation([true])).toBe(false);
    expect(parseCompactionAutomation(null)).toBe(false);
  });
});
