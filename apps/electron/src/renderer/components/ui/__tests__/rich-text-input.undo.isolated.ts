import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, createRef, useState } from 'react'
import { initReactI18next } from 'react-i18next'
import { setupI18n } from '@polo-ai/shared/i18n'
import { RichTextInput, type RichTextInputHandle } from '../rich-text-input'

/**
 * POO-619 COR-04 — the composer must stop destroying Chromium's native undo
 * stack. Two writes used to go through innerHTML rebuilds:
 *   1. picking an @ item (the badge insertion via the controlled value
 *      write-back), and
 *   2. the auto-capitalize / smart-typography small transforms.
 * Both now go through execCommand inside the editor. happy-dom has no
 * execCommand, so these tests install a Chromium-shaped stub: insertHTML /
 * insertText replace the current selection and push an undo entry, undo
 * restores the previous DOM and fires the input event Chromium would.
 *
 * Run per-file:
 *   bun test --isolate ./apps/electron/src/renderer/components/ui/__tests__/rich-text-input.undo.isolated.ts
 */

GlobalRegistrator.register()
setupI18n([initReactI18next])

const { act, cleanup, render, screen } = await import('@testing-library/react')

const REVIEWER = {
  slug: 'reviewer',
  metadata: { name: 'Reviewer', description: 'Review helper' },
  content: '',
  path: '/workspace/skills/reviewer',
  source: 'global',
} as never

/**
 * Chromium-shaped execCommand stub. Returns a disposer; the undo stack is
 * exposed so tests can assert an entry was recorded (the dispatch's
 * "直接断言撤销栈存在" option) before driving `document.execCommand('undo')`.
 */
function installExecCommandStub(getEditor: () => HTMLElement | null) {
  const undoStack: string[] = []
  const owner = document as unknown as { execCommand?: (command: string, ui?: boolean, value?: string) => boolean }
  const original = owner.execCommand
  owner.execCommand = (command: string, _ui?: boolean, value?: string): boolean => {
    const editor = getEditor()
    const selection = window.getSelection()
    if (!editor || !selection || selection.rangeCount === 0) return false
    const range = selection.getRangeAt(0)
    if (!editor.contains(range.startContainer)) return false
    if (command === 'insertHTML' || command === 'insertText') {
      undoStack.push(editor.innerHTML)
      range.deleteContents()
      let nodes: Node[]
      if (command === 'insertHTML') {
        nodes = Array.from(new DOMParser().parseFromString(value ?? '', 'text/html').body.childNodes)
      } else {
        nodes = [document.createTextNode(value ?? '')]
      }
      for (const node of nodes) {
        range.insertNode(node)
        range.setStartAfter(node)
        range.setEndAfter(node)
      }
      // Chromium leaves the caret after the inserted content.
      selection.removeAllRanges()
      selection.addRange(range)
      editor.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    }
    if (command === 'undo') {
      const snapshot = undoStack.pop()
      if (snapshot === undefined) return false
      editor.innerHTML = snapshot
      editor.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    }
    return false
  }
  return {
    undoStack,
    restore: () => {
      if (original === undefined) delete owner.execCommand
      else owner.execCommand = original
    },
  }
}

/** Place the text-model caret at `position` inside the editor's first text node. */
function setModelCaret(editor: HTMLElement, position: number) {
  const range = document.createRange()
  range.setStart(editor.firstChild as Node, position)
  range.collapse(true)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
}

/** happy-dom's DOMParser normalizes `style="…;transform: …"` with a trailing
 * `;` while its innerHTML setter does not — Chromium normalizes BOTH paths
 * through the same CSSOM, so the runtime markup is identical. Strip the
 * artifact before comparing. */
function normalizeStyleSerialization(html: string): string {
  return html.replace(/;"/g, '"')
}

interface ControlledEditor {
  handle: React.RefObject<RichTextInputHandle | null>
  changes: string[]
  /** Pushes a new value through the CONTROLLED prop (full value-sync rebuild). */
  setEditorValue: (value: string) => void
}

/** Controlled editor whose value follows onChange (the composer contract). */
function renderControlledEditor(changes: string[], initialValue = 'hi '): ControlledEditor {
  const handle = createRef<RichTextInputHandle>()
  const setValueHolder = { current: (_value: string) => {} }
  function Harness() {
    const [value, setValue] = useState(initialValue)
    setValueHolder.current = setValue
    return createElement(RichTextInput, {
      ref: handle,
      value,
      onChange: (next: string) => { changes.push(next); setValue(next) },
      skills: [REVIEWER],
    })
  }
  render(createElement(Harness))
  return {
    handle,
    changes,
    setEditorValue: (value: string) => {
      act(() => { setValueHolder.current(value) })
    },
  }
}

let editor: ControlledEditor
let stub: ReturnType<typeof installExecCommandStub>

beforeEach(() => {
  stub = installExecCommandStub(() => editor?.handle.current?.element ?? null)
})

afterEach(() => {
  stub.restore()
  cleanup()
})

describe('POO-619 COR-04 — picking an @ item keeps ⌘Z working (insertMentionBadge)', () => {
  it('inserts the badge through execCommand, publishes the value, and records an undo entry', () => {
    const changes: string[] = []
    editor = renderControlledEditor(changes)
    const box = screen.getByRole('textbox') as HTMLElement
    expect(box.innerHTML).toBe('hi ')
    setModelCaret(box, 3)

    let applied = false
    act(() => {
      applied = editor.handle.current!.insertMentionBadge({
        triggerStart: 3,
        nextValue: 'hi [skill:reviewer] ',
        nextCaret: 'hi [skill:reviewer] '.length,
      })
    })

    // The DOM path ran (the stub recorded exactly one undo entry).
    expect(applied).toBe(true)
    expect(stub.undoStack).toHaveLength(1)
    // The badge rendered with the SAME attributes the controlled path writes.
    const badge = box.querySelector('[data-mention="true"]') as HTMLElement | null
    expect(badge).toBeTruthy()
    expect(badge!.getAttribute('data-mention-text')).toBe('[skill:reviewer]')
    // The model (getTextFromElement 口径) matches the next value exactly.
    expect(editor.handle.current!.getRenderedInput().value).toBe('hi [skill:reviewer] ')
    // The value reached the composer through the normal onChange flow.
    expect(changes).toEqual(['hi [skill:reviewer] '])
  })

  it('the inserted DOM is byte-equal to what a controlled re-render produces', () => {
    const changes: string[] = []
    editor = renderControlledEditor(changes)
    const box = screen.getByRole('textbox') as HTMLElement
    setModelCaret(box, 3)

    act(() => {
      editor.handle.current!.insertMentionBadge({
        triggerStart: 3,
        nextValue: 'hi [skill:reviewer] ',
        nextCaret: 'hi [skill:reviewer] '.length,
      })
    })
    const insertedHTML = normalizeStyleSerialization(box.innerHTML)

    // A second editor receiving the same value through the controlled path
    // (full textToHTML rebuild) must render the exact same markup.
    const otherChanges: string[] = []
    editor = renderControlledEditor(otherChanges, 'hi [skill:reviewer] ')
    // Both editors are mounted — the one just rendered is the LAST textbox.
    const otherEditor = screen.getAllByRole('textbox').at(-1) as HTMLElement
    expect(normalizeStyleSerialization(otherEditor.innerHTML)).toBe(insertedHTML)
  })

  it('⌘Z after the pick reverts the draft instead of clearing it or doing nothing', async () => {
    const changes: string[] = []
    editor = renderControlledEditor(changes)
    const box = screen.getByRole('textbox') as HTMLElement
    setModelCaret(box, 3)

    act(() => {
      editor.handle.current!.insertMentionBadge({
        triggerStart: 3,
        nextValue: 'hi [skill:reviewer] ',
        nextCaret: 'hi [skill:reviewer] '.length,
      })
    })
    expect(editor.handle.current!.getRenderedInput().value).toBe('hi [skill:reviewer] ')

    let undid = false
    await act(async () => {
      undid = document.execCommand('undo', false)
    })
    // The undo stack HAD the entry (not a dead key), and the draft reverted
    // to exactly the pre-pick text — not an emptied editor, not a no-op.
    expect(undid).toBe(true)
    expect(editor.handle.current!.getRenderedInput().value).toBe('hi ')
    expect(box.querySelector('[data-mention="true"]')).toBeNull()
    expect(changes[changes.length - 1]).toBe('hi ')
  })

  it('replaces the typed @query token in place, and undo brings the token back', async () => {
    const changes: string[] = []
    editor = renderControlledEditor(changes)
    const box = screen.getByRole('textbox') as HTMLElement

    // The draft "hi @rev " arrives through the controlled prop (the editor
    // renders the raw trigger text before the pick).
    editor.setEditorValue('hi @rev ')
    expect(box.textContent).toContain('@rev')
    setModelCaret(box, box.textContent!.length)

    act(() => {
      editor.handle.current!.insertMentionBadge({
        triggerStart: 3,
        nextValue: 'hi [skill:reviewer] ',
        nextCaret: 'hi [skill:reviewer] '.length,
      })
    })
    expect(editor.handle.current!.getRenderedInput().value).toBe('hi [skill:reviewer] ')
    expect(stub.undoStack).toHaveLength(1)
    expect(editor.handle.current!.getRenderedInput().value).not.toContain('@rev')

    await act(async () => {
      document.execCommand('undo', false)
    })
    // The replaced span covered the @query token — undo brings IT back.
    expect(editor.handle.current!.getRenderedInput().value).toBe('hi @rev ')
  })

  it('returns false on a foreign text shape so the caller keeps the controlled write', () => {
    const changes: string[] = []
    editor = renderControlledEditor(changes)
    const box = screen.getByRole('textbox') as HTMLElement
    setModelCaret(box, 3)

    let applied = true
    act(() => {
      applied = editor.handle.current!.insertMentionBadge({
        triggerStart: 3,
        // Not the one-badge shape — the path must refuse it.
        nextValue: 'hi plain text',
        nextCaret: 'hi plain text'.length,
      })
    })
    expect(applied).toBe(false)
    expect(stub.undoStack).toHaveLength(0)
    // The editor was not touched.
    expect(box.innerHTML).toBe('hi ')
  })
})

describe('POO-619 COR-04 — small transforms keep ⌘Z working (applyLocalTextEdit)', () => {
  it('auto-capitalize applies as one undo-able edit and reverts on undo', async () => {
    const changes: string[] = []
    editor = renderControlledEditor(changes)
    const box = screen.getByRole('textbox') as HTMLElement
    act(() => { box.focus() })
    setModelCaret(box, 2)

    let applied = false
    act(() => {
      applied = editor.handle.current!.applyLocalTextEdit({ start: 0, end: 1, replacement: 'H', caret: 2 })
    })
    expect(applied).toBe(true)
    expect(stub.undoStack).toHaveLength(1)
    expect(editor.handle.current!.getRenderedInput().value).toBe('Hi ')
    // The transformed text reached the composer through onChange.
    expect(changes).toEqual(['Hi '])
    // The caret sits where typing continued (before the space the user typed).
    expect(editor.handle.current!.getRenderedInput().selectionStart).toBe(2)

    await act(async () => {
      document.execCommand('undo', false)
    })
    expect(editor.handle.current!.getRenderedInput().value).toBe('hi ')
  })

  it('smart-typography replaces the pattern span and one undo reverts it', async () => {
    const changes: string[] = []
    editor = renderControlledEditor(changes, 'log --')
    const box = screen.getByRole('textbox') as HTMLElement
    act(() => { box.focus() })
    setModelCaret(box, 6)

    act(() => {
      editor.handle.current!.applyLocalTextEdit({ start: 4, end: 6, replacement: '–', caret: 6 })
    })
    expect(editor.handle.current!.getRenderedInput().value).toBe('log –')
    expect(stub.undoStack).toHaveLength(1)

    await act(async () => {
      document.execCommand('undo', false)
    })
    expect(editor.handle.current!.getRenderedInput().value).toBe('log --')
  })

  it('refuses to run without editor focus (caller keeps the controlled write)', () => {
    const changes: string[] = []
    editor = renderControlledEditor(changes)
    const box = screen.getByRole('textbox') as HTMLElement
    setModelCaret(box, 2)
    // No focus() — activeElement is not the editor.

    let applied = true
    act(() => {
      applied = editor.handle.current!.applyLocalTextEdit({ start: 0, end: 1, replacement: 'H', caret: 2 })
    })
    expect(applied).toBe(false)
    expect(stub.undoStack).toHaveLength(0)
    expect(box.textContent).toBe('hi ')
  })
})
