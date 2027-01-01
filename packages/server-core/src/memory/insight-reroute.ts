/**
 * POO-260 U-C9 — 首识引擎写入改道的记忆侧实现（D10/D9：首识引擎转为记忆
 * 沉淀的一个来源）。装配处（electron main 的 first-run.ts）在「已登录＋运营
 * 开＋该空间开关缓存为开」时把引擎产出交给本模块：
 *
 * 1. 指纹抑制过滤：对每条候选用 noteFingerprint 作候选指纹过抑制匹配器
 *    （exact_fingerprint 臂——D10 迁移第 3 步把 insightDismissed 迁进来，
 *    「删掉不补」语义保留；text/Jaccard 臂同查，命中一律不入库）；
 * 2. 批量应用：`POST …/entries/batch`，origin='system'、sourceKind='insight'、
 *    幂等键 `insight:<productSpaceId>:<指纹>`（sourceKey 唯一约束 per owner
 *    ——带空间前缀防跨空间互撞；重放同一产出幂等不重复入库）；
 * 3. 花费不变量：首识 completion 的 host 面不回传用量（V13 契约返回 string），
 *    cost 信封按 D13 兜底显式 `{cost:null, costSource:'unavailable'}`。
 */

import { isMemorySuppressed, type SuppressionLike } from '@polo-ai/shared/memory/matcher';
import { MEMORY_ENTRY_TITLE_MAX_CHARS } from '@polo-ai/shared/memory/limits';
import type { MemoryAdminClient } from '@polo-ai/shared/admin/memory-admin-client';
import { truncateAtSentence } from './extractor';
import { withMemoryLogCost, type MemoryLogEntry, type MemoryLogSpaceKey } from './internal-log';


/** 引擎侧条目（UserNoteEntry 形状的最小面——避免跨包拖 first-run 配置）。 */
export interface InsightEntryCandidate {
  /** noteFingerprint（ins-xxxx…）——候选指纹兼幂等键材料。 */
  id: string
  text: string
}

/** 内部记录接缝（批 3 复查 P3：kind 'insight'——MEM-44 追溯）。 */
export type InsightLogSink = (entry: MemoryLogEntry) => void

export interface InsightMemoryWriteOutcome {
  /** 经批量应用入库的条数（含服务端 unchanged 幂等命中）。 */
  applied: number
  /** 抑制命中未入库的条数（指纹/文本臂）。 */
  suppressed: number
}

/** sourceKey：`insight:<productSpaceId>:<指纹>`（≤160 列宽）。 */
export function insightEntrySourceKey(productSpaceId: string, fingerprint: string): string {
  return `insight:${productSpaceId}:${fingerprint}`;
}

/** title 与工具链路同法（单一实现 truncateAtSentence：先 trim 再取首行句界截断）。 */
function insightEntryTitle(text: string): string {
  const trimmed = text.trim();
  const firstLine = trimmed.split('\n')[0] ?? trimmed;
  return truncateAtSentence(firstLine, MEMORY_ENTRY_TITLE_MAX_CHARS).text;
}

/**
 * 把首识产出经批量应用入库（U-C9 Proof：入库且 sourceKind='insight'；指纹
 * 抑制命中不入库）。抛错＝写入失败（装配处按失败语义处理）；抑制命中不是
 * 失败——如实计数返回。
 */
export async function applyInsightEntriesToMemory(input: {
  client: MemoryAdminClient
  spaceKey: MemoryLogSpaceKey
  entries: InsightEntryCandidate[]
  /** 内部记录（批 3 复查 P3：kind 'insight'）；缺省不记（调用方注入）。 */
  appendLog?: InsightLogSink
}): Promise<InsightMemoryWriteOutcome> {
  const { client, spaceKey, appendLog } = input;
  if (input.entries.length === 0) return { applied: 0, suppressed: 0 };
  // 仍生效抑制清单（exact_fingerprint＋text/Jaccard 臂同查）。
  const suppressions: SuppressionLike[] = (await client.listSuppressions(spaceKey.productSpaceId, false))
    .filter(suppression => suppression.released !== true)
    .map(suppression => ({
      matchKind: suppression.matchKind,
      fingerprint: suppression.fingerprint,
      displayText: suppression.displayText,
    }));
  const kept = input.entries.filter(entry => !isMemorySuppressed(entry.text, suppressions, entry.id));
  const suppressed = input.entries.length - kept.length;
  // 批 3 终轮 P2-i：抑制面在批量前如实记（suppressed）；'ok' 只在批量成功后
  // 记（此前批量前就记 ok，写入失败时日志仍 ok——失真）。
  appendLog?.({
    v: 1,
    ts: Date.now(),
    kind: 'insight',
    spaceKey,
    outcome: suppressed > 0 ? 'suppressed' : 'pending',
    ids: input.entries.map(entry => entry.id),
  });
  if (kept.length === 0) return { applied: 0, suppressed };
  let applied: Awaited<ReturnType<MemoryAdminClient['batchApplyEntries']>>;
  try {
    applied = await client.batchApplyEntries(spaceKey.productSpaceId, {
      items: kept.map(entry => ({
        layer: 'global',
        category: 'background',
        title: insightEntryTitle(entry.text),
        body: entry.text,
        origin: 'system',
        sourceKind: 'insight',
        sourceKey: insightEntrySourceKey(spaceKey.productSpaceId, entry.id),
      })),
      sourceKeyPrefix: 'insight',
      cost: { cost: null, costSource: 'unavailable' },
    });
  } catch (error) {
    // 批 3 终轮 P2-i：失败如实记 error（绝不留 ok）再抛——引擎侧按失败语义处理。
    appendLog?.({
      v: 1,
      ts: Date.now(),
      kind: 'insight',
      spaceKey,
      outcome: 'error',
      ids: kept.map(entry => entry.id),
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  // unchanged（sourceKey 重放/归一化重复）视作已入库（幂等命中，不重复计数）。
  const appliedCount = applied.created.length + applied.updated.length + applied.unchanged.length;
  appendLog?.(withMemoryLogCost({
    v: 1,
    ts: Date.now(),
    kind: 'insight',
    spaceKey,
    outcome: 'ok',
    ids: applied.created.map(created => created.id),
  }));
  return { applied: appliedCount, suppressed };
}
