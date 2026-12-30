import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import * as React from 'react'

/**
 * POO-618 定案 — the generic `@` trigger unification and the zero-row faces
 * (SHF-04 / SHF-06 / SHF-07).
 *
 * Trigger: ONE rule with the project-asset popover — `/@([^\s@]{0,100})$/`.
 * CJK queries match (the old `[\w\-\/.\s]` class dropped the whole menu the
 * moment a CJK char landed), and a space ENDS the query (the menu closes —
 * the old Slack-style auto-close branch became dead code and was removed).
 *
 * filteredCount: the SAME filterSections pass the menu renders with, exposed
 * for the composer's key router — a zero-result query must not turn
 * Enter/Tab/arrows into dead keys.
 *
 * Zero-row faces: with no base path the panel offers the clickable
 * 「设置工作目录后可搜文件」 start (controlled working-directory badge
 * signal); with a base path a non-clickable 「输入名称搜索文件」 hint.
 *
 * Run per-file: `bun test --isolate ./apps/electron/src/renderer/components/ui/__tests__/mention-menu.trigger.isolated.ts`
 * (the dispatch discipline: a bare `bun test <file>` treats the name as a
 * FILTER and silently runs nothing for `.isolated.ts` files).
 */

GlobalRegistrator.register()
setupI18n()

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
mock.module('@/components/ui/skill-avatar', () => ({
  SkillAvatar: () => React.createElement('span'),
}))

const { cleanup, fireEvent, render, screen, act } = await import('@testing-library/react')
const { createElement, useCallback, useRef, useState } = React

const { useInlineMention, InlineMentionMenu } = await import('../mention-menu')

type LoadedSkill = Parameters<typeof useInlineMention>[0]['skills'][number]

function fakeSkill(slug: string, name: string): LoadedSkill {
  return {
    slug,
    metadata: { name, description: `${name} 描述` },
    content: '',
    path: `/workspace/skills/${slug}`,
    source: 'global',
  } as never
}

/** Feeds the REAL useInlineMention hook and renders the REAL menu. */
function Harness(props: {
  skills: LoadedSkill[]
  basePath?: string
  onOpenWorkingDirectory?: () => void
  /** P2-5: mirrors the composer's `!!onWorkingDirectoryChange` wiring. */
  canOpenWorkingDirectory?: boolean
  handles: { current: ReturnType<typeof useInlineMention> | null }
}) {
  // Same shape as MentionInputElement (the real RichTextInputHandle's structural
  // subset the hook anchors through).
  const inputRef = useRef<{
    getBoundingClientRect: () => DOMRect
    getCaretRect: () => DOMRect | null
    value: string
    selectionStart: number
  } | null>(null)
  const [value, setValue] = useState('')
  const hook = useInlineMention({
    inputRef: inputRef as never,
    skills: props.skills,
    sources: [],
    basePath: props.basePath,
    onSelect: useCallback(() => {}, []),
    canOpenWorkingDirectory: props.canOpenWorkingDirectory,
  })
  props.handles.current = hook
  return createElement(
    'div',
    null,
    createElement('input', {
      'data-testid': 'feed',
      value,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
        const next = event.currentTarget.value
        const caret = event.currentTarget.selectionStart ?? next.length
        inputRef.current = {
          getBoundingClientRect: () => event.currentTarget.getBoundingClientRect(),
          getCaretRect: () => null,
          value: next,
          selectionStart: caret,
        }
        setValue(next)
        hook.handleInputChange(next, caret)
      },
    }),
    createElement(InlineMentionMenu, {
      open: hook.isOpen,
      onOpenChange: (open: boolean) => { if (!open) hook.close() },
      sections: hook.sections,
      onSelect: useCallback(() => {}, []),
      filter: hook.filter,
      position: hook.position,
      basePath: props.basePath,
      onOpenWorkingDirectory: props.onOpenWorkingDirectory,
    }),
  )
}

function type(text: string) {
  const feed = screen.getByTestId('feed') as HTMLInputElement
  fireEvent.change(feed, { target: { value: text, selectionStart: text.length } })
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      debugLog: () => {},
      searchFiles: async () => [],
    },
  })
})

afterEach(cleanup)

describe('POO-618 — the unified generic @ trigger (SHF-07)', () => {
  it('a CJK query keeps the menu open and filters the skill rows', () => {
    const handles = { current: null as ReturnType<typeof useInlineMention> | null }
    render(createElement(I18nextProvider, { i18n }, createElement(Harness, {
      skills: [fakeSkill('weekly-report', '整理本周周报'), fakeSkill('reviewer', 'Reviewer')],
      handles,
    })))

    type('请 @整理')
    expect(handles.current!.isOpen).toBe(true)
    // The menu shows the CJK-matched row (FlatRow item), not a closed panel.
    expect(screen.getByTestId('inline-mention-menu')).toBeTruthy()
    expect(screen.getByText('整理本周周报')).toBeTruthy()
    expect(handles.current!.filteredCount).toBe(1)
  })

  it('a space ENDS the query — the menu closes (Slack-style, 定案行为变化)', () => {
    const handles = { current: null as ReturnType<typeof useInlineMention> | null }
    render(createElement(I18nextProvider, { i18n }, createElement(Harness, {
      skills: [fakeSkill('weekly-report', '整理本周周报')],
      handles,
    })))

    type('@整理')
    expect(handles.current!.isOpen).toBe(true)
    // The old `[\w\-\/.\s]` class kept multi-word queries alive; the unified
    // rule treats the space as the query terminator (POO-618 定案).
    type('@整理 ')
    expect(handles.current!.isOpen).toBe(false)
    expect(screen.queryByTestId('inline-mention-menu')).toBeNull()
  })

  it('a zero-result query stays open but reports filteredCount 0 (no dead keys, SHF-06)', () => {
    const handles = { current: null as ReturnType<typeof useInlineMention> | null }
    render(createElement(I18nextProvider, { i18n }, createElement(Harness, {
      skills: [fakeSkill('reviewer', 'Reviewer')],
      handles,
    })))

    type('@zzz')
    // The hook keeps the panel open (the no-results face renders); the
    // composer's key router reads filteredCount === 0 and lets Enter send.
    expect(handles.current!.isOpen).toBe(true)
    expect(handles.current!.filteredCount).toBe(0)
    expect(screen.getByText(i18n.t('chat.noResults') as string)).toBeTruthy()
  })
})

describe('POO-618 — the zero-row starting faces (SHF-04)', () => {
  it('no base path → the clickable 「Set a working directory…」 start', () => {
    const opens: number[] = []
    const closes: boolean[] = []
    render(createElement(I18nextProvider, { i18n }, createElement(InlineMentionMenu, {
      open: true,
      onOpenChange: (open: boolean) => closes.push(open),
      sections: [],
      onSelect: () => {},
      position: { x: 100, y: 100 },
      basePath: undefined,
      onOpenWorkingDirectory: () => opens.push(1),
    })))

    const row = screen.getByTestId('inline-mention-set-working-dir')
    expect(row.textContent).toContain(i18n.t('chat.mention.setWorkingDirectory') as string)
    fireEvent.click(row)
    // Click = close the menu, then raise the badge signal (host contract).
    expect(closes).toEqual([false])
    expect(opens).toHaveLength(1)
  })

  it('a base path with zero rows → the non-clickable 「Type a name…」 hint', () => {
    render(createElement(I18nextProvider, { i18n }, createElement(InlineMentionMenu, {
      open: true,
      onOpenChange: () => {},
      sections: [],
      onSelect: () => {},
      position: { x: 100, y: 100 },
      basePath: '/tmp/project',
      onOpenWorkingDirectory: () => {},
    })))

    expect(screen.getByText(i18n.t('chat.mention.typeToSearchFiles') as string)).toBeTruthy()
    expect(screen.queryByTestId('inline-mention-set-working-dir')).toBeNull()
  })

  it('no base path and no badge host → nothing renders (no empty shell)', () => {
    const { container } = render(createElement(I18nextProvider, { i18n }, createElement(InlineMentionMenu, {
      open: true,
      onOpenChange: () => {},
      sections: [],
      onSelect: () => {},
      position: { x: 100, y: 100 },
    })))
    expect(container.querySelector('[data-testid="inline-mention-menu"]')).toBeNull()
  })

  it('⌘Enter over a filled menu never picks a row (Q5, panel-side guard)', () => {
    const selected: string[] = []
    render(createElement(I18nextProvider, { i18n }, createElement(InlineMentionMenu, {
      open: true,
      onOpenChange: () => {},
      sections: [{
        id: 'skills',
        label: 'Skills',
        items: [{
          id: 'reviewer',
          type: 'skill',
          label: 'Reviewer',
          skill: fakeSkill('reviewer', 'Reviewer'),
        }],
      }],
      onSelect: (item) => selected.push(item.id),
      position: { x: 100, y: 100 },
    })))

    act(() => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })
      document.dispatchEvent(event)
    })
    // The panel's own listener yields modifier combos to the composer send.
    expect(selected).toEqual([])
    // Plain Enter still picks.
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(selected).toEqual(['reviewer'])
  })

  // POO-619 COR-03 — Shift+Enter must break a line in the draft, not pick
  // the highlighted row: the listener skips shiftKey (no preventDefault, no
  // selection, menu stays open).
  it('Shift+Enter over a filled menu neither picks nor preventDefaults (COR-03)', () => {
    const selected: string[] = []
    const openChanges: boolean[] = []
    render(createElement(I18nextProvider, { i18n }, createElement(InlineMentionMenu, {
      open: true,
      onOpenChange: (open) => openChanges.push(open),
      sections: [{
        id: 'skills',
        label: 'Skills',
        items: [{
          id: 'reviewer',
          type: 'skill',
          label: 'Reviewer',
          skill: fakeSkill('reviewer', 'Reviewer'),
        }],
      }],
      onSelect: (item) => selected.push(item.id),
      position: { x: 100, y: 100 },
    })))

    const event = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
    act(() => {
      document.dispatchEvent(event)
    })
    expect(selected).toEqual([])
    expect(openChanges).toEqual([])
    expect(event.defaultPrevented).toBe(false)
    // Plain Enter still picks.
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(selected).toEqual(['reviewer'])
  })
})

// ============================================================================
// POO-618 P2-5 — the start face is keyboard-reachable: the 「设置工作目录」
// tail row is the zero-item faces' ONE selectable row (the # menu's
// 新建标签行 precedent) — Enter/Tab activate it; the non-clickable
// 「输入名称搜索文件」 status hint carries NO selectable semantics.
// ============================================================================
describe('POO-618 P2-5 — the start face tail row is keyboard-activatable', () => {
  it('Enter activates the tail row: closes the menu and raises the badge signal', () => {
    const opens: number[] = []
    const closes: boolean[] = []
    render(createElement(I18nextProvider, { i18n }, createElement(InlineMentionMenu, {
      open: true,
      onOpenChange: (open: boolean) => closes.push(open),
      sections: [],
      onSelect: () => {},
      position: { x: 100, y: 100 },
      basePath: undefined,
      onOpenWorkingDirectory: () => opens.push(1),
    })))

    expect(screen.getByTestId('inline-mention-set-working-dir')).toBeTruthy()
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(closes).toEqual([false])
    expect(opens).toHaveLength(1)
  })

  it('Tab activates the tail row too; ⌘Enter still yields to the composer send', () => {
    const opens: number[] = []
    const closes: boolean[] = []
    render(createElement(I18nextProvider, { i18n }, createElement(InlineMentionMenu, {
      open: true,
      onOpenChange: (open: boolean) => closes.push(open),
      sections: [],
      onSelect: () => {},
      position: { x: 100, y: 100 },
      onOpenWorkingDirectory: () => opens.push(1),
    })))

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    })
    expect(opens).toHaveLength(1)

    // The Q5 guard: a modifier combo over the tail is the send shortcut.
    const opensBefore = opens.length
    const closesBefore = closes.length
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }))
    })
    expect(opens).toHaveLength(opensBefore)
    expect(closes).toHaveLength(closesBefore)
  })

  // Review r2 (POO-619 COR-03) — the r2 review measured Shift+Enter over the
  // START FACE's tail row activating the row instead of breaking the line:
  // the tail branch sits behind the same Enter/Tab case, so the shiftKey skip
  // must cover it too.
  it('Shift+Enter over the tail row breaks a line instead of activating it (COR-03)', () => {
    const opens: number[] = []
    const closes: boolean[] = []
    render(createElement(I18nextProvider, { i18n }, createElement(InlineMentionMenu, {
      open: true,
      onOpenChange: (open: boolean) => closes.push(open),
      sections: [],
      onSelect: () => {},
      position: { x: 100, y: 100 },
      onOpenWorkingDirectory: () => opens.push(1),
    })))

    const event = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
    act(() => {
      document.dispatchEvent(event)
    })
    expect(opens).toHaveLength(0)
    expect(closes).toEqual([])
    expect(event.defaultPrevented).toBe(false)
    // The tail stays activatable by a plain Enter.
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(opens).toHaveLength(1)
  })

  // Review r2 — with the tail as the ONLY selectable row, ↑/↓ have nothing
  // to walk: the old wrap-around computed `flatItems.length - 1 = -1` and
  // silently killed the tail's highlight.
  it('↑/↓ over the tail-only face keep the tail highlighted (no -1 wrap)', () => {
    const opens: number[] = []
    render(createElement(I18nextProvider, { i18n }, createElement(InlineMentionMenu, {
      open: true,
      onOpenChange: () => {},
      sections: [],
      onSelect: () => {},
      position: { x: 100, y: 100 },
      onOpenWorkingDirectory: () => opens.push(1),
    })))

    const tail = screen.getByTestId('inline-mention-set-working-dir')
    expect(tail.getAttribute('data-selected')).toBe('true')

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    })
    expect(tail.getAttribute('data-selected')).toBe('true')

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    expect(tail.getAttribute('data-selected')).toBe('true')
    // And the tail still activates after the arrows.
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(opens).toHaveLength(1)
  })

  it('the 「输入名称搜索文件」 status hint carries NO selectable semantics (no fake highlight)', () => {
    render(createElement(I18nextProvider, { i18n }, createElement(InlineMentionMenu, {
      open: true,
      onOpenChange: () => {},
      sections: [],
      onSelect: () => {},
      position: { x: 100, y: 100 },
      basePath: '/tmp/project',
      onOpenWorkingDirectory: () => {},
    })))

    const menu = screen.getByTestId('inline-mention-menu')
    expect(menu.textContent).toContain(i18n.t('chat.mention.typeToSearchFiles') as string)
    // The hint is a status line, not an option: no option role, no
    // data-selected highlight, and NO keyboard listener attached (plain Enter
    // falls through to the composer's send — POO-618 定案 Q6).
    expect(menu.querySelector('[role="option"]')).toBeNull()
    expect(menu.querySelector('[data-selected]')).toBeNull()
    const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    act(() => {
      document.dispatchEvent(enterEvent)
    })
    expect(enterEvent.defaultPrevented).toBe(false)
  })
})

// ============================================================================
// POO-618 P2-5 — the hook mirrors the menu's start face: selectableTail is
// the composer key router's "the tail row exists" input.
// ============================================================================
describe('POO-618 P2-5 — useInlineMention.selectableTail', () => {
  it('true on a bare start with a badge host, false with a base path or a filter', () => {
    const handles = { current: null as ReturnType<typeof useInlineMention> | null }
    render(createElement(I18nextProvider, { i18n }, createElement(Harness, {
      skills: [],
      canOpenWorkingDirectory: true,
      handles,
    })))

    type('@')
    expect(handles.current!.isOpen).toBe(true)
    expect(handles.current!.filteredCount).toBe(0)
    expect(handles.current!.selectableTail).toBe(true)

    // A filter query: no longer the bare start — the no-results face has no
    // selectable row.
    type('@zzz')
    expect(handles.current!.selectableTail).toBe(false)
  })

  it('false when no badge host is wired (nothing renders)', () => {
    const handles = { current: null as ReturnType<typeof useInlineMention> | null }
    render(createElement(I18nextProvider, { i18n }, createElement(Harness, {
      skills: [],
      handles,
    })))
    type('@')
    expect(handles.current!.isOpen).toBe(true)
    expect(handles.current!.selectableTail).toBe(false)
  })
})
