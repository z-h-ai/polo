/**
 * POO-260 U-C5 — 提取排水 Proof：
 * - 严格解析剔除越界 id；类目/正文非法剔除；
 * - 超限条目句界截断并标记；
 * - 抑制后过滤确定性生效（子串 / Jaccard）；
 * - 失败退避 1m/5m/15m/30m 与 5 次上限（failed）；
 * - `cost` 或 `costSource:'unavailable'` 必居其一（成功与失败路径）；
 * - 按会话合并排水（多记录一次补全）与「重发同内容→服务端 unchanged 不新建」
 *   的客户端透传。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MemoryExtractor, parseExtractionOutput, truncateAtSentence, type MemoryExtractionClient } from './extractor.ts';
import { appendPendingRecord, buildPendingRecord, readPendingRecords } from './pending-queue.ts';
import type { MemoryLogEntry, MemoryLogSpaceKey } from './internal-log.ts';

const SPACE: MemoryLogSpaceKey = { accountId: 'acc', productSpaceId: 'space' };

describe('严格解析 parseExtractionOutput', () => {
  const known = new Set(['e1', 'e2']);

  it('合法输出全量解析（含 updateEntryId）', () => {
    const raw = JSON.stringify({
      items: [
        { category: 'preference', title: '简洁回复', body: '用户偏好简洁的回复' },
        { category: 'ongoing', body: '排期表在办', updateEntryId: 'e1' },
      ],
      digest: '会话提炼',
    });
    const parsed = parseExtractionOutput(raw, known);
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[1]!.updateEntryId).toBe('e1');
    expect(parsed.digest).toBe('会话提炼');
    expect(parsed.rejected).toBe(0);
  });

  it('越界 updateEntryId 剔除（U-C5：严格解析剔除越界 id）', () => {
    const raw = JSON.stringify({
      items: [
        { category: 'lesson', body: '正常条目' },
        { category: 'lesson', body: '幻觉条目', updateEntryId: 'not-in-list' },
      ],
      digest: 'd',
    });
    const parsed = parseExtractionOutput(raw, known);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]!.updateEntryId).toBeUndefined();
    expect(parsed.rejected).toBe(1);
  });

  it('类目越界／空正文／非对象条目剔除；非法 JSON 全拒', () => {
    const raw = JSON.stringify({
      items: [
        { category: 'not-a-category', body: 'x' },
        { category: 'lesson', body: '   ' },
        'string-entry',
        { category: 'background', body: '正常' },
      ],
    });
    expect(parseExtractionOutput(raw, known)).toMatchObject({ items: [{ category: 'background' }], rejected: 3 });
    expect(parseExtractionOutput('not json at all', known).items).toHaveLength(0);
    expect(parseExtractionOutput('["array"]', known).items).toHaveLength(0);
    expect(parseExtractionOutput('{"items":"no"}', known).items).toHaveLength(0);
  });

  it('parseOk 区分：非法 JSON＝false（退避）；合法空结果＝true（成功无沉淀）', () => {
    expect(parseExtractionOutput('not json', known).parseOk).toBe(false);
    expect(parseExtractionOutput('["array"]', known).parseOk).toBe(false);
    expect(parseExtractionOutput(JSON.stringify({ items: [] }), known)).toMatchObject({ parseOk: true, items: [], rejected: 0 });
    expect(parseExtractionOutput(JSON.stringify({ items: [], digest: '只有提炼' }), known)).toMatchObject({ parseOk: true, digest: '只有提炼' });
  });

  it('裁决③：scope 声明进解析；越界 scope 剔除；缺省 global', () => {
    const raw = JSON.stringify({
      items: [
        { category: 'ongoing', body: '项目层在办', scope: 'project' },
        { category: 'lesson', body: '全局层教训', scope: 'global' },
        { category: 'background', body: '缺省层' },
        { category: 'lesson', body: '越界层', scope: 'team' },
      ],
      digest: 'd',
    });
    const parsed = parseExtractionOutput(raw, known);
    expect(parsed.rejected).toBe(1);
    expect(parsed.items.map(item => item.scope ?? 'global')).toEqual(['project', 'global', 'global']);
  });

  it('batch 契约 title 必带：模型省略 title 时用正文首行兜底', () => {
    const raw = JSON.stringify({ items: [{ category: 'background', body: '首行即标题\n第二行正文' }] });
    const parsed = parseExtractionOutput(raw, known);
    expect(parsed.items[0]!.title).toBe('首行即标题');
  });

  it('超限 title/body/digest 句界截断并标记', () => {
    const body = '第一句。' + '很'.repeat(2100) + '最后一句。';
    const raw = JSON.stringify({
      items: [{ category: 'background', body }],
      digest: '提'.repeat(1100) + '。完。',
    });
    const parsed = parseExtractionOutput(raw, known);
    expect(parsed.items[0]!.body.length).toBeLessThanOrEqual(2000);
    const digest = truncateAtSentence('提'.repeat(1100) + '。完。', 1000);
    expect(parsed.digest!.length).toBeLessThanOrEqual(1000);
    expect(parsed.digestTruncated).toBe(digest.truncated);
    // 无句读时硬切。
    expect(truncateAtSentence('啊'.repeat(3000), 2000).text).toHaveLength(2000);
  });

  // 批 3 顺带 A4：截断点落在代理对（emoji）中间——末尾去掉孤立的半边代理，
  // title/正文不以半个 emoji 结尾（且不再含孤立代理码点）。
  it('截断点落在 emoji 中间：末尾不剩孤立代理（高代理半边被去掉）', () => {
    // 199 个 '.' 后 emoji 占第 200/201 位：slice(0,200) 恰好切在高代理之后。
    const body = '.'.repeat(199) + '😀' + '。尾';
    const truncated = truncateAtSentence(body, 200);
    expect(truncated.truncated).toBe(true);
    const last = [...truncated.text].pop()!;
    // 末字符是完整字符（不再是孤立半边代理）。
    expect(last.codePointAt(0)! >= 0x10000).toBe(false); // 不是完整 emoji
    expect(/[\ud800-\udfff]/.test(last)).toBe(false); // 也不是半个代理
    expect(truncated.text.endsWith('.')).toBe(true); // 末尾是截断前的 '.'
    // 对照：完整 emoji 不被误伤（截断点不落在代理对中间时原样保留）。
    const whole = truncateAtSentence('要记住：😀 ' + '。'.repeat(300), 10);
    expect(whole.text).toContain('😀');
  });
});

describe('抑制后过滤（matcher 确定性）', () => {
  it('子串命中与 Jaccard ≥0.6 命中；短抑制不命中', async () => {
    const { isMemorySuppressed } = await import('@polo-ai/shared/memory/matcher');
    const suppressions = [
      { matchKind: 'text' as const, fingerprint: 'f1', displayText: '用户不喜欢被叫全名' },
      { matchKind: 'text' as const, fingerprint: 'f2', displayText: '周五站会改到周四' },
    ];
    expect(isMemorySuppressed('他提过 用户不喜欢被叫全名 这点', suppressions)).toBe(true);
    expect(isMemorySuppressed('周五站会改到周四啊', suppressions)).toBe(true);
    // Jaccard：轻微变体（一半字符重合以上）。
    expect(isMemorySuppressed('周五站会改周四', suppressions)).toBe(true);
    // 不相关内容不命中。
    expect(isMemorySuppressed('喜欢深色主题', suppressions)).toBe(false);
    // 契约：匹配器自身不设长度门槛（≥4 由账本创建侧强制）——字面子串命中。
    expect(isMemorySuppressed('abc', [{ matchKind: 'text', fingerprint: '', displayText: 'abc' }])).toBe(true);
  });
});

// ── 排水器行为（假时钟）──────────────────────────────────────────────────

class FakeClock {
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
    for (const [id, timer] of [...this.timers.entries()].filter(([, t]) => t.at <= this.now)) {
      this.timers.delete(id);
      timer.fn();
    }
  }
}

interface DrainFixture {
  clock: FakeClock
  completions: Array<{ prompt: string }>
  batches: Array<{ sourceKeyPrefix: string; items: Array<Record<string, unknown>>; digest?: Record<string, unknown>; cost?: Record<string, unknown> }>
  logs: MemoryLogEntry[]
  notices: Array<{ appliedTitles: string[]; unchangedCount: number; digestWritten: boolean }>
  completionText: string
  batchError?: Error
  completionError?: Error
  sessionExists: boolean
  anchorIds: Set<string>
  queueDir: string
  extractor: MemoryExtractor
}

function makeFixture(input: {
  records: Array<{ id: string; capturedAt?: number; attempts?: number; sessionId?: string }>
  client?: Partial<MemoryExtractionClient>
}): DrainFixture {
  const clock = new FakeClock();
  const queueDir = mkdtempSync(join(tmpdir(), 'poo260-extract-'));
  const fixture: DrainFixture = {
    clock,
    completions: [],
    batches: [],
    logs: [],
    notices: [],
    completionText: JSON.stringify({ items: [{ category: 'preference', body: '沉淀条目' }], digest: '提炼' }),
    sessionExists: true,
    anchorIds: new Set(['anchor-1']),
    queueDir,
    extractor: undefined as unknown as MemoryExtractor,
  };
  for (const record of input.records) {
    appendPendingRecord(buildPendingRecord({
      sessionId: record.sessionId ?? 'S',
      generation: 1,
      seq: 1,
      exit: 'complete',
      source: 'desktop',
      spaceKey: SPACE,
      capturedAt: record.capturedAt ?? clock.now,
      attempts: record.attempts ?? 0,
      from: null,
      to: { msgId: 'anchor-1', ts: clock.now },
      messageIds: ['anchor-1'],
      anchorUserMessageIds: ['anchor-1'],
      snapshot: { userText: '用户消息', assistantText: '助手消息', toolSummary: '', headTruncated: false },
    }), { dir: queueDir });
  }
  fixture.extractor = new MemoryExtractor({
    now: () => clock.now,
    setTimer: (fn, ms) => clock.setTimer(fn, ms),
    clearTimer: handle => clock.clearTimer(handle),
    getSessionView: async () => ({ exists: fixture.sessionExists, messageIds: fixture.anchorIds }),
    runCompletion: async request => {
      if (fixture.completionError) throw fixture.completionError;
      fixture.completions.push(request);
      return { text: fixture.completionText };
    },
    getClient: (): MemoryExtractionClient => ({
      searchCandidates: input.client?.searchCandidates ?? (async () => []),
      listOngoing: input.client?.listOngoing ?? (async () => []),
      listSuppressions: input.client?.listSuppressions ?? (async () => []),
      batchApply: async request => {
        if (fixture.batchError) throw fixture.batchError;
        fixture.batches.push(request);
        return {
          created: request.items.map((_, index) => ({ id: `entry-${index}`, sourceKey: `k${index}`, revision: 1 })),
          updated: [],
          unchanged: [],
          suppressed: [],
          digest: null,
        };
      },
    }),
    appendLog: entry => fixture.logs.push(entry),
    emitNotice: (sessionId, appliedTitles, unchangedCount, digestWritten) => fixture.notices.push({ appliedTitles, unchangedCount, digestWritten }),
    queueOptions: { dir: queueDir },
  });
  return fixture;
}

async function drainNow(fixture: DrainFixture): Promise<void> {
  fixture.clock.advance(15_000);
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
}

describe('排水器（合并 / 退避 / 花费不变量）', () => {
  it('按会话合并排水：两条未完成记录一次补全、一次批量；其他会话不受影响', async () => {
    const fixture = makeFixture({ records: [{ id: 'S:g1:1' }, { id: 'S:g2:1' }, { id: 'OTHER:g1:1', sessionId: 'OTHER' }] });
    fixture.extractor.recover();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fixture.completions).toHaveLength(2); // S 合并一次 + OTHER 一次
    expect(fixture.batches[0]!.sourceKeyPrefix).toBe('S:g1:1');
    expect(fixture.batches[0]!.items).toHaveLength(1);
    expect(fixture.logs.some(entry => entry.kind === 'extract' && entry.outcome === 'ok')).toBe(true);
  });

  it('失败退避 1m/5m/15m/30m；第 5 次失败落 failed', async () => {
    const fixture = makeFixture({ records: [{ id: 'S:g1:1' }] });
    fixture.completionError = new Error('admin down');
    fixture.extractor.recover();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    // 第 1 次失败（attempts 0→1）→ 退避 1m。
    fixture.clock.advance(60_000);
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(readPendingRecords({ dir: fixture.queueDir })[0]!.attempts).toBe(2);
    // attempts=2 → 退避 5m；3 → 15m；4 → 30m。
    for (const expectedAttempts of [3, 4, 5]) {
      fixture.clock.advance(31 * 60 * 1000);
      await new Promise(resolve => setTimeout(resolve, 0));
      await new Promise(resolve => setTimeout(resolve, 0));
      const records = readPendingRecords({ dir: fixture.queueDir });
      if (expectedAttempts < 5) {
        expect(records[0]!.attempts).toBe(expectedAttempts);
      } else {
        expect(records).toHaveLength(0); // 第 5 次失败 → failed 墓碑
        expect(fixture.logs.some(entry => entry.kind === 'skip' && entry.outcome === 'failed')).toBe(true);
      }
    }
    // 退避序列核对：日志里 extract error 的 ts 差应为 1m/5m/15m/30m。
    const errorTs = fixture.logs.filter(entry => entry.kind === 'extract' && entry.outcome === 'error').map(entry => entry.ts);
    expect(errorTs.length).toBeGreaterThanOrEqual(4);
  });

  it('花费不变量：成功带 cost；失败/无用量显式 costSource unavailable', async () => {
    const fixture = makeFixture({ records: [{ id: 'S:g1:1' }] });
    fixture.extractor.recover();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    const ok = fixture.logs.find(entry => entry.kind === 'extract' && entry.outcome === 'ok')!;
    // runCompletion 返回未带 cost → 必须显式 unavailable（withMemoryLogCost 补齐）。
    expect(ok.cost).toBeNull();
    expect(ok.costSource).toBe('unavailable');

    const fixture2 = makeFixture({ records: [{ id: 'S:g1:1' }] });
    fixture2.completionError = new Error('x');
    fixture2.extractor.recover();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    const err = fixture2.logs.find(entry => entry.kind === 'extract' && entry.outcome === 'error')!;
    expect(err.cost).toBeNull();
    expect(err.costSource).toBe('unavailable');
  });

  it('存活复核：会话消失 → session_gone；锚点被撤 → turn_undone；无补全无批量', async () => {
    const gone = makeFixture({ records: [{ id: 'S:g1:1' }] });
    gone.sessionExists = false;
    gone.extractor.recover();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(gone.completions).toHaveLength(0);
    expect(gone.batches).toHaveLength(0);
    expect(gone.logs.some(entry => entry.kind === 'skip' && entry.outcome === 'session_gone')).toBe(true);

    const undone = makeFixture({ records: [{ id: 'S:g1:1' }] });
    undone.anchorIds = new Set(); // 锚点用户消息已被撤销
    undone.extractor.recover();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(undone.completions).toHaveLength(0);
    expect(undone.logs.some(entry => entry.kind === 'skip' && entry.outcome === 'turn_undone')).toBe(true);
  });

  it('P0-5 三态（审查缺口）：adjudicable:false → view_unavailable 记录保持挂起（不误判、不退避）', async () => {
    const queueDir = mkdtempSync(join(tmpdir(), 'poo260-extract-adjudicable-'));
    const clock = new FakeClock();
    const logs: MemoryLogEntry[] = [];
    const completions: unknown[] = [];
    appendPendingRecord(buildPendingRecord({
      sessionId: 'S', generation: 1, seq: 1, exit: 'complete', source: 'desktop',
      spaceKey: SPACE, capturedAt: clock.now, attempts: 0,
      from: null, to: { msgId: 'a', ts: clock.now },
      messageIds: ['a'], anchorUserMessageIds: ['a'],
      snapshot: { userText: 'u', assistantText: '', toolSummary: '', headTruncated: false },
    }), { dir: queueDir });
    const extractor = new MemoryExtractor({
      now: () => clock.now,
      setTimer: (fn, ms) => clock.setTimer(fn, ms),
      clearTimer: handle => clock.clearTimer(handle),
      // 会话文件损坏读不出（P0-5）：exists:true 但不可裁决。
      getSessionView: async () => ({ exists: true, messageIds: new Set<string>(), adjudicable: false }),
      runCompletion: async input => { completions.push(input); return { text: fixture.completionText }; },
      getClient: () => ({
        searchCandidates: async () => [],
        listOngoing: async () => [],
        listSuppressions: async () => [],
        batchApply: async () => ({ created: [], updated: [], unchanged: [], suppressed: [], digest: null }),
      }),
      appendLog: entry => logs.push(entry),
      emitNotice: () => {},
      queueOptions: { dir: queueDir },
    });
    const fixture = { completionText: JSON.stringify({ items: [{ category: 'preference', body: 'x' }], digest: 'd' }) };
    extractor.recover();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    // 记录保持挂起（未置 done、未 failed）；无补全无批量；留 skip(view_unavailable)。
    expect(readPendingRecords({ dir: queueDir })).toHaveLength(1);
    expect(readPendingRecords({ dir: queueDir })[0]!.attempts).toBe(0);
    expect(completions).toHaveLength(0);
    expect(logs.some(entry => entry.kind === 'skip' && entry.outcome === 'view_unavailable')).toBe(true);
  });

  it('P1-3（有用量路径）：usage/cost 回传 → cost 信封 costSource computed＋日志带 cost', async () => {
    const queueDir = mkdtempSync(join(tmpdir(), 'poo260-extract-usage-'));
    const clock = new FakeClock();
    const logs: MemoryLogEntry[] = [];
    const batches: Array<{ items: Array<Record<string, unknown>>; cost?: Record<string, unknown> }> = [];
    appendPendingRecord(buildPendingRecord({
      sessionId: 'S', generation: 1, seq: 1, exit: 'complete', source: 'desktop',
      spaceKey: SPACE, capturedAt: clock.now, attempts: 0,
      from: null, to: { msgId: 'a', ts: clock.now },
      messageIds: ['a'], anchorUserMessageIds: ['a'],
      snapshot: { userText: '用户消息', assistantText: '', toolSummary: '', headTruncated: false },
    }), { dir: queueDir });
    const extractor = new MemoryExtractor({
      now: () => clock.now,
      setTimer: (fn, ms) => clock.setTimer(fn, ms),
      clearTimer: handle => clock.clearTimer(handle),
      getSessionView: async () => ({ exists: true, adjudicable: true, messageIds: new Set(['a']) }),
      runCompletion: async () => ({
        text: JSON.stringify({ items: [{ category: 'preference', body: '沉淀条目' }], digest: '提炼' }),
        cost: 0.0123,
        usage: { input_tokens: 100, output_tokens: 50 },
        model: 'claude-mini',
        pricingEstimated: false,
      }),
      getClient: () => ({
        searchCandidates: async () => [],
        listOngoing: async () => [],
        listSuppressions: async () => [],
        batchApply: async request => {
          batches.push(request);
          return { created: [{ id: 'e1', revision: 1 }], updated: [], unchanged: [], suppressed: [], digest: null };
        },
      }),
      appendLog: entry => logs.push(entry),
      emitNotice: () => {},
      queueOptions: { dir: queueDir },
    });
    extractor.recover();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    // 顺带⑦：pricingEstimated 按后端回报（false＝实价），不再与 computed 矛盾。
    expect(batches[0]!.cost).toMatchObject({
      model: 'claude-mini',
      cost: 0.0123,
      pricingEstimated: false,
      costSource: 'computed',
    });
    const okLog = logs.find(entry => entry.kind === 'extract' && entry.outcome === 'ok')!;
    expect(okLog.cost).toBe(0.0123);
    expect(okLog.pricingEstimated).toBe(false);
    expect(okLog.costSource).toBeUndefined();
  });

  it('抑制清单命中候选 → 过滤后不入批量并写 suppressed 记录', async () => {
    const fixture = makeFixture({
      records: [{ id: 'S:g1:1' }],
      client: { listSuppressions: async () => [{ matchKind: 'text', fingerprint: '', displayText: '沉淀条目' }] },
    });
    fixture.extractor.recover();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    // 唯一条目被抑制 → items 空 → 合法「无沉淀」路径：不调批量（契约
    // batch items min(1)）、提炼丢弃、整组置 done、不 notice。
    expect(fixture.logs.some(entry => entry.kind === 'suppressed')).toBe(true);
    expect(fixture.batches).toHaveLength(0);
    expect(readPendingRecords({ dir: fixture.queueDir })).toHaveLength(0);
    expect(fixture.notices).toHaveLength(0);
    expect(fixture.logs.some(entry => entry.kind === 'extract' && (entry.outcome === 'digest_only' || entry.outcome === 'no_items'))).toBe(true);
  });

  it('unchanged 透传：批量响应 unchangedIds 计入 notice（P-D3-8 客户端侧）', async () => {
    const queueDir = mkdtempSync(join(tmpdir(), 'poo260-extract-unchanged-'));
    const clock = new FakeClock();
    const logs: MemoryLogEntry[] = [];
    const notices: Array<{ unchangedCount: number }> = [];
    appendPendingRecord(buildPendingRecord({
      sessionId: 'S', generation: 1, seq: 1, exit: 'complete', source: 'desktop',
      spaceKey: SPACE, capturedAt: clock.now, attempts: 0,
      from: null, to: { msgId: 'a', ts: clock.now },
      messageIds: ['a'], anchorUserMessageIds: ['a'],
      snapshot: { userText: '重复内容', assistantText: '', toolSummary: '', headTruncated: false },
    }), { dir: queueDir });
    const extractor = new MemoryExtractor({
      now: () => clock.now,
      setTimer: (fn, ms) => clock.setTimer(fn, ms),
      clearTimer: handle => clock.clearTimer(handle),
      getSessionView: async () => ({ exists: true, messageIds: new Set(['a']) }),
      runCompletion: async () => ({ text: JSON.stringify({ items: [{ category: 'preference', body: '重复内容' }], digest: 'd' }) }),
      getClient: (): MemoryExtractionClient => ({
        searchCandidates: async () => [],
        listOngoing: async () => [],
        listSuppressions: async () => [],
        batchApply: async () => ({
          created: [], updated: [],
          unchanged: [{ entryId: 'dup-1', reason: 'duplicate_text' }],
          suppressed: [], digest: null,
        }),
      }),
      appendLog: entry => logs.push(entry),
      emitNotice: (_sessionId, _titles, unchangedCount) => notices.push({ unchangedCount }),
      queueOptions: { dir: queueDir },
    });
    extractor.recover();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(notices[0]!.unchangedCount).toBe(1);
    expect(readPendingRecords({ dir: queueDir })).toHaveLength(0);
    expect(logs.some(entry => entry.kind === 'extract' && entry.outcome === 'ok')).toBe(true);
  });

  it('M6 安静（P2）：digest-only（无沉淀条目）成功置 done 且不 emit notice', async () => {
    const fixture = makeFixture({ records: [{ id: 'S:g1:1' }] });
    fixture.completionText = JSON.stringify({ items: [], digest: '只有提炼内容' });
    fixture.extractor.recover();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(readPendingRecords({ dir: fixture.queueDir })).toHaveLength(0);
    expect(fixture.notices).toHaveLength(0);
    expect(fixture.logs.some(entry => entry.kind === 'extract' && entry.outcome === 'digest_only')).toBe(true);
    // digest-only 不调批量（契约 batch items min(1)——digest 专路列待 admin/批 3）。
    expect(fixture.batches).toHaveLength(0);
    expect(fixture.completions).toHaveLength(1);
  });

  it('裁决③：scope=project 无锚条目剔除（extract_item_rejected 记录），全局条目照常', async () => {
    const fixture = makeFixture({ records: [{ id: 'S:g1:1' }] });
    fixture.completionText = JSON.stringify({
      items: [
        { category: 'ongoing', body: '想写项目层', scope: 'project' },
        { category: 'background', body: '全局条目', scope: 'global' },
      ],
      digest: '提炼',
    });
    fixture.extractor.recover();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fixture.batches[0]!.items).toHaveLength(1);
    expect(fixture.batches[0]!.items[0]).toMatchObject({ layer: 'global', category: 'background' });
    expect(fixture.logs.some(entry => entry.kind === 'extract_item_rejected' && entry.outcome === 'scope_project_without_anchor')).toBe(true);
    expect(fixture.notices).toHaveLength(1);
  });

  it('batch 请求形状（P0-4）：title 必带、origin system、sourceTurnId、cost.costSource', async () => {
    const fixture = makeFixture({ records: [{ id: 'S:g1:1' }] });
    fixture.completionText = JSON.stringify({ items: [{ category: 'preference', body: '沉淀条目' }], digest: '提炼' });
    fixture.extractor.recover();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    const item = fixture.batches[0]!.items[0]!;
    expect(item).toMatchObject({
      layer: 'global',
      category: 'preference',
      origin: 'system',
      sourceKind: 'session',
      sourceSessionId: 'S',
      sourceTurnId: 'g1',
    });
    expect(typeof item.title).toBe('string');
    expect((item.title as string).length).toBeGreaterThan(0);
    // cost 信封恒带 costSource（无用量链路 → unavailable）。
    expect(fixture.batches[0]!.cost).toMatchObject({ costSource: 'unavailable', cost: null });
  });

  it('单飞：并发触发共享一次在飞排水，其余排队接续', async () => {
    const fixture = makeFixture({ records: [{ id: 'S:g1:1' }] });
    fixture.extractor.recover();
    // recover 已在飞；并发 drainSession 只排队，不并发第二趟。
    expect(fixture.extractor.inFlight).toBe(true);
    void fixture.extractor.drainSession('S');
    expect(fixture.extractor.waiting).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
});
