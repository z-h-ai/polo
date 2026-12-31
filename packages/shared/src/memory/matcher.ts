/**
 * POO-260 — 记忆抑制匹配器（§4 接口约定的匹配定义，两仓同实现）。
 *
 * 归一化（小写、去标点、折叠空白）后，抑制文本（≥4 字符）为候选文本子串，
 * 或字符 2-gram 集合 Jaccard ≥ 0.6，或精确指纹相等（仅 `exact_fingerprint` 类）。
 *
 * 客户端用途：提取结果落云前的「抑制后过滤」（U-C5：抑制后过滤确定性生效）；
 * admin 侧镜像同实现（契约 `poo260-personal-memory-contract`）。
 */

import { normalizeMemoryText } from './keywords.ts';

/** 抑制匹配的 Jaccard 阈值。 */
export const MEMORY_SUPPRESSION_JACCARD_THRESHOLD = 0.6;
/** 参与子串匹配的抑制文本最小归一化长度。 */
export const MEMORY_SUPPRESSION_MIN_CHARS = 4;

/** 抑制清单条目的最小形状（客户端读面）。 */
export interface SuppressionLike {
  matchKind: 'text' | 'exact_fingerprint'
  fingerprint: string
  displayText: string
}

/** 匹配用归一化：NFKC＋小写＋折叠空白＋去标点（只留 [a-z0-9] 与 CJK）。 */
export function normalizeSuppressionText(text: string): string {
  return normalizeMemoryText(text).replace(/[^\na-z0-9\u3400-\u4dbf\u4e00-\u9fff]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** 字符 2-gram 集合（长度 1 的串退化为单字集合）。 */
function bigramSet(normalized: string): Set<string> {
  const set = new Set<string>();
  if (normalized.length === 1) {
    set.add(normalized);
    return set;
  }
  for (let i = 0; i + 1 < normalized.length; i++) {
    set.add(normalized.slice(i, i + 2));
  }
  return set;
}

/** 两个归一化串的字符 2-gram Jaccard 相似度。 */
export function suppressionJaccard(a: string, b: string): number {
  const setA = bigramSet(a);
  const setB = bigramSet(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const gram of setA) {
    if (setB.has(gram)) intersection++;
  }
  return intersection / (setA.size + setB.size - intersection);
}

/**
 * 单条抑制是否命中候选文本。`candidateFingerprint` 供 `exact_fingerprint`
 * 类使用（沉淀过滤传空——指纹类只服务首识链路的「删掉不补」）。
 */
function matchesSuppression(
  candidateNormalized: string,
  candidateFingerprint: string | undefined,
  suppression: SuppressionLike,
): boolean {
  if (suppression.matchKind === 'exact_fingerprint') {
    return candidateFingerprint !== undefined && candidateFingerprint !== '' && candidateFingerprint === suppression.fingerprint;
  }
  const target = normalizeSuppressionText(suppression.displayText);
  if (target.length < MEMORY_SUPPRESSION_MIN_CHARS) return false;
  if (candidateNormalized.includes(target)) return true;
  return suppressionJaccard(candidateNormalized, target) >= MEMORY_SUPPRESSION_JACCARD_THRESHOLD;
}

/**
 * 候选文本是否被抑制清单命中（子串 / Jaccard ≥0.6 / 精确指纹）。
 * 永不抛错；空清单恒 false。
 */
export function isMemorySuppressed(
  candidate: string,
  suppressions: readonly SuppressionLike[],
  candidateFingerprint?: string,
): boolean {
  if (!candidate || suppressions.length === 0) return false;
  const normalized = normalizeSuppressionText(candidate);
  if (!normalized) return false;
  for (const suppression of suppressions) {
    if (matchesSuppression(normalized, candidateFingerprint, suppression)) return true;
  }
  return false;
}
