/**
 * POO-260 U-C3 — 记忆内部记录（D13 观测，客户端落盘）。
 *
 * `{CONFIG_DIR}/memory/memory-log.jsonl`，append-only，轮转 5MB×5（主文件＋
 * 4 个轮转文件，总量上限 25MB）。每条：
 * `{v, ts, kind, sessionId?, turnId?, spaceKey, outcome, elapsedMs?, ids?,
 *   keywords?, usage?, cost?, pricingEstimated?, costSource?, error?}`。
 *
 * `kind ∈ capture|extract|extract_item_rejected|suppressed|recall|
 *   recall_timeout|recall_suspended|search_tool|organize|migration|switch|skip`。
 *
 * 花费规则（D13）：取到用量记 `{model, usage, cost, pricingEstimated}`；
 * 取不到必须显式 `cost:null, costSource:'unavailable'`——`withMemoryLogCost`
 * 帮手把该不变量做成缺省，禁止字段缺失。
 *
 * 反馈附件口径（D13 红线）：只含 outcome/ids，**不含 keywords 原文**
 * （keywords 派生自私聊消息，不随上报离开本机）。`readMemoryLogForFeedback`
 * 是唯一的附件读取面。登记进反馈附件数据源的挂接在批 2（SessionManager
 * 接线时，先例 SessionManager.ts registerDelegateLogPathForFeedback）。
 *
 * 本模块永不抛错：记录失败静默（记忆观测不得影响回合收尾，U-C3 Proof）。
 */

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DIR } from '@polo-ai/shared/config/paths';

export type MemoryLogKind =
  | 'capture'
  | 'extract'
  | 'extract_item_rejected'
  | 'suppressed'
  // 批 3 复查 P3：首识产出改道的内部记录（MEM-44 追溯——首识入库可在内部
  // 记录与内部记录读取面追到）。
  | 'insight'
  | 'recall'
  | 'recall_timeout'
  | 'recall_suspended'
  | 'search_tool'
  | 'organize'
  | 'migration'
  | 'switch'
  | 'skip';

/** 空间三元组（D13）。 */
export interface MemoryLogSpaceKey {
  accountId: string
  productSpaceId: string
  projectId?: string
}

export interface MemoryLogEntry {
  v: 1
  ts: number
  kind: MemoryLogKind
  sessionId?: string
  turnId?: string
  spaceKey?: MemoryLogSpaceKey
  outcome: string
  elapsedMs?: number
  ids?: string[]
  /** 内部留档可用；反馈附件读取面永不携带（派生自私聊消息，不出本机）。 */
  keywords?: string[]
  usage?: Record<string, unknown>
  cost?: number | null
  pricingEstimated?: boolean
  costSource?: 'unavailable'
  error?: string
}

const MEMORY_LOG_DIR_NAME = 'memory';
const MEMORY_LOG_BASE_NAME = 'memory-log';
const MEMORY_LOG_FILE_NAME = `${MEMORY_LOG_BASE_NAME}.jsonl`;
const MEMORY_LOG_ROTATED_SUFFIX = '.jsonl';
const MEMORY_LOG_MAX_BYTES = 5 * 1024 * 1024;
const MEMORY_LOG_MAX_ROTATED_FILES = 4; // 主文件 + .1..\.4 = 5 个文件（5MB×5）

export function memoryLogDir(): string {
  return join(CONFIG_DIR, MEMORY_LOG_DIR_NAME);
}

export function memoryLogFilePath(rotation?: number): string {
  return rotation === undefined
    ? join(memoryLogDir(), MEMORY_LOG_FILE_NAME)
    : join(memoryLogDir(), `${MEMORY_LOG_BASE_NAME}.${rotation}${MEMORY_LOG_ROTATED_SUFFIX}`);
}

/**
 * 花费不变量（D13）：取不到用量时必须显式 `cost:null, costSource:'unavailable'`，
 * 禁止字段缺失。调用方只在拿到用量时传 cost——缺省由本帮手补齐。
 * `Number.isFinite` 判定：NaN/∞ 也取不到用量，不得以 `cost:NaN`（落盘折成
 * null）的形态骗过不变量。
 */
export function withMemoryLogCost(entry: MemoryLogEntry): MemoryLogEntry {
  if (typeof entry.cost === 'number' && Number.isFinite(entry.cost)) {
    return { ...entry, costSource: undefined };
  }
  return { ...entry, cost: null, pricingEstimated: undefined, costSource: 'unavailable' };
}

/**
 * 追加一条内部记录。append-only；超过 5MB 先轮转再写。任何失败静默——
 * 观测不得反噬业务路径（记忆模块抛错不影响回合收尾）。
 * 崩溃可能留下无换行符的半行：追加前若文件末字节不是 `\n`，先补一个换行，
 * 否则下一条完整记录会拼进残行被整体吞掉（readMemoryLogForFeedback 少报）。
 * `maxBytes` 仅供测试注入轮转阈值；产品路径不得传。
 */
export function appendMemoryLog(entry: MemoryLogEntry, options?: { maxBytes?: number }): void {
  try {
    const dir = memoryLogDir();
    mkdirSync(dir, { recursive: true });
    const mainPath = memoryLogFilePath();
    const maxBytes = options?.maxBytes ?? MEMORY_LOG_MAX_BYTES;
    if (existsSync(mainPath) && statSync(mainPath).size >= maxBytes) {
      rotateMemoryLogFiles();
    }
    let leader = '';
    if (existsSync(mainPath) && statSync(mainPath).size > 0) {
      try {
        const size = statSync(mainPath).size;
        const handle = openSync(mainPath, 'r');
        try {
          const tail = Buffer.alloc(1);
          const read = readSync(handle, tail, 0, 1, size - 1);
          if (read === 1 && tail[0] !== 0x0a) leader = '\n';
        } finally {
          closeSync(handle);
        }
      } catch {
        // 末字节探测失败按「无半行」处理：追加路径自身仍有静默兜底。
      }
    }
    appendFileSync(mainPath, `${leader}${JSON.stringify(withMemoryLogCost(entry))}\n`, { encoding: 'utf8' });
  } catch {
    // 静默：记录失败不得影响调用方。
  }
}

/** 轮转：.3→.4（旧的 .4 删除）、.2→.3、.1→.2、主→.1；保留 5 个文件。 */
function rotateMemoryLogFiles(): void {
  const oldest = memoryLogFilePath(MEMORY_LOG_MAX_ROTATED_FILES);
  try {
    rmSync(oldest, { force: true });
  } catch {
    // 删不掉最旧文件不阻断轮转：rename 会因目标存在而失败，下面的循环逐级
    // 保护（Windows 上 rename 不覆盖，macOS/Linux 覆盖成功）。
  }
  for (let rotation = MEMORY_LOG_MAX_ROTATED_FILES - 1; rotation >= 1; rotation--) {
    const from = memoryLogFilePath(rotation);
    const to = memoryLogFilePath(rotation + 1);
    if (!existsSync(from)) continue;
    try {
      rmSync(to, { force: true });
      renameSync(from, to);
    } catch {
      // 单级轮转失败即停：本轮不再挪更旧的文件，避免错序。
      return;
    }
  }
  try {
    renameSync(memoryLogFilePath(), memoryLogFilePath(1));
  } catch {
    // 主文件改名失败：本轮继续写主文件（可能超限一次，下一轮再轮转）。
  }
}

/** 解析一行；损坏行静默跳过（append-only 文件允许截断尾行）。 */
function parseMemoryLogLine(line: string): MemoryLogEntry | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as MemoryLogEntry;
    if (parsed && typeof parsed === 'object' && typeof parsed.ts === 'number' && typeof parsed.kind === 'string') {
      return parsed;
    }
  } catch {
    // 损坏行跳过。
  }
  return undefined;
}

/** 全量读取（主文件→.1→.2…按时间顺序）。读取失败按空处理，永不抛错。 */
export function readMemoryLogEntries(): MemoryLogEntry[] {
  const entries: MemoryLogEntry[] = [];
  const paths = [memoryLogFilePath()];
  for (let rotation = 1; rotation <= MEMORY_LOG_MAX_ROTATED_FILES; rotation++) {
    paths.push(memoryLogFilePath(rotation));
  }
  for (const path of paths) {
    let content: string;
    try {
      if (!existsSync(path)) continue;
      content = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    for (const line of content.split('\n')) {
      const parsed = parseMemoryLogLine(line);
      if (parsed) entries.push(parsed);
    }
  }
  return entries;
}

/** 反馈附件口径（D13 红线）：按会话过滤，只含 ts/kind/outcome/ids。 */
export interface MemoryFeedbackLogEntry {
  ts: number
  kind: MemoryLogKind
  outcome: string
  ids?: string[]
}

/**
 * 反馈附件读取面：取某会话的记录，**剥除 keywords/usage/cost/error/spaceKey**。
 * 不含 keywords 原文——keywords 派生自私聊消息，不随反馈离开本机。
 */
export function readMemoryLogForFeedback(sessionId: string, options?: { limit?: number }): MemoryFeedbackLogEntry[] {
  if (!sessionId) return [];
  const matched = readMemoryLogEntries()
    .filter(entry => entry.sessionId === sessionId)
    .map(entry => {
      const feedback: MemoryFeedbackLogEntry = { ts: entry.ts, kind: entry.kind, outcome: entry.outcome };
      if (entry.ids && entry.ids.length > 0) feedback.ids = entry.ids;
      return feedback;
    });
  const limit = options?.limit ?? 200;
  return matched.length > limit ? matched.slice(matched.length - limit) : matched;
}

/**
 * 反馈附件（支持报告）读取面：全量记录的同一脱敏视图（支持报告不绑定单一
 * 会话，同 delegate-records 族「读已登记会话的盘上尾部」的跨会话口径）。
 * 输出形状与 readMemoryLogForFeedback 完全一致——keywords 原文不出本机。
 */
export function readMemoryLogForFeedbackAllSessions(options?: { limit?: number }): MemoryFeedbackLogEntry[] {
  const matched = readMemoryLogEntries().map(entry => {
    const feedback: MemoryFeedbackLogEntry = { ts: entry.ts, kind: entry.kind, outcome: entry.outcome };
    if (entry.ids && entry.ids.length > 0) feedback.ids = entry.ids;
    return feedback;
  });
  const limit = options?.limit ?? 200;
  return matched.length > limit ? matched.slice(matched.length - limit) : matched;
}
