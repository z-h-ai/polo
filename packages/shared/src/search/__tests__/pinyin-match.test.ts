/** POO-306 D7 — the matcher's full rule table (Plan Proof). The polyphone
 * expectations below are anchored to the pinyin-pro@3.29.5 probe record
 * (per-char `type:'array'` calls only), not to assumed shapes. */
import { beforeAll, describe, expect, it } from 'bun:test'
import { matchSearchQuery, filterBySearchQuery, preloadPinyinMatcher, type PinyinMatchTier } from '../pinyin-match'

const ZHENG = '整理本周周报'

// POO-414 R5: pinyin-pro loads via dynamic import; the pinyin tiers are only
// active after `preloadPinyinMatcher()`. Before it lands the matcher degrades
// to the raw substring tiers (covered in the fallback describe below).
beforeAll(async () => {
  await preloadPinyinMatcher()
})

describe('matchSearchQuery — tier ladder on 整理本周周报', () => {
  it('hits name raw substring at the top tier', () => {
    expect(matchSearchQuery('周报', { name: ZHENG })).toEqual({ matched: true, tier: 'name' })
    expect(matchSearchQuery(ZHENG, { name: ZHENG })).toEqual({ matched: true, tier: 'name' })
  })

  it('zlbz → initials-prefix (contiguous from head)', () => {
    expect(matchSearchQuery('zlbz', { name: ZHENG }).tier).toBe<PinyinMatchTier>('initials-prefix')
    expect(matchSearchQuery('zlbz', { name: ZHENG }).matched).toBe(true)
  })

  it('zb → initials-subsequence (gaps allowed, one tier below prefix)', () => {
    expect(matchSearchQuery('zb', { name: ZHENG }).tier).toBe<PinyinMatchTier>('initials-subsequence')
  })

  it('zhengli → full-pinyin (two tiers below subsequence)', () => {
    expect(matchSearchQuery('zhengli', { name: ZHENG }).tier).toBe<PinyinMatchTier>('full-pinyin')
  })

  it('tier order is strictly decreasing across the ladder', () => {
    const rank: Record<string, number> = {
      name: 0,
      'initials-prefix': 1,
      'initials-subsequence': 2,
      'full-pinyin': 3,
      description: 4,
    }
    const tiers = [
      matchSearchQuery('周报', { name: ZHENG }).tier,
      matchSearchQuery('zlbz', { name: ZHENG }).tier,
      matchSearchQuery('zb', { name: ZHENG }).tier,
      matchSearchQuery('zhengli', { name: ZHENG }).tier,
    ].map(t => rank[t as string] ?? -1)
    expect(tiers).toEqual([...tiers].sort((a, b) => a - b))
    expect(new Set(tiers).size).toBe(tiers.length)
  })

  it('zheng alone is full-pinyin, not initials', () => {
    expect(matchSearchQuery('zheng', { name: ZHENG }).tier).toBe<PinyinMatchTier>('full-pinyin')
  })
})

describe('matchSearchQuery — polyphones (per-char multiple readings)', () => {
  it('重: zhong and chong readings both reachable', () => {
    expect(matchSearchQuery('chongzhuang', { name: '重装系统' }).tier).toBe<PinyinMatchTier>('full-pinyin')
    expect(matchSearchQuery('zhongzhuang', { name: '重装系统' }).tier).toBe<PinyinMatchTier>('full-pinyin')
    expect(matchSearchQuery('cz', { name: '重装系统' }).tier).toBe<PinyinMatchTier>('initials-prefix')
  })

  it('行: xing and hang readings both reachable', () => {
    expect(matchSearchQuery('xingjia', { name: '行家' }).tier).toBe<PinyinMatchTier>('full-pinyin')
    expect(matchSearchQuery('hangjia', { name: '行家' }).tier).toBe<PinyinMatchTier>('full-pinyin')
    expect(matchSearchQuery('hj', { name: '行家' }).tier).toBe<PinyinMatchTier>('initials-prefix')
  })

  it('长: chang and zhang readings both reachable', () => {
    expect(matchSearchQuery('changdu', { name: '长度' }).tier).toBe<PinyinMatchTier>('full-pinyin')
    expect(matchSearchQuery('zhangdu', { name: '长度' }).tier).toBe<PinyinMatchTier>('full-pinyin')
    expect(matchSearchQuery('cd', { name: '长度' }).tier).toBe<PinyinMatchTier>('initials-prefix')
  })

  it('乐: yue reading reachable from 音乐', () => {
    expect(matchSearchQuery('yinyue', { name: '音乐' }).tier).toBe<PinyinMatchTier>('full-pinyin')
    expect(matchSearchQuery('yue', { name: '音乐' }).tier).toBe<PinyinMatchTier>('full-pinyin')
  })
})

describe('matchSearchQuery — letters, digits, separators, case', () => {
  it('alphanumeric name matches raw (case-insensitive) at the top tier', () => {
    expect(matchSearchQuery('api', { name: 'API文档' }).tier).toBe<PinyinMatchTier>('name')
    expect(matchSearchQuery('API', { name: 'api-docs' }).tier).toBe<PinyinMatchTier>('name')
  })

  it('alphanumeric name matches via initials for the tail', () => {
    expect(matchSearchQuery('wd', { name: 'API文档' }).tier).toBe<PinyinMatchTier>('initials-subsequence')
    expect(matchSearchQuery('apiwd', { name: 'API文档' }).tier).toBe<PinyinMatchTier>('initials-prefix')
  })

  it('separators never participate in the pinyin tiers', () => {
    // "code-review": query "codereview" (separator stripped) still matches —
    // the dash never blocks; this is the initials contiguous from head.
    expect(matchSearchQuery('codereview', { name: 'code-review' }).tier).toBe<PinyinMatchTier>('initials-prefix')
    // A separator in the query does not break initials matching — the
    // stripped query falls through to the initials subsequence tier.
    expect(matchSearchQuery('c-r', { name: 'code-review' }).tier).toBe<PinyinMatchTier>('initials-subsequence')
    expect(matchSearchQuery('cr', { name: 'code_review' }).tier).toBe<PinyinMatchTier>('initials-subsequence')
  })

  it('queries are case-insensitive across tiers', () => {
    expect(matchSearchQuery('ZLBZ', { name: ZHENG }).tier).toBe<PinyinMatchTier>('initials-prefix')
    expect(matchSearchQuery('ZhengLi', { name: ZHENG }).tier).toBe<PinyinMatchTier>('full-pinyin')
  })

  it('digits in the name match as themselves', () => {
    expect(matchSearchQuery('v2', { name: '发布v2检查' }).tier).toBe<PinyinMatchTier>('name')
    expect(matchSearchQuery('fbv2', { name: '发布v2检查' }).tier).toBe<PinyinMatchTier>('initials-prefix')
  })
})

describe('matchSearchQuery — description tier', () => {
  it('hits description raw substring only, at the lowest tier', () => {
    expect(matchSearchQuery('检查发布', { name: 'Zebra', description: '检查发布流程' }).tier)
      .toBe<PinyinMatchTier>('description')
  })

  it('description is never pinyin-matched', () => {
    expect(matchSearchQuery('jc', { name: 'Zebra', description: '检查发布流程' }).matched).toBe(false)
  })

  it('a name hit outranks a description-only hit', () => {
    const rank = (t: string | null): number => t === 'name' ? 0 : t === 'description' ? 4 : -1
    const a = matchSearchQuery('检查', { name: '检查清单', description: '检查发布流程' }).tier
    const b = matchSearchQuery('检查', { name: 'Zebra', description: '检查发布流程' }).tier
    expect(rank(a)).toBeLessThan(rank(b))
  })
})

describe('matchSearchQuery — misses and empties', () => {
  it('reports a miss when nothing matches', () => {
    expect(matchSearchQuery('xyz', { name: ZHENG })).toEqual({ matched: false, tier: null })
    expect(matchSearchQuery('发布', { name: '整理本周周报', description: '每周整理' }).matched).toBe(false)
  })

  it('empty / whitespace queries match everything at the top tier', () => {
    expect(matchSearchQuery('', { name: ZHENG })).toEqual({ matched: true, tier: 'name' })
    expect(matchSearchQuery('   ', { name: ZHENG })).toEqual({ matched: true, tier: 'name' })
  })
})

describe('filterBySearchQuery', () => {
  const items = [
    { name: '发布检查清单', description: '上线前的检查' },
    { name: '周报整理', description: '整理每周周报' },
    { name: '版本回滚', description: '把版本回退' },
  ]

  it('keeps everything in original order on an empty query', () => {
    expect(filterBySearchQuery(items, '', i => i)).toEqual(items)
    expect(filterBySearchQuery(items, '  ', i => i)).toEqual(items)
  })

  it('keeps only matched items', () => {
    expect(filterBySearchQuery(items, 'fb', i => i)).toEqual([items[0]!])
    expect(filterBySearchQuery(items, '检查', i => i)).toEqual([items[0]!])
  })

  it('orders hits by tier, stable inside one tier', () => {
    // '整理': item 1 by name (tier 0), item 0 only via description? — no:
    // 发布检查清单's description lacks 整理; construct a deliberate tier mix.
    const mixed = [
      { name: 'Alpha', description: '整理' },
      { name: '整理助手', description: 'helper' },
      { name: 'Beta', description: '帮助整理' },
    ]
    // Alpha + Beta hit description-only; 整理助手 hits name. Tier order wins
    // over original order, ties keep original order (Alpha before Beta).
    expect(filterBySearchQuery(mixed, '整理', i => i)).toEqual([mixed[1]!, mixed[0]!, mixed[2]!])
  })

  it('matches 发布检查清单 by fb and f', () => {
    expect(filterBySearchQuery(items, 'fb', i => i)[0]?.name).toBe('发布检查清单')
    expect(filterBySearchQuery(items, 'f', i => i)[0]?.name).toBe('发布检查清单')
  })
})
