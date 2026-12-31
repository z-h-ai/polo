/**
 * POO-260 — 记忆抑制匹配器（契约 r1 §3「两臂口径」，两仓同一实现语义；
 * P2 review 按契约重写）。
 *
 * - **归一化（折叠形态）**：NFKC＋小写＋去标点＋折叠空白为**单个空格**（空格保留）。
 * - **去空白形态**：折叠形态再去掉全部空白。
 * - **子串臂**：账本存折叠形态指纹；匹配时存储值**去空白**后与候选**去空白
 *   形态**做子串判断——匹配器自身**不加**长度门槛（账本创建时已强制归一化
 *   后 ≥4 字符）。
 * - **Jaccard 臂（复核修-1）**：字符 2-gram 集合**两侧同用折叠形态**（空格
 *   参与成 gram）Jaccard ≥ 0.6 即命中；去空白形态的 Jaccard **不采用**
 *   （V-D2-17 钉值：折叠 0.286 不命中，去空白 0.667 若采用即假阳）。
 * - **exact_fingerprint**：精确相等。
 */

import { normalizeMemoryText } from './keywords.ts';

/** 抑制匹配的 Jaccard 阈值（折叠形态 2-gram）。 */
export const MEMORY_SUPPRESSION_JACCARD_THRESHOLD = 0.6;
/** 抑制文本最短长度（归一化后；账本创建侧强制，匹配器不再重复设门槛）。 */
export const MEMORY_SUPPRESSION_MIN_CHARS = 4;

/** 抑制清单条目的最小形状（客户端读面；released 条目由调用方过滤）。 */
export interface SuppressionLike {
  matchKind: 'text' | 'exact_fingerprint'
  fingerprint: string
  displayText: string
}

/**
 * 折叠形态（契约复核收-4 写死）：NFKC＋小写＋**标点删除（不补空格）**＋空白
 * 折叠为单个空格（空格保留）。判别向量 V-D2-18：`回复用中文，简洁。谢谢！`
 * 归一化＝`回复用中文简洁谢谢`（非 `回复用中文 简洁 谢谢`）。
 */
export function normalizeSuppressionFolded(text: string): string {
  return normalizeMemoryText(text)
    .replace(/[^ a-z0-9\u3400-\u4dbf\u4e00-\u9fff]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 去空白形态：折叠形态再去掉全部空白（子串臂专用）。 */
export function normalizeSuppressionStripped(text: string): string {
  return normalizeSuppressionFolded(text).replace(/\s+/g, '');
}

/** 字符 2-gram 集合（长度 1 的串退化为单字集合；折叠形态下空格参与成 gram）。 */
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
 * 候选文本是否被抑制清单命中（两臂＋精确指纹）。`candidateFingerprint` 供
 * `exact_fingerprint` 类使用（沉淀过滤传空——指纹类只服务首识链路）。
 * 永不抛错；空清单恒 false。
 */
export function isMemorySuppressed(
  candidate: string,
  suppressions: readonly SuppressionLike[],
  candidateFingerprint?: string,
): boolean {
  if (!candidate || suppressions.length === 0) return false;
  const candidateFolded = normalizeSuppressionFolded(candidate);
  if (!candidateFolded) return false;
  const candidateStripped = normalizeSuppressionStripped(candidate);
  for (const suppression of suppressions) {
    if (suppression.matchKind === 'exact_fingerprint') {
      if (candidateFingerprint !== undefined && candidateFingerprint !== '' && candidateFingerprint === suppression.fingerprint) return true;
      continue;
    }
    const storedFolded = normalizeSuppressionFolded(suppression.displayText);
    // 契约：匹配器自身不加长度门槛——账本创建时已强制 ≥4；运行期短值按
    // 字面子串处理（不因长度直接放行）。
    // 子串臂：去空白形态两侧（⑥空针守卫：存储值归一化为空 → 跳过该条，
    // 不让 includes('') 恒真）。
    const storedStripped = normalizeSuppressionStripped(storedFolded);
    if (storedStripped.length > 0 && candidateStripped.includes(storedStripped)) return true;
    // Jaccard 臂：折叠形态两侧（空格参与成 gram）。
    if (suppressionJaccard(candidateFolded, storedFolded) >= MEMORY_SUPPRESSION_JACCARD_THRESHOLD) return true;
  }
  return false;
}
