/**
 * POO-260 U0（客户端侧）— 记忆打分（D2 r2，两仓同实现）。
 *
 * 打分作用在「给定的关键词集」上（抽取另见 keywords.ts）。资格与排序是两件
 * 事（D2 r2）：检索资格只看命中（matchScore > 0），年龄/类型/来源/命中次数
 * 都不参与资格；时近只进排序且带下限因子（I2）。历史提炼不走乘性衰减，只用
 * `matchScore DESC, occurredAt DESC` 的次序键。
 *
 * 三条不变量（性质测试钉住）：
 * - I1 年龄不淘汰：任何 matchScore > 0 的行都会被检索工具返回；
 * - I2 时近有界：recencyFactor ∈ (0.5, 1]，新旧分之比不超过 2；
 * - I3 相关压过时近：6 字关键词命中的 60 天前条目排在 2 字命中的当天条目前。
 */

import {
  MEMORY_RECENCY_FLOOR,
  MEMORY_RECENCY_HALF_LIFE_DAYS,
} from './limits.ts';

export type MemoryEntryCategory = 'preference' | 'ongoing' | 'lesson' | 'background';
export type MemoryEntryOrigin = 'system' | 'user' | 'migration';

/** typePrior（D2 r2）：ongoing 1.3、preference 1.0、lesson/background 0.9。 */
export const MEMORY_TYPE_PRIOR: Readonly<Record<MemoryEntryCategory, number>> = {
  ongoing: 1.3,
  preference: 1.0,
  lesson: 0.9,
  background: 0.9,
};

/** originBoost（D2 r2）：user 1.2，其余 1.0。 */
export function memoryOriginBoost(origin: MemoryEntryOrigin | undefined): number {
  return origin === 'user' ? 1.2 : 1.0;
}

/**
 * 词权重 `w(k) = 1 + 0.25 × min(max(len(k) − 2, 0), 6)`：
 * 2 字＝1.0，3 字＝1.25，4 字＝1.5，5 字＝1.75，6 字＝2.0，7 字＝2.25，≥8 字＝2.5。
 * 长度按码点数（CJK 与 [a-z0-9] 关键词都在 BMP，String.length 等价，仍按码点
 * 实现以防契约词表演化引入增补平面字符）。
 */
export function memoryWordWeight(keyword: string): number {
  const len = [...keyword].length;
  return 1 + 0.25 * Math.min(Math.max(len - 2, 0), 6);
}

const DAY_MS = 86_400_000;

/**
 * 时近因子 `recencyFactor(ageDays) = 0.5 + 0.5 × e^(−ageDays/30)`，
 * `ageDays = max(0, now − updatedAt)/天`。下限 MEMORY_RECENCY_FLOOR（I2）。
 */
export function memoryRecencyFactor(ageDays: number): number {
  const clamped = Number.isFinite(ageDays) && ageDays > 0 ? ageDays : 0;
  const decayed = MEMORY_RECENCY_FLOOR
    + (1 - MEMORY_RECENCY_FLOOR) * Math.exp(-clamped / MEMORY_RECENCY_HALF_LIFE_DAYS);
  return Math.max(MEMORY_RECENCY_FLOOR, Math.min(1, decayed));
}

/** hitBoost = 1 + 0.1·ln(1 + hitCount)。 */
export function memoryHitBoost(hitCount: number | undefined): number {
  const count = typeof hitCount === 'number' && Number.isFinite(hitCount) && hitCount > 0 ? hitCount : 0;
  return 1 + 0.1 * Math.log(1 + count);
}

/**
 * matchScore：给定关键词集在归一化 searchText 上的命中权和。命中语义与服务端
 * `ILIKE` 子串一致——归一化 haystack 含关键词子串即命中（两仓同实现）。
 */
export function memoryMatchScore(keywords: readonly string[], normalizedSearchText: string): number {
  let score = 0;
  for (const keyword of keywords) {
    if (normalizedSearchText.includes(keyword)) score += memoryWordWeight(keyword);
  }
  return score;
}

export interface MemoryFinalScoreInput {
  /** 给定关键词集对这一条目的命中分（≥0）。 */
  matchScore: number
  category: MemoryEntryCategory
  origin: MemoryEntryOrigin | undefined
  /** 条目 updatedAt（epoch ms）。 */
  updatedAt: number
  /** 当前时间（epoch ms）。 */
  now: number
  /** 累计检索命中次数（未传按 0）。 */
  hitCount?: number
}

/**
 * `finalScore = matchScore × typePrior × originBoost × recencyFactor × hitBoost`。
 * 检索资格只看 matchScore > 0（I1）——本函数不做资格裁剪。
 */
export function memoryFinalScore(input: MemoryFinalScoreInput): number {
  const ageDays = Math.max(0, input.now - input.updatedAt) / DAY_MS;
  return input.matchScore
    * (MEMORY_TYPE_PRIOR[input.category] ?? 1)
    * memoryOriginBoost(input.origin)
    * memoryRecencyFactor(ageDays)
    * memoryHitBoost(input.hitCount);
}

export interface MemoryRankedHistoryDigest {
  matchScore: number
  occurredAt: number
}

/**
 * 历史提炼排序（D2 r2）：`matchScore DESC, occurredAt DESC` —— 时近只做并列
 * 时的次序键，不做乘性衰减。返回负数＝a 在前。
 */
export function compareMemoryHistoryDigests(
  a: MemoryRankedHistoryDigest,
  b: MemoryRankedHistoryDigest,
): number {
  if (a.matchScore !== b.matchScore) return b.matchScore - a.matchScore;
  return b.occurredAt - a.occurredAt;
}
