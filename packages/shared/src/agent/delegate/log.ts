/**
 * POO-533 换脑底座 — 内部记录（delegate-log.jsonl，Plan §3.7）
 *
 * 每次换脑一条，落在会话目录的 `delegate-log.jsonl`（append-only）。
 * 会话 jsonl 里的 `delegate` 父条目只带给主 agent 的交回（不含型号与
 * 花费）；计量与解析细节只进这个文件——独立文件在结构上不进任何界面
 * 路径（RC-04/RC-05）。
 *
 * 反馈附件的数据读取也在这里：最近若干条、不含任务原文（taskSummary 与
 * returnSummary 不带）、按字节封顶（M8、RC-02）。
 */

export const DELEGATE_LOG_VERSION = 1;

/** 记录的种类：换脑 / 一次性模型调用 / 交付前核对。 */
export type DelegateLogKind = 'delegate' | 'call_llm' | 'pre_deliver_check';

/**
 * 脑子工具面档位（POO-553 第二裁定）：本脑拿到的是哪一档工具
 * （read/write/bash；核对脑子恒 read）。与 contract.ts 的
 * DelegateCapability 同形——这里独立声明以保持 log 模块零依赖。
 */
export type DelegateLogCapability = 'read' | 'write' | 'bash';

/**
 * POO-556 脑库：具名引用解析到的层。与 log 模块其余字段一样在此独立
 * 声明以保持零依赖（与 library/types.ts 的 SubAgentLayer 同形）。
 */
export type DelegateLogAgentLayer = 'builtin' | 'project' | 'personal';

/** 花费分项（元）。 */
export interface DelegateLogCost {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
}

/**
 * 一条换脑记录。字段组见 Plan §3.7：关联 / 请求侧 / 解析侧 / 计量 /
 * 结果 / 失败。任务原文不落（taskSummary 截 500 字；returnSummary 截
 * 2000 字）。
 */
export interface DelegateLogEntry {
  v: number;
  delegateId: string;
  parentToolUseId?: string;
  sessionId?: string;
  turnId?: string;
  batchId?: string;
  item?: { index: number; total: number; label?: string };
  kind: DelegateLogKind;

  /** 请求侧。 */
  title?: string;
  taskSummary?: string;
  tierRequested?: string;
  modelRequested?: string;
  reason?: string;
  /** POO-556 脑库：请求具名引用的子智能体（原值，未解析）。 */
  agent?: string;

  /** 解析侧。 */
  tierResolved?: string;
  upgrade?: boolean;
  /** POO-553 第二裁定：本脑的工具面档位（核对脑子恒 'read'）。 */
  capability?: DelegateLogCapability;
  /** POO-556 脑库：具名引用解析到的层（内置 / 项目层 / 个人层）。 */
  agentLayer?: DelegateLogAgentLayer;
  /** 实际服务的型号（BD-17：与请求的可能不同，如实记录）。 */
  modelActual?: string;

  /** 计量。 */
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    totalTokens?: number;
  };
  cost?: DelegateLogCost;
  /** 单价是估算的（该型号不在单价表里，按最高价计）。 */
  pricingEstimated?: boolean;
  /** 本地凭据代理注入的 X-Polo-Request-Id 列表。 */
  requestIds?: string[];

  /** 结果。 */
  status: string;
  progress?: { done: number; total: number; lastItem?: string };
  returnSummary?: string;
  evidenceCount?: number;
  uncertainCount?: number;
  startedAt: number;
  durationMs?: number;

  /** 出场②：这次没核的原因（FR-18 的 skipped_budget 等）。 */
  preDeliverCheck?: 'ran' | 'skipped_budget' | 'skipped_no_time' | 'failed' | 'passed' | 'not_passed';

  /** 失败。 */
  failure?: { code: string; message: string };
  /** 终审 4：迟到用量的关联修正记录（同 delegateId 的 append-only 追加行，
   *  消费方按 delegateId 取末条即得完整计量）。 */
  correction?: boolean;
}

/** taskSummary 的截断上限（字）。 */
export const DELEGATE_TASK_SUMMARY_CHARS = 500;
/** returnSummary 的截断上限（字）。 */
export const DELEGATE_RETURN_SUMMARY_CHARS = 2000;

export function summarizeForLog(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars)}…`;
}

/** 序列化一行（JSONL）。调用方负责 append。 */
export function serializeDelegateLogEntry(entry: DelegateLogEntry): string {
  return JSON.stringify({ ...entry, v: DELEGATE_LOG_VERSION });
}

/** 解析一行（JSONL）；坏行返回 undefined，不抛。 */
export function parseDelegateLogLine(line: string): DelegateLogEntry | undefined {
  try {
    const raw = JSON.parse(line) as unknown;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const record = raw as Record<string, unknown>;
    if (typeof record.status !== 'string' || typeof record.delegateId !== 'string' || typeof record.startedAt !== 'number') {
      return undefined;
    }
    return record as unknown as DelegateLogEntry;
  } catch {
    return undefined;
  }
}

// ============================================================
// 反馈附件的数据读取（M8、RC-02）
// ============================================================

/** 附件条数上限（工程定；先裁条数再裁字节，做法同 buildRecentFailuresAttachment）。 */
export const DELEGATE_ATTACHMENT_MAX_ENTRIES = 50;
/** 附件字节上限（工程定）：diag-tail 160KB + recent-failures 64KB 已占 224KB，合计 256KB。 */
export const DELEGATE_ATTACHMENT_MAX_BYTES = 24 * 1024;

/**
 * RC-02：附件里**不含任务原文**——taskSummary 与 returnSummary 不带；
 * 每条字段过 redactDiagText（由调用方注入，保持本模块无 I/O）。
 */
export interface DelegateRecordAttachmentEntry {
  v: number;
  delegateId: string;
  parentToolUseId?: string;
  sessionId?: string;
  turnId?: string;
  batchId?: string;
  item?: { index: number; total: number; label?: string };
  kind: DelegateLogKind;
  title?: string;
  tierRequested?: string;
  modelRequested?: string;
  reason?: string;
  tierResolved?: string;
  upgrade?: boolean;
  capability?: DelegateLogCapability;
  modelActual?: string;
  usage?: DelegateLogEntry['usage'];
  cost?: DelegateLogCost;
  pricingEstimated?: boolean;
  requestIds?: string[];
  status: string;
  progress?: { done: number; total: number; lastItem?: string };
  evidenceCount?: number;
  uncertainCount?: number;
  startedAt: number;
  durationMs?: number;
  preDeliverCheck?: DelegateLogEntry['preDeliverCheck'];
  failure?: { code: string; message: string };
}

/** 从一条完整记录裁出附件条目（去掉任务原文与交回摘要）。 */
export function toAttachmentEntry(entry: DelegateLogEntry, redact: (text: string) => string): DelegateRecordAttachmentEntry {
  const out: DelegateRecordAttachmentEntry = {
    v: DELEGATE_LOG_VERSION,
    delegateId: redact(entry.delegateId),
    kind: entry.kind,
    status: entry.status,
    startedAt: entry.startedAt,
  };
  if (entry.parentToolUseId !== undefined) out.parentToolUseId = redact(entry.parentToolUseId);
  if (entry.sessionId !== undefined) out.sessionId = redact(entry.sessionId);
  if (entry.turnId !== undefined) out.turnId = redact(entry.turnId);
  if (entry.batchId !== undefined) out.batchId = redact(entry.batchId);
  if (entry.item !== undefined) {
    out.item = {
      ...entry.item,
      // 中项（审查 15）：自由文本字段过脱敏。
      ...(entry.item.label !== undefined ? { label: redact(entry.item.label) } : {}),
    };
  }
  if (entry.title !== undefined) out.title = redact(entry.title);
  if (entry.tierRequested !== undefined) out.tierRequested = entry.tierRequested;
  if (entry.modelRequested !== undefined) out.modelRequested = entry.modelRequested;
  if (entry.reason !== undefined) out.reason = redact(entry.reason);
  if (entry.tierResolved !== undefined) out.tierResolved = entry.tierResolved;
  if (entry.upgrade !== undefined) out.upgrade = entry.upgrade;
  if (entry.capability !== undefined) out.capability = entry.capability;
  if (entry.modelActual !== undefined) out.modelActual = entry.modelActual;
  if (entry.usage !== undefined) out.usage = entry.usage;
  if (entry.cost !== undefined) out.cost = entry.cost;
  if (entry.pricingEstimated !== undefined) out.pricingEstimated = entry.pricingEstimated;
  if (entry.requestIds !== undefined) out.requestIds = entry.requestIds.map(redact);
  if (entry.progress !== undefined) {
    out.progress = {
      ...entry.progress,
      // 中项（审查 15）：lastItem 是自由文本，过脱敏。
      ...(entry.progress.lastItem !== undefined ? { lastItem: redact(entry.progress.lastItem) } : {}),
    };
  }
  if (entry.evidenceCount !== undefined) out.evidenceCount = entry.evidenceCount;
  if (entry.uncertainCount !== undefined) out.uncertainCount = entry.uncertainCount;
  if (entry.durationMs !== undefined) out.durationMs = entry.durationMs;
  if (entry.preDeliverCheck !== undefined) out.preDeliverCheck = entry.preDeliverCheck;
  if (entry.failure !== undefined) out.failure = { code: entry.failure.code, message: redact(entry.failure.message) };
  return out;
}

export interface BuildDelegateAttachmentInput {
  /** 全部记录（调用方从 delegate-log.jsonl 读出；不在此做 I/O）。 */
  entries: readonly DelegateLogEntry[];
  /** 反脱敏函数（同现有附件的 redactDiagText）。 */
  redact: (text: string) => string;
  maxEntries?: number;
  maxBytes?: number;
}

export interface DelegateAttachmentPayload {
  /** NDJSON 文本（每条一行）。 */
  ndjson: string;
  entries: DelegateRecordAttachmentEntry[];
  truncated: boolean;
}

/**
 * 组装换脑记录附件：最近若干条（新在前）、先裁条数再裁字节。
 * 不含任务原文（taskSummary / returnSummary 不带）。
 */
export function buildDelegateRecordsAttachment(input: BuildDelegateAttachmentInput): DelegateAttachmentPayload {
  const maxEntries = input.maxEntries ?? DELEGATE_ATTACHMENT_MAX_ENTRIES;
  const maxBytes = input.maxBytes ?? DELEGATE_ATTACHMENT_MAX_BYTES;
  const recent = [...input.entries].slice(-maxEntries).reverse();
  const entries: DelegateRecordAttachmentEntry[] = [];
  const lines: string[] = [];
  let bytes = 0;
  let truncated = false;
  for (const entry of recent) {
    const line = JSON.stringify(toAttachmentEntry(entry, input.redact));
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (lines.length >= maxEntries || bytes + lineBytes > maxBytes) {
      truncated = true;
      break;
    }
    lines.push(line);
    bytes += lineBytes;
    entries.push(JSON.parse(line) as DelegateRecordAttachmentEntry);
  }
  return { ndjson: `${lines.join('\n')}${lines.length > 0 ? '\n' : ''}`, entries, truncated };
}

// ============================================================
// 进程内近环（反馈附件的默认数据源）
// ============================================================

/**
 * 反馈附件的进程内近环：SessionManager 的 appendLog 钩子每落一条
 * delegate-log.jsonl 就同步喂进来，支持反馈包在**不扫描会话目录**的前提下
 * 取到最近的记录（RC-02 的主场景是「这轮出问题 → 马上反馈」，进程活着环
 * 就在）。环只存最后 DELEGATE_FEEDBACK_RING_MAX_ENTRIES 条，重启即空——
 * 完整历史永远以会话目录的 delegate-log.jsonl 为准。
 */
const DELEGATE_FEEDBACK_RING_MAX_ENTRIES = 50;
let delegateFeedbackRing: DelegateLogEntry[] = [];

/** SessionManager 的 appendLog 钩子调用；超限丢最旧。 */
export function recordDelegateLogEntryForFeedback(entry: DelegateLogEntry): void {
  delegateFeedbackRing.push(entry);
  if (delegateFeedbackRing.length > DELEGATE_FEEDBACK_RING_MAX_ENTRIES) {
    delegateFeedbackRing = delegateFeedbackRing.slice(-DELEGATE_FEEDBACK_RING_MAX_ENTRIES);
  }
}

/** 支持反馈装配处读取（旧在前，与 delegate-log.jsonl 的顺序一致）。 */
export function getRecentDelegateLogEntriesForFeedback(): DelegateLogEntry[] {
  return [...delegateFeedbackRing];
}

/** 测试专用：清空近环。 */
export function resetDelegateFeedbackRingForTests(): void {
  delegateFeedbackRing = [];
}

// ============================================================
// 磁盘数据源（审查高 11：反馈附件改读 delegate-log.jsonl）
// ============================================================

/**
 * 进程内环形缓冲重启即空——RC-02 的崩溃场景恰恰最常见。会话打开时
 * SessionManager 登记本会话的 delegate-log.jsonl 路径；反馈装配时**直接
 * 读盘**（每个文件取尾部若干行，按 startedAt 合并，cap 在条数上限）。
 * 路径登记是进程内的，但路径本身在会话每次打开时重新登记——崩溃后重启、
 * 重新打开会话，磁盘数据源即恢复。
 */
const DELEGATE_LOG_PATHS_MAX = 200;
const delegateLogPaths = new Set<string>();

export function registerDelegateLogPathForFeedback(path: string): void {
  delegateLogPaths.add(path);
  if (delegateLogPaths.size > DELEGATE_LOG_PATHS_MAX) {
    const first = delegateLogPaths.values().next().value;
    if (first !== undefined) delegateLogPaths.delete(first);
  }
}

/** 测试专用：清空路径登记。 */
export function resetDelegateLogPathsForTests(): void {
  delegateLogPaths.clear();
}

/**
 * 读已登记 delegate-log.jsonl 的尾部（每个文件最后 maxPerFile 条），按
 * startedAt 升序合并（旧→新，与单文件顺序一致）。坏行跳过；读盘失败
 * 跳过该文件（附件装配不能因单个文件读不到而失败）。
 */
export async function readRecentDelegateLogEntriesFromDisk(maxPerFile = DELEGATE_ATTACHMENT_MAX_ENTRIES): Promise<DelegateLogEntry[]> {
  const merged: DelegateLogEntry[] = [];
  // 延迟 import：保持本模块可被无 fs 环境的纯消费方加载（契约模块不依赖
  // node:fs，磁盘读取只在反馈装配处发生）。
  const { readFileSync } = await import('node:fs');
  for (const path of delegateLogPaths) {
    try {
      const content = readFileSync(path, 'utf8');
      const lines = content.split('\n').filter(line => line.trim().length > 0);
      for (const line of lines.slice(-maxPerFile)) {
        const entry = parseDelegateLogLine(line);
        if (entry) merged.push(entry);
      }
    } catch {
      // 文件不存在 / 读失败：跳过。
    }
  }
  merged.sort((a, b) => a.startedAt - b.startedAt);
  return merged;
}
