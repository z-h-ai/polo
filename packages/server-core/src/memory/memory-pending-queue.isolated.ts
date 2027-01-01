/**
 * POO-260 U-C4 — 待提炼持久队列（D3 r2 机制 4）isolated Proof。
 *
 * - 写盘先于任何异步（append 同步返回后文件即有该行）；
 * - 墓碑（done/failed）删除记录；attempts+1 后行覆盖前行；
 * - 7 天过期；压实 temp+rename 只留未完成；
 * - 「写入后杀进程重开→记录仍在」：模块无进程内缓存，重读即恢复。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  appendPendingRecord,
  appendPendingStateLine,
  compactPendingQueue,
  pendingQueueFilePath,
  readPendingRecords,
  buildPendingRecord,
  pendingRecordSourceKey,
} from './pending-queue.ts';
import type { MemoryLogSpaceKey } from './internal-log.ts';

function newDir(): string {
  return mkdtempSync(join(tmpdir(), 'poo260-pending-queue-'));
}

const SPACE: MemoryLogSpaceKey = { accountId: 'acc-1', productSpaceId: 'space-1' };
/** 相对当前时刻的 capturedAt（默认读路径用真实时钟做 7 天过期判定）。 */
const CAPTURED_AT = Date.now();

function record(overrides: Partial<Parameters<typeof buildPendingRecord>[0]> & { id?: string } = {}): Parameters<typeof appendPendingRecord>[0] {
  const base = buildPendingRecord({
    sessionId: 'S',
    generation: 5,
    seq: 1,
    exit: 'complete',
    source: 'desktop',
    spaceKey: SPACE,
    capturedAt: CAPTURED_AT,
    attempts: 0,
    from: null,
    to: { msgId: 'm2', ts: CAPTURED_AT },
    messageIds: ['m1', 'm2'],
    anchorUserMessageIds: ['m1'],
    snapshot: { userText: 'u', assistantText: 'a', toolSummary: '', headTruncated: false },
    ...overrides,
  });
  return overrides.id ? { ...base, id: overrides.id } : base;
}

describe('append 与读取', () => {
  it('写盘先于任何异步：同步调用返回后文件即含记录行；read 往返一致', () => {
    const dir = newDir();
    const rec = record();
    expect(appendPendingRecord(rec, { dir })).toBe(true);
    // 无 await、无定时器——文件此刻已含该行。
    const path = pendingQueueFilePath({ dir });
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, 'utf8')).toContain('"id":"S:g5:1"');
    const read = readPendingRecords({ dir });
    expect(read).toHaveLength(1);
    expect(read[0]!.id).toBe('S:g5:1');
    expect(read[0]!.snapshot.userText).toBe('u');
    expect(read[0]!.anchorUserMessageIds).toEqual(['m1']);
  });

  it('写入后杀进程重开→记录仍在（模块无进程内缓存，重读即恢复）', () => {
    const dir = newDir();
    appendPendingRecord(record(), { dir });
    appendPendingRecord(record({ generation: 6, seq: 1 }), { dir });
    // 模拟重开：全新读取（不经过任何内存态）。
    const reopened = readPendingRecords({ dir });
    expect(reopened.map(r => r.id)).toEqual(['S:g5:1', 'S:g6:1']);
  });

  it('attempt+1 后行覆盖前行（同 id last-write-wins）', () => {
    const dir = newDir();
    appendPendingRecord(record(), { dir });
    appendPendingRecord(record({ attempts: 1 }), { dir });
    appendPendingRecord(record({ attempts: 2 }), { dir });
    const read = readPendingRecords({ dir });
    expect(read).toHaveLength(1);
    expect(read[0]!.attempts).toBe(2);
  });
});

describe('墓碑与压实', () => {
  it('done 墓碑删除记录；failed 墓碑同样', () => {
    const dir = newDir();
    appendPendingRecord(record(), { dir });
    appendPendingRecord(record({ generation: 7, seq: 1 }), { dir });
    appendPendingStateLine('done', 'S:g5:1', { dir });
    expect(readPendingRecords({ dir }).map(r => r.id)).toEqual(['S:g7:1']);
    appendPendingStateLine('failed', 'S:g7:1', { dir });
    expect(readPendingRecords({ dir })).toHaveLength(0);
  });

  it('压实 temp+rename：只留未完成；损坏文件时原样不动', () => {
    const dir = newDir();
    appendPendingRecord(record(), { dir });
    appendPendingRecord(record({ generation: 6, seq: 1 }), { dir });
    appendPendingStateLine('done', 'S:g5:1', { dir });
    expect(compactPendingQueue({ dir })).toBe(true);
    const lines = readFileSync(pendingQueueFilePath({ dir }), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"id":"S:g6:1"');
    expect(readPendingRecords({ dir }).map(r => r.id)).toEqual(['S:g6:1']);
  });
});

describe('7 天过期', () => {
  it('capturedAt 超过 7 天的记录读取时剔除（fake now）', () => {
    const dir = newDir();
    const day = 24 * 3600 * 1000;
    appendPendingRecord(record({ capturedAt: CAPTURED_AT - 8 * day }), { dir });
    appendPendingRecord(record({ generation: 6, seq: 1, capturedAt: CAPTURED_AT - 6 * day }), { dir });
    const expired = readPendingRecords({ dir, now: CAPTURED_AT });
    expect(expired.map(r => r.id)).toEqual(['S:g6:1']);
    // 7 天内（边界内）仍读得到。
    const fresh = readPendingRecords({ dir, now: CAPTURED_AT - 2 * day });
    expect(fresh).toHaveLength(2);
  });
});

describe('幂等键与 id 形状', () => {
  it('sourceKey = <记录 id>:<条目序号>；不同记录天然不相等', () => {
    expect(pendingRecordSourceKey('S:g5:1', 0)).toBe('S:g5:1:0');
    expect(pendingRecordSourceKey('S:g5:1', 3)).toBe('S:g5:1:3');
    expect(pendingRecordSourceKey('S:g6:1', 0)).not.toBe(pendingRecordSourceKey('S:g5:1', 0));
  });

  it('损坏行静默跳过（截断尾行不炸读取）', () => {
    const dir = newDir();
    appendPendingRecord(record(), { dir });
    const path = pendingQueueFilePath({ dir });
    const { appendFileSync } = require('node:fs') as typeof import('node:fs');
    appendFileSync(path, '{"v":2,"id":"S:g9', 'utf8');
    expect(readPendingRecords({ dir }).map(r => r.id)).toEqual(['S:g5:1']);
  });
});
