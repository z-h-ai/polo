/**
 * POO-533 — 内部记录（RC-01）与诊断事件（不带任务文本）。
 */
import { describe, expect, it } from 'bun:test';
import {
  parseDelegateLogLine,
  serializeDelegateLogEntry,
  summarizeForLog,
  DELEGATE_TASK_SUMMARY_CHARS,
  DELEGATE_RETURN_SUMMARY_CHARS,
  DELEGATE_ATTACHMENT_MAX_ENTRIES,
  DELEGATE_ATTACHMENT_MAX_BYTES,
  buildDelegateRecordsAttachment,
  recordDelegateLogEntryForFeedback,
  getRecentDelegateLogEntriesForFeedback,
  resetDelegateFeedbackRingForTests,
  type DelegateLogEntry,
} from '../delegate/log.ts';

const TASK = '找出这份合同里的风险条款并附原文。'.repeat(40);

describe('delegate-log.jsonl 一条一字段（RC-01）', () => {
  const entry: DelegateLogEntry = {
    v: 1,
    delegateId: 'delegate-1',
    parentToolUseId: 'parent-1',
    turnId: 'turn-1',
    batchId: 'batch-1',
    item: { index: 2, total: 12, label: 'contract-02' },
    kind: 'delegate',
    title: '劳动合同-02.pdf',
    taskSummary: summarizeForLog(TASK, DELEGATE_TASK_SUMMARY_CHARS),
    tierRequested: 'runner',
    tierResolved: 'gatekeeper',
    upgrade: true,
    capability: 'write',
    modelRequested: undefined,
    modelActual: 'actual-model-id',
    usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150 },
    cost: { input: 0.001, output: 0.002, total: 0.003 },
    pricingEstimated: false,
    status: 'completed',
    progress: { done: 1, total: 1 },
    returnSummary: summarizeForLog('结论与出处', DELEGATE_RETURN_SUMMARY_CHARS),
    evidenceCount: 2,
    uncertainCount: 1,
    startedAt: 1_000,
    durationMs: 2_000,
  };

  it('字段齐全：关联/请求侧/解析侧/计量/结果（RC-01）', () => {
    expect(entry.delegateId).toBe('delegate-1');
    expect(entry.kind).toBe('delegate');
    expect(entry.tierRequested).toBe('runner');
    expect(entry.tierResolved).toBe('gatekeeper');
    expect(entry.upgrade).toBe(true);
    // POO-553 第二裁定：内部记录带工具面档位。
    expect(entry.capability).toBe('write');
    expect(entry.modelActual).toBe('actual-model-id');
    expect(entry.usage?.totalTokens).toBe(150);
    expect(entry.cost?.total).toBe(0.003);
    expect(entry.evidenceCount).toBe(2);
    expect(entry.durationMs).toBe(2000);
  });

  it('taskSummary / returnSummary 按上限截断', () => {
    expect(entry.taskSummary!.length).toBeLessThanOrEqual(DELEGATE_TASK_SUMMARY_CHARS + 1);
    expect(entry.returnSummary!.length).toBeLessThanOrEqual(DELEGATE_RETURN_SUMMARY_CHARS + 1);
  });

  it('JSONL 序列化与解析互逆；坏行返回 undefined 不抛', () => {
    const line = serializeDelegateLogEntry(entry);
    const parsed = parseDelegateLogLine(line);
    expect(parsed?.delegateId).toBe('delegate-1');
    expect(parsed?.status).toBe('completed');
    expect(parseDelegateLogLine('not json')).toBeUndefined();
    expect(parseDelegateLogLine('{"no":"required fields"}')).toBeUndefined();
  });

  it('POO-553 第二裁定：capability 进附件条目（内部记录字段不裁剪）', () => {
    const attachment = buildDelegateRecordsAttachment({ entries: [entry], redact: (t) => t });
    expect(attachment.entries[0]!.capability).toBe('write');
    expect(attachment.ndjson).toContain('"capability":"write"');
  });

  // POO-609（C2，SA-C2-10）：附件白名单加 agentSource（类别枚举）与
  // toolCalls（整数计数）；`agent` 名、`agentId` 与 `tools` 清单不进附件
  // ——外发内容边界：只发枚举与次数，不发名字与任何自由文本。
  it('POO-609：agentSource 与 toolCalls 进附件；agent 名/agentId/tools 清单不进附件', () => {
    const withSource: DelegateLogEntry = {
      ...entry,
      agent: '「探查」具名条目名',
      agentId: 'usr_deadbeef01',
      agentSource: 'user',
      tools: ['read', 'grep', 'find', 'ls', 'bash'],
      toolCalls: { bash: 1, read: 2, proxy: 3 },
    };
    const attachment = buildDelegateRecordsAttachment({ entries: [withSource], redact: (t) => t });
    expect(attachment.entries[0]!.agentSource).toBe('user');
    expect(attachment.entries[0]!.toolCalls).toEqual({ bash: 1, read: 2, proxy: 3 });
    expect(attachment.ndjson).toContain('"agentSource":"user"');
    expect(attachment.ndjson).toContain('"toolCalls":{"bash":1,"read":2,"proxy":3}');
    // 名字与 id 不外发：序列化行里既无键也无值。
    expect(attachment.ndjson).not.toContain('"agent"');
    expect(attachment.ndjson).not.toContain('"agentId"');
    expect(attachment.ndjson).not.toContain('usr_deadbeef01');
    expect(attachment.ndjson).not.toContain('「探查」具名条目名');
    expect(attachment.ndjson).not.toContain('"tools"');
  });

  it('POO-609：无 agentSource/toolCalls 的记录不产生空键（可选字段缺省即缺键）', () => {
    const attachment = buildDelegateRecordsAttachment({ entries: [entry], redact: (t) => t });
    expect(attachment.entries[0]!.agentSource).toBeUndefined();
    expect(attachment.entries[0]!.toolCalls).toBeUndefined();
    expect(attachment.ndjson).not.toContain('agentSource');
    expect(attachment.ndjson).not.toContain('toolCalls');
  });

  // POO-609（审查 R4）：出站的 toolCalls 键过词表（七种内建名 + 'proxy'），
  // 非法计数值一并剥掉——日志行可能来自磁盘（手改/旧版本），协议外键不出
  // 附件；全部非法＝不带键（不产生空键）。
  it('审查 R4：toolCalls 出附件前过键词表——协议外键与非有限计数剥掉', () => {
    const dirty: DelegateLogEntry = {
      ...entry,
      toolCalls: {
        bash: 2,
        proxy: 1,
        evil: 9,
        read: Number.NaN,
        write: -3,
      } as unknown as DelegateLogEntry['toolCalls'],
    };
    const attachment = buildDelegateRecordsAttachment({ entries: [dirty], redact: (t) => t });
    expect(attachment.entries[0]!.toolCalls).toEqual({ bash: 2, proxy: 1 });
    expect(attachment.ndjson).toContain('"toolCalls":{"bash":2,"proxy":1}');
    expect(attachment.ndjson).not.toContain('evil');
    // 全部非法 → 不带键。
    const allBad: DelegateLogEntry = {
      ...entry,
      toolCalls: { evil: 1 } as unknown as DelegateLogEntry['toolCalls'],
    };
    const empty = buildDelegateRecordsAttachment({ entries: [allBad], redact: (t) => t });
    expect(empty.entries[0]!.toolCalls).toBeUndefined();
    expect(empty.ndjson).not.toContain('toolCalls');
  });
});

describe('诊断事件与反馈环（不带任务原文）', () => {
  it('进程内反馈环：只留最近 50 条，旧的去掉', () => {
    resetDelegateFeedbackRingForTests();
    for (let i = 0; i < 55; i++) {
      recordDelegateLogEntryForFeedback({ v: 1, delegateId: `d-${i}`, kind: 'delegate', status: 'completed', startedAt: i });
    }
    const ring = getRecentDelegateLogEntriesForFeedback();
    expect(ring.length).toBe(50);
    expect(ring[0]!.delegateId).toBe('d-5');
    expect(ring[49]!.delegateId).toBe('d-54');
    resetDelegateFeedbackRingForTests();
  });

  it('附件条数上限与字节上限的常量与规格一致（M8）', () => {
    expect(DELEGATE_ATTACHMENT_MAX_ENTRIES).toBe(50);
    expect(DELEGATE_ATTACHMENT_MAX_BYTES).toBe(24 * 1024);
  });

  it('附件条目不含任务原文（taskSummary / returnSummary 不带）', () => {
    resetDelegateFeedbackRingForTests();
    recordDelegateLogEntryForFeedback({
      v: 1, delegateId: 'd', kind: 'delegate', status: 'completed', startedAt: 1,
      title: 't', taskSummary: 'SECRET TASK', returnSummary: 'SECRET RETURN',
    });
    const attachment = buildDelegateRecordsAttachment({ entries: getRecentDelegateLogEntriesForFeedback(), redact: (t) => t });
    expect(attachment!.ndjson).not.toContain('SECRET TASK');
    expect(attachment!.ndjson).not.toContain('SECRET RETURN');
    resetDelegateFeedbackRingForTests();
  });
});
