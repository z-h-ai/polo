/**
 * POO-260 U-C4 — 待提炼持久队列（D3 r2 机制 4）。
 *
 * `{CONFIG_DIR}/memory/pending-extractions.jsonl`，append-only jsonl：
 * - 采集记录（`PendingExtractionRecord`）在边界路径上**先于任何异步**同步追加；
 * - 完成追加 `{v:2, state:'done', id, ts}` 墓碑行（失败落 `state:'failed'`）；
 * - 读取按「同 id 后行覆盖前行、墓碑删除」折叠；只返回未完成、未过期的记录；
 * - 7 天过期（按 capturedAt）；压实（temp+rename）只留未完成；
 * - **原文不出本机**：队列只落在本机盘上（红线：待提炼队列不得写成上云表）。
 *
 * 同步 append 失败时返回 false 由调用方写 skip 记录——队列损坏不得反噬回合。
 */

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DIR } from '@polo-ai/shared/config/paths';
import { MEMORY_PENDING_TTL_MS } from '@polo-ai/shared/memory/limits';
import type { MemoryLogSpaceKey } from './internal-log';

/** 轮出口（D3 机制 3 边界分类表的出口列）。 */
export type MemoryTurnExit =
  | 'complete'
  | 'handoff:auth'
  | 'handoff:question'
  | 'handoff:plan_timeout'
  | 'interrupted'
  | 'error'
  | 'timeout';

/** 采集快照（机制 4；正文/工具摘要不含输入输出原文之外的载荷）。 */
export interface PendingSnapshot {
  userText: string
  assistantText: string
  /** 每行一条：显示名＋状态。 */
  toolSummary: string
  headTruncated: boolean
}

/** 边界记录（每边界一条，id 永不复用）。 */
export interface PendingExtractionRecord {
  v: 2
  /** `<sessionId>:g<generation>:<seq>`，跨轮天然不相等。 */
  id: string
  sessionId: string
  generation: number
  seq: number
  exit: MemoryTurnExit
  source: 'desktop' | 'messaging'
  spaceKey: MemoryLogSpaceKey
  capturedAt: number
  attempts: number
  /** 快照区间起点（采集时的旧水位；null＝会话开头）。 */
  from: { msgId: string; ts: number } | null
  /** 边界点（最后一条可计入消息；无则 msgId 为 null、ts 为边界时刻）。 */
  to: { msgId: string | null; ts: number }
  messageIds: string[]
  /** 存活复核锚点：快照内的用户消息 id。 */
  anchorUserMessageIds: string[]
  snapshot: PendingSnapshot
}

/** 墓碑/失败状态行（同 id 后行覆盖前行）。 */
export interface PendingStateLine {
  v: 2
  state: 'done' | 'failed'
  id: string
  ts: number
}

/** 测试注入：目录/时钟/过期时限；产品路径不传。 */
export interface PendingQueueOptions {
  dir?: string
  now?: number
  expireMs?: number
}

export function pendingQueueDir(options?: PendingQueueOptions): string {
  return options?.dir ?? join(CONFIG_DIR, 'memory');
}

export function pendingQueueFilePath(options?: PendingQueueOptions): string {
  return join(pendingQueueDir(options), 'pending-extractions.jsonl');
}

function makeBoundaryId(sessionId: string, generation: number, seq: number): string {
  return `${sessionId}:g${generation}:${seq}`;
}

/** 组装一条边界记录（id 在此唯一生成，永不复用）。 */
export function buildPendingRecord(input: Omit<PendingExtractionRecord, 'v' | 'id'> & { seq: number }): PendingExtractionRecord {
  return {
    v: 2,
    id: makeBoundaryId(input.sessionId, input.generation, input.seq),
    sessionId: input.sessionId,
    generation: input.generation,
    seq: input.seq,
    exit: input.exit,
    source: input.source,
    spaceKey: input.spaceKey,
    capturedAt: input.capturedAt,
    attempts: input.attempts,
    from: input.from,
    to: input.to,
    messageIds: input.messageIds,
    anchorUserMessageIds: input.anchorUserMessageIds,
    snapshot: input.snapshot,
  };
}

/**
 * 同步追加一条记录——先于任何异步（append 一行）。返回 false＝写盘失败
 * （调用方写 skip 记录，本轮内容由下一合格边界带走）。
 */
export function appendPendingRecord(record: PendingExtractionRecord, options?: PendingQueueOptions): boolean {
  try {
    const dir = pendingQueueDir(options);
    mkdirSync(dir, { recursive: true });
    appendFileSync(pendingQueueFilePath(options), `${JSON.stringify(record)}\n`, { encoding: 'utf8' });
    return true;
  } catch {
    return false;
  }
}

/** 追加状态行（墓碑 `{state:'done'}` / 失败 `{state:'failed'}`）。 */
export function appendPendingStateLine(
  state: 'done' | 'failed',
  id: string,
  options?: PendingQueueOptions,
): boolean {
  try {
    const dir = pendingQueueDir(options);
    mkdirSync(dir, { recursive: true });
    const line: PendingStateLine = { v: 2, state, id, ts: options?.now ?? Date.now() };
    appendFileSync(pendingQueueFilePath(options), `${JSON.stringify(line)}\n`, { encoding: 'utf8' });
    return true;
  } catch {
    return false;
  }
}

/** 批量置 done（合并排水成功后整组落墓碑）。 */
export function markPendingRecordsDone(ids: readonly string[], options?: PendingQueueOptions): void {
  for (const id of ids) appendPendingStateLine('done', id, options);
}

interface ParsedLine {
  record?: PendingExtractionRecord
  state?: PendingStateLine
}

function parseLine(line: string): ParsedLine | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed === null || typeof parsed !== 'object') return undefined;
    const record = parsed as Partial<PendingExtractionRecord>;
    if (record.v === 2 && typeof record.id === 'string' && typeof record.capturedAt === 'number' && record.snapshot && typeof record.snapshot === 'object') {
      return { record: parsed as PendingExtractionRecord };
    }
    const state = parsed as Partial<PendingStateLine>;
    if (state.v === 2 && (state.state === 'done' || state.state === 'failed') && typeof state.id === 'string') {
      return { state: parsed as PendingStateLine };
    }
  } catch {
    // 损坏行静默跳过（append-only 文件允许截断尾行）。
  }
  return undefined;
}

/**
 * 读取全部未完成记录：同 id 后行覆盖前行（失败重试的 attempts+1 行生效），
 * 墓碑（done/failed）删除，7 天过期（capturedAt）剔除；按文件顺序（即
 * capturedAt 升序）返回。读失败按空处理，永不抛错。
 */
export function readPendingRecords(options?: PendingQueueOptions): PendingExtractionRecord[] {
  const path = pendingQueueFilePath(options);
  let content: string;
  try {
    if (!existsSync(path)) return [];
    content = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const now = options?.now ?? Date.now();
  const expireMs = options?.expireMs ?? MEMORY_PENDING_TTL_MS;
  const byId = new Map<string, PendingExtractionRecord>();
  const closed = new Set<string>();
  for (const line of content.split('\n')) {
    const parsed = parseLine(line);
    if (!parsed) continue;
    if (parsed.state) {
      closed.add(parsed.state.id);
      byId.delete(parsed.state.id);
      continue;
    }
    const record = parsed.record!;
    byId.set(record.id, record);
  }
  const records: PendingExtractionRecord[] = [];
  for (const record of byId.values()) {
    if (closed.has(record.id)) continue;
    if (now - record.capturedAt > expireMs) continue;
    records.push(record);
  }
  return records;
}

/**
 * 压实：只留未完成、未过期的记录行。temp+rename（崩溃窗口内旧文件完整——
 * rename 原子替换；temp 写失败不动原文件）。
 */
export function compactPendingQueue(options?: PendingQueueOptions): boolean {
  const dir = pendingQueueDir(options);
  const path = pendingQueueFilePath(options);
  const tempPath = `${path}.compact-tmp`;
  try {
    const records = readPendingRecords(options);
    if (!existsSync(path)) return true;
    const payload = records.map(record => `${JSON.stringify(record)}\n`).join('');
    writeFileSync(tempPath, payload, { encoding: 'utf8' });
    renameSync(tempPath, path);
    return true;
  } catch {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // temp 清理失败不影响原文件。
    }
    return false;
  }
}

/** 幂等键前缀缀序号：`<记录 id>:<条目序号>`（§4，跨轮天然不相等）。 */
export function pendingRecordSourceKey(recordId: string, itemIndex: number): string {
  return `${recordId}:${itemIndex}`;
}
