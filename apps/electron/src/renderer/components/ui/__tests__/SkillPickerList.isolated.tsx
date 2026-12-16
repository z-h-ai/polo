/** POO-306 D6 — the shared skill picker list under fixture data: the long
 * name/description contract (UI Q3-A 备注), full-text search (pinyin matcher
 * in), space tag, empty state, load-failure retry, and the fixed
 * 「添加技能到项目…」 tail row. Real i18n (zh-Hans), real matcher. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}
setupI18n()

const { cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { SkillPickerList } = await import('../SkillPickerList')

const LONG_NAME = '跨部门发布检查与合规审计清单（含多区域灰度发布与回滚预案）'
const LONG_DESC = '覆盖发布前的全部检查项：代码评审、测试通过率、安全扫描、性能基线对比、灰度发布分组配置，以及回滚预案的演练记录与责任人确认，适用于多区域并行发布的场景。'

const SKILLS: ProjectCallableSkill[] = [
  { slug: 'release-checklist', name: '发布检查清单', description: '上线前的检查项核对', icon: '🚀', source: 'project', skillId: 'id-1', spaceName: null },
  { slug: 'weekly-report', name: '整理本周周报', description: '把本周会话整理成周报', icon: null, source: 'project', skillId: 'id-2', spaceName: null },
  { slug: 'space-tool', name: '空间翻译工具', description: '调用空间的多语言翻译能力', icon: null, source: 'space', skillId: null, spaceName: null },
  { slug: 'long-skill', name: LONG_NAME, description: LONG_DESC, icon: null, source: 'project', skillId: 'id-3', spaceName: null },
]

function renderList(props: Partial<Parameters<typeof SkillPickerList>[0]> = {}) {
  const view = render(
    createElement(I18nextProvider, { i18n },
      createElement(SkillPickerList, {
        skills: SKILLS,
        ...props,
      }),
    ),
  )
  return view
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  cleanup()
})

describe('SkillPickerList — rows and the long-text contract', () => {
  it('renders one row per callable skill with icon + name + description', () => {
    renderList()
    const rows = screen.getAllByTestId('skill-picker-row')
    expect(rows).toHaveLength(SKILLS.length)
    expect(screen.getByText('发布检查清单')).toBeTruthy()
  })

  it('long name: title carries the FULL name, the span truncates on one line', () => {
    renderList()
    const longRow = (screen.getAllByTestId('skill-picker-row').find(r => r.getAttribute('data-slug') === 'long-skill'))! as HTMLElement
    // Full text available on hover (title), display truncates: the name span
    // carries the FULL one-line-truncation contract classes (min-w-0 so the
    // flex row can actually shrink it down to the ellipsis).
    expect(longRow.getAttribute('title')).toBe(`${LONG_NAME} — ${LONG_DESC}`)
    const nameSpan = longRow.querySelector('.truncate')
    expect(nameSpan).toBeTruthy()
    expect(nameSpan!.className).toBe('min-w-0 truncate font-medium')
    // The row keeps its natural (content-driven) height; no fixed row height.
    expect(longRow.className).not.toMatch(/h-\[\d+px\]/)
  })

  it('long description: clamped to two lines (line-clamp-2 with NO display-utility conflict)', () => {
    renderList()
    const longRow = (screen.getAllByTestId('skill-picker-row').find(r => r.getAttribute('data-slug') === 'long-skill'))! as HTMLElement
    const desc = longRow.querySelector('.line-clamp-2')
    expect(desc).toBeTruthy()
    expect(desc!.textContent).toBe(LONG_DESC)
    // POO-397 规则 08 (PICK-07) — behavior assertion, not a vacuous class
    // fragment check. happy-dom cannot resolve computed `-webkit-line-clamp`
    // (no build-CSS cascade), so the behavioral equivalent is: (a) the
    // clamp utility is present, and (b) NO display utility class rides the
    // same className. The build CSS orders `.block { display:block }` AFTER
    // `.line-clamp-2 { display:-webkit-box }`, so any display utility in the
    // same string overrides the clamp's display and the two-line ellipsis
    // never renders — the exact production defect this card fixes
    // (`line-clamp-2 block` clamped nothing for a year of green tests).
    expect(desc!.className).toBe('mt-0.5 line-clamp-2 text-[13px] leading-[1.4] text-foreground/50')
    expect(desc!.className).toMatch(/(^|\s)line-clamp-2(\s|$)/)
    expect(desc!.className).not.toMatch(/(^|\s)(block|flex|grid|inline|inline-block|inline-flex|inline-grid)(\s|$)/)
  })

  it('space skills carry the 「空间」 tag; project skills do not', () => {
    renderList()
    const spaceRow = (screen.getAllByTestId('skill-picker-row').find(r => r.getAttribute('data-slug') === 'space-tool'))! as HTMLElement
    expect(spaceRow.querySelector('[data-testid="skill-picker-space-tag"]')?.textContent).toBe(i18n.t('chat.skillPicker.spaceTag'))
    const projectRow = (screen.getAllByTestId('skill-picker-row').find(r => r.getAttribute('data-slug') === 'release-checklist'))! as HTMLElement
    expect(projectRow.querySelector('[data-testid="skill-picker-space-tag"]')).toBeNull()
  })

  it('emoji icon renders as text, missing icon falls back to the Zap glyph', () => {
    renderList()
    const row = (screen.getAllByTestId('skill-picker-row').find(r => r.getAttribute('data-slug') === 'release-checklist'))! as HTMLElement
    expect(row.textContent).toContain('🚀')
    const zapRows = screen.getAllByTestId('skill-picker-row').filter(r => r.querySelector('svg'))
    expect(zapRows.length).toBeGreaterThan(0)
  })
})

describe('SkillPickerList — search through the shared matcher', () => {
  it('filters by pinyin initials — fb ranks 发布检查清单 first (prefix tier)', () => {
    renderList({ searchQuery: 'fb' })
    const rows = screen.getAllByTestId('skill-picker-row')
    // The long fixture's name also contains an f…b subsequence (跨部门…发布),
    // so tier ORDER is the assertion: prefix tier (release-checklist) leads.
    expect(rows[0]!.getAttribute('data-slug')).toBe('release-checklist')
    expect(rows.map(r => r.getAttribute('data-slug'))).toContain('long-skill')
  })

  it('matches the FULL text, not the truncated render (long description)', () => {
    // A fragment that only exists deep inside the long description, beyond
    // any two-line clamp.
    renderList({ searchQuery: '回滚预案的演练记录' })
    const rows = screen.getAllByTestId('skill-picker-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.getAttribute('data-slug')).toBe('long-skill')
  })

  it('name hits rank above description-only hits (exact tier order)', () => {
    // '整理' reaches weekly-report through its NAME (tier: name) and a
    // description-only fixture through its DESCRIPTION (tier: description).
    // The order must be the full tier order, not just containment.
    const descOnly: ProjectCallableSkill = {
      slug: 'desc-only',
      name: '周报帮手',
      description: '把本周会话整理成周报的帮手',
      icon: null,
      source: 'project',
      skillId: 'id-9',
      spaceName: null,
    }
    renderList({ skills: [...SKILLS, descOnly], searchQuery: '整理' })
    const slugs = screen.getAllByTestId('skill-picker-row').map(r => r.getAttribute('data-slug'))
    expect(slugs).toEqual(['weekly-report', 'desc-only'])
  })

  it('an unmatched query leaves no rows (the panel host decides what to show)', () => {
    renderList({ searchQuery: 'zzzz' })
    expect(screen.queryByTestId('skill-picker-row')).toBeNull()
    expect(screen.getByText(i18n.t('chat.noResults') as string)).toBeTruthy()
  })
})

describe('SkillPickerList — empty, failure and the tail row', () => {
  it('a project with no skills shows the empty state plus the add row', () => {
    const picks: string[] = []
    renderList({
      skills: [],
      onOpenProjectSkills: () => { picks.push('open') },
    })
    expect(screen.getByTestId('skill-picker-empty').textContent).toBe(i18n.t('chat.skillPicker.empty'))
    fireEvent.click(screen.getByTestId('skill-picker-add'))
    expect(picks).toEqual(['open'])
  })

  it('the tail row 「添加技能到项目…」 calls onOpenProjectSkills', () => {
    const picks: string[] = []
    renderList({ onOpenProjectSkills: () => { picks.push('open') } })
    expect(screen.getByTestId('skill-picker-add').textContent).toContain(i18n.t('chat.skillPicker.addSkill'))
    // The row is not just rendered — the click reaches the callback.
    fireEvent.click(screen.getByTestId('skill-picker-add'))
    expect(picks).toEqual(['open'])
  })

  it('load failure keeps the list area and offers retry', () => {
    let retries = 0
    renderList({ loadFailed: true, onRetry: () => { retries++ } })
    expect(screen.getByTestId('skill-picker-load-failed').textContent).toContain(i18n.t('chat.skillPicker.loadFailed'))
    expect(screen.queryByTestId('skill-picker-empty')).toBeNull()
    fireEvent.click(screen.getByTestId('skill-picker-retry'))
    expect(retries).toBe(1)
  })

  it('row pick reports the full ProjectCallableSkill', () => {
    const picked: string[] = []
    renderList({ onPick: (skill) => { picked.push(skill.slug) } })
    fireEvent.click((screen.getAllByTestId('skill-picker-row').find(r => r.getAttribute('data-slug') === 'weekly-report'))!)
    expect(picked).toEqual(['weekly-report'])
  })

  it('keyboard selection highlight follows selectedIndex', () => {
    renderList({ selectedIndex: 1 })
    const rows = screen.getAllByTestId('skill-picker-row')
    expect(rows[0]!.getAttribute('data-selected')).toBe('false')
    expect(rows[1]!.getAttribute('data-selected')).toBe('true')
  })
})
