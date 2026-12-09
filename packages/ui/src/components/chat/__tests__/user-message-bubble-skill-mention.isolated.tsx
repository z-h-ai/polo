// POO-293: a skill badge whose server snapshot says the mention did NOT
// resolve must say so — warning style (`data-state` + destructive tint) and a
// localized hover hint. `resolved` mentions and messages without a snapshot
// keep the neutral badge.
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

// The markdown barrel pulls the whole Tiptap editor chain; the badge under
// test never renders markdown, so stub it with a pass-through element.
mock.module('../../markdown', () => ({
  Markdown: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))

const { render, screen, cleanup } = await import('@testing-library/react')
const { UserMessageBubble } = await import('../UserMessageBubble')

function skillBadgeBubble(options: {
  rawText?: string
  skillMentions?: Array<{ slug: string; state: 'resolved' | 'disabled' | 'not_found'; name?: string }>
}) {
  const rawText = options.rawText ?? '[skill:release-checklist]'
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(UserMessageBubble, {
      content: `请按 ${rawText} 执行`,
      badges: [{ type: 'skill', label: '发布检查清单', rawText, start: 3, end: 3 + rawText.length }],
      skillMentions: options.skillMentions,
    })
  )
}

afterEach(() => {
  cleanup()
  i18n.changeLanguage('en')
})

describe('UserMessageBubble invalid skill mention marking (POO-293)', () => {
  it('marks a disabled mention with data-state and the localized hint', () => {
    i18n.changeLanguage('zh-Hans')
    render(skillBadgeBubble({
      skillMentions: [{ slug: 'release-checklist', state: 'disabled', name: '发布检查清单' }],
    }))
    const badge = screen.getByTitle('该技能已停用')
    expect(badge.getAttribute('data-state')).toBe('disabled')
  })

  it('marks a not_found mention with data-state and the localized hint', () => {
    i18n.changeLanguage('zh-Hans')
    render(skillBadgeBubble({
      skillMentions: [{ slug: 'release-checklist', state: 'not_found' }],
    }))
    const badge = screen.getByTitle('没有这个技能')
    expect(badge.getAttribute('data-state')).toBe('not_found')
  })

  it('resolves the slug through the plugin-prefixed raw text', () => {
    i18n.changeLanguage('zh-Hans')
    render(skillBadgeBubble({
      rawText: '[skill:My Workspace:release-checklist]',
      skillMentions: [{ slug: 'release-checklist', state: 'disabled' }],
    }))
    expect(screen.getByTitle('该技能已停用').getAttribute('data-state')).toBe('disabled')
  })

  it('leaves a resolved mention unmarked', () => {
    i18n.changeLanguage('zh-Hans')
    render(skillBadgeBubble({
      skillMentions: [{ slug: 'release-checklist', state: 'resolved', name: '发布检查清单' }],
    }))
    expect(screen.queryByTitle('该技能已停用')).toBeNull()
    expect(screen.queryByTitle('没有这个技能')).toBeNull()
    expect(document.querySelector('[data-state]')).toBeNull()
  })

  it('keeps the neutral badge when no snapshot was passed', () => {
    i18n.changeLanguage('zh-Hans')
    render(skillBadgeBubble({}))
    expect(screen.queryByTitle('该技能已停用')).toBeNull()
    expect(screen.queryByTitle('没有这个技能')).toBeNull()
    expect(document.querySelector('[data-state]')).toBeNull()
  })
})
