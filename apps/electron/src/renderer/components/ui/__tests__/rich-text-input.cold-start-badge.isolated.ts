/** POO-403 U4 — the guided-create COLD-START edge (edge ②): the prefill text
 * `[skill:polo-skill-creator] …` can land in the composer BEFORE the project's
 * callable-skill directory (useProjectCallableSkills) has loaded. While the
 * directory is empty, findMentionMatches' slug whitelist gate keeps the raw
 * text; once the directory arrives, the SAME value must re-render as a badge
 * — the value never changed, so the sync effect must re-check the mention
 * signature when `skills` changes.
 *
 * Rendered with the REAL RichTextInput (same harness family as
 * rich-text-input-empty.isolated.ts). */
import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { initReactI18next } from 'react-i18next'
import { setupI18n } from '@polo-ai/shared/i18n'

if (typeof document === 'undefined') GlobalRegistrator.register()
setupI18n([initReactI18next])

const { render, cleanup } = await import('@testing-library/react')
const { RichTextInput } = await import('../rich-text-input')

afterEach(cleanup)

const OPENING = '帮我创建一个技能：'
const PREFILL = `[skill:polo-skill-creator] ${OPENING}`

/** The LoadedSkill-shaped directory row (project scope, as the composer's
 * badgeSkills builds it from a ProjectCallableSkill). */
function creatorSkill() {
  return {
    slug: 'polo-skill-creator',
    metadata: { name: '技能创建助手', description: '引导创建技能与常用提示词' },
    content: '',
    path: '',
    source: 'project' as const,
  }
}

describe('POO-403 U4 — cold-start prefill converts to a badge when the directory lands', () => {
  it('empty directory → raw text; directory arrives with the SAME value → badge', () => {
    const changes: string[] = []
    let directorySkills: unknown[] = []

    function Harness() {
      // The controlled value NEVER changes across the whole test — exactly
      // the cold-start shape (the prefill landed, then the directory loads).
      return createElement(RichTextInput, {
        value: PREFILL,
        skills: directorySkills as never,
        onChange: (next: string) => { changes.push(next) },
      })
    }

    const view = render(createElement(Harness))
    const editor = view.getByRole('textbox') as HTMLElement

    // Before the directory loads the mention is NOT in the slug whitelist —
    // the prefill renders as raw text, no badge.
    expect(editor.textContent).toContain(PREFILL)
    expect(editor.querySelector('.mention-badge')).toBeNull()

    // The directory arrives (useProjectCallableSkills resolves). Same value.
    directorySkills = [creatorSkill()]
    view.rerender(createElement(Harness))

    // The raw mention text must have converted into the skill badge with the
    // directory's display name; the opening line stays as text.
    const badge = editor.querySelector('.mention-badge') as HTMLElement | null
    expect(badge).not.toBeNull()
    expect(badge!.textContent).toContain('技能创建助手')
    expect(editor.textContent).toContain(OPENING)
    expect(editor.textContent).not.toContain('[skill:polo-skill-creator]')
    // The controlled value is untouched — the conversion is display-only.
    expect(changes).toEqual([])
  })

  it('a directory change that does NOT touch the mentions keeps the early return (no churn)', () => {
    const changes: string[] = []
    let directorySkills: unknown[] = []

    function Harness() {
      return createElement(RichTextInput, {
        value: '这条草稿没有提及',
        skills: directorySkills as never,
        onChange: (next: string) => { changes.push(next) },
      })
    }

    const view = render(createElement(Harness))
    const editor = view.getByRole('textbox') as HTMLElement
    expect(editor.textContent).toBe('这条草稿没有提及')
    expect(editor.querySelector('.mention-badge')).toBeNull()

    // The directory lands but the text carries no mention — the signature is
    // unchanged, the value unchanged: nothing to re-render (and no badge).
    directorySkills = [creatorSkill()]
    view.rerender(createElement(Harness))
    expect(editor.querySelector('.mention-badge')).toBeNull()
    expect(editor.textContent).toBe('这条草稿没有提及')
    expect(changes).toEqual([])
  })
})
