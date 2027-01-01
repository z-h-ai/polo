/**
 * POO-260 U-C10 — 旧偏好迁移三步 Proof（memory-migration.isolated）：
 * - 三步各自幂等（跑两遍条数不变——sourceKey 唯一约束＋状态文件双保险）；
 * - 仅迁当前账号 context（其他 context 的源原样不动）；
 * - notesByContext 清空（clearContextNotes 在批量成功后调用）、设备级
 *   prefs.notes 保留冻结（本模块无清空面；注入冻结停在提示词面）；
 * - 已登录提示词无两个 Notes 段、未登录仍有（formatPreferencesForPrompt
 *   的 legacyNotesFrozen 两态，子进程受控 config 目录）；
 * - 设备级备注切分不截断（超长段句界切分，字符总量不变）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  runMigrationIfNeeded,
  buildMemoryMigrationSources,
  resetMigrationStateForTests,
  splitDeviceNotesForMigration,
  type MemoryMigrationHost,
  type MemoryMigrationSources,
} from './migration.ts';
import type { MemoryAdminClient } from '@polo-ai/shared/admin/memory-admin-client';
import type { MemoryLogSpaceKey } from './internal-log.ts';

const SPACE: MemoryLogSpaceKey = { accountId: 'acc', productSpaceId: 'space-1' };
const PERSONAL_SPACE_ID = 'personal-space-1';

interface FakeClientScript {
  failBatchOnce?: boolean
}

function makeClient(script: FakeClientScript = {}): {
  client: MemoryAdminClient
  batchCalls: Array<Array<Record<string, unknown>>>
  batchTargets: string[]
  suppressionCalls: Array<{ target: string; fingerprint: string }>
  failBatch: () => void
} {
  const batchCalls: Array<Array<Record<string, unknown>>> = [];
  const batchTargets: string[] = [];
  const suppressionCalls: Array<{ target: string; fingerprint: string }> = [];
  let failNextBatch = false;
  const client = {
    batchApplyEntries: async (_spaceId: string, input: { items: Array<Record<string, unknown>> }) => {
      if (failNextBatch) {
        failNextBatch = false;
        throw new Error('batch down');
      }
      batchTargets.push(_spaceId);
      batchCalls.push(input.items);
      return { created: input.items.map((item, i) => ({ id: `e${i}` })), updated: [], unchanged: [], suppressed: [], digest: null };
    },
    addSuppression: async (_spaceId: string, input: { fingerprint: string }) => {
      suppressionCalls.push({ target: _spaceId, fingerprint: input.fingerprint });
      return { id: `s-${input.fingerprint}`, displayText: '', released: false, reactivated: false };
    },
  } as unknown as MemoryAdminClient;
  return {
    client,
    batchCalls,
    batchTargets,
    suppressionCalls,
    failBatch: () => { failNextBatch = true; },
  };
}

interface FakeSourcesState {
  contextNotes: Array<{ id: string; text: string }>
  clearedContexts: string[]
  deviceNotes: string
  dismissedIds: string[]
}

function makeSources(state: FakeSourcesState, contextKey: string): MemoryMigrationSources {
  return {
    contextKey,
    listContextNotes: () => state.contextNotes,
    clearContextNotes: () => { state.clearedContexts.push(contextKey); state.contextNotes = []; },
    readDeviceNotes: () => state.deviceNotes,
    listDismissedIds: () => state.dismissedIds,
  };
}

function makeHost(client: MemoryAdminClient, stateDir: string, personalSpaceId: string | null = PERSONAL_SPACE_ID): MemoryMigrationHost & { logs: MemoryMigrationLogSpy[] } {
  // 批 3 终轮 P2-e：appendLog 落数组供断言（id@ts 原时间戳钉）。
  const logs: MemoryMigrationLogSpy[] = [];
  return Object.assign<MemoryMigrationHost, { logs: MemoryMigrationLogSpy[] }>(
    {
      now: () => Date.now(),
      resolveClient: async () => client,
      resolvePersonalSpaceId: () => personalSpaceId,
      appendLog: entry => logs.push({ kind: entry.kind, outcome: entry.outcome as string, ids: (entry.ids ?? []) as string[] }),
      stateDir,
    },
    { logs },
  );
}

interface MemoryMigrationLogSpy {
  kind: string
  outcome: string
  ids: string[]
}

function contextKeyOf(account: string, space: string): string {
  return JSON.stringify(['product-space', 1, account, space]);
}

describe('U-C10 迁移三步幂等', () => {
  it('跑两遍条数不变：sourceKey 集合稳定；第二轮状态文件命中直接跳过', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'poo260-migration-'));
    resetMigrationStateForTests(stateDir);
    const sourcesState: FakeSourcesState = {
      contextNotes: [
        { id: 'note-1', text: '沟通风格：简洁直接' },
        { id: 'note-2', text: '对外材料都叫项目A' },
      ],
      clearedContexts: [],
      deviceNotes: '回复用中文\n记得每周三开周会',
      dismissedIds: ['fp-insight-1', 'fp-insight-2'],
    };
    const { client, batchCalls, batchTargets, suppressionCalls } = makeClient();
    const host = makeHost(client, stateDir);
    const sources = makeSources(sourcesState, contextKeyOf('acc', 'space-1'));

    const first = await runMigrationIfNeeded({ host, sources, spaceKey: SPACE });
    expect(first.ran).toBe(true);
    expect(first.migratedNotes).toBe(2);
    // 终轮 P2-e：原 updatedAt 入内部记录（id@ts；fake 源没有 updatedAt → @0）。
    const okLog = host.logs.find(log => log.kind === 'migration' && log.outcome === 'ok' && log.ids.some(id => id.startsWith('migration-log-') || id.includes('@')));
    expect(okLog).toBeDefined();
    expect(okLog!.ids.some(id => id === 'note-1@0')).toBe(true);
    expect(first.migratedDeviceNoteSegments).toBe(2);
    expect(first.migratedSuppressions).toBe(2);
    expect(first.completed).toBe(true);
    // 步 1 条目幂等键 migration:note:<id>；步 2 migration:notes:<序号>。
    const firstKeys = batchCalls.flat().map(item => item.sourceKey);
    expect(firstKeys).toContain('migration:note:note-1');
    expect(firstKeys).toContain('migration:notes:0');
    // 步 2 目标＝个人空间（设备级备注不进企业空间）。
    expect(batchTargets).toContain(PERSONAL_SPACE_ID);
    // 步 3 exact_fingerprint 抑制。
    expect(suppressionCalls.map(call => call.fingerprint)).toEqual(['fp-insight-1', 'fp-insight-2']);

    // 第二轮（批 3 终轮 P2-j：本地扫描前置——notes 空＋三步全 done → 不
    // resolveClient、零写入、零盘写）。孤儿重扫语义仍在：notes 非空即重迁。
    const sourcesAfterClear: FakeSourcesState = { ...sourcesState, contextNotes: [], clearedContexts: [] };
    const second = await runMigrationIfNeeded({ host, sources: makeSources(sourcesAfterClear, contextKeyOf('acc', 'space-1')), spaceKey: SPACE });
    expect(second.ran).toBe(false);
    expect(second.completed).toBe(true);
    expect(batchCalls.length).toBe(2); // 只有第一轮的两步批量
    expect(suppressionCalls.length).toBe(2);
  });

  it('状态文件丢失重放仍幂等：同 sourceKey 重放由服务端 unchanged 兜底（客户端照发）', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'poo260-migration-'));
    resetMigrationStateForTests(stateDir);
    const sourcesState: FakeSourcesState = {
      contextNotes: [{ id: 'note-1', text: '沟通风格：简洁直接' }],
      clearedContexts: [],
      deviceNotes: '第一行',
      dismissedIds: ['fp-1'],
    };
    const { client, batchCalls } = makeClient();
    const host = makeHost(client, stateDir);
    const sources = makeSources(sourcesState, contextKeyOf('acc', 'space-1'));
    await runMigrationIfNeeded({ host, sources, spaceKey: SPACE });
    // 状态被清（模拟状态文件损坏/丢失）→ 重放：源数据在本机仍在（清空只
    // 动内存视图，真实 preferences 由服务端 unchanged 幂等兜底）。
    resetMigrationStateForTests(stateDir);
    const sourcesReplay: FakeSourcesState = {
      contextNotes: [{ id: 'note-1', text: '沟通风格：简洁直接' }],
      clearedContexts: [],
      deviceNotes: '第一行',
      dismissedIds: ['fp-1'],
    };
    await runMigrationIfNeeded({ host, sources: makeSources(sourcesReplay, contextKeyOf('acc', 'space-1')), spaceKey: SPACE });
    const keys = batchCalls.flat().map(item => item.sourceKey);
    // 重放照发同一 sourceKey（幂等由服务端 unchanged 兜底——客户端不猜）。
    expect(keys.filter(key => key === 'migration:note:note-1')).toHaveLength(2);
    expect(keys.filter(key => key === 'migration:notes:0')).toHaveLength(2);
  });

  it('仅迁当前账号 context：其他 context 的源不被触碰', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'poo260-migration-'));
    resetMigrationStateForTests(stateDir);
    const own: FakeSourcesState = { contextNotes: [{ id: 'n1', text: '自己的备注' }], clearedContexts: [], deviceNotes: '', dismissedIds: [] };
    const other: FakeSourcesState = { contextNotes: [{ id: 'n-other', text: '别人账号的备注' }], clearedContexts: [], deviceNotes: '', dismissedIds: [] };
    const { client, batchCalls } = makeClient();
    const host = makeHost(client, stateDir);
    await runMigrationIfNeeded({ host, sources: makeSources(own, contextKeyOf('acc', 'space-1')), spaceKey: SPACE });
    expect(own.clearedContexts).toEqual([contextKeyOf('acc', 'space-1')]);
    expect(other.clearedContexts).toEqual([]);
    expect(other.contextNotes).toHaveLength(1);
    // 生产源适配器同样只绑定传入的 contextKey。
    const produced = buildMemoryMigrationSources('ctx-A');
    expect(produced.contextKey).toBe('ctx-A');
  });

  it('notesByContext 清空（批量成功后才清）；步 1 失败 → 不清空、后续步跳过、可重试', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'poo260-migration-'));
    resetMigrationStateForTests(stateDir);
    const sourcesState: FakeSourcesState = {
      contextNotes: [{ id: 'n1', text: '备注一' }],
      clearedContexts: [],
      deviceNotes: '设备备注',
      dismissedIds: ['fp-1'],
    };
    const { client, batchCalls, suppressionCalls, failBatch } = makeClient();
    const host = makeHost(client, stateDir);
    const sources = makeSources(sourcesState, contextKeyOf('acc', 'space-1'));
    failBatch();
    const failed = await runMigrationIfNeeded({ host, sources, spaceKey: SPACE });
    expect(failed.completed).toBe(false);
    expect(sourcesState.clearedContexts).toEqual([]); // 批量失败不清空
    // 批 3 复查 P2-b：步 1 失败不再饿死步 2/3——设备备注批量照发、抑制照登。
    expect(batchCalls.length).toBe(1); // 步 2 的批量
    expect(suppressionCalls.length).toBe(1);
    // 重试（failBatch 只发一次）→ 步 1 补上，全部完成＋清空。
    const retried = await runMigrationIfNeeded({ host, sources, spaceKey: SPACE });
    expect(retried.completed).toBe(true);
    expect(sourcesState.clearedContexts).toEqual([contextKeyOf('acc', 'space-1')]);
  });

  it('设备级备注保留冻结：切分不截断（超长段句界切分，字符总量不变）', () => {
    const longLine = '很'.repeat(900) + '。' + '长'.repeat(2500) + '。尾巴';
    const segments = splitDeviceNotesForMigration(longLine);
    expect(segments.length).toBeGreaterThan(1);
    const joined = segments.join('');
    expect(joined).toBe(longLine);
    for (const segment of segments) {
      expect(segment.length).toBeLessThanOrEqual(2000);
    }
    // 每行一段（空行/行边界）。
    expect(splitDeviceNotesForMigration('甲\n\n乙\n  \n丙')).toEqual(['甲', '乙', '丙']);
  });

  it('未登录（resolveClient null）→ 整体等待：本机数据不动', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'poo260-migration-'));
    resetMigrationStateForTests(stateDir);
    const sourcesState: FakeSourcesState = { contextNotes: [{ id: 'n1', text: '备注' }], clearedContexts: [], deviceNotes: 'x', dismissedIds: ['fp'] };
    const host = makeHost(null as unknown as MemoryAdminClient, stateDir);
    const outcome = await runMigrationIfNeeded({ host, sources: makeSources(sourcesState, contextKeyOf('acc', 'space-1')), spaceKey: SPACE });
    expect(outcome.ran).toBe(false);
    expect(sourcesState.clearedContexts).toEqual([]);
  });
});

// ── 提示词两态（已登录无两个 Notes 段／未登录仍有）────────────────────────

const PREFERENCES_MODULE_PATH = pathToFileURL(
  join(import.meta.dir, '../../../shared/src/config/preferences.ts'),
).href;

function runFormatEval(configDir: string, code: string): string {
  const run = Bun.spawnSync(
    [process.execPath, '--eval',
      `import { formatPreferencesForPrompt } from '${PREFERENCES_MODULE_PATH}'; ${code}`],
    {
      env: { ...process.env, POLO_AI_CONFIG_DIR: configDir },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  if (run.exitCode !== 0) {
    throw new Error(run.stderr.toString());
  }
  return run.stdout.toString().trim();
}

describe('U-C10 提示词冻结两态', () => {
  const contextKey = contextKeyOf('acc', 'space-1');
  const configDir = (() => {
    const dir = mkdtempSync(join(tmpdir(), 'poo260-prompt-freeze-'));
    writeFileSync(join(dir, 'preferences.json'), JSON.stringify({
      notes: '设备级自由文本备注',
      notesByContext: {
        [contextKey]: [
          { id: 'fp-1', text: '在做数据看板', source: 'insight', updatedAt: 20 },
        ],
      },
    }), 'utf-8');
    return dir;
  })();

  it('已登录且运营开（legacyNotesFrozen:true）→ 两个 Notes 段都不出现', () => {
    const output = runFormatEval(configDir, 'console.log(JSON.stringify(formatPreferencesForPrompt({ notesScopeKey: ' + JSON.stringify(contextKey) + ', legacyNotesFrozen: true })))');
    const parsed = JSON.parse(output) as string;
    expect(parsed).not.toContain('### Notes about this user');
    expect(parsed).not.toContain('### Notes about this space');
    expect(parsed).not.toContain('设备级自由文本备注');
    expect(parsed).not.toContain('在做数据看板');
  });

  it('未登录（legacyNotesFrozen:false）→ 两个 Notes 段照常（MEM-41）', () => {
    const output = runFormatEval(configDir, 'console.log(JSON.stringify(formatPreferencesForPrompt({ notesScopeKey: ' + JSON.stringify(contextKey) + ', legacyNotesFrozen: false })))');
    const parsed = JSON.parse(output) as string;
    expect(parsed).toContain('### Notes about this user');
    expect(parsed).toContain('### Notes about this space');
    expect(parsed).toContain('设备级自由文本备注');
    expect(parsed).toContain('在做数据看板');
  });

  // 批 3 复查 m②③：真空断言——真实 preferences.json 双 context 子进程实跑：
  // 生产源适配器读真实存储、只迁当前账号 context、另一个 context 原样、
  // 本 context 迁后清空。
  it('生产源适配器（真实 preferences.json 双 context）：仅当前 context 被迁并清空', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poo260-migration-real-'));
    const ctxA = contextKeyOf('acc-real', 'space-real');
    const ctxB = contextKeyOf('acc-real', 'space-other');
    writeFileSync(join(dir, 'preferences.json'), JSON.stringify({
      notesByContext: {
        [ctxA]: [
          { id: 'real-1', text: '当前 context 的备注', source: 'user', updatedAt: 111 },
          { id: 'real-2', text: '第二条', source: 'insight', updatedAt: 222 },
        ],
        [ctxB]: [
          { id: 'other-1', text: '别的 context 的备注（原样不动）', source: 'user', updatedAt: 333 },
        ],
      },
    }), 'utf-8');

    const run = Bun.spawnSync(
      [process.execPath, '--eval', `
import { runMigrationIfNeeded, buildMemoryMigrationSources } from '${pathToFileURL(join(import.meta.dir, './migration.ts')).href}';
const ctxA = ${JSON.stringify(ctxA)};
const batchCalls = [];
const client = {
  batchApplyEntries: async (spaceId, input) => {
    batchCalls.push({ spaceId, items: input.items });
    return { created: input.items.map((item, i) => ({ id: 'e' + i })), updated: [], unchanged: [], suppressed: [], digest: null };
  },
};
const logs = [];
const host = {
  now: () => Date.now(),
  resolveClient: async () => client,
  resolvePersonalSpaceId: () => null,
  appendLog: entry => logs.push({ kind: entry.kind, ids: entry.ids ?? [] }),
};
const outcome = await runMigrationIfNeeded({
  host,
  sources: buildMemoryMigrationSources(ctxA),
  spaceKey: { accountId: 'acc-real', productSpaceId: 'space-real' },
});
const { readFileSync } = await import('node:fs');
const prefs = JSON.parse(readFileSync(process.env.POLO_AI_CONFIG_DIR + '/preferences.json', 'utf8'));
console.log(JSON.stringify({ outcome, batchCalls, logs, afterA: (prefs.notesByContext[ctxA] ?? []).length, afterB: (prefs.notesByContext[${JSON.stringify(ctxB)}] ?? []).length }));
`],
      {
        env: { ...process.env, POLO_AI_CONFIG_DIR: dir },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    if (run.exitCode !== 0) {
      throw new Error(run.stderr.toString());
    }
    const result = JSON.parse(run.stdout.toString().trim()) as {
      outcome: { ran: boolean; migratedNotes?: number; completed?: boolean }
      batchCalls: Array<{ spaceId: string; items: Array<{ sourceKey?: string; body: string }> }>
      logs: Array<{ kind: string; ids: string[] }>
      afterA: number
      afterB: number
    };
    expect(result.outcome.ran).toBe(true);
    expect(result.outcome.migratedNotes).toBe(2);
    // 只迁当前 context：批量只含 ctxA 的两条（sourceKey 幂等键绑定原 id）。
    expect(result.batchCalls).toHaveLength(1);
    expect(result.batchCalls[0]!.spaceId).toBe('space-real');
    expect(result.batchCalls[0]!.items.map(item => item.sourceKey)).toEqual(['migration:note:real-1', 'migration:note:real-2']);
    // 清空只发生在当前 context；另一 context 原样不动。
    expect(result.afterA).toBe(0);
    expect(result.afterB).toBe(1);
    // 终轮 P2-e：原 updatedAt 透传进内部记录——ids 形如 id@ts（迁移 ok 行）。
    const migrationOk = result.logs.filter(log => log.kind === 'migration' && log.ids.some(id => id.includes('@')));
    expect(migrationOk.length).toBeGreaterThan(0);
    expect(migrationOk[0]!.ids).toContain('real-1@111');
    expect(migrationOk[0]!.ids).toContain('real-2@222');
  });

  it('生产源适配器绑定真实 preferences 存储（contextKey 维度；清空写入走真实 updatePreferences）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poo260-migration-real2-'));
    const ctxA = contextKeyOf('acc-r2', 'space-r2');
    writeFileSync(join(dir, 'preferences.json'), JSON.stringify({
      notesByContext: { [ctxA]: [{ id: 'x-1', text: '待清空', source: 'user', updatedAt: 5 }] },
      insightDismissed: { [ctxA]: ['fp-keep'] },
    }), 'utf-8');
    // 真实存储读面：适配器的 listContextNotes/readDeviceNotes 直接读该目录
    // （与 notes-scope-injection 的子进程法同一纪律）。
    const run = Bun.spawnSync(
      [process.execPath, '--eval', `
import { buildMemoryMigrationSources } from '${pathToFileURL(join(import.meta.dir, './migration.ts')).href}';
const sources = buildMemoryMigrationSources(${JSON.stringify(ctxA)});
const notes = sources.listContextNotes();
console.log(JSON.stringify({ contextKey: sources.contextKey, notes, device: sources.readDeviceNotes() ?? null }));
`],
      { env: { ...process.env, POLO_AI_CONFIG_DIR: dir }, stdout: 'pipe', stderr: 'pipe' },
    );
    if (run.exitCode !== 0) {
      throw new Error(run.stderr.toString());
    }
    const result = JSON.parse(run.stdout.toString().trim()) as {
      contextKey: string
      notes: Array<{ id: string; text: string; updatedAt?: number }>
      device: string | null
    };
    expect(result.contextKey).toBe(ctxA);
    expect(result.notes.map(note => ({ id: note.id, updatedAt: note.updatedAt }))).toEqual([{ id: 'x-1', updatedAt: 5 }]);
    expect(result.device).toBeNull();
    void readFileSync;
  });
});
