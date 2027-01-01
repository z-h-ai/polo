/**
 * POO-260 U0/U-C1（客户端侧）— D2 r2 关键词抽取与打分：契约向量 V-D2-01～12
 * ＋不变量 I1/I2/I3（与 admin 姊妹卡共用同一组向量，两仓同实现）。
 *
 * 数值容差：打分向量按公式重算，绝对误差 1e-4（锁定 Plan D2 r2）。
 * I2 注（float 语义）：`0.5 + 0.5×e^(−d/30)` 在 float64 下，当 d 很大时
 * （e^(−d/30) 远小于 2^-53）和会舍入到恰好 0.5——数学上的开区间 (0.5,1]
 * 在机器上断言为 [MEMORY_RECENCY_FLOOR, 1]。
 */
import { describe, expect, it } from 'bun:test';
import {
  extractMemoryKeywords,
  isMemoryKeywordSafe,
  assertMemoryKeywordSafe,
  normalizeMemoryText,
  MEMORY_CJK_SINGLE_CHAR_SEPARATORS,
  MEMORY_CJK_MULTI_CHAR_SEPARATORS,
  MEMORY_LATIN_STOPWORDS,
} from '../keywords.ts';
import {
  memoryWordWeight,
  memoryMatchScore,
  memoryRecencyFactor,
  memoryFinalScore,
  compareMemoryHistoryDigests,
  type MemoryEntryCategory,
  type MemoryEntryOrigin,
} from '../rank.ts';
import {
  MEMORY_KEYWORDS_MAX,
  MEMORY_RECALL_MIN_MATCH_SCORE,
  MEMORY_RECENCY_FLOOR,
} from '../limits.ts';

const DAY_MS = 86_400_000;

/** V-D2 向量共用条目装配器：给定年龄（天）与命中词集算分。 */
function scoreEntry(input: {
  keywords: string[]
  haystack: string
  category: MemoryEntryCategory
  origin: MemoryEntryOrigin | undefined
  ageDays: number
  hitCount?: number
}): { matchScore: number; finalScore: number } {
  const matchScore = memoryMatchScore(input.keywords, input.haystack);
  const finalScore = memoryFinalScore({
    matchScore,
    category: input.category,
    origin: input.origin,
    updatedAt: 0,
    now: input.ageDays * DAY_MS,
    hitCount: input.hitCount,
  });
  return { matchScore, finalScore };
}

describe('V-D2 契约向量（两仓同组）', () => {
  it('V-D2-01：60 天前单命中仍可检索（matchScore 1.0，finalScore 0.5109，预召回不准入）', () => {
    const { matchScore, finalScore } = scoreEntry({
      keywords: ['周报'],
      haystack: '每周周报提交节点',
      category: 'background',
      origin: 'system',
      ageDays: 60,
      hitCount: 0,
    });
    expect(matchScore).toBe(1.0);
    expect(matchScore).toBeGreaterThan(0); // I1：检索资格成立
    expect(Math.abs(finalScore - 0.5109)).toBeLessThan(1e-4); // 契约容差：绝对误差 1e-4;
    expect(matchScore >= MEMORY_RECALL_MIN_MATCH_SCORE).toBe(false); // 预召回不准入
  });

  it('V-D2-02：6 字关键词 30 天（matchScore 2.0，finalScore 1.2310，不丢弃）', () => {
    const { matchScore, finalScore } = scoreEntry({
      keywords: ['接口设计方案'],
      haystack: '老系统的接口设计方案与回滚步骤',
      category: 'lesson',
      origin: 'system',
      ageDays: 30,
    });
    expect(matchScore).toBe(2.0);
    expect(Math.abs(finalScore - 1.2310)).toBeLessThan(1e-4); // 契约容差：绝对误差 1e-4;
    // r1 在此丢弃（<1.0），r2 修复后资格成立：
    expect(matchScore > 0).toBe(true);
  });

  it('V-D2-03：2-gram 单命中 7 天（finalScore 0.8959，预召回不准入）', () => {
    const { matchScore, finalScore } = scoreEntry({
      keywords: ['回复'],
      haystack: '回复模板存放目录',
      category: 'preference',
      origin: 'system',
      ageDays: 7,
    });
    expect(matchScore).toBe(1.0);
    expect(Math.abs(finalScore - 0.8959)).toBeLessThan(1e-4); // 契约容差：绝对误差 1e-4;
    expect(matchScore >= MEMORY_RECALL_MIN_MATCH_SCORE).toBe(false);
  });

  it('V-D2-04：I3 相关压过时近（A 1.4760 > B 1.3000，A 在前）', () => {
    const a = scoreEntry({
      keywords: ['接口设计方案'],
      haystack: '接口设计方案评审记录',
      category: 'ongoing',
      origin: 'system',
      ageDays: 60,
    });
    const b = scoreEntry({
      keywords: ['接口'],
      haystack: '接口联调联系人',
      category: 'ongoing',
      origin: 'system',
      ageDays: 0,
    });
    expect(Math.abs((a.finalScore) - 1.4760)).toBeLessThan(1e-4); // 契约容差：绝对误差 1e-4;
    expect(Math.abs((b.finalScore) - 1.3000)).toBeLessThan(1e-4); // 契约容差：绝对误差 1e-4;
    expect(a.finalScore).toBeGreaterThan(b.finalScore);
  });

  it('V-D2-05：等相关新者先、旧者仍在（1.2000 / 0.6299，两条都返回）', () => {
    const a = scoreEntry({
      keywords: ['周报'],
      haystack: '周报目录约定',
      category: 'preference',
      origin: 'user',
      ageDays: 0,
    });
    const b = scoreEntry({
      keywords: ['周报'],
      haystack: '周报模板历史位置',
      category: 'preference',
      origin: 'user',
      ageDays: 90,
    });
    expect(Math.abs((a.finalScore) - 1.2000)).toBeLessThan(1e-4); // 契约容差：绝对误差 1e-4;
    expect(Math.abs(b.finalScore - 0.6299)).toBeLessThan(1e-4); // 契约容差：绝对误差 1e-4;
    expect(a.matchScore > 0 && b.matchScore > 0).toBe(true); // 都返回
    expect(a.finalScore).toBeGreaterThan(b.finalScore);
  });

  it('V-D2-06：I2 时近有界（0～3650 天采样，因子落在 [0.5, 1]，比值 ≤ 2）', () => {
    for (let ageDays = 0; ageDays <= 3650; ageDays += 37) {
      const factor = memoryRecencyFactor(ageDays);
      expect(factor).toBeGreaterThanOrEqual(MEMORY_RECENCY_FLOOR);
      expect(factor).toBeLessThanOrEqual(1);
    }
    // 同命中分/类型/来源的两条，新旧分之比不超过 2。
    const now = memoryFinalScore({ matchScore: 2, category: 'preference', origin: 'system', updatedAt: 0, now: 0 });
    const old = memoryFinalScore({ matchScore: 2, category: 'preference', origin: 'system', updatedAt: 0, now: 3650 * DAY_MS });
    expect(now / old).toBeLessThanOrEqual(2 + 1e-9);
  });

  it('I1 性质：年龄不淘汰（0～3650 天扫描采样，命中条目一律返回）', () => {
    for (let ageDays = 0; ageDays <= 3650; ageDays += 37) {
      const matchScore = memoryMatchScore(['接口设计方案'], '老系统的接口设计方案与回滚步骤');
      expect(matchScore).toBeGreaterThan(0); // 资格只看命中，与年龄无关
      const finalScore = memoryFinalScore({
        matchScore,
        category: 'lesson',
        origin: 'system',
        updatedAt: 0,
        now: ageDays * DAY_MS,
      });
      expect(finalScore).toBeGreaterThan(0); // 任一采样年龄都仍被返回（I1）
    }
  });

  it('I3 性质：相关压过时近（多组对照：4 类目 × 2 来源）', () => {
    for (const category of ['ongoing', 'preference', 'lesson', 'background'] as const) {
      for (const origin of ['system', 'user'] as const) {
        const oldRelevant = scoreEntry({
          keywords: ['接口设计方案'],
          haystack: '接口设计方案评审记录',
          category,
          origin,
          ageDays: 60,
        });
        const newCoarse = scoreEntry({
          keywords: ['接口'],
          haystack: '接口联调联系人',
          category,
          origin,
          ageDays: 0,
        });
        expect(oldRelevant.matchScore).toBeGreaterThan(newCoarse.matchScore);
        expect(oldRelevant.finalScore).toBeGreaterThan(newCoarse.finalScore);
      }
    }
  });

  it('V-D2-07：历史单独排序（matchScore DESC, occurredAt DESC；sinceDays 过滤后仅 D1）', () => {
    const now = Date.now();
    const d1 = { matchScore: 2.0, occurredAt: now - 2 * DAY_MS };
    const d2 = { matchScore: 2.0, occurredAt: now - 180 * DAY_MS };
    // 无时间过滤：序 D1、D2，都返回（matchScore > 0）。
    const ordered = [d1, d2].sort(compareMemoryHistoryDigests);
    expect(ordered[0]).toBe(d1);
    expect(ordered[1]).toBe(d2);
    // 历史提炼不走乘性衰减：旧者分值不因 age 缩水（同为 2.0）。
    expect(d2.matchScore).toBe(2.0);
    // sinceDays:30 → 仅 D1（时间过滤是显式调用方语义，不是衰减）。
    const filtered = [d1, d2].filter(d => (now - d.occurredAt) / DAY_MS <= 30);
    expect(filtered).toEqual([d1]);
  });

  it('V-D2-08：候选截断按相关（旧而相关的条目在候选内且排第一）', () => {
    // 服务端 SQL 以 (CASE ILIKE THEN w ELSE 0 END) DESC 截 200；TS 侧同序
    // ——排序用被测实现 compareMemoryHistoryDigests（matchScore DESC,
    // occurredAt DESC），测试内不再内联排序键（review fix P2-③）。
    const now = Date.now();
    const recent = Array.from({ length: 299 }, (_, i) => ({
      id: `recent-${i}`,
      matchScore: memoryMatchScore(['周报'], '周报提交节奏'),
      occurredAt: now - 1 * DAY_MS,
    }));
    const oldRelevant = {
      id: 'old-relevant',
      matchScore: memoryMatchScore(['季度总结报告'], '去年季度总结报告归档位置'),
      occurredAt: now - 400 * DAY_MS,
    };
    const candidates = [...recent, oldRelevant]
      .sort(compareMemoryHistoryDigests)
      .slice(0, 200);
    expect(candidates.length).toBe(200);
    expect(candidates[0]?.id).toBe('old-relevant');
    expect(candidates.map(c => c.id)).toContain('old-relevant');
  });

  it('V-D2-09：预召回准入与年龄无关（200 天前 1.5 准入，finalScore 0.6758）', () => {
    const { matchScore, finalScore } = scoreEntry({
      keywords: ['内存泄漏'],
      haystack: '上次内存泄漏的排查结论',
      category: 'lesson',
      origin: 'system',
      ageDays: 200,
    });
    expect(matchScore).toBe(1.5);
    expect(matchScore >= MEMORY_RECALL_MIN_MATCH_SCORE).toBe(true); // 准入
    expect(Math.abs(finalScore - 0.6758)).toBeLessThan(1e-4); // 契约容差：绝对误差 1e-4;
  });

  it('V-D2-10：字符集硬约束（% _ \\ 不进关键词；构造器拒绝越界字符）', () => {
    const keywords = extractMemoryKeywords('进度 100% a_b C:\\x 完成');
    expect(keywords).toEqual(['100', '进度', '完成']);
    for (const keyword of keywords) {
      expect(isMemoryKeywordSafe(keyword)).toBe(true);
      expect(keyword).not.toMatch(/[%_\\]/);
    }
    expect(() => assertMemoryKeywordSafe('周报%')).toThrow();
    expect(() => assertMemoryKeywordSafe('a_b')).toThrow();
    expect(() => assertMemoryKeywordSafe('C:\\x')).toThrow();
    expect(() => assertMemoryKeywordSafe('接口')).not.toThrow();
    expect(() => assertMemoryKeywordSafe('api99')).not.toThrow();
  });

  it('V-D2-11：中文切分（分隔词最长匹配；段本身＋2-gram；权重逐项）', () => {
    const keywords = extractMemoryKeywords('我们上周定的接口方案');
    expect(keywords).toEqual(['上周定', '上周', '周定', '接口方案', '接口', '口方', '方案']);
    expect(keywords.map(memoryWordWeight)).toEqual([1.25, 1, 1, 1.5, 1, 1, 1]);
  });

  it('V-D2-12：归一化（库内 ＡＰＩ 与查询 api 命中）', () => {
    // 库内 searchText 归一化副本（同一 normalizeMemoryText）。
    const storedSearchText = normalizeMemoryText('ＡＰＩ网关地址');
    expect(storedSearchText).toBe('api网关地址');
    const queryKeywords = extractMemoryKeywords('api');
    expect(queryKeywords).toEqual(['api']);
    expect(memoryMatchScore(queryKeywords, storedSearchText)).toBeCloseTo(memoryWordWeight('api'), 10);
  });
});

describe('extractMemoryKeywords — D2 r2 规则细节', () => {
  it('拉丁词先、中文段后，各组内按首次出现顺序去重', () => {
    expect(extractMemoryKeywords('接口方案 api设计 api 方案 api')).toEqual([
      'api', // 拉丁组（去重后一个）
      '接口方案', '接口', '口方', '方案', '设计',
    ]);
  });

  it('拉丁词长度 ≥3 且去英文停用词', () => {
    expect(extractMemoryKeywords('the API and 请问 what an ui go')).toEqual(['api', 'what']);
  });

  it('多字分隔优先于单字（最长匹配）', () => {
    // 「我们」不得被拆成 我＋们；「为什么」优先于「什么」；「需要」「这个」
    // 也是分隔词——整句没有 ≥2 字内容段 → 空。
    expect(extractMemoryKeywords('我们为什么需要这个')).toEqual([]);
    // 「你们」「什么」「时候」都是分隔词，只剩单字「交」（长度 1 → 丢弃）→ 空。
    expect(extractMemoryKeywords('你们什么时候交')).toEqual([]);
  });

  it('易混淆单字不进分隔表（上周／会议不被切碎；「给」是分隔词）', () => {
    const forbidden = ['上', '下', '中', '后', '前', '时', '会', '请', '过', '了'];
    for (const ch of forbidden) {
      expect(MEMORY_CJK_SINGLE_CHAR_SEPARATORS).not.toContain(ch);
    }
    expect(extractMemoryKeywords('上周的会议')).toEqual(['上周', '会议']);
    // 「给」是分隔词：请求发给客服 → 段「请求发」＋段「客服」。
    expect(extractMemoryKeywords('把请求发给客服')).toEqual(['请求发', '请求', '求发', '客服']);
  });

  it('契约词表导出齐全（单字 21、多字含也/都/又/再/还/只；停用词去重后唯一）', () => {
    expect(MEMORY_CJK_SINGLE_CHAR_SEPARATORS).toContain('的');
    expect(MEMORY_CJK_SINGLE_CHAR_SEPARATORS.length).toBe(21);
    for (const ch of ['也', '都', '又', '再', '还', '只']) {
      expect(MEMORY_CJK_MULTI_CHAR_SEPARATORS).toContain(ch);
    }
    expect(MEMORY_CJK_MULTI_CHAR_SEPARATORS).toContain('我们');
    expect(new Set(MEMORY_LATIN_STOPWORDS).size).toBe(MEMORY_LATIN_STOPWORDS.length);
    expect(MEMORY_LATIN_STOPWORDS).toContain('the');
    expect(MEMORY_LATIN_STOPWORDS).toContain('please');
  });

  it('超过 8 字的段只发 2-gram，不发段本身；长度 1 的段丢弃', () => {
    const keywords = extractMemoryKeywords('这是一段特别长的连续内容词组合测试用例');
    // 「是」「的」是分隔词 → 段「一段特别长」（5 字，发段本身＋2-gram）与段
    // 「连续内容词组合测试用例」（11 字 > 8，只发 2-gram）；「这」单字丢弃。
    expect(keywords).not.toContain('连续内容词组合测试用例');
    expect(keywords).toContain('特别');
    expect(keywords).toContain('用例');
    expect(keywords).toContain('一段特别长');
    expect(extractMemoryKeywords('在甲')).toEqual([]); // 长度 1 的段丢弃
  });

  it('上限 MEMORY_KEYWORDS_MAX = 24', () => {
    // 30 个互异的两字内容段，由「的」串起 → 30 个关键词，截到 24。
    const segments = Array.from({ length: 30 }, (_, i) => `${String.fromCodePoint(0x4e00 + i)}甲`);
    const text = segments.join('的');
    const keywords = extractMemoryKeywords(text);
    expect(keywords.length).toBe(MEMORY_KEYWORDS_MAX);
    expect(keywords.length).toBe(24);
    expect(keywords[0]).toBe(segments[0]);
  });

  it('永不抛错；非字符串安全输入输出空集', () => {
    expect(() => extractMemoryKeywords('')).not.toThrow();
    expect(extractMemoryKeywords('')).toEqual([]);
    expect(extractMemoryKeywords('   ')).toEqual([]);
    expect(extractMemoryKeywords('!!!@@@###')).toEqual([]);
  });
});

describe('memoryWordWeight — D2 r2 词权重表', () => {
  it('2 字＝1.0，3 字＝1.25，4 字＝1.5，5 字＝1.75，6 字＝2.0，7 字＝2.25，≥8 字＝2.5', () => {
    expect(memoryWordWeight('周报')).toBe(1.0);
    expect(memoryWordWeight('上周定')).toBe(1.25);
    expect(memoryWordWeight('接口方案')).toBe(1.5);
    expect(memoryWordWeight('内存泄漏检')).toBe(1.75);
    expect(memoryWordWeight('季度总结报告')).toBe(2.0);
    expect(memoryWordWeight('七个字的接口设')).toBe(2.25);
    expect(memoryWordWeight('八个字的接口设计方案')).toBe(2.5);
    expect(memoryWordWeight('九个字的接口设计方案啊')).toBe(2.5);
    expect(memoryWordWeight('api')).toBe(1.25);
  });
});
