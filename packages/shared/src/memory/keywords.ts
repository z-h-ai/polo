/**
 * POO-260 U0（客户端侧）— 记忆关键词抽取（D2 r2，两仓同实现）。
 *
 * 输入与库内 `searchText` 都先做 NFKC 归一＋小写＋折叠空白。规则（锁定 Plan
 * D2 r2，逐条实现）：
 * 1. 拉丁词：连续的 `[A-Za-z0-9]`（归一后 `[a-z0-9]`），长度 ≥3，去英文停用词。
 * 2. 中文段：连续 CJK 字符，先按分隔词表切开（多字分隔优先于单字，最长匹配；
 *    易混淆单字不进表）。每个长度 2～8 的切分段发出段本身，再发出其全部
 *    2-gram；超过 8 字的段仍发全部 2-gram（不发出段本身）。长度 1 的段丢弃。
 * 3. 去重：拉丁词先、中文段后，各组内按首次出现顺序；上限 MEMORY_KEYWORDS_MAX。
 * 4. 字符集硬约束：关键词只允许 `[a-z0-9]` 与 CJK；含任何其他字符（`%` `_`
 *    `\` 等）即丢弃。SQL 构造器（admin 侧）另加 `ESCAPE '\'` 并拒绝越界
 *    字符（纵深防御）。
 *
 * 分隔词表与英文停用词表是契约数据（`poo260-personal-memory-contract` 附录）：
 * 调词表＝契约的数据修订，不改算法。一期不含假名/谚文（`ja` 靠汉字片段）。
 */

import { MEMORY_KEYWORDS_MAX } from './limits.ts';

/** CJK 统一表意文字（NFKC 已把兼容表意文字折进这两段），不含假名/谚文。 */
const CJK_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff]/;
const LATIN_RUN_PATTERN = /[a-z0-9]+/g;
const CJK_RUN_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff]+/g;

/**
 * 契约数据：单字分隔词（易混淆的 上 下 中 后 前 时 会 请 过 了 不进表，
 * 避免切碎「上周／会议／请求」这类内容词）。
 */
export const MEMORY_CJK_SINGLE_CHAR_SEPARATORS: readonly string[] = [
  '的', '吗', '呢', '吧', '啊', '呀', '嘛', '是', '和', '与', '或',
  '把', '被', '让', '给', '在', '我', '你', '他', '她', '它',
];

/**
 * 契约数据：多字分隔词。匹配时最长优先（多字分隔优先于单字）。
 */
export const MEMORY_CJK_MULTI_CHAR_SEPARATORS: readonly string[] = [
  '我们', '你们', '他们', '咱们', '它们',
  '自己', '一个', '这个', '那个', '这些', '那些', '一下', '一些',
  '什么', '怎么', '如何', '为什么', '多少', '哪个', '哪些',
  '请问', '帮忙', '帮我', '可以', '需要', '应该',
  '然后', '因为', '所以', '如果', '但是', '而且', '还是', '以及',
  '已经', '就是', '不是', '也', '都', '又', '再', '还', '只',
  '现在', '之前', '之后', '时候',
];

/**
 * 契约数据：英文停用词（拉丁词长度 ≥3 过滤后应用）。
 */
export const MEMORY_LATIN_STOPWORDS: readonly string[] = [
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'else', 'for', 'to',
  'of', 'in', 'on', 'at', 'by', 'with', 'from', 'this', 'that', 'these',
  'those', 'it', 'its', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'do', 'does', 'did', 'you', 'your', 'yours', 'i', 'me', 'my', 'mine',
  'we', 'our', 'ours', 'he', 'she', 'they', 'them', 'his', 'her', 'theirs',
  'their', 'as', 'so', 'not', 'no', 'yes', 'can', 'could', 'would',
  'should', 'will', 'shall', 'may', 'might', 'have', 'has', 'had',
  'having', 'about', 'into', 'over', 'under', 'again', 'more', 'most',
  'other', 'some', 'such', 'only', 'own', 'same', 'than', 'too', 'very',
  'just', 'also', 'please',
];

const LATIN_STOPWORD_SET: ReadonlySet<string> = new Set(MEMORY_LATIN_STOPWORDS);

/** 多字分隔词按长度降序（同长按表序）——最长匹配的实现基础。 */
const MULTI_SEPARATORS_BY_LENGTH_DESC: readonly string[] = [...MEMORY_CJK_MULTI_CHAR_SEPARATORS]
  .sort((a, b) => b.length - a.length);

const SINGLE_SEPARATOR_SET: ReadonlySet<string> = new Set(MEMORY_CJK_SINGLE_CHAR_SEPARATORS);

/**
 * 关键词字符集硬约束（D2 r2 第 4 条）：只允许 `[a-z0-9]` 与 CJK。
 * 用于抽取末端过滤与 SQL 构造器的越界拒绝（纵深防御）。
 */
export const MEMORY_KEYWORD_SAFE_PATTERN = /^[a-z0-9\u3400-\u4dbf\u4e00-\u9fff]+$/;

/** 关键词是否落在契约字符集内（`%` `_` `\` 等一律 false）。 */
export function isMemoryKeywordSafe(keyword: string): boolean {
  return MEMORY_KEYWORD_SAFE_PATTERN.test(keyword);
}

/**
 * SQL 构造器侧的越界拒绝：收到契约字符集外的关键词即抛错（V-D2-10 后半）。
 * 抛错是纵深防御的最后一线——抽取层已过滤，这里永不该被业务输入触达。
 */
export function assertMemoryKeywordSafe(keyword: string): void {
  if (!isMemoryKeywordSafe(keyword)) {
    throw new Error(`memory keyword outside contract charset: ${JSON.stringify(keyword.slice(0, 32))}`);
  }
}

/**
 * 归一化（与库内 searchText 同一函数语义）：NFKC ＋ 小写 ＋ 折叠空白。
 */
export function normalizeMemoryText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** 在 pos 处命中分隔词时返回它（多字最长优先），否则 null。 */
function matchSeparatorAt(run: string, pos: number): string | null {
  for (const sep of MULTI_SEPARATORS_BY_LENGTH_DESC) {
    if (run.startsWith(sep, pos)) return sep;
  }
  const ch = run[pos];
  if (ch !== undefined && SINGLE_SEPARATOR_SET.has(ch)) return ch;
  return null;
}

/** 按分隔词表切开一个连续 CJK 段（多字优先、最长匹配）。 */
function splitCjkRunBySeparators(run: string): string[] {
  const segments: string[] = [];
  let i = 0;
  while (i < run.length) {
    const sep = matchSeparatorAt(run, i);
    if (sep) {
      i += sep.length;
      continue;
    }
    // 内容词：吃到底个分隔词之前。
    let j = i + 1;
    while (j < run.length && !matchSeparatorAt(run, j)) j++;
    segments.push(run.slice(i, j));
    i = j;
  }
  return segments;
}

/** 一个切分段发出的关键词：段本身（2～8 字）＋全部 2-gram。 */
function emitCjkSegment(segment: string): string[] {
  const out: string[] = [];
  // String.length 对 BMP CJK 即字符数；分隔词表与 CJK 段都在 BMP 内。
  if (segment.length >= 2 && segment.length <= 8) out.push(segment);
  for (let i = 0; i + 1 < segment.length; i++) {
    out.push(segment.slice(i, i + 2));
  }
  return out;
}

/**
 * `extractMemoryKeywords(text)` — D2 r2 关键词抽取（两仓同实现、共用测试向量）。
 *
 * 永不抛错；返回 ≤ MEMORY_KEYWORDS_MAX 个契约字符集内的关键词。
 */
export function extractMemoryKeywords(text: string): string[] {
  const normalized = normalizeMemoryText(text);

  // 1. 拉丁词先（去重也先），组内按首次出现顺序。
  const latin: string[] = [];
  const latinSeen = new Set<string>();
  for (const match of normalized.matchAll(LATIN_RUN_PATTERN)) {
    const word = match[0];
    if (word.length < 3 || LATIN_STOPWORD_SET.has(word) || latinSeen.has(word)) continue;
    latinSeen.add(word);
    latin.push(word);
  }

  // 2. 中文段后：切分 → 段本身＋2-gram，组内按首次出现顺序去重。
  const cjk: string[] = [];
  const cjkSeen = new Set<string>();
  for (const match of normalized.matchAll(CJK_RUN_PATTERN)) {
    for (const segment of splitCjkRunBySeparators(match[0])) {
      for (const keyword of emitCjkSegment(segment)) {
        if (cjkSeen.has(keyword)) continue;
        cjkSeen.add(keyword);
        cjk.push(keyword);
      }
    }
  }

  // 3. 拉丁先、中文后拼接；4. 字符集硬约束末端过滤；上限截断。
  return [...latin, ...cjk]
    .filter(isMemoryKeywordSafe)
    .slice(0, MEMORY_KEYWORDS_MAX);
}
