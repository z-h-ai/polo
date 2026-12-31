/**
 * POO-260 U-C3 — 记忆内部记录（D13）：append-only ＋ 轮转 5MB×5 ＋ 反馈附件
 * 脱敏口径（只含 outcome/ids，不含 keywords 原文）＋ 永不抛错。
 *
 * isolated：模块加载前显式指到一次性配置目录（paths.ts 在加载时解析
 * CONFIG_DIR）。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const configRoot = mkdtempSync(join(tmpdir(), 'poo260-memory-log-'));
process.env.POLO_AI_CONFIG_DIR = configRoot;

import {
  appendMemoryLog,
  memoryLogFilePath,
  memoryLogDir,
  readMemoryLogEntries,
  readMemoryLogForFeedback,
  withMemoryLogCost,
  type MemoryLogEntry,
} from './internal-log.ts';

const SPACE = { accountId: 'acc-log', productSpaceId: 'space-log' };

function baseEntry(overrides: Partial<MemoryLogEntry> = {}): MemoryLogEntry {
  return {
    v: 1,
    ts: Date.now(),
    kind: 'capture',
    sessionId: 'sess-1',
    spaceKey: SPACE,
    outcome: 'captured',
    ...overrides,
  };
}

describe('append ＋ 读取往返', () => {
  it('写入的条目按 JSONL 读回，顺序与字段一致', () => {
    rmSync(memoryLogDir(), { recursive: true, force: true });
    appendMemoryLog(baseEntry({ outcome: 'captured', ids: ['e1'] }));
    appendMemoryLog(baseEntry({ kind: 'recall', outcome: 'injected', elapsedMs: 42 }));
    const entries = readMemoryLogEntries();
    expect(entries.length).toBe(2);
    expect(entries[0]?.outcome).toBe('captured');
    expect(entries[0]?.ids).toEqual(['e1']);
    expect(entries[1]?.kind).toBe('recall');
    expect(entries[1]?.elapsedMs).toBe(42);
  });
});

describe('反馈附件口径（D13 红线：不含 keywords 原文）', () => {
  it('按会话过滤；只含 ts/kind/outcome/ids；keywords/usage/cost/error/spaceKey 全部剥除', () => {
    rmSync(memoryLogDir(), { recursive: true, force: true });
    appendMemoryLog(baseEntry({
      sessionId: 'sess-keep',
      outcome: 'injected',
      ids: ['m1', 'm2'],
      keywords: ['周报', '接口方案'],
      usage: { inputTokens: 100 },
      cost: 0.001,
      pricingEstimated: true,
      error: 'oops',
    }));
    appendMemoryLog(baseEntry({ sessionId: 'sess-other', outcome: 'skipped', keywords: ['别的'] }));
    const feedback = readMemoryLogForFeedback('sess-keep');
    expect(feedback.length).toBe(1);
    expect(feedback[0]).toEqual({ ts: expect.any(Number), kind: 'capture', outcome: 'injected', ids: ['m1', 'm2'] });
    expect(JSON.stringify(feedback)).not.toContain('周报');
    expect(JSON.stringify(feedback)).not.toContain('接口方案');
    expect(JSON.stringify(feedback)).not.toContain('inputTokens');
    expect(JSON.stringify(feedback)).not.toContain('acc-log');
    // 空会话 id → 空。
    expect(readMemoryLogForFeedback('')).toEqual([]);
    expect(readMemoryLogForFeedback('sess-other').length).toBe(1);
  });
});

describe('轮转 5MB×5', () => {
  it('超过阈值后主文件转 .1，保留主文件＋.1..\\.4 共 5 个，老数据被挤出', () => {
    rmSync(memoryLogDir(), { recursive: true, force: true });
    const maxBytes = 400; // 测试注入的小阈值（产品路径 5MB）
    const big = 'x'.repeat(120);
    // 写 20 条（每条 >120 字节）触发多次轮转。
    for (let i = 0; i < 20; i++) {
      appendMemoryLog(baseEntry({ outcome: `rot-${i}`, ids: [big] }), { maxBytes });
    }
    expect(existsSync(memoryLogFilePath())).toBe(true);
    expect(existsSync(memoryLogFilePath(1))).toBe(true);
    expect(existsSync(memoryLogFilePath(4))).toBe(true);
    expect(existsSync(memoryLogFilePath(5))).toBe(false); // 主文件 + .1..\.4 = 5 个
    // 最早的条目已被挤出（rot-0 应不在任何文件里）。
    const outcomes = readMemoryLogEntries().map(e => e.outcome);
    expect(outcomes).not.toContain('rot-0');
    expect(outcomes).toContain('rot-19');
    // 当前主文件不超过一个阈值段。
    expect(readFileSync(memoryLogFilePath(), 'utf8').length).toBeLessThanOrEqual(400 + 300);
  });

  it('产品路径不注入 maxBytes 时不误轮转（远小于 5MB 的文件保持主文件）', () => {
    rmSync(memoryLogDir(), { recursive: true, force: true });
    appendMemoryLog(baseEntry({ outcome: 'no-rotate' }));
    expect(existsSync(memoryLogFilePath())).toBe(true);
    expect(existsSync(memoryLogFilePath(1))).toBe(false);
    // 轮转文件名族：memory-log.1.jsonl … memory-log.4.jsonl。
    expect(memoryLogFilePath(4)).toContain('memory-log.4.jsonl');
  });
});

describe('花费不变量（D13：cost 或 costSource 必居其一）', () => {
  it('无 cost → 显式 cost:null ＋ costSource:"unavailable"；有 cost → 无 unavailable 标记', () => {
    const withoutUsage = withMemoryLogCost(baseEntry());
    expect(withoutUsage.cost).toBeNull();
    expect(withoutUsage.costSource).toBe('unavailable');
    expect(withoutUsage.pricingEstimated).toBeUndefined();
    const withCost = withMemoryLogCost(baseEntry({ cost: 0.01, pricingEstimated: true }));
    expect(withCost.cost).toBe(0.01);
    expect(withCost.costSource).toBeUndefined();
    // 落盘行同样携带不变量。
    rmSync(memoryLogDir(), { recursive: true, force: true });
    appendMemoryLog(baseEntry());
    const line = JSON.parse(readFileSync(memoryLogFilePath(), 'utf8').trim()) as MemoryLogEntry;
    expect(line.cost).toBeNull();
    expect(line.costSource).toBe('unavailable');
  });

  it('review fix P2-②：NaN/∞ cost 与「取不到用量」同途——cost:null ＋ costSource:"unavailable"', () => {
    const nan = withMemoryLogCost(baseEntry({ cost: NaN }));
    expect(nan.cost).toBeNull();
    expect(nan.costSource).toBe('unavailable');
    const infinite = withMemoryLogCost(baseEntry({ cost: Number.POSITIVE_INFINITY }));
    expect(infinite.cost).toBeNull();
    expect(infinite.costSource).toBe('unavailable');
    // 落盘行不得出现「cost:null 却无 costSource」的破格形态。
    rmSync(memoryLogDir(), { recursive: true, force: true });
    appendMemoryLog(baseEntry({ cost: NaN }));
    const raw = readFileSync(memoryLogFilePath(), 'utf8').trim();
    expect(raw).toContain('"costSource":"unavailable"');
    const line = JSON.parse(raw) as MemoryLogEntry;
    expect(line.cost).toBeNull();
    expect(line.costSource).toBe('unavailable');
  });
});

describe('崩溃残行不吞下一条（review fix P2-①）', () => {
  it('末字节非 \\n 的半行之后追加：先补换行，下一条完整记录可读', () => {
    rmSync(memoryLogDir(), { recursive: true, force: true });
    mkdirSync(memoryLogDir(), { recursive: true });
    // 模拟崩溃中断：半行、无换行符（旧行为会把 good-1 拼进残行被整体吞掉）。
    writeFileSync(memoryLogFilePath(), '{"v":1,"ts":1,"kind":"recall","outcome":"inj', 'utf8');
    appendMemoryLog(baseEntry({ kind: 'recall', outcome: 'good-1' }));
    appendMemoryLog(baseEntry({ kind: 'recall', outcome: 'good-2' }));
    const outcomes = readMemoryLogEntries().map(e => e.outcome);
    expect(outcomes).toContain('good-1');
    expect(outcomes).toContain('good-2');
    // 残行本身仍被解析层静默跳过，不产出伪条目。
    expect(outcomes).not.toContain('inj');
  });

  it('空文件（0 字节）直接追加：首条记录不带头部换行且可读', () => {
    rmSync(memoryLogDir(), { recursive: true, force: true });
    appendMemoryLog(baseEntry({ outcome: 'first' }));
    const raw = readFileSync(memoryLogFilePath(), 'utf8');
    expect(raw.startsWith('\n')).toBe(false);
    expect(readMemoryLogEntries().map(e => e.outcome)).toEqual(['first']);
  });
});

describe('永不抛错（记忆模块抛错不影响回合收尾）', () => {
  it('损坏行被静默跳过；目录缺失时 append 自建；序列化失败被吞', () => {
    rmSync(memoryLogDir(), { recursive: true, force: true });
    mkdirSync(memoryLogDir(), { recursive: true });
    writeFileSync(memoryLogFilePath(), 'not-json\n{"ts":1,"kind":"skip","outcome":"x"}\n\n', 'utf8');
    const entries = readMemoryLogEntries();
    expect(entries.length).toBe(1);
    expect(entries[0]?.outcome).toBe('x');
    // 循环引用 → JSON.stringify 抛错 → append 整条吞掉，调用方无感。
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => appendMemoryLog(baseEntry({ usage: circular as MemoryLogEntry['usage'] }))).not.toThrow();
    // 读回仍只有那条有效记录（坏行与序列化失败都不产出条目）。
    expect(readMemoryLogEntries().length).toBe(1);
  });
});
