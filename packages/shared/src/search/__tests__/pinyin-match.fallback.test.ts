/** POO-414 R5 — before `preloadPinyinMatcher()` the matcher degrades to the
 * raw substring tiers (name / description); pinyin-only queries miss. After
 * the dynamic import lands, the full tier ladder is active again and the
 * normalization cache built during substring mode is discarded.
 *
 * This file deliberately does NOT preload up front: it pins the pre-load
 * contract. Requires an isolated module registry (the repo's `bun test
 * --isolate` gates, or running this file by itself). */

import { describe, expect, it } from 'bun:test'
import { matchSearchQuery, preloadPinyinMatcher } from '../pinyin-match'

const ZHENG = '整理本周周报'

describe('matchSearchQuery — substring-only before preload (POO-414 R5)', () => {
  it('name substring still matches at the name tier', () => {
    expect(matchSearchQuery('周报', { name: ZHENG })).toEqual({ matched: true, tier: 'name' })
    expect(matchSearchQuery(ZHENG, { name: ZHENG })).toEqual({ matched: true, tier: 'name' })
    expect(matchSearchQuery('api', { name: 'API文档' })).toEqual({ matched: true, tier: 'name' })
  })

  it('description substring still matches at the description tier', () => {
    expect(matchSearchQuery('deploy', { name: ZHENG, description: 'Runs the deploy pipeline' }))
      .toEqual({ matched: true, tier: 'description' })
  })

  it('pinyin-only queries do not match before the module lands', () => {
    expect(matchSearchQuery('zlbz', { name: ZHENG })).toEqual({ matched: false, tier: null })
    expect(matchSearchQuery('zhengli', { name: ZHENG })).toEqual({ matched: false, tier: null })
    // 'li' alone is a substring of no reading-backed tier but IS checked as a
    // raw name substring — it must not match either (no 'li' in the name).
    expect(matchSearchQuery('zb', { name: ZHENG })).toEqual({ matched: false, tier: null })
  })

  it('preload upgrades the matcher to the pinyin tiers', async () => {
    await preloadPinyinMatcher()
    expect(matchSearchQuery('zhengli', { name: ZHENG }).tier).toBe('full-pinyin')
    expect(matchSearchQuery('zlbz', { name: ZHENG }).tier).toBe('initials-prefix')
    // Substring tiers keep their ranks after the upgrade.
    expect(matchSearchQuery('周报', { name: ZHENG })).toEqual({ matched: true, tier: 'name' })
  })
})
