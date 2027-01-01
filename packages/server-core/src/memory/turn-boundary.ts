/**
 * POO-260 U-C4 — 回合边界分类（D3 r2 机制 1～5，纯函数接缝）。
 *
 * SessionManager 只在四处出口调 `noteTurnBoundary`（主挂点 onProcessingStopped
 * ＋三交接出口），并把结果（记录→队列、水位→运行时、日志→内部记录）落下去。
 * 本模块不做 IO、不看时钟（`now` 注入）——isolated 测试用假时钟驱动全表。
 *
 * 边界分类表（机制 3）：
 * - `complete` / `handoff:auth|question|plan_timeout` ＋ 合格 → 建采集记录，
 *   水位推进到边界点并清掉已落在其前的排除项；
 * - 同上 ＋ 不合格 → 只写 `skip(reason)`，水位不推进、排除集不变——不合格
 *   来源轮次的用户答复与助手产出保持**挂起**，由下一个合格边界一并带走；
 * - `interrupted` / `error` / `timeout` → 写 `skip(exit)`；把本轮内
 *   （timestamp ≥ round.startedAt）的 assistant／工具消息 id 加入排除
 *   （上限 500 先入先出）；该轮用户消息保持挂起，`settled` 不越过它。
 *
 * 快照（机制 2）＝水位之后、到边界点为止的全部可计入消息（剔除排除集），
 * 外加工具调用的一行摘要；超过 12000 字符保尾部、丢头部。
 *
 * 「未初始化」显式成字段（`initialized:false`）：中断/不合格边界可以发生在
 * 首个合格边界之前——排除集照常累计，但水位初始化（不回填升级前历史，
 * P-D3-6）只发生在首个**合格**边界。
 */

import {
  MEMORY_EXCLUDED_CAP,
  MEMORY_SNAPSHOT_MAX_CHARS,
} from '@polo-ai/shared/memory/limits';
import type { InvocationSource } from '@polo-ai/shared/protocol';
import type { MemoryLogEntry, MemoryLogSpaceKey } from './internal-log';
import {
  buildPendingRecord,
  type MemoryTurnExit,
  type PendingExtractionRecord,
} from './pending-queue';

/** SessionManager 消息的最小视图（接缝映射，避免拖入整个 Message 形状）。 */
export interface BoundaryMessageView {
  id: string
  role: string
  timestamp: number
  content?: string
  isIntermediate?: boolean
  isQueued?: boolean
  /** 工具消息：显示名＋状态（快照只留一行摘要，不含输入输出）。 */
  toolName?: string
  toolStatus?: string
}

/** 回合起点登记（机制 1；运行时字段，不持久化）。 */
export interface MemoryRound {
  generation: number
  /** 本轮起始用户消息 id（续跑为复用的答复消息 id；内部续轮为 null）。 */
  startMsgId: string | null
  startedAt: number
}

/** 每会话采集水位（机制 2；运行时，可由队列文件重建）。 */
export interface MemoryCaptureState {
  /** 首个合格边界前为 false——水位初始化（不回填）只发生一次。 */
  initialized: boolean
  /** 该点及之前的可计入消息都已「采集」或「排除」。 */
  settled: { msgId: string | null; ts: number }
  /** 被排除的消息 id，上限 500，先入先出。 */
  excluded: string[]
}

export interface NoteTurnBoundaryInput {
  sessionId: string
  generation: number
  /** 该轮内边界序号（正常 1；同轮先交接后被硬停为 2）。 */
  seq: number
  exit: MemoryTurnExit
  source: InvocationSource | undefined
  /** computeMemoryEligibility 的裁决（调用方装配输入）。 */
  eligible: boolean
  /** 不合格原因（skip 行 outcome，如 `source:internal`、`switch:off`）。 */
  eligibilityReason?: string
  spaceKey: MemoryLogSpaceKey
  /** 全量会话消息的最小视图。 */
  messages: BoundaryMessageView[]
  round: MemoryRound | null
  capture: MemoryCaptureState | undefined
  now: number
}

export interface NoteTurnBoundaryResult {
  /** 合格且快照非空时的采集记录（调用方负责 append 队列）。 */
  record?: PendingExtractionRecord
  /** 出口后的水位（调用方写回运行时）。 */
  capture: MemoryCaptureState
  /** 内部记录（capture / skip / snapshot_truncated）。 */
  logEntries: MemoryLogEntry[]
}

/** 可计入消息口径沿 countableTopicMessages：user/assistant、非中间、非排队。 */
function isCountable(message: BoundaryMessageView): boolean {
  return (message.role === 'user' || message.role === 'assistant')
    && message.isIntermediate !== true
    && message.isQueued !== true;
}

const INTERRUPTION_EXITS: ReadonlySet<string> = new Set(['interrupted', 'error', 'timeout']);

function isInterruptionExit(exit: MemoryTurnExit): boolean {
  return INTERRUPTION_EXITS.has(exit);
}

/** 水位定位：按 msgId 找下标；id 已不存在时退回 timestamp 大于 settled.ts 的第一条。 */
function locateSettledIndex(countable: BoundaryMessageView[], settled: { msgId: string | null; ts: number }): number {
  if (settled.msgId) {
    const byId = countable.findIndex(message => message.id === settled.msgId);
    if (byId >= 0) return byId;
  }
  if (settled.ts > 0) {
    const byTs = countable.findIndex(message => message.timestamp > settled.ts);
    if (byTs >= 0) return byTs;
    // 没有任何消息晚于 settled.ts：全部已消费。
    return countable.length - 1;
  }
  return -1;
}

/** 首个合格边界的初始化：水位＝本轮起始用户消息的前一条可计入消息（无则 null 起点）。 */
function initializeSettled(countable: BoundaryMessageView[], round: MemoryRound | null): { msgId: string | null; ts: number } {
  if (!round?.startMsgId) return { msgId: null, ts: 0 };
  const idx = countable.findIndex(message => message.id === round.startMsgId);
  if (idx > 0) {
    const prev = countable[idx - 1];
    return { msgId: prev.id, ts: prev.timestamp };
  }
  if (idx === 0) return { msgId: null, ts: 0 };
  // id 已不存在（清理/撤销）：退回 startedAt 之前最后一条可计入消息。
  const before = countable.filter(message => message.timestamp < round.startedAt);
  const last = before[before.length - 1];
  return last ? { msgId: last.id, ts: last.timestamp } : { msgId: null, ts: 0 };
}

/** 排除集追加（上限 500，先入先出）。 */
function pushExcluded(capture: MemoryCaptureState, ids: Iterable<string>): void {
  for (const id of ids) {
    if (capture.excluded.includes(id)) continue;
    capture.excluded.push(id);
  }
  if (capture.excluded.length > MEMORY_EXCLUDED_CAP) {
    capture.excluded.splice(0, capture.excluded.length - MEMORY_EXCLUDED_CAP);
  }
}

/**
 * 中断出口的排除段（同源共用：noteTurnBoundary 的中断分支与 SessionManager
 * 的 space-fence 中断分支必须保持同一规则）。排除本轮起始（round startedAt）
 * 之后的 assistant／工具产物 id——去重追加＋MEMORY_EXCLUDED_CAP 先入先出
 * 上限；round 缺省时以 MAX_SAFE_INTEGER 起算（绝不误排除历史消息）。
 */
export function excludeInterruptionProducts(
  capture: MemoryCaptureState,
  round: { startedAt: number } | null | undefined,
  messages: ReadonlyArray<{ id: string; role: string; timestamp: number }>,
): void {
  const startedAt = round?.startedAt ?? Number.MAX_SAFE_INTEGER;
  const ids = messages
    .filter(message => message.timestamp >= startedAt && (message.role === 'assistant' || message.role === 'tool'))
    .map(message => message.id);
  pushExcluded(capture, ids);
}

/** 拼装快照文本（保尾部、丢头部；droppedChars 供 snapshot_truncated 记录）。 */
function buildSnapshotText(
  included: BoundaryMessageView[],
): { userText: string; assistantText: string; droppedChars: number } {
  const segments = included.map(message => ({
    role: message.role as 'user' | 'assistant',
    text: (message.content ?? '').trim(),
  })).filter(segment => segment.text.length > 0);
  const total = segments.reduce((sum, segment) => sum + segment.text.length + 1, 0);
  const userParts: string[] = [];
  const assistantParts: string[] = [];
  let droppedChars = 0;
  let start = 0;
  let headTrim = 0;
  if (total > MEMORY_SNAPSHOT_MAX_CHARS) {
    // 保尾部：从尾段向前累计；放不下的头段保留其尾部（段内也保尾部），
    // 保证预算用满而不是整段丢弃。
    let kept = 0;
    start = segments.length;
    for (let i = segments.length - 1; i >= 0; i--) {
      const cost = segments[i].text.length + 1;
      if (kept + cost <= MEMORY_SNAPSHOT_MAX_CHARS) {
        kept += cost;
        start = i;
        continue;
      }
      const remaining = MEMORY_SNAPSHOT_MAX_CHARS - kept;
      if (remaining > 1) {
        start = i;
        headTrim = segments[i]!.text.length - (remaining - 1);
        kept = MEMORY_SNAPSHOT_MAX_CHARS;
      } else {
        start = i + 1;
      }
      break;
    }
    droppedChars = total - kept;
  }
  for (let i = start; i < segments.length; i++) {
    const text = i === start && headTrim > 0 ? segments[i]!.text.slice(headTrim) : segments[i]!.text;
    (segments[i]!.role === 'user' ? userParts : assistantParts).push(text);
  }
  return { userText: userParts.join('\n'), assistantText: assistantParts.join('\n'), droppedChars };
}

/** 工具一行摘要（显示名＋状态，不含输入输出）。 */
function buildToolSummary(toolMessages: BoundaryMessageView[]): string {
  return toolMessages
    .map(message => `${message.toolName ?? 'tool'} ${message.toolStatus ?? 'completed'}`)
    .join('\n');
}

/**
 * 边界分类表（机制 3）。同步、无 IO、永不抛错之外的副作用；调用方仍整体
 * try/catch（记忆模块抛错不影响回合收尾）。
 */
export function noteTurnBoundary(input: NoteTurnBoundaryInput): NoteTurnBoundaryResult {
  const countable = input.messages.filter(isCountable);
  const capture: MemoryCaptureState = input.capture
    ? { initialized: input.capture.initialized, settled: { ...input.capture.settled }, excluded: [...input.capture.excluded] }
    : { initialized: false, settled: { msgId: null, ts: 0 }, excluded: [] };
  const logEntries: MemoryLogEntry[] = [];
  const skipLog = (outcome: string): void => {
    logEntries.push({ v: 1, ts: input.now, kind: 'skip', sessionId: input.sessionId, spaceKey: input.spaceKey, outcome });
  };

  // ── 中断出口：任意资格；排除本轮 assistant／工具产物；水位不推进 ──────
  if (isInterruptionExit(input.exit)) {
    excludeInterruptionProducts(capture, input.round, input.messages);
    skipLog(input.exit);
    return { capture, logEntries };
  }

  // ── 交接/完成出口 ＋ 不合格：skip(reason)，水位不推进、排除集原样 ────
  if (!input.eligible) {
    skipLog(input.eligibilityReason ?? 'source:internal');
    return { capture, logEntries };
  }

  // ── 合格边界：首个边界初始化水位（机制 2，不回填），排除集保留 ────────
  let fromPoint: { msgId: string | null; ts: number };
  if (!capture.initialized) {
    fromPoint = initializeSettled(countable, input.round);
    capture.settled = fromPoint;
    capture.initialized = true;
  } else {
    fromPoint = { ...capture.settled };
  }

  const settledIndex = locateSettledIndex(countable, capture.settled);
  const candidates = countable.slice(Math.max(settledIndex + 1, 0));
  const excludedSet = new Set(capture.excluded);
  const included = candidates.filter(message => !excludedSet.has(message.id));

  // 边界点：最后一条可计入消息（无则保持旧锚、ts 推进到边界时刻）。
  const lastCountable = countable[countable.length - 1];
  const boundaryPoint: { msgId: string | null; ts: number } = lastCountable
    ? { msgId: lastCountable.id, ts: input.now }
    : { msgId: capture.settled.msgId, ts: input.now };

  if (included.length === 0) {
    // 快照内无可计入消息（只有工具调用或中间文本）：不建采集记录，
    // 只写 skip(empty)，水位照常推进。
    skipLog('empty');
    capture.settled = boundaryPoint;
    capture.excluded = capture.excluded.filter(id => {
      const message = input.messages.find(candidate => candidate.id === id);
      return !message || message.timestamp > boundaryPoint.ts;
    });
    return { capture, logEntries };
  }

  // 区间内的工具消息（旧水位之后、边界点之前）→ 一行摘要。P2 审查：被排除
  // 集里的工具消息（中断轮产物）同样滤出——快照摘要与 messageIds 不得把
  // 上一中断轮的工具产物再次带走。
  const excludedSetForTools = new Set(capture.excluded);
  const toolMessages = input.messages.filter(message =>
    message.role === 'tool'
    && message.timestamp > fromPoint.ts
    && message.timestamp <= input.now
    && !excludedSetForTools.has(message.id),
  );

  const { userText, assistantText, droppedChars } = buildSnapshotText(included);
  const record = buildPendingRecord({
    sessionId: input.sessionId,
    generation: input.generation,
    seq: input.seq,
    exit: input.exit,
    source: (input.source === 'messaging' ? 'messaging' : 'desktop'),
    spaceKey: input.spaceKey,
    capturedAt: input.now,
    attempts: 0,
    from: fromPoint.msgId === null && fromPoint.ts === 0 ? null : { msgId: fromPoint.msgId ?? '', ts: fromPoint.ts },
    to: boundaryPoint,
    messageIds: [...included.map(message => message.id), ...toolMessages.map(message => message.id)],
    anchorUserMessageIds: included.filter(message => message.role === 'user').map(message => message.id),
    snapshot: {
      userText,
      assistantText,
      toolSummary: buildToolSummary(toolMessages),
      headTruncated: droppedChars > 0,
    },
  });

  // 水位推进到边界点，清掉已落在其前的排除项。
  capture.settled = boundaryPoint;
  capture.excluded = capture.excluded.filter(id => {
    const message = input.messages.find(candidate => candidate.id === id);
    return !message || message.timestamp > boundaryPoint.ts;
  });

  logEntries.push({
    v: 1,
    ts: input.now,
    kind: 'capture',
    sessionId: input.sessionId,
    spaceKey: input.spaceKey,
    outcome: 'ok',
    ids: [record.id],
  });
  if (droppedChars > 0) {
    logEntries.push({
      v: 1,
      ts: input.now,
      kind: 'capture',
      sessionId: input.sessionId,
      spaceKey: input.spaceKey,
      outcome: 'snapshot_truncated',
      ids: [record.id],
      error: `droppedChars=${droppedChars}`,
    });
  }
  return { record, capture, logEntries };
}

/**
 * 边界序号推进：同代内先交接后被硬停的竞态下 seq=2。运行时帮手——
 * SessionManager 保存 `{generation, seq}`，同代自增、换代归 1。
 */
export function nextBoundarySeq(last: { generation: number; seq: number } | undefined, generation: number): number {
  if (last && last.generation === generation) return last.seq + 1;
  return 1;
}
