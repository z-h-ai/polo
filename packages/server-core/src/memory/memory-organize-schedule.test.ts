/**
 * POO-260 U-C8 — 自动整理 Proof（memory-organize-schedule）：
 * - 节流条件（shouldRunOrganize 真值表）：<30 条不跑；20 条/24h 触发；
 *   24h 内仅一次（新增再多也顶不住节流窗）；
 * - 样本上限：system ≤150（标题＋正文前 300 字）、user ≤100（仅标题）；
 * - 严格解析：幻觉 id/非样本 id/merges 缺标题正文剔除；reminders 空备注按
 *   kind 合成；
 * - 整理动作经 applyOrganize 应用＋内部记录（cost 信封恒带）；无动作不调用；
 * - 节流状态先写（尝试计数——失败等下一窗口，不热重试）；状态跨重启持久。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach } from 'bun:test';

import {
  MemoryOrganizer,
  parseOrganizeOutput,
  resetOrganizeStateForTests,
  shouldRunOrganize,
  type MemoryOrganizerHost,
  type OrganizeSampleEntry,
} from './organizer.ts';
import type { MemoryAdminClient } from '@polo-ai/shared/admin/memory-admin-client';
import type { MemoryLogEntry, MemoryLogSpaceKey } from './internal-log.ts';

const SPACE: MemoryLogSpaceKey = { accountId: 'acc', productSpaceId: 'space-1' };
const DAY_MS = 24 * 60 * 60 * 1000;

function uuid(n: number): string {
  const hex = n.toString(16).padStart(4, '0');
  return `00000000-0000-4000-8000-${hex}00000000`;
}

function systemEntry(n: number, bodyLength = 20): OrganizeSampleEntry & { title?: string } {
  return {
    id: uuid(n),
    origin: 'system',
    category: 'preference',
    title: `条目 ${n}`,
    body: '很'.repeat(bodyLength),
  };
}

function entryDto(entry: { id: string; origin: string; category?: string; title?: string; body: string }) {
  return {
    id: entry.id,
    layer: 'global' as const,
    category: (entry.category ?? 'preference') as 'preference',
    origin: entry.origin as 'system',
    body: entry.body,
    status: 'active' as const,
    revision: 1,
    ...(entry.title ? { title: entry.title } : {}),
  };
}

describe('U-C8 节流条件（shouldRunOrganize）', () => {
  it('条目 <30 不跑（哪怕新增再多、隔了再久）', () => {
    expect(shouldRunOrganize({ systemActiveEntries: 29, msSinceLastAttempt: 10 * DAY_MS, newSystemEntriesSinceLastAttempt: 500 })).toBe(false);
    expect(shouldRunOrganize({ systemActiveEntries: 0, msSinceLastAttempt: Number.POSITIVE_INFINITY, newSystemEntriesSinceLastAttempt: Number.POSITIVE_INFINITY })).toBe(false);
  });

  it('24h 内仅一次（新增 50 条也顶不住节流窗）', () => {
    expect(shouldRunOrganize({ systemActiveEntries: 40, msSinceLastAttempt: 2 * 60 * 60 * 1000, newSystemEntriesSinceLastAttempt: 50 })).toBe(false);
    expect(shouldRunOrganize({ systemActiveEntries: 40, msSinceLastAttempt: DAY_MS - 1, newSystemEntriesSinceLastAttempt: 99 })).toBe(false);
  });

  it('20 条新增触发（已过 24h 顶）', () => {
    expect(shouldRunOrganize({ systemActiveEntries: 40, msSinceLastAttempt: DAY_MS + 1, newSystemEntriesSinceLastAttempt: 20 })).toBe(true);
  });

  it('24h 触发臂（新增不足也照跑）', () => {
    expect(shouldRunOrganize({ systemActiveEntries: 30, msSinceLastAttempt: 2 * DAY_MS, newSystemEntriesSinceLastAttempt: 0 })).toBe(true);
    expect(shouldRunOrganize({ systemActiveEntries: 30, msSinceLastAttempt: Number.POSITIVE_INFINITY, newSystemEntriesSinceLastAttempt: Number.POSITIVE_INFINITY })).toBe(true);
  });
});

describe('U-C8 严格解析 parseOrganizeOutput', () => {
  const sampled = new Set([uuid(1), uuid(2), uuid(3)]);

  it('合法产出全量解析', () => {
    const raw = JSON.stringify({
      merges: [{ keepId: uuid(1), mergeIds: [uuid(2)], mergedTitle: '合并后', mergedBody: '合并正文' }],
      archives: [{ id: uuid(3), reason: '已过期' }],
      reminders: [{ entryIds: [uuid(1)], kind: 'possible_duplicate', note: '待确认' }],
    });
    const parsed = parseOrganizeOutput(raw, sampled);
    expect(parsed.parseOk).toBe(true);
    expect(parsed.rejected).toBe(0);
    expect(parsed.output.merges[0]!.keepId).toBe(uuid(1));
    expect(parsed.output.archives[0]!.id).toBe(uuid(3));
    expect(parsed.output.reminders[0]!.kind).toBe('possible_duplicate');
  });

  it('幻觉 id／非样本 id／merges 缺标题正文剔除；reminders 空备注按 kind 合成', () => {
    const raw = JSON.stringify({
      merges: [
        { keepId: 'not-a-uuid', mergeIds: [uuid(2)], mergedTitle: 'x', mergedBody: 'y' },
        { keepId: uuid(1), mergeIds: [uuid(2)] },
        { keepId: uuid(1), mergeIds: [], mergedTitle: 'x', mergedBody: 'y' },
        { keepId: uuid(1), mergeIds: [uuid(2)], mergedTitle: 'ok', mergedBody: 'ok' },
      ],
      archives: [{ id: uuid(9) }, { id: uuid(3), reason: 'r' }],
      reminders: [
        { entryIds: [uuid(1)], kind: 'possibly_stale' },
        { entryIds: [], kind: 'possible_duplicate', note: 'n' },
        { entryIds: [uuid(1)], kind: 'nonsense', note: 'n' },
      ],
    });
    const parsed = parseOrganizeOutput(raw, sampled);
    expect(parsed.parseOk).toBe(true);
    expect(parsed.output.merges).toHaveLength(1);
    expect(parsed.output.archives.map(archive => archive.id)).toEqual([uuid(3)]);
    expect(parsed.output.reminders).toHaveLength(1);
    expect(parsed.output.reminders[0]!.note).toContain('过时');
    // rejected：3 merges（坏 id/缺标题正文/空 mergeIds）＋1 archive＋2 reminders = 6
    expect(parsed.rejected).toBe(6);
  });

  it('批 3 复查 P1-8：reminders 指向亲述（user）条目合法入产出；merges/archives 仍限 system', () => {
    const raw = JSON.stringify({
      merges: [{ keepId: uuid(1), mergeIds: [uuid(2)], mergedTitle: 'x', mergedBody: 'y' }],
      reminders: [
        { entryIds: [uuid(1001)], kind: 'possible_duplicate', note: '亲述条目疑似重复' },
        { entryIds: [uuid(3)], kind: 'possibly_stale', note: 'system 条目' },
      ],
    })
    const userSampled = new Set([uuid(1001)])
    const parsed = parseOrganizeOutput(raw, sampled, userSampled)
    expect(parsed.parseOk).toBe(true)
    expect(parsed.output.reminders.map(reminder => reminder.entryIds)).toEqual([[uuid(1001)], [uuid(3)]])
    // archives 引用 user id 仍被剔（来源守卫边界不动）。
    const raw2 = JSON.stringify({ archives: [{ id: uuid(1001) }] })
    const parsed2 = parseOrganizeOutput(raw2, sampled, userSampled)
    expect(parsed2.output.archives).toEqual([])
    expect(parsed2.rejected).toBe(1)
  })

  it('非法 JSON／非对象 → parseOk:false', () => {
    expect(parseOrganizeOutput('nope', sampled).parseOk).toBe(false);
    expect(parseOrganizeOutput('[]', sampled).parseOk).toBe(false);
  });
});

// ── 集成面（假 host 实跑整理流程）────────────────────────────────────────

interface Harness {
  host: MemoryOrganizerHost
  logs: MemoryLogEntry[]
  prompts: string[]
  applies: Array<Record<string, unknown>>
  completionScript: string
  entries: Array<ReturnType<typeof entryDto>>
  stateDir: string
}

function makeHarness(entries: Array<ReturnType<typeof entryDto>>): Harness {
  const stateDir = mkdtempSync(join(tmpdir(), 'organize-state-'));
  const harness: Harness = {
    host: undefined as unknown as MemoryOrganizerHost,
    logs: [],
    prompts: [],
    applies: [],
    completionScript: '{"merges":[],"archives":[],"reminders":[]}',
    entries,
    stateDir,
  };
  const client = {
    listEntries: async (_spaceId: string, params?: { cursor?: string }) => {
      // 单页全量返回（分页循环由 nextCursor 控制结束）。
      void params;
      return { total: harness.entries.length, items: harness.entries, nextCursor: null };
    },
    applyOrganize: async (_spaceId: string, input: Record<string, unknown>) => {
      harness.applies.push(input);
      return { runId: 'run-1', stats: { merged: 0, archived: 0, reminders: 0 } };
    },
  } as unknown as MemoryAdminClient;
  harness.host = {
    now: () => Date.now(),
    resolveClient: async () => client,
    runCompletion: async input => {
      harness.prompts.push(input.prompt);
      return { text: harness.completionScript };
    },
    appendLog: entry => harness.logs.push(entry),
    stateDir,
  };
  return harness;
}

afterAll(() => {
  rmSync(join(tmpdir(), 'organize-state-'), { recursive: true, force: true });
});

describe('U-C8 整理流程（假 host 实跑）', () => {
  beforeEach(() => {
    resetOrganizeStateForTests();
  });

  it('样本上限：system ≤150（正文预览 ≤300 字）、user ≤100 仅标题；无动作不调用 applyOrganize', async () => {
    const entries = [
      ...Array.from({ length: 200 }, (_, i) => entryDto(systemEntry(i, 400))),
      ...Array.from({ length: 120 }, (_, i) => entryDto({ id: uuid(1000 + i), origin: 'user', title: `亲述 ${i}`, body: 'x'.repeat(50) })),
    ];
    const harness = makeHarness(entries);
    const organizer = new MemoryOrganizer(harness.host);
    organizer.noteTurn(SPACE);
    await new Promise(resolve => setTimeout(resolve, 20));
    // 节流状态已写（首次无记录 → 应判定跑）。
    expect(harness.prompts).toHaveLength(1);
    // system 样本 ≤150、user 样本 ≤100。
    const prompt = harness.prompts[0]!;
    const systemMatches = prompt.match(/^- id=/gm) ?? [];
    expect(systemMatches.length).toBe(150 + 100);
    // 正文预览 ≤300 字（样本行里没有出现 400 字连排的完整正文）。
    expect(prompt).not.toContain('很'.repeat(301));
    // user 条目只出现标题（仅标题行），不出现其正文。
    expect(prompt).toContain('亲述 0');
    expect(prompt).not.toContain('x'.repeat(50));
    // 模型输出为空动作 → 不调用 applyOrganize，落 no_actions 记录（含花费不变量）。
    expect(harness.applies).toHaveLength(0);
    const log = harness.logs.find(entry => entry.kind === 'organize' && entry.outcome === 'no_actions');
    expect(log).toBeDefined();
    expect(log && (log.cost === null || typeof log.cost === 'number')).toBe(true);
  });

  it('有动作 → applyOrganize 收到解析后产出＋cost 信封；内部记录 outcome ok', async () => {
    const entries = Array.from({ length: 30 }, (_, i) => entryDto(systemEntry(i)));
    const harness = makeHarness(entries);
    harness.completionScript = JSON.stringify({
      merges: [{ keepId: uuid(1), mergeIds: [uuid(2)], mergedTitle: '合并', mergedBody: '正文' }],
      archives: [{ id: uuid(3), reason: '过时' }],
      reminders: [{ entryIds: [uuid(1)], kind: 'possible_duplicate', note: '确认' }],
    });
    const organizer = new MemoryOrganizer(harness.host);
    organizer.noteTurn(SPACE);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(harness.applies).toHaveLength(1);
    const applied = harness.applies[0]! as { merges: unknown[]; archives: unknown[]; reminders: unknown[]; cost: { costSource: string } };
    expect(applied.merges).toHaveLength(1);
    expect(applied.archives).toHaveLength(1);
    expect(applied.reminders).toHaveLength(1);
    // D13：cost 信封恒带（无用量 → costSource unavailable）。
    expect(applied.cost.costSource).toBe('unavailable');
    const log = harness.logs.find(entry => entry.kind === 'organize' && entry.outcome === 'ok');
    expect(log).toBeDefined();
    expect(log?.ids).toContain(uuid(1));
  });

  it('24h 内仅一次跨轮生效：跑过一次后同窗口第二轮不跑（状态持久）', async () => {
    const entries = Array.from({ length: 30 }, (_, i) => entryDto(systemEntry(i)));
    const harness = makeHarness(entries);
    const organizer = new MemoryOrganizer(harness.host);
    organizer.noteTurn(SPACE);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(harness.prompts).toHaveLength(1);
    // 第二轮（同一状态目录）：节流窗内不跑。
    organizer.noteTurn(SPACE);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(harness.prompts).toHaveLength(1);
    // 状态文件在磁盘上（跨重启持久）。
    const { existsSync, readFileSync } = await import('node:fs');
    const statePath = join(harness.stateDir, 'organize-state.json');
    expect(existsSync(statePath)).toBe(true);
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as { spaces: Record<string, { lastAttemptAtMs: number }> };
    expect(Object.keys(state.spaces)).toHaveLength(1);
  });

  it('失败静默：补全抛错只落 error 记录、不反噬 noteTurn；同窗口内不热重试', async () => {
    const entries = Array.from({ length: 30 }, (_, i) => entryDto(systemEntry(i)));
    const harness = makeHarness(entries);
    harness.host.runCompletion = async () => {
      throw new Error('completion down');
    };
    const organizer = new MemoryOrganizer(harness.host);
    expect(() => organizer.noteTurn(SPACE)).not.toThrow();
    await new Promise(resolve => setTimeout(resolve, 20));
    const log = harness.logs.find(entry => entry.kind === 'organize' && entry.outcome === 'error');
    expect(log).toBeDefined();
    // 状态已写（尝试计数）→ 同窗口第二轮不重试。
    organizer.noteTurn(SPACE);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(harness.logs.filter(entry => entry.kind === 'organize' && entry.outcome === 'error')).toHaveLength(1);
  });

  it('未登录（resolveClient null）→ 静默跳过（无日志无调用）', async () => {
    const harness = makeHarness(Array.from({ length: 30 }, (_, i) => entryDto(systemEntry(i))));
    harness.host.resolveClient = async () => null;
    const organizer = new MemoryOrganizer(harness.host);
    organizer.noteTurn(SPACE);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(harness.logs.filter(entry => entry.kind === 'organize')).toHaveLength(0);
    expect(harness.prompts).toHaveLength(0);
  });
});
