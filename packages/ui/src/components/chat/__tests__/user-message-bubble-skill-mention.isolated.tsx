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

// ============================================================================
// Synthesized badges for manually typed markers (POO-293 B2)
// ============================================================================

const MARKER_CONTENT =
  '请按 [skill:release-checklist] 然后 [skill:resolved-extra] 最后 [skill:missing-one] 谢谢'

function markerBubble(options: {
  content?: string
  withExistingBadge?: boolean
  skillMentions?: Array<{ slug: string; state: 'resolved' | 'disabled' | 'not_found'; name?: string }>
}) {
  const content = options.content ?? MARKER_CONTENT
  const start = content.indexOf('[skill:release-checklist]')
  const badges = options.withExistingBadge && start >= 0
    ? [{
        type: 'skill' as const,
        label: '发布检查清单',
        rawText: '[skill:release-checklist]',
        start,
        end: start + '[skill:release-checklist]'.length,
      }]
    : undefined
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(UserMessageBubble, {
      content,
      badges,
      skillMentions: options.skillMentions,
    })
  )
}

describe('UserMessageBubble synthesized skill badges from the snapshot (POO-293 B2)', () => {
  it('renders three badges for one covered, one resolved-raw and one not_found-raw marker', () => {
    i18n.changeLanguage('zh-Hans')
    const { container } = render(markerBubble({
      withExistingBadge: true,
      skillMentions: [
        { slug: 'release-checklist', state: 'resolved', name: '发布检查清单' },
        { slug: 'resolved-extra', state: 'resolved', name: '备份助手' },
        { slug: 'missing-one', state: 'not_found' },
      ],
    }))
    // Existing badge keeps its extracted label; the two raw markers get
    // synthesized badges (resolved → snapshot name, not_found → slug).
    expect(screen.getByText('发布检查清单')).toBeTruthy()
    expect(screen.getByText('备份助手')).toBeTruthy()
    expect(screen.getByText('missing-one')).toBeTruthy()
    // The not_found synthesized badge carries the warning state + hint, the
    // resolved ones stay neutral.
    const invalid = screen.getByTitle('没有这个技能')
    expect(invalid.getAttribute('data-state')).toBe('not_found')
    expect(screen.queryByTitle('该技能已停用')).toBeNull()
    expect(container.querySelectorAll('[data-state]')).toHaveLength(1)
    // No raw marker text survives; the surrounding prose stays in order.
    const text = container.textContent ?? ''
    expect(text).not.toContain('[skill:')
    const order = ['请按', '发布检查清单', '然后', '备份助手', '最后', 'missing-one', '谢谢']
      .map(fragment => text.indexOf(fragment))
    expect(order.every((pos, i) => pos >= 0 && (i === 0 || pos > order[i - 1]!))).toBe(true)
  })

  it('synthesizes nothing when the snapshot is empty (byte-identical raw text)', () => {
    i18n.changeLanguage('zh-Hans')
    const { container } = render(markerBubble({}))
    expect(container.textContent).toContain('[skill:release-checklist]')
    const { container: emptySnapshotContainer } = render(markerBubble({ skillMentions: [] }))
    expect(emptySnapshotContainer.textContent).toContain('[skill:release-checklist]')
  })

  it('leaves markers without a snapshot record as raw text', () => {
    i18n.changeLanguage('zh-Hans')
    const { container } = render(markerBubble({
      skillMentions: [{ slug: 'another-skill', state: 'resolved' }],
    }))
    expect(container.textContent).toContain('[skill:release-checklist]')
  })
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

  it('stays neutral when the snapshot is non-empty but THIS badge\'s slug is resolved (POO-293 B2)', () => {
    i18n.changeLanguage('zh-Hans')
    render(skillBadgeBubble({
      // Snapshot non-empty; an unrelated slug failed but THIS badge's slug
      // resolved — the badge must keep its neutral style.
      skillMentions: [
        { slug: 'release-checklist', state: 'resolved', name: '发布检查清单' },
        { slug: 'another-skill', state: 'not_found' },
      ],
    }))
    expect(screen.queryByTitle('该技能已停用')).toBeNull()
    expect(screen.queryByTitle('没有这个技能')).toBeNull()
    expect(document.querySelector('[data-state]')).toBeNull()
    // No screen-reader failure text either.
    expect(document.querySelector('.sr-only')).toBeNull()
  })

  it('exposes the failure reason to screen readers as sr-only text (POO-293 B2)', () => {
    i18n.changeLanguage('zh-Hans')
    render(skillBadgeBubble({
      skillMentions: [{ slug: 'release-checklist', state: 'disabled', name: '发布检查清单' }],
    }))
    const badge = screen.getByTitle('该技能已停用')
    const srOnly = badge.querySelector('.sr-only')
    expect(srOnly).not.toBeNull()
    // Same localized text as the hover hint.
    expect(srOnly!.textContent).toBe('该技能已停用')
    // The visible label is unchanged.
    expect(badge.textContent).toContain('发布检查清单')
  })
})
