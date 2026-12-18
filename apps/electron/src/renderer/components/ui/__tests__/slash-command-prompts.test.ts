// POO-305 D3 — the `/` panel's prompt group: trigger recognition (Chinese!),
// section building, and CMD-11 pinyin screening. Pure functions only; the
// composer-level insertion is covered by the FreeFormInput isolated suites.
import { beforeAll, describe, expect, it } from 'bun:test'
import {
  buildPromptTemplatesSection,
  matchPromptRow,
  matchSlashTrigger,
  type SlashPromptItem,
} from '../slash-command-menu-utils'
import { matchSearchQuery, preloadPinyinMatcher } from '@polo-ai/shared/search'

// POO-414 R5: pinyin-pro loads via dynamic import; the pinyin tiers are only
// active after the idle preload resolves.
beforeAll(async () => {
  await preloadPinyinMatcher()
})

const PROMPTS = [
  { name: '整理本周周报', description: '把本周会话与文件整理成周报' },
  { name: '发布检查清单', description: 'Run the release checklist before shipping' },
]

describe('matchSlashTrigger — POO-305 D3 触发规则', () => {
  it('opens on a Chinese filter word (`/整`)', () => {
    expect(matchSlashTrigger('/整')).toBe('整')
    expect(matchSlashTrigger('/整理本周周报')).toBe('整理本周周报')
  })

  it('opens on Latin/digit/`-` filters exactly like the old `\\w*` rule', () => {
    expect(matchSlashTrigger('/comp')).toBe('comp')
    expect(matchSlashTrigger('see /goal-')).toBe('goal-')
    expect(matchSlashTrigger('/run_2')).toBe('run_2')
  })

  it('is caret-based: a blank before `/` triggers anywhere before the caret (built-in precedent)', () => {
    // The panel trigger is the OLD rule widened to Han — "看看 /整" opens
    // exactly like "看看 /comp" always did. ("消息中间的 /xxx 不展开" is the
    // SEND-time expansion rule, pinned by expandPromptInvocation's table.)
    expect(matchSlashTrigger('看看 /整理')).toBe('整理')
    expect(matchSlashTrigger('稍后用 /')).toBe('')
    expect(matchSlashTrigger('没有斜杠')).toBeNull()
    expect(matchSlashTrigger('')).toBeNull()
  })

  it('stops at the first whitespace (the argument separator)', () => {
    expect(matchSlashTrigger('/整理 重点')).toBeNull()
  })
})

describe('buildPromptTemplatesSection — 组装与排序', () => {
  it('builds a titled prompt section after the built-ins', () => {
    const section = buildPromptTemplatesSection(PROMPTS)
    expect(section.id).toBe('prompts')
    expect(section.labelKey).toBe('commands.sectionPrompts')
    expect(section.items).toHaveLength(2)
    expect(section.items[0]).toMatchObject({ type: 'prompt', name: '整理本周周报' })
  })

  it('carries the name and description of every prompt', () => {
    const section = buildPromptTemplatesSection(PROMPTS)
    expect(section.items.map(item => (item as { name: string }).name))
      .toEqual(['整理本周周报', '发布检查清单'])
    expect(section.items.map(item => (item as { description: string }).description))
      .toEqual(['把本周会话与文件整理成周报', 'Run the release checklist before shipping'])
  })
})

describe('CMD-11 拼音筛选 — prompt rows ride matchSearchQuery', () => {
  const target = PROMPTS[0]

  it('`zlbz` (initials, contiguous) matches 整理本周周报', () => {
    expect(matchSearchQuery('zlbz', target).matched).toBe(true)
  })

  it('`zb` (initials, gapped) matches too', () => {
    expect(matchSearchQuery('zb', target).matched).toBe(true)
  })

  it('`zhengli` (full pinyin) matches', () => {
    expect(matchSearchQuery('zhengli', target).matched).toBe(true)
  })

  it('the verbatim Chinese name still matches, of course', () => {
    expect(matchSearchQuery('整理', target).matched).toBe(true)
  })

  it('letters typed during IME composition screen through the same raw query', () => {
    // The composer feeds the panel the live (uncomposed) buffer — the same
    // string a user would type, so no special casing here (CMD-11).
    expect(matchSearchQuery('zlbz zd', target).matched).toBe(false)
  })

  it('the name screens by initials too (`fb` → 发布检查清单, the Proof line)', () => {
    expect(matchSearchQuery('fb', PROMPTS[1]).matched).toBe(true)
    expect(matchSearchQuery('fb', PROMPTS[1]).tier).toBe('initials-prefix')
  })

  it('the description screens verbatim, never by pinyin', () => {
    expect(matchSearchQuery('release', PROMPTS[1]).matched).toBe(true)
    expect(matchSearchQuery('release', PROMPTS[1]).tier).toBe('description')
    // Description initials would be "rlc…" — never screened by pinyin, and
    // the name's initials (f,b,j,c,q,d) don't contain them either.
    expect(matchSearchQuery('rlc', PROMPTS[1]).matched).toBe(false)
  })

  it('a miss does not match', () => {
    expect(matchSearchQuery('周报整理完全无关词', target).matched).toBe(false)
  })

  it('the panel rows screen through the SAME predicate (matchPromptRow)', () => {
    const section = buildPromptTemplatesSection(PROMPTS)
    const rows = section.items.filter((item): item is SlashPromptItem => 'type' in item && item.type === 'prompt')
    expect(rows).toHaveLength(2)
    for (const query of ['zlbz', 'zb', 'zhengli', '整理']) {
      expect(rows.filter(row => matchPromptRow(query, row)).map(row => row.name))
        .toEqual(['整理本周周报'])
    }
    // No filter keeps everything (the empty-query behavior of the panel).
    expect(rows.every(row => matchPromptRow('', row))).toBe(true)
  })
})
