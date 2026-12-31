/**
 * POO-558 脑库（POO-554 线卡 C）— 沉淀引擎纯函数测试
 *
 * 覆盖 Plan §6「引擎纯函数」清单：规范化合并 / 两触发器进出 / 去重 /
 * 墓碑 / 保留键 / 重名 / 不计数类，以及内存保护（窗口出弃 + 桶数上限）。
 * 存储层测试见 brain-library-store.test.ts。
 */
import { describe, expect, it } from 'bun:test';
import {
  createBrainLibraryEngineState,
  defaultLibraryEngineParams,
  evaluateDepositEligibility,
  hasTrustedLibraryScope,
  isCountableDelegateRun,
  LIBRARY_MAX_TRACKED_KEYS,
  makeLibraryBucketKey,
  observeDelegateRun,
  type DelegateRunObservation,
  type LibraryEntriesView,
} from '../delegate/library/engine.ts';
import { BUILTIN_SUB_AGENT_NAMES } from '../delegate/library/builtin-agents.ts';
import { isReservedSubAgentName, normalizeTitleKey } from '../delegate/library/normalize.ts';
import { DELEGATE_RUNTIME_DEFAULTS } from '../delegate/runtime-params.ts';
import { SUB_AGENT_EVIDENCE_SAMPLE_DELEGATE_IDS_MAX } from '../delegate/library/types.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const KEY = makeLibraryBucketKey('核对第3章引用', 'read', 'runner')!;
// normalizeTitleKey('核对第3章引用') === '核对第章引用'（卡 A 测试钉过）。
const EXPECTED_KEY = `${normalizeTitleKey('核对第3章引用')}|read|runner`;

/** 一条可计数的缺省观察，按需覆盖。 */
function run(delegateId: string, overrides: Partial<DelegateRunObservation> = {}): DelegateRunObservation {
  return {
    delegateId,
    kind: 'delegate',
    status: 'completed',
    title: '核对第3章引用',
    capability: 'read',
    tier: 'runner',
    startedAt: 0,
    ...overrides,
  };
}

describe('makeLibraryBucketKey — 分桶键（与卡 B 名字归一键不同空间）', () => {
  it('键 = normalizeTitleKey(title)+capability+tier；同形标题（数字/空白/NFKC 差异）同键', () => {
    expect(KEY).toBe(EXPECTED_KEY);
    expect(makeLibraryBucketKey('核对第 5 章 引用', 'read', 'runner')).toBe(KEY);
    // 全角数字（NFKC 折叠后去数字）与半角同键。
    expect(makeLibraryBucketKey('核对第３章引用', 'read', 'runner')).toBe(KEY);
  });

  it('capability / tier 不同即不同桶（不合并）', () => {
    expect(makeLibraryBucketKey('核对第3章引用', 'bash', 'runner')).not.toBe(KEY);
    expect(makeLibraryBucketKey('核对第3章引用', 'read', 'gatekeeper')).not.toBe(KEY);
  });

  it('全数字 / 全标点标题不可分桶（null）', () => {
    expect(makeLibraryBucketKey('123', 'read', 'runner')).toBeNull();
    expect(makeLibraryBucketKey('!!!', 'read', 'runner')).toBeNull();
    expect(makeLibraryBucketKey('', 'read', 'runner')).toBeNull();
  });
});

describe('isCountableDelegateRun / hasTrustedLibraryScope — 不计数类判定', () => {
  it('kind 非 delegate 不计数', () => {
    expect(isCountableDelegateRun(run('d', { kind: 'call_llm' }))).toBe(false);
    expect(isCountableDelegateRun(run('d', { kind: 'pre_deliver_check' }))).toBe(false);
  });

  it('status 非 completed 不计数（failed/cancelled/partial/no_output/timed_out）', () => {
    for (const status of ['failed', 'cancelled', 'partial', 'no_output', 'timed_out']) {
      expect(isCountableDelegateRun(run('d', { status }))).toBe(false);
    }
  });

  it('correction 修正行不计数', () => {
    expect(isCountableDelegateRun(run('d', { correction: true }))).toBe(false);
  });

  it('带 agent 具名引用的 run 不计数（原值非空即算带）', () => {
    expect(isCountableDelegateRun(run('d', { agent: '探查' }))).toBe(false);
    expect(isCountableDelegateRun(run('d', { agent: 'dep_abc123' }))).toBe(false);
  });

  it('标题缺失 / 退化（全数字全标点）/ capability 或 tier 非法不计数', () => {
    expect(isCountableDelegateRun(run('d', { title: undefined }))).toBe(false);
    expect(isCountableDelegateRun(run('d', { title: '   ' }))).toBe(false);
    expect(isCountableDelegateRun(run('d', { title: '3.5.7' }))).toBe(false);
    expect(isCountableDelegateRun(run('d', { capability: 'exec' }))).toBe(false);
    expect(isCountableDelegateRun(run('d', { tier: 'max' }))).toBe(false);
    expect(isCountableDelegateRun(run('d', { delegateId: '' }))).toBe(false);
    expect(isCountableDelegateRun(run('d'))).toBe(true);
  });

  it('可信 scope：accountId+productSpaceId 都有才可信（workspaceId/projectId 不参与可信判定）', () => {
    expect(hasTrustedLibraryScope(null)).toBe(false);
    expect(hasTrustedLibraryScope(undefined)).toBe(false);
    expect(hasTrustedLibraryScope({})).toBe(false);
    expect(hasTrustedLibraryScope({ accountId: 'a' })).toBe(false);
    expect(hasTrustedLibraryScope({ accountId: 'a', productSpaceId: '' })).toBe(false);
    expect(hasTrustedLibraryScope({ accountId: '', productSpaceId: 'p' })).toBe(false);
    expect(hasTrustedLibraryScope({ accountId: 'a', productSpaceId: 'p' })).toBe(true);
    expect(hasTrustedLibraryScope({ accountId: 'a', productSpaceId: 'p', workspaceId: 'w', projectId: 'x' })).toBe(true);
  });
});

describe('触发器一（batch）：同一 turnId 内同桶 completed ≥ 5', () => {
  it('缺省门槛 = 参数表 libraryBatchMinCompleted（5）', () => {
    expect(defaultLibraryEngineParams().batchMinCompleted).toBe(DELEGATE_RUNTIME_DEFAULTS.libraryBatchMinCompleted);
    expect(defaultLibraryEngineParams().batchMinCompleted).toBe(5);
  });

  it('4 件不触发，第 5 件触发；证据快照冻结 batch 形状', () => {
    const state = createBrainLibraryEngineState();
    for (let i = 1; i <= 4; i++) {
      expect(observeDelegateRun(state, run(`d${i}`, { turnId: 't1' }))).toBeNull();
    }
    const candidate = observeDelegateRun(state, run('d5', { turnId: 't1' }));
    expect(candidate).not.toBeNull();
    expect(candidate!.key).toBe(KEY);
    expect(candidate!.trigger).toBe('batch');
    // 自动命名 = 最近一次 completed 的原始标题。
    expect(candidate!.name).toBe('核对第3章引用');
    expect(candidate!.capability).toBe('read');
    expect(candidate!.tier).toBe('runner');
    expect(candidate!.evidence.trigger).toBe('batch');
    expect(candidate!.evidence.completedCount).toBe(5);
    expect(candidate!.evidence.batchTotal).toBe(5);
    expect(candidate!.evidence.windowDays).toBe(0);
    expect(candidate!.evidence.sessionCount).toBeUndefined();
    // 样例标题 ≤3、最近在前；样例 delegateId ≤5、最近在前。
    expect(candidate!.evidence.sampleTitles).toEqual(['核对第3章引用', '核对第3章引用', '核对第3章引用']);
    expect(candidate!.evidence.sampleTitles.length).toBeLessThanOrEqual(3);
    expect(candidate!.evidence.sampleDelegateIds).toEqual(['d5', 'd4', 'd3', 'd2', 'd1']);
    expect(candidate!.evidence.sampleDelegateIds!.length).toBeLessThanOrEqual(SUB_AGENT_EVIDENCE_SAMPLE_DELEGATE_IDS_MAX);
  });

  it('门槛被继续超越时再次产出候选（第 6 件；最终同键去重在 store）', () => {
    const state = createBrainLibraryEngineState();
    for (let i = 1; i <= 5; i++) observeDelegateRun(state, run(`d${i}`, { turnId: 't1' }));
    const sixth = observeDelegateRun(state, run('d6', { turnId: 't1' }));
    expect(sixth).not.toBeNull();
    expect(sixth!.evidence.completedCount).toBe(6);
    expect(sixth!.evidence.batchTotal).toBe(6);
    expect(sixth!.evidence.sampleDelegateIds).toEqual(['d6', 'd5', 'd4', 'd3', 'd2']);
  });

  it('不计数类穿插不推进批次计数', () => {
    const state = createBrainLibraryEngineState();
    const noise: Array<Partial<DelegateRunObservation>> = [
      { kind: 'call_llm' },
      { status: 'failed' },
      { correction: true },
      { agent: '探查' },
      { status: 'cancelled' },
    ];
    for (const n of noise) {
      expect(observeDelegateRun(state, run('x', { turnId: 't1', ...n }))).toBeNull();
    }
    for (let i = 1; i <= 4; i++) {
      expect(observeDelegateRun(state, run(`d${i}`, { turnId: 't1' }))).toBeNull();
    }
    // 只有 4 件可计数——不到 5，不触发。
    expect(observeDelegateRun(state, run('x2', { turnId: 't1', status: 'partial' }))).toBeNull();
    const fifth = observeDelegateRun(state, run('d5', { turnId: 't1' }));
    expect(fifth).not.toBeNull();
    expect(fifth!.evidence.completedCount).toBe(5);
  });

  it('不同 capability / tier 各自成桶，计数不合并', () => {
    const state = createBrainLibraryEngineState();
    for (let i = 1; i <= 4; i++) {
      expect(observeDelegateRun(state, run(`r${i}`, { turnId: 't1' }))).toBeNull();
      expect(observeDelegateRun(state, run(`b${i}`, { turnId: 't1', capability: 'bash' }))).toBeNull();
    }
    // 第 5 件 read 触发的是 read 桶，bash 的 4 件不并入。
    const candidate = observeDelegateRun(state, run('r5', { turnId: 't1' }));
    expect(candidate).not.toBeNull();
    expect(candidate!.evidence.completedCount).toBe(5);
    expect(candidate!.evidence.sampleDelegateIds!.every(id => id.startsWith('r'))).toBe(true);
  });

  it('无 turnId 的记录不参与批次归约', () => {
    const state = createBrainLibraryEngineState();
    for (let i = 1; i <= 6; i++) {
      expect(observeDelegateRun(state, run(`d${i}`))).toBeNull();
    }
    // 6 件同桶但无 turnId：batch 不触发（repeat 门槛 3 会话也未到——都是同会话缺省）。
    expect(state.buckets.get(KEY)!.entries.length).toBe(6);
  });
});

describe('触发器二（repeat）：窗口内 ≥3 会话且累计 ≥6', () => {
  it('缺省门槛 = 参数表（3 会话 / 6 件 / 30 天）', () => {
    expect(defaultLibraryEngineParams().repeatMinSessions).toBe(DELEGATE_RUNTIME_DEFAULTS.libraryRepeatMinSessions);
    expect(defaultLibraryEngineParams().repeatMinCompleted).toBe(DELEGATE_RUNTIME_DEFAULTS.libraryRepeatMinCompleted);
    expect(defaultLibraryEngineParams().windowDays).toBe(DELEGATE_RUNTIME_DEFAULTS.libraryWindowDays);
  });

  it('2 会话累计 6 件不触发；第 3 会话触发，证据带 sessionCount/windowDays', () => {
    const state = createBrainLibraryEngineState();
    let n = 0;
    const feed = (sessionId: string) => observeDelegateRun(state, run(`d${++n}`, { sessionId, startedAt: 1_000 }));
    feed('s1'); feed('s1');
    feed('s2'); feed('s2');
    // 5 件 3 会话：件数不到 6。
    expect(feed('s3')).toBeNull();
    const candidate = feed('s3');
    expect(candidate).not.toBeNull();
    expect(candidate!.trigger).toBe('repeat');
    expect(candidate!.key).toBe(KEY);
    expect(candidate!.evidence.trigger).toBe('repeat');
    expect(candidate!.evidence.completedCount).toBe(6);
    expect(candidate!.evidence.sessionCount).toBe(3);
    expect(candidate!.evidence.windowDays).toBe(30);
    expect(candidate!.evidence.batchTotal).toBeUndefined();
    expect(candidate!.evidence.sampleDelegateIds).toEqual(['d6', 'd5', 'd4', 'd3', 'd2']);
  });

  it('6 件但只有 2 会话不触发（同会话刷量不算）', () => {
    const state = createBrainLibraryEngineState();
    for (let i = 1; i <= 6; i++) {
      expect(observeDelegateRun(state, run(`d${i}`, { sessionId: i <= 3 ? 's1' : 's2', startedAt: 1_000 }))).toBeNull();
    }
    expect(state.buckets.get(KEY)!.entries.length).toBe(6);
  });

  it('出窗：窗口外条目弃——30 天前的高量桶不帮 31 天后的新记录触发', () => {
    const state = createBrainLibraryEngineState();
    const day0 = 1_000_000_000;
    let n = 0;
    const feed = (sessionId: string, startedAt: number) =>
      observeDelegateRun(state, run(`d${++n}`, { sessionId, startedAt }));
    // 30 天前：3 会话 × 2 件 = 6 件（此刻本身会触发一次，属正常沉淀信号）。
    feed('s1', day0); feed('s1', day0);
    feed('s2', day0); feed('s2', day0);
    feed('s3', day0); feed('s3', day0);
    // 31 天后：旧条目全部出窗，桶重建，1 件 1 会话不触发。
    const later = observeDelegateRun(state, run('late', { sessionId: 's9', startedAt: day0 + 31 * DAY_MS }));
    expect(later).toBeNull();
    const bucket = state.buckets.get(KEY)!;
    expect(bucket.entries.length).toBe(1);
    expect(bucket.entries[0]!.delegateId).toBe('late');
  });

  it('批次触发优先于 repeat（同回合同键先到 batch 门槛即按 batch 出）', () => {
    const state = createBrainLibraryEngineState();
    // 3 会话各 2 件（历史，共 6 件——此时 repeat 已可触发一次），随后同回
    // 合再来 5 件：第 5 件同回合应按 batch 出（completedCount=5 指本回合）。
    let n = 0;
    const feed = (sessionId: string, turnId?: string, startedAt = 1_000) =>
      observeDelegateRun(state, run(`d${++n}`, { sessionId, turnId, startedAt }));
    feed('s1'); feed('s1'); feed('s2'); feed('s2');
    expect(feed('s3')).toBeNull();
    expect(feed('s3')!.trigger).toBe('repeat');
    const rotation = ['s1', 's2', 's3'];
    for (let i = 0; i < 4; i++) {
      const c = feed(rotation[i % 3]!, 't9', 2_000);
      // 件数早已过 repeat 门槛，会以 repeat 形态继续出（store 去重）；
      // 这里只钉：到第 5 件时 turnId 分组先命中 batch。
      void c;
    }
    const fifth = feed('s1', 't9', 2_000);
    expect(fifth!.trigger).toBe('batch');
    expect(fifth!.evidence.completedCount).toBe(5);
    expect(fifth!.evidence.batchTotal).toBe(5);
    expect(fifth!.evidence.windowDays).toBe(0);
  });

  it('卡 C 审查（P3-1）：混合出窗——条目按完成序入桶不保证 startedAt 升序，出窗按全量 filter', () => {
    const state = createBrainLibraryEngineState();
    const day0 = 1_000_000_000;
    let n = 0;
    const feed = (sessionId: string, startedAt: number) =>
      observeDelegateRun(state, run(`d${++n}`, { sessionId, startedAt }));
    // 乱序喂入：先 +20d（成为桶首），再 0d（更旧、排在后面）。桶首在窗内
    // 时不能短路跳过出窗检查——否则 0d 的陈旧条目一直留着抬高计数。
    feed('s1', day0 + 20 * DAY_MS); // d1
    feed('s2', day0); // d2
    // 31 天后观察（窗口起点 = day0 + 1d）：d1 在窗内、d2 必须出窗。
    feed('s3', day0 + 31 * DAY_MS); // d3
    feed('s3', day0 + 31 * DAY_MS); // d4
    feed('s4', day0 + 31 * DAY_MS); // d5
    // 窗内只有 d1 + d3..d5 = 4 件（<6）——不触发；若桶首短路漏清 d2，
    // 这里已是 6 件 4 会话，会误触发。
    expect(feed('s4', day0 + 31 * DAY_MS)).toBeNull(); // d6
    const candidate = feed('s5', day0 + 31 * DAY_MS); // d7：窗内 6 件 4 会话触发
    expect(candidate).not.toBeNull();
    expect(candidate!.trigger).toBe('repeat');
    expect(candidate!.evidence.completedCount).toBe(6); // 只算窗内（d1 + 5 件新）
    expect(candidate!.evidence.sessionCount).toBe(4); // s1/s3/s4/s5（s2 已出窗）
    expect(candidate!.evidence.sampleDelegateIds).toEqual(['d7', 'd6', 'd5', 'd4', 'd3']); // 不含 d2
    expect(state.buckets.get(KEY)!.entries.map(e => e.delegateId))
      .toEqual(['d1', 'd3', 'd4', 'd5', 'd6', 'd7']);
  });

  it('卡 C 审查（P3-1）：恰等 30 天（= 窗口起点）的条目保留（>= 边界）', () => {
    const state = createBrainLibraryEngineState();
    const day0 = 1_000_000_000;
    observeDelegateRun(state, run('edge', { sessionId: 's1', startedAt: day0 }));
    // 30 天整后观察：windowStart = day0 → 恰等窗口起点的条目保留。
    expect(observeDelegateRun(state, run('new', { sessionId: 's2', startedAt: day0 + 30 * DAY_MS }))).toBeNull();
    const bucket = state.buckets.get(KEY)!;
    expect(bucket.entries.map(e => e.delegateId)).toEqual(['edge', 'new']);
  });
});

describe('evaluateDepositEligibility — 去重 / 墓碑 / 保留键 / 重名', () => {
  const key = makeLibraryBucketKey('整理笔记', 'write', 'runner')!;
  const candidate = { key, name: '整理笔记', layer: 'personal' as const };
  const empty: LibraryEntriesView = { agents: [], dismissed: [] };

  it('全新键 + 全新名 → eligible', () => {
    expect(evaluateDepositEligibility(candidate, empty)).toEqual({ eligible: true });
  });

  it('同键已有条目 → duplicate-key（不出新）', () => {
    const library: LibraryEntriesView = {
      agents: [{ key, name: '整理笔记', layer: 'personal' }],
      dismissed: [],
    };
    expect(evaluateDepositEligibility(candidate, library)).toEqual({ eligible: false, reason: 'duplicate-key' });
  });

  it('删除写墓碑后同键不再沉淀（dismissed 优先级最强）', () => {
    const library: LibraryEntriesView = {
      agents: [{ key, name: '整理笔记', layer: 'personal' }],
      dismissed: [key],
    };
    expect(evaluateDepositEligibility(candidate, library)).toEqual({ eligible: false, reason: 'dismissed' });
    // 只有墓碑（条目已删）同样拒绝——「删除后同任务不重新入库」。
    expect(evaluateDepositEligibility(candidate, { agents: [], dismissed: [key] }))
      .toEqual({ eligible: false, reason: 'dismissed' });
  });

  it('保留键：名字撞内置保留名（按名字归一键，变形名也算）→ reserved-name', () => {
    expect(isReservedSubAgentName('探查', undefined, BUILTIN_SUB_AGENT_NAMES)).toBe(true);
    for (const name of ['探查', ' 探查 ', '探查!']) {
      const c = { key: makeLibraryBucketKey(name, 'read', 'runner')!, name, layer: 'personal' as const };
      expect(evaluateDepositEligibility(c, empty)).toEqual({ eligible: false, reason: 'reserved-name' });
    }
    // 无关名不受影响。
    expect(isReservedSubAgentName('整理笔记', undefined, BUILTIN_SUB_AGENT_NAMES)).toBe(false);
  });

  it('同层重名 → duplicate-name；跨层同名不冲突（两层文件独立）', () => {
    const library: LibraryEntriesView = {
      agents: [{ key: 'other|write|runner', name: '整理笔记', layer: 'personal' }],
      dismissed: [],
    };
    // 名字相同但 capability 不同 → 键不同，同层名撞 → duplicate-name。
    expect(evaluateDepositEligibility(candidate, library)).toEqual({ eligible: false, reason: 'duplicate-name' });
    // 项目层没有这条 → eligible。
    expect(evaluateDepositEligibility({ ...candidate, layer: 'project' }, library)).toEqual({ eligible: true });
  });
});

describe('内存保护（非产品上限）', () => {
  it('桶数工程上限 500（注释所写：内存保护，非产品上限）', () => {
    expect(LIBRARY_MAX_TRACKED_KEYS).toBe(500);
  });

  it('超上限淘汰最久未更新的桶', () => {
    const state = createBrainLibraryEngineState({ maxTrackedKeys: 2 });
    observeDelegateRun(state, run('a', { title: '任务一', startedAt: 1 }));
    observeDelegateRun(state, run('b', { title: '任务二', startedAt: 2 }));
    expect(state.buckets.size).toBe(2);
    // 第三个桶挤掉最久未更新的「任务一」。
    observeDelegateRun(state, run('c', { title: '任务三', startedAt: 3 }));
    expect(state.buckets.size).toBe(2);
    expect(state.buckets.has(makeLibraryBucketKey('任务一', 'read', 'runner')!)).toBe(false);
    expect(state.buckets.has(makeLibraryBucketKey('任务二', 'read', 'runner')!)).toBe(true);
    expect(state.buckets.has(makeLibraryBucketKey('任务三', 'read', 'runner')!)).toBe(true);
    // 刷新「任务二」后，再进新桶挤掉的是「任务三」（未被刷新）。
    observeDelegateRun(state, run('b2', { title: '任务二', startedAt: 4 }));
    observeDelegateRun(state, run('d', { title: '任务四', startedAt: 5 }));
    expect(state.buckets.size).toBe(2);
    expect(state.buckets.has(makeLibraryBucketKey('任务二', 'read', 'runner')!)).toBe(true);
    expect(state.buckets.has(makeLibraryBucketKey('任务四', 'read', 'runner')!)).toBe(true);
    expect(state.buckets.has(makeLibraryBucketKey('任务三', 'read', 'runner')!)).toBe(false);
  });

  it('整桶出窗即删桶（窗口外键即弃）', () => {
    const state = createBrainLibraryEngineState();
    const day0 = 1_000_000_000;
    observeDelegateRun(state, run('old', { title: '旧任务', startedAt: day0 }));
    expect(state.buckets.size).toBe(1);
    // 31 天后的新观察把旧桶清出窗口。
    observeDelegateRun(state, run('new', { title: '别的任务', startedAt: day0 + 31 * DAY_MS }));
    expect(state.buckets.has(makeLibraryBucketKey('旧任务', 'read', 'runner')!)).toBe(false);
    expect(state.buckets.size).toBe(1);
  });
});

describe('卡 C 审查（P2-c）：候选名清洗', () => {
  it('候选 name = 清洗后的标题（trim + 剥 \\p{C}），与落盘名同源', () => {
    const state = createBrainLibraryEngineState();
    // 单件不触发任何门槛；桶名已按清洗后的标题建立。
    expect(observeDelegateRun(state, run('d1', { title: '  核对引用\u200B ', turnId: 't1' }))).toBeNull();
    const bucket = state.buckets.get(makeLibraryBucketKey('核对引用', 'read', 'runner')!)!;
    expect(bucket.name).toBe('核对引用');
    // 触发后的候选名同样清洗。
    for (let i = 2; i <= 5; i++) observeDelegateRun(state, run(`d${i}`, { title: ' 核对引用\u001B ', turnId: 't1' }));
    const candidate = observeDelegateRun(state, run('d6', { title: ' 核对引用 ', turnId: 't1' }));
    expect(candidate).not.toBeNull();
    expect(candidate!.name).toBe('核对引用');
  });
});
