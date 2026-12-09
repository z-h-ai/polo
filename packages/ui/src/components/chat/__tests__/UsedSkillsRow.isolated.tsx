// POO-293: the「已使用技能」row (UsedSkillsRow) — Q6-A「回复上方一行」.
// Cover the文字定案 pieces that don't need a full TurnCard render:
// hidden when no skills, one tappable name per skill in order, click passes
// the right skill, and names are inert text without a host jump.
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

// Same shared-process pattern as apps/electron TopBar.*.isolated.ts: register
// only when no window exists yet so sibling files in the same bun process are
// not hit by a second global registration.
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

// The row itself renders no markdown, but keep the module graph identical in
// spirit to the other isolated suites: stub anything heavy out if it ever
// starts pulling the Tiptap chain.
mock.module('../../markdown', () => ({
  Markdown: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))

const { render, screen, cleanup } = await import('@testing-library/react')
const { UsedSkillsRow } = await import('../UsedSkillsRow')

const SKILL_A = { slug: 'release-checklist', name: '发布检查清单', source: 'project' as const, skillId: 'ps-1' }
const SKILL_B = { slug: 'meeting-notes', name: '会议纪要整理', source: 'space' as const }

function renderRow(props: {
  skills?: Array<typeof SKILL_A | typeof SKILL_B>
  onOpenSkill?: (skill: unknown) => void
}) {
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(UsedSkillsRow, props)
  )
}

afterEach(() => {
  cleanup()
  i18n.changeLanguage('en')
})

describe('UsedSkillsRow (POO-293)', () => {
  it('renders nothing when skills are missing or empty', () => {
    const { container } = render(renderRow({}))
    expect(container.querySelector('[data-testid="turn-used-skills"]')).toBeNull()
    const { container: emptyContainer } = render(renderRow({ skills: [] }))
    expect(emptyContainer.querySelector('[data-testid="turn-used-skills"]')).toBeNull()
  })

  it('renders the label and one tappable name per skill, in order', () => {
    i18n.changeLanguage('zh-Hans')
    render(renderRow({ skills: [SKILL_A, SKILL_B], onOpenSkill: () => {} }))
    expect(screen.getByText('已使用技能')).toBeTruthy()
    const names = screen.getAllByTestId('turn-used-skill')
    expect(names).toHaveLength(2)
    expect(names[0]!.textContent).toBe('发布检查清单')
    expect(names[1]!.textContent).toBe('会议纪要整理')
    expect((names[0] as HTMLElement).tagName).toBe('BUTTON')
    expect((names[1] as HTMLElement).tagName).toBe('BUTTON')
  })

  it('passes the clicked skill to onOpenSkill', () => {
    let received: unknown = null
    render(renderRow({
      skills: [SKILL_A, SKILL_B],
      onOpenSkill: (skill) => { received = skill },
    }))
    const names = screen.getAllByTestId('turn-used-skill')
    ;(names[1] as HTMLButtonElement).click()
    expect(received).toEqual(SKILL_B)
  })

  it('renders plain-text names without onOpenSkill', () => {
    render(renderRow({ skills: [SKILL_A] }))
    const names = screen.getAllByTestId('turn-used-skill')
    expect(names).toHaveLength(1)
    expect((names[0] as HTMLElement).tagName).not.toBe('BUTTON')
  })
})
