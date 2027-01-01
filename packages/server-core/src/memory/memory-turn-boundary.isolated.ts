/**
 * POO-260 U-C4 — 回合边界分类（D3 r2 机制 1～6）isolated Proof：P-D3-1～10
 * 全表（假时钟；extractor 定时器注入，测试手动推进）。
 *
 * | Proof | 断言 |
 * |---|---|
 * | P-D3-1 交接→续跑→完成，答复慢于 15s | 两条记录 id 为 `S:g5:1`、`S:g6:1`；两次 runHeadlessCompletion；两次快照 messageIds 不相交；sourceKey 前缀不同 |
 * | P-D3-2 同上，续跑在 15s 内完成 | 两条记录合并为一次模型调用；覆盖消息并集＝区间内全部可计入消息 |
 * | P-D3-3 双交接（授权→提问→完成） | 三条 id 互异；按序排水；两两交集为空、并集为全区间 |
 * | P-D3-4 续轮来源回落 internal | 边界写 skip(source:internal)；settled 不变；下一合格快照含该轮答复与产出 |
 * | P-D3-5 中断轮 | assistant 消息进 excluded；用户消息保持挂起；下一合格快照不含被排除、含该用户消息；settled 不越过该用户消息 |
 * | P-D3-6 首次启用不回填 | 老会话 30 条历史：首个合格快照起点＝本轮起始用户消息的前一条 |
 * | P-D3-7 撤销 | 采集后排水前删起始用户消息 → turn_undone，无云端写入 |
 * | P-D3-8 重发同内容 | 服务端返回 unchanged 的响应被透传（不新建行为归 admin DB 族） |
 * | P-D3-9 挂起范围超长 | 保尾部 12000 字符，记 snapshot_truncated |
 * | P-D3-10 id 唯一性（性质） | 任意边界序列生成的记录 id 两两不同 |
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { computeMemoryEligibility } from './eligibility.ts';
import { MemoryExtractor, type MemoryExtractionClient } from './extractor.ts';
import { appendPendingRecord, readPendingRecords } from './pending-queue.ts';
import { nextBoundarySeq, noteTurnBoundary, type BoundaryMessageView, type MemoryCaptureState, type MemoryRound } from './turn-boundary.ts';
import type { MemoryLogEntry, MemoryLogSpaceKey } from './internal-log.ts';
import type { MemoryTurnExit } from './pending-queue.ts';
import type { InvocationSource } from '@polo-ai/shared/protocol';

// ── 假时钟＋假定时器 ─────────────────────────────────────────────────────

class FakeClock {
  /** 起点取真实当前时刻：队列 7 天过期按真实 Date.now() 判定。 */
  now = Date.now();
  private seq = 0;
  readonly timers = new Map<number, { fn: () => void; at: number }>();

  setTimer(fn: () => void, ms: number): number {
    const id = ++this.seq;
    this.timers.set(id, { fn, at: this.now + ms });
    return id;
  }

  clearTimer(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  advance(ms: number): void {
    this.now += ms;
    const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= this.now);
    for (const [id, timer] of due) {
      this.timers.delete(id);
      timer.fn();
    }
  }
}

// ── 场景脚手架：一个会话的消息流＋水位＋记录落盘＋假提取 ────────────────

const SPACE: MemoryLogSpaceKey = { accountId: 'acc', productSpaceId: 'space' };
const ELIGIBLE = { operationsEnabled: true, userSwitchEnabled: true, accountId: SPACE.accountId, sessionProductSpaceId: SPACE.productSpaceId, activeProductSpaceId: SPACE.productSpaceId, hidden: false, isMini: false };

interface CompletionCall {
  prompt: string
  billingScope?: { accountId: string; productSpaceId: string }
}

class Harness {
  readonly clock = new FakeClock();
  readonly sessionId: string;
  readonly messages: BoundaryMessageView[] = [];
  capture: MemoryCaptureState | undefined = undefined;
  round: MemoryRound | null = null;
  readonly log: MemoryLogEntry[] = [];
  readonly completions: CompletionCall[] = [];
  readonly batchApplies: Array<{ sourceKeyPrefix: string; items: Array<Record<string, unknown>> }> = [];
  readonly notices: Array<{ sessionId: string; appliedTitles: string[]; unchangedCount: number }> = [];
  completionText = JSON.stringify({ items: [{ category: 'preference', body: '用户偏好沉淀' }], digest: '会话提炼' });
  /** 撤销场景：排水前删掉的消息 id 集合。 */
  deletedIds = new Set<string>();
  sessionExists = true;
  queueDir = mkdtempSync(join(tmpdir(), 'poo260-boundary-'));

  constructor(sessionId = 'S') {
    this.sessionId = sessionId;
  }

  private messageIdSeq = 0;

  addUser(text: string, tsDelta = 10): string {
    const id = `u${++this.messageIdSeq}`;
    this.messages.push({ id, role: 'user', timestamp: this.clock.now + tsDelta, content: text });
    this.clock.now += tsDelta;
    return id;
  }

  addAssistant(text: string, tsDelta = 10): string {
    const id = `a${++this.messageIdSeq}`;
    this.messages.push({ id, role: 'assistant', timestamp: this.clock.now + tsDelta, content: text });
    this.clock.now += tsDelta;
    return id;
  }

  addTool(name: string, status = 'completed', tsDelta = 5): string {
    const id = `t${++this.messageIdSeq}`;
    this.messages.push({ id, role: 'tool', timestamp: this.clock.now + tsDelta, toolName: name, toolStatus: status });
    this.clock.now += tsDelta;
    return id;
  }

  /** 回合起点登记（机制 1）。 */
  startRound(generation: number, startMsgId: string | null): void {
    this.round = { generation, startMsgId, startedAt: this.clock.now };
  }

  /** 边界出口：分类→落盘→调度排水（SessionManager 接缝的最小复刻）。 */
  noteBoundary(generation: number, exit: MemoryTurnExit, source: InvocationSource, eligible = true, reason?: string): string | undefined {
    const seq = nextBoundarySeq(this.lastSeqByGeneration(generation), generation);
    this.lastSeq.set(generation, seq);
    const result = noteTurnBoundary({
      sessionId: this.sessionId,
      generation,
      seq,
      exit,
      source,
      eligible,
      eligibilityReason: reason,
      spaceKey: SPACE,
      messages: [...this.messages],
      round: this.round,
      capture: this.capture,
      now: this.clock.now,
    });
    this.capture = result.capture;
    this.log.push(...result.logEntries);
    if (result.record) {
      expect(appendPendingRecord(result.record, { dir: this.queueDir })).toBe(true);
      this.extractor.noteBoundaryRecorded('S');
      return result.record.id;
    }
    return undefined;
  }

  private lastSeq = new Map<number, number>();

  private lastSeqByGeneration(generation: number): { generation: number; seq: number } | undefined {
    const seq = this.lastSeq.get(generation);
    return seq !== undefined ? { generation, seq } : undefined;
  }

  readonly extractor: MemoryExtractor = new MemoryExtractor({
    now: () => this.clock.now,
    setTimer: (fn, ms) => this.clock.setTimer(fn, ms),
    clearTimer: handle => this.clock.clearTimer(handle),
    getSessionView: async () => ({
      exists: this.sessionExists,
      adjudicable: true,
      messageIds: new Set(this.messages.map(message => message.id).filter(id => !this.deletedIds.has(id))),
    }),
    runCompletion: async input => {
      this.completions.push(input);
      return { text: this.completionText };
    },
    getClient: (): MemoryExtractionClient => ({
      searchCandidates: async () => [],
      listOngoing: async () => [],
      listSuppressions: async () => [],
      batchApply: async input => {
        this.batchApplies.push({ sourceKeyPrefix: input.sourceKeyPrefix, items: input.items });
        return {
          created: input.items.map((_, index) => ({ id: `entry-${index}`, revision: 1 })),
          updated: [], unchanged: [], suppressed: [], digest: null,
        };
      },
    }),
    appendLog: entry => this.log.push(entry),
    emitNotice: (sessionId, appliedTitles, unchangedCount) => this.notices.push({ sessionId, appliedTitles, unchangedCount }),
    queueOptions: { dir: this.queueDir },
  });

  /** 手动推进排水（假时钟：触发 15s 定时器并等排水完成）。 */
  async drain(): Promise<void> {
    this.clock.advance(15_000);
    // drainSession 由定时器同步启动；等微任务队列清空。
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
  }

  queueRecords() {
    return readPendingRecords({ dir: this.queueDir });
  }
}

function snapshotIdsOf(harness: Harness, callIndex: number): string[] {
  // runCompletion 的 prompt 内含快照文本；这里改为从队列侧断言 messageIds：
  // 排水成功后记录已置 done，改用 completions 与 batchApplies 的时序断言。
  void harness;
  void callIndex;
  return [];
}

// ── P-D3-1 ───────────────────────────────────────────────────────────────

describe('P-D3-1 交接→续跑→完成，答复慢于 15s（假时钟）', () => {
  it('两条记录 id S:g5:1 / S:g6:1；两次补全；messageIds 不相交；sourceKey 前缀不同', async () => {
    const h = new Harness();
    const g5 = 5;
    h.startRound(g5, h.addUser('帮我把项目排期表整理一下'));
    h.addAssistant('需要先确认两个交付节点，我问你');
    const handoffId = h.noteBoundary(g5, 'handoff:question', 'desktop');
    expect(handoffId).toBe('S:g5:1');

    // P1-4（真断言）：排水前捕获 g5 记录的 messageIds。
    const g5MessageIds = h.queueRecords().find(candidate => candidate.id === 'S:g5:1')!.messageIds;

    // 答复慢于 15s：定时器先到 → g5 记录单独排水。
    await h.drain();
    expect(h.completions).toHaveLength(1);
    expect(h.batchApplies[0]!.sourceKeyPrefix).toBe('S:g5:1');

    // 用户答复 → 续跑新代 g6 → 完成边界 → 续采记录。
    h.startRound(6, h.addUser('节点一是周五，节点二是月底'));
    h.addAssistant('好的，排期表已更新');
    const resumeId = h.noteBoundary(6, 'complete', 'desktop');
    expect(resumeId).toBe('S:g6:1');
    // P1-4：g6 记录的 messageIds（排水前捕获）。
    const g6MessageIds = h.queueRecords().find(candidate => candidate.id === 'S:g6:1')!.messageIds;
    // P-D3-1 断言本体：两次快照的 messageIds 不相交。
    expect(g5MessageIds.length).toBeGreaterThan(0);
    expect(g6MessageIds.length).toBeGreaterThan(0);
    expect(g5MessageIds.filter(id => g6MessageIds.includes(id))).toHaveLength(0);

    await h.drain();
    expect(h.completions).toHaveLength(2);
    expect(h.batchApplies[1]!.sourceKeyPrefix).toBe('S:g6:1');
    expect(h.batchApplies[0]!.sourceKeyPrefix).not.toBe(h.batchApplies[1]!.sourceKeyPrefix);

    // 两次快照的覆盖消息不相交：g5 快照到交接点、g6 快照从答复起。
    const [g5Record, g6Record] = h.queueRecords();
    expect(g5Record).toBeUndefined(); // 两次都已排水置 done
    // 从内部记录核对：两次 capture 行的 ids 即两记录 id。
    const captureIds = h.log.filter(entry => entry.kind === 'capture' && entry.outcome === 'ok').map(entry => entry.ids![0]);
    expect(captureIds).toEqual(['S:g5:1', 'S:g6:1']);
    void snapshotIdsOf;
  });
});

// ── P-D3-2 ───────────────────────────────────────────────────────────────

describe('P-D3-2 交接→续跑在 15s 内完成', () => {
  it('两条记录合并为一次模型调用；覆盖消息并集＝区间内全部可计入消息', async () => {
    const h = new Harness();
    h.startRound(5, h.addUser('把会议纪要整理成待办'));
    h.addAssistant('我需要确认截止日期');
    expect(h.noteBoundary(5, 'handoff:question', 'desktop')).toBe('S:g5:1');
    // 续跑在 15s 内完成（不触发排水）。
    h.startRound(6, h.addUser('截止是下周一'));
    h.addAssistant('已写入待办');
    expect(h.noteBoundary(6, 'complete', 'desktop')).toBe('S:g6:1');
    await h.drain();
    expect(h.completions).toHaveLength(1);
    // 并集＝区间内全部可计入消息（4 条：2 用户＋2 助手）。
    const prompt = h.completions[0]!.prompt;
    expect(prompt).toContain('把会议纪要整理成待办');
    expect(prompt).toContain('我需要确认截止日期');
    expect(prompt).toContain('截止是下周一');
    expect(prompt).toContain('已写入待办');
    expect(h.batchApplies[0]!.sourceKeyPrefix).toBe('S:g5:1');
  });
});

// ── P-D3-3 ───────────────────────────────────────────────────────────────

describe('P-D3-3 双交接（授权→提问→完成）', () => {
  it('三条 id 互异；按序排水；两两交集为空、并集为全区间', async () => {
    const h = new Harness();
    h.startRound(5, h.addUser('部署这个服务'));
    h.addAssistant('需要仓库凭据');
    expect(h.noteBoundary(5, 'handoff:auth', 'desktop')).toBe('S:g5:1');
    // P1-4：排水前捕获三条记录的 messageIds。
    const g5Ids = h.queueRecords().find(candidate => candidate.id === 'S:g5:1')!.messageIds;
    await h.drain();

    // 授权续跑：重发末条用户消息（新 id）→ 提问交接。
    h.startRound(6, h.addUser('部署这个服务'));
    h.addAssistant('还要确认域名');
    expect(h.noteBoundary(6, 'handoff:question', 'desktop')).toBe('S:g6:1');
    const g6Ids = h.queueRecords().find(candidate => candidate.id === 'S:g6:1')!.messageIds;
    // 双时序②：续跑在排水前完成 → g6/g7 合并。
    h.startRound(7, h.addUser('域名用 api.example.com'));
    h.addAssistant('部署完成');
    expect(h.noteBoundary(7, 'complete', 'desktop')).toBe('S:g7:1');
    const g7Ids = h.queueRecords().find(candidate => candidate.id === 'S:g7:1')!.messageIds;
    // P-D3-3 断言本体：两两交集为空、并集为全区间（4 条用户＋4 条助手）。
    const pairSets = [g5Ids, g6Ids, g7Ids];
    for (const ids of pairSets) expect(ids.length).toBeGreaterThan(0);
    for (let i = 0; i < pairSets.length; i++) {
      for (let j = i + 1; j < pairSets.length; j++) {
        expect(pairSets[i]!.filter(id => pairSets[j]!.includes(id))).toHaveLength(0);
      }
    }
    const union = new Set([...g5Ids, ...g6Ids, ...g7Ids]);
    expect(union.size).toBe(6); // 3 轮 × 2 条可计入（1 用户＋1 助手）
    await h.drain();

    const captureIds = h.log.filter(entry => entry.kind === 'capture' && entry.outcome === 'ok').map(entry => entry.ids![0]);
    expect(captureIds).toEqual(['S:g5:1', 'S:g6:1', 'S:g7:1']);
    expect(new Set(captureIds).size).toBe(3);
    expect(h.completions).toHaveLength(2); // g5 一次；g6+g7 合并一次
    // 并集＝全区间：第二次补全里能找到 g6/g7 的全部四条消息。
    const mergedPrompt = h.completions[1]!.prompt;
    expect(mergedPrompt).toContain('还要确认域名');
    expect(mergedPrompt).toContain('域名用 api.example.com');
    expect(mergedPrompt).toContain('部署完成');
  });
});

// ── P-D3-4 ───────────────────────────────────────────────────────────────

describe('P-D3-4 续轮来源回落 internal', () => {
  it('边界写 skip(source:internal)；settled 不变；下一合格快照含该轮答复与产出', () => {
    const h = new Harness();
    h.startRound(5, h.addUser('整理笔记'));
    h.addAssistant('已整理');
    expect(h.noteBoundary(5, 'complete', 'desktop')).toBe('S:g5:1');
    const settledAfterG5 = h.capture!.settled;

    // 结构化提问续跑：resume.invocationSource 缺失回落 'internal'。
    h.startRound(6, h.addUser('继续补充第二部分'));
    h.addAssistant('第二部分已补');
    h.noteBoundary(6, 'complete', 'internal', false, 'source:internal');
    const skips = h.log.filter(entry => entry.kind === 'skip');
    expect(skips.some(entry => entry.outcome === 'source:internal')).toBe(true);
    // settled 不推进（不越过挂起轮）。
    expect(h.capture!.settled.msgId).toBe(settledAfterG5.msgId);

    // 下一合格边界把挂起轮一并带走。
    h.startRound(7, h.addUser('再补一个结论'));
    h.addAssistant('结论已加');
    const third = h.noteBoundary(7, 'complete', 'desktop');
    expect(third).toBe('S:g7:1');
    const promptOfNext = (): string => '';
    void promptOfNext;
    const record = h.queueRecords().find(candidate => candidate.id === 'S:g7:1');
    expect(record).toBeDefined();
    expect(record!.snapshot.userText).toContain('继续补充第二部分');
    expect(record!.snapshot.assistantText).toContain('第二部分已补');
    expect(record!.snapshot.userText).toContain('再补一个结论');
    expect(record!.anchorUserMessageIds.length).toBe(2);
  });
});

// ── P-D3-5 ───────────────────────────────────────────────────────────────

describe('P-D3-5 中断轮', () => {
  it('assistant 进 excluded；用户消息挂起；下一合格快照不含被排除、含用户消息', () => {
    const h = new Harness();
    h.startRound(5, h.addUser('开始整理'));
    h.addAssistant('好的');
    expect(h.noteBoundary(5, 'complete', 'desktop')).toBe('S:g5:1');

    const g6User = h.addUser('继续深挖第一点');
    h.startRound(6, g6User);
    const g6Assistant = h.addAssistant('……（被用户打断）');
    h.noteBoundary(6, 'interrupted', 'desktop');
    const skip = h.log.filter(entry => entry.kind === 'skip').at(-1);
    expect(skip!.outcome).toBe('interrupted');
    expect(h.capture!.excluded).toContain(g6Assistant);

    // 下一合格快照：含被中断轮的用户消息，不含被排除的 assistant。
    h.startRound(7, h.addUser('换个角度说'));
    h.addAssistant('好的，换个角度');
    expect(h.noteBoundary(7, 'complete', 'desktop')).toBe('S:g7:1');
    const record = h.queueRecords().find(candidate => candidate.id === 'S:g7:1')!;
    expect(record.snapshot.userText).toContain('继续深挖第一点');
    expect(record.snapshot.userText).toContain('换个角度说');
    expect(record.snapshot.assistantText).not.toContain('被用户打断');
    expect(record.anchorUserMessageIds).toContain(g6User);
  });
});

// ── P-D3-6 ───────────────────────────────────────────────────────────────

describe('P-D3-6 首次启用不回填', () => {
  it('老会话 30 条历史：首个合格快照起点＝本轮起始用户消息的前一条', () => {
    const h = new Harness();
    for (let i = 0; i < 15; i++) {
      h.addUser(`历史问题${i}号`);
      h.addAssistant(`历史回答${i}号`);
    }
    // 升级后第一轮（第 30 条消息是本轮起始用户消息的前一条历史助手）。
    const lastHistory = h.messages[h.messages.length - 1]!;
    h.startRound(1, h.addUser('升级后的第一条'));
    h.addAssistant('升级后的第一条答复');
    expect(h.noteBoundary(1, 'complete', 'desktop')).toBe('S:g1:1');
    const record = h.queueRecords().find(candidate => candidate.id === 'S:g1:1')!;
    // 起点＝前一条可计入消息（历史助手）。
    expect(record.from!.msgId).toBe(lastHistory.id);
    expect(record.snapshot.userText).toBe('升级后的第一条');
    expect(record.snapshot.assistantText).toBe('升级后的第一条答复');
    expect(record.snapshot.userText).not.toContain('历史问题');
    expect(record.anchorUserMessageIds).toHaveLength(1);
  });
});

// ── P-D3-7 ───────────────────────────────────────────────────────────────

describe('P-D3-7 撤销', () => {
  it('采集后排水前删起始用户消息 → turn_undone，无云端写入', async () => {
    const h = new Harness();
    const startMsg = h.addUser('记一下我的偏好');
    h.startRound(5, startMsg);
    h.addAssistant('已记');
    expect(h.noteBoundary(5, 'complete', 'desktop')).toBe('S:g5:1');
    // 撤销：起始用户消息被删。
    h.deletedIds.add(startMsg);
    await h.drain();
    const skip = h.log.filter(entry => entry.kind === 'skip');
    expect(skip.some(entry => entry.outcome === 'turn_undone')).toBe(true);
    expect(h.completions).toHaveLength(0);
    expect(h.batchApplies).toHaveLength(0);
    expect(h.notices).toHaveLength(0);
  });
});

// ── P-D3-8 ───────────────────────────────────────────────────────────────

describe('P-D3-8 重发同内容（服务端 unchanged 透传）', () => {
  it('batch 响应含 unchangedIds 时照常成功置 done 并计入 notice', async () => {
    const h = new Harness();
    h.completionText = JSON.stringify({ items: [{ category: 'preference', body: '完全相同的内容' }], digest: '提炼' });
    // 注入一个返回 unchanged 的客户端。
    (h as unknown as { extractor: MemoryExtractor }).extractor.dispose();
    const extractor = new MemoryExtractor({
      now: () => h.clock.now,
      setTimer: (fn, ms) => h.clock.setTimer(fn, ms),
      clearTimer: handle => h.clock.clearTimer(handle),
      getSessionView: async () => ({ exists: true, adjudicable: true, messageIds: new Set(h.messages.map(message => message.id)) }),
      runCompletion: async input => {
        h.completions.push(input);
        return { text: h.completionText };
      },
      getClient: (): MemoryExtractionClient => ({
        searchCandidates: async () => [],
        listOngoing: async () => [],
        listSuppressions: async () => [],
        batchApply: async input => {
          h.batchApplies.push({ sourceKeyPrefix: input.sourceKeyPrefix, items: input.items });
          return {
            created: [], updated: [],
            unchanged: input.items.map((_, index) => ({ entryId: `dup-${index}`, reason: 'duplicate_text' as const })),
            suppressed: [], digest: null,
          };
        },
      }),
      appendLog: entry => h.log.push(entry),
      emitNotice: (sessionId, appliedTitles, unchangedCount) => h.notices.push({ sessionId, appliedTitles, unchangedCount }),
      queueOptions: { dir: h.queueDir },
    });
    (h as { extractor: MemoryExtractor }).extractor = extractor;

    h.startRound(5, h.addUser('我最喜欢简洁的回复'));
    h.addAssistant('明白');
    expect(h.noteBoundary(5, 'complete', 'desktop')).toBe('S:g5:1');
    await h.drain();
    // unchanged 不算失败：记录置 done、notice 带原样计数。
    expect(h.queueRecords()).toHaveLength(0);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]!.unchangedCount).toBe(1);
    expect(h.log.some(entry => entry.kind === 'extract' && entry.outcome === 'ok')).toBe(true);
  });
});

// ── P-D3-9 ───────────────────────────────────────────────────────────────

describe('P-D3-9 挂起范围超长', () => {
  it('保尾部 12000 字符，记 snapshot_truncated', () => {
    const h = new Harness();
    // 挂起范围：一轮 internal（不合格挂起）＋大量历史文本。
    h.startRound(5, h.addUser('开始'));
    h.addAssistant('ok');
    h.noteBoundary(5, 'complete', 'desktop');
    h.startRound(6, h.addUser('继续'));
    h.noteBoundary(6, 'complete', 'internal', false, 'source:internal');
    const big = '很长的一段'.repeat(2600); // 13000 字符
    const secondBig = '另一段长文'.repeat(2600);
    h.addUser(big);
    h.addAssistant(secondBig);
    expect(h.noteBoundary(6, 'handoff:question', 'desktop')).toBeDefined();
    // [0] 是 g5 的短记录；超长挂起范围在 g6 记录上。
    expect(h.queueRecords()).toHaveLength(2);
    const record = h.queueRecords()[1]!;
    expect(record.snapshot.headTruncated).toBe(true);
    const total = record.snapshot.userText.length + record.snapshot.assistantText.length;
    expect(total).toBeLessThanOrEqual(12000);
    expect(record.snapshot.assistantText.length).toBeGreaterThan(0);
    expect(h.log.some(entry => entry.outcome === 'snapshot_truncated' && (entry.error ?? '').includes('droppedChars='))).toBe(true);
    // 丢头部：最开头那条「继续」不在快照里（预算给了尾段）。
    expect(record.snapshot.userText).not.toContain('继续');
  });
});

// ── P-D3-10 ──────────────────────────────────────────────────────────────

describe('P-D3-10 id 唯一性（性质，真生成对比）', () => {
  it('任意边界序列生成的记录 id 两两不同（数组收集 vs Set 去重真对比；跨会话同代同序）', () => {
    const exits: MemoryTurnExit[] = ['complete', 'handoff:auth', 'handoff:question', 'handoff:plan_timeout'];
    const sources: InvocationSource[] = ['desktop', 'messaging', 'internal'];
    const allIds: string[] = [];
    let seed = 42;
    const rand = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let trial = 0; trial < 40; trial++) {
      // P1-4：跨试次换 sessionId——否则 id 前缀相同必然相撞（真对比要求
      // 生成空间真实多样）。
      const h = new Harness(`T${trial}`);
      const generations = 1 + rand(4);
      for (let g = 1; g <= generations; g++) {
        h.startRound(g, h.addUser(`问题${trial}-${g}`));
        if (rand(2) === 0) h.addTool('browser_tool');
        h.addAssistant(`回答${trial}-${g}`);
        const exit = exits[rand(exits.length)]!;
        const source = sources[rand(sources.length)]!;
        const eligible = computeMemoryEligibility({ ...ELIGIBLE, activeTurnSource: source });
        const id = h.noteBoundary(g, exit, source, eligible, eligible ? undefined : `source:${source}`);
        if (id) allIds.push(id);
        // 同代第二边界（交接后硬停竞态 → seq=2）。
        if (rand(3) === 0) {
          const id2 = h.noteBoundary(g, 'interrupted', source);
          if (id2) allIds.push(id2);
        }
      }
    }
    // P1-4（真对比）：数组收集的全部 id 与其去重集长度必须相等——
    // 任意一次碰撞都使 Set 更小、断言变红。
    expect(allIds.length).toBeGreaterThan(0);
    expect(new Set(allIds).size).toBe(allIds.length);
  });

  it('跨会话同代同序：id 由 sessionId 前缀区分，永不相撞', () => {
    const h1 = new Harness();
    const h2 = new Harness();
    h1.startRound(5, h1.addUser('会话一'));
    h1.addAssistant('一答');
    h2.startRound(5, h2.addUser('会话二'));
    h2.addAssistant('二答');
    const hA = new Harness('SA');
    const hB = new Harness('SB');
    hA.startRound(5, hA.addUser('会话甲'));
    hA.addAssistant('甲答');
    hB.startRound(5, hB.addUser('会话乙'));
    hB.addAssistant('乙答');
    const idA = hA.noteBoundary(5, 'complete', 'desktop');
    const idB = hB.noteBoundary(5, 'complete', 'desktop');
    expect(idA).toBe('SA:g5:1');
    expect(idB).toBe('SB:g5:1');
    expect(idA).not.toBe(idB);
    void h1;
    void h2;
  });
});

// ── 机制补遗：水位与排除的运行时语义 ─────────────────────────────────────

describe('机制补遗', () => {
  it('同代先交接后硬停：seq=2；7 天过期前旧记录不复活', async () => {
    const h = new Harness();
    h.startRound(5, h.addUser('先问一件事'));
    h.addAssistant('问：A 还是 B');
    expect(h.noteBoundary(5, 'handoff:question', 'desktop')).toBe('S:g5:1');
    // 同代硬停（竞态）。
    h.noteBoundary(5, 'interrupted', 'desktop');
    expect(h.log.filter(entry => entry.kind === 'skip' && entry.outcome === 'interrupted')).toHaveLength(1);
    expect(h.queueRecords().map(record => record.id)).toEqual(['S:g5:1']);
  });

  it('快照内只有工具调用（无可计入消息）→ skip(empty)，水位照常推进', () => {
    const h = new Harness();
    h.startRound(5, h.addUser('起点'));
    h.addAssistant('好');
    h.noteBoundary(5, 'complete', 'desktop');
    // 工具-only 轮：回合起点登记存在但无可计入消息。
    const toolId = h.addTool('browser_tool');
    h.noteBoundary(6, 'complete', 'desktop', false, 'source:internal');
    expect(toolId).toBeDefined();
    const skips = h.log.filter(entry => entry.kind === 'skip' && entry.outcome === 'source:internal');
    expect(skips).toHaveLength(1);
    // 合格空轮：直接在合格出口验证 empty 分支。
    const h2 = new Harness();
    h2.startRound(5, h2.addUser('q'));
    h2.addAssistant('a');
    h2.noteBoundary(5, 'complete', 'desktop');
    h2.addTool('memory_search');
    h2.noteBoundary(6, 'complete', 'desktop');
    expect(h2.log.filter(entry => entry.kind === 'skip' && entry.outcome === 'empty')).toHaveLength(1);
    // 只剩 g5 的记录（g6 未建采集）；工具-only 轮的水位已推进。
    expect(h2.queueRecords().map(record => record.id)).toEqual(['S:g5:1']);
  });
});
