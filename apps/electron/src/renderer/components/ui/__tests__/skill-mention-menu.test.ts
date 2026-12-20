/** POO-306 D5 — the `$` trigger rule table (Plan Proof) + the D3 insertion
 * contract. The rule table asserts the PURE matcher (not React), so every
 * card-listed case is a direct input→null|match check; the insertion cases
 * drive the shared insertMentionText path. Also: the composition-forwarding
 * isolation test (复查 P2 / CMD-11) — IME-composing letters reach the `$`
 * filter through the editor's onCompositionInput companion. */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { initReactI18next } from 'react-i18next'
import { setupI18n } from '@polo-ai/shared/i18n'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'
import type { SkillMentionInputElement } from '../skill-mention-menu'

// Register the DOM FIRST: the modules under test (and the composition
// harness below) must load against a live window — loading them before the
// happy-dom registration breaks React's composition event wiring.
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}

// The mention-menu module graph reaches Vite-only leaves (the existing
// mention-menu.test.ts stubs the same set) — cut them before the first
// import of the modules under test.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
mock.module('@/components/ui/skill-avatar', () => ({
  SkillAvatar: () => null,
}))

const { matchSkillTrigger } = await import('../skill-mention-menu')
const { insertMentionText } = await import('../mention-menu')
type MentionItem = import('../mention-menu').MentionItem

describe('matchSkillTrigger — the D5 rule table', () => {
  it('triggers at line start', () => {
    expect(matchSkillTrigger('$')).toEqual({ triggerStart: 0, filter: '' })
    expect(matchSkillTrigger('$发布')).toEqual({ triggerStart: 0, filter: '发布' })
  })

  it('triggers after whitespace (space, newline, tab)', () => {
    expect(matchSkillTrigger('请用 $fb')).toEqual({ triggerStart: 3, filter: 'fb' })
    expect(matchSkillTrigger('第一行\n$')).toEqual({ triggerStart: 4, filter: '' })
    expect(matchSkillTrigger('a\t$')).toEqual({ triggerStart: 2, filter: '' })
  })

  it('triggers on the full-width variants ＄ ¥ ￥', () => {
    expect(matchSkillTrigger('＄发布')).toEqual({ triggerStart: 0, filter: '发布' })
    expect(matchSkillTrigger('¥')).toEqual({ triggerStart: 0, filter: '' })
    expect(matchSkillTrigger('￥检查清单')).toEqual({ triggerStart: 0, filter: '检查清单' })
  })

  it('does NOT trigger after a letter or digit (US$10)', () => {
    expect(matchSkillTrigger('US$10')).toBeNull()
    expect(matchSkillTrigger('成本100$')).toBeNull()
    expect(matchSkillTrigger('abc$')).toBeNull()
  })

  it('does NOT trigger mid-word after CJK either', () => {
    expect(matchSkillTrigger('发布$')).toBeNull()
  })

  it('a second $-family char closes/restarts the filter (consecutive $)', () => {
    expect(matchSkillTrigger('$$')).toBeNull()
    expect(matchSkillTrigger('$发布$')).toBeNull()
    expect(matchSkillTrigger('$a＄')).toBeNull()
  })

  it('the filter cannot contain whitespace (trigger only owns one token)', () => {
    expect(matchSkillTrigger('$发布 检查')).toBeNull()
  })

  it('returns no match on ordinary text', () => {
    expect(matchSkillTrigger('')).toBeNull()
    expect(matchSkillTrigger('plain text')).toBeNull()
    expect(matchSkillTrigger('¥100 元')).toBeNull()
  })

  it('the filter carries CJK and pinyin fragments alike', () => {
    expect(matchSkillTrigger('$zhengli')).toEqual({ triggerStart: 0, filter: 'zhengli' })
    expect(matchSkillTrigger('用 $检查')).toEqual({ triggerStart: 2, filter: '检查' })
  })
})

function skillItem(id: string, source: 'workspace' | 'global' | 'project'): MentionItem {
  return {
    id,
    type: 'skill',
    label: id,
    skill: {
      slug: id,
      metadata: { name: id, description: '' },
      content: '',
      path: '',
      source,
    },
  }
}

describe('insertMentionText — the D3 token rule', () => {
  it('project-scope skills insert the BARE slug (no plugin prefix)', () => {
    // '请帮我 $fb': the trigger `$` sits at index 4, caret at the end (7).
    const result = insertMentionText('请帮我 $fb', 7, 4, skillItem('release-checklist', 'project'), 'ws-1')
    expect(result.value).toBe('请帮我 [skill:release-checklist] ')
    expect(result.cursorPosition).toBe('请帮我 [skill:release-checklist] '.length)
  })

  it('workspace skills keep the workspace-qualified form', () => {
    const result = insertMentionText('$fb', 3, 0, skillItem('deploy', 'workspace'), 'my-ws')
    expect(result.value).toBe('[skill:my-ws:deploy] ')
  })

  it('global skills keep the .agents-qualified form', () => {
    const result = insertMentionText('$fb', 3, 0, skillItem('deploy', 'global'), 'my-ws')
    expect(result.value).toBe('[skill:.agents:deploy] ')
  })
})

// ============================================================================
// Composition forwarding (复查 P2 / CMD-11) — the isolation test the risk table
// requires: with the REAL RichTextInput wired to the REAL hook/panel, a
// composing letter lands in the `$` filter while the regular onInput path
// stays suppressed.
// ============================================================================

setupI18n([initReactI18next])

const { useRef, useState, Fragment } = await import('react')
const { render, fireEvent, cleanup, screen, waitFor } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { i18n } = await import('@polo-ai/shared/i18n')
// The FreeFormInput harnesses stub the editor module in the same bun
// process (module mocks are global and keyed by resolved path) — load the
// REAL editor under a distinct module id so this harness is immune to it.
// The runtime-built specifier keeps TS from resolving the suffixed id.
const editorModuleId = '../rich-text-input?composition-harness'
const { RichTextInput } = (await import(editorModuleId)) as typeof import('../rich-text-input')
const skillMenu = await import('../skill-mention-menu')

const CALLABLE: ProjectCallableSkill[] = [
  { slug: 'release-checklist', name: '发布检查清单', description: '上线前的检查项核对', icon: null, source: 'project', skillId: 'id-1', spaceName: null },
]

function renderCompositionHarness() {
  const rect = () => ({ left: 10, top: 620, right: 210, bottom: 636, width: 200, height: 16, x: 10, y: 620, toJSON: () => ({}) }) as unknown as DOMRect

  function Harness() {
    // Real-handle parity (POO-414 review): mid-composition the handle's
    // committed value/selectionStart DON'T move — RichTextInput updates them
    // only on confirmed frames, while the composing frame lives in the DOM
    // and is visible ONLY through getRenderedInput. (The old harness wrote
    // the frame into value, which no real handle does.)
    const composingRef = useRef({ value: '', caret: 0 })
    const inputRef = useRef<SkillMentionInputElement>({
      value: '',
      selectionStart: 0,
      getBoundingClientRect: rect,
      getCaretRect: rect,
      getRenderedInput: () => ({ value: composingRef.current.value, selectionStart: composingRef.current.caret }),
    })
    // The `$` hook drives the panel from its own state; the composition
    // companion mirrors the composer's FreeFormInput wiring exactly.
    const [, setTick] = useState(0)
    const inline = skillMenu.useInlineSkillMention({ inputRef, skills: CALLABLE })
    return createElement(Fragment, null,
      createElement(RichTextInput, {
        value: '',
        onChange: () => {},
        onInput: () => { throw new Error('regular onInput must stay suppressed during composition') },
        onCompositionInput: (value: string, caret: number) => {
          // The editor drew the frame (DOM); the handle's committed refs stay
          // behind — the hook feed is the companion's only job.
          composingRef.current = { value, caret }
          inline.handleInputChange(value, caret)
          setTick(t => t + 1)
        },
      }),
      createElement(skillMenu.InlineSkillMention, {
        open: inline.isOpen,
        onOpenChange: (open: boolean) => { if (!open) inline.close() },
        skills: CALLABLE,
        filter: inline.filter,
        position: inline.position,
        onSelect: () => {},
      }),
    )
  }

  const view = render(
    createElement(I18nextProvider, { i18n }, createElement(Harness)),
  )
  return { view }
}

describe('composition forwarding — IME letters reach the `$` filter (CMD-11)', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('compositionstart + typing fb forwards `$fb` to the filter; the panel opens with the matched row', async () => {
    const { view } = renderCompositionHarness()
    const editor = view.getByRole('textbox')

    fireEvent.compositionStart(editor)
    editor.textContent = '$fb'
    // Park the caret at the end of the composing text, like the IME does.
    const selection = window.getSelection()!
    const range = document.createRange()
    range.selectNodeContents(editor)
    range.collapse(false)
    selection.removeAllRanges()
    selection.addRange(range)
    fireEvent.input(editor, { data: 'fb', inputType: 'insertCompositionText', isComposing: true })

    // The filter RECEIVED the composing letters — the panel floats with the
    // matched row (the regular onInput path would have thrown above if it
    // had fired during composition; POO-402 removed the readonly `$fb`
    // header, so the ROW is the observable).
    const panel = await waitFor(() => {
      const el = screen.getByTestId('inline-skill-mention')
      expect(el.textContent).toContain('发布检查清单')
      return el
    })
    expect(panel.textContent).toContain('发布检查清单')
    cleanup()
  })
})
