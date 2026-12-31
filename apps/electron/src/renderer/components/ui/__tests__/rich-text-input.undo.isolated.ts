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
 *
 * r2 加强（POO-619 P2-2 审查意见）—— the stub models the two Chromium facts
 * the round-1 shape could not observe:
 *   1. a SCRIPTED innerHTML assignment clears the native undo stack (the
 *      controlled write-back and the mention-signature rebuild both go
 *      through innerHTML) — without this model the pre-sync bookkeeping in
 *      insertMentionBadge is unobservable (a missing pre-sync still passed
 *      every round-1 test), and
 *   2. execCommand applies to the selection's OWN editable — with the caret
 *      in a foreign contenteditable the insert lands THERE.
 * Undo restores fire the input event Chromium would, with inputType
 * `historyUndo` (the history-frame channel). The stub's own restore stands in
 * for the NATIVE undo mechanism (which moves the stack pointer without
 * clearing it), so it is exempt from the wipe model.
 */
function installExecCommandStub(getEditor: () => HTMLElement | null) {
  const undoStack: string[] = []
  const owner = document as unknown as { execCommand?: (command: string, ui?: boolean, value?: string) => boolean }
  const original = owner.execCommand
  const wipeModeled = new WeakSet<HTMLElement>()
  let restoring = false

  // Chromium: ANY SCRIPTED innerHTML assignment on the editable clears its
  // undo stack.
  const modelUndoWipeOnInnerHtml = (editor: HTMLElement) => {
    if (wipeModeled.has(editor)) return
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML')
    if (!descriptor?.get || !descriptor.set) return
    wipeModeled.add(editor)
    Object.defineProperty(editor, 'innerHTML', {
      configurable: true,
      get() { return descriptor.get!.call(editor) },
      set(value: string) {
        if (!restoring) undoStack.length = 0
        descriptor.set!.call(editor, value)
      },
    })
  }

  // The contenteditable the LIVE selection belongs to (walk up from the
  // range's container) — execCommand's real target.
  const selectionEditable = (): HTMLElement | null => {
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return null
    let node: Node | null = selection.getRangeAt(0).startContainer
    while (node) {
      if (node instanceof HTMLElement && node.isContentEditable) return node
      node = node.parentNode
    }
    return null
  }

  const insertAtRange = (command: string, value: string | undefined, target: HTMLElement, range: Range, selection: Selection) => {
    undoStack.push(target.innerHTML)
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
    target.dispatchEvent(new Event('input', { bubbles: true }))
  }

  owner.execCommand = (command: string, _ui?: boolean, value?: string): boolean => {
    const editor = getEditor()
    if (editor) modelUndoWipeOnInnerHtml(editor)
    const selection = window.getSelection()
    if (!editor || !selection || selection.rangeCount === 0) return false
    const range = selection.getRangeAt(0)
    if (command === 'insertHTML' || command === 'insertText') {
      const target = selectionEditable()
      if (!target) return false
      insertAtRange(command, value, target, range, selection)
      return true
    }
    if (command === 'undo') {
      const snapshot = undoStack.pop()
      if (snapshot === undefined) return false
      restoring = true
      try {
        editor.innerHTML = snapshot
      } finally {
        restoring = false
      }
      // Chromium fact #3 (POO-620 W2 review): undoing an execCommand edit
      // RESTORES the replaced text as a SELECTED range — the caret does not
      // come back collapsed. The stub selects the restored content (the
      // faithful per-span model would select just the replaced span; the
      // collapse-under-test only needs "non-collapsed range owned by this
      // editor"). Without this, the collapse in handleInput is unobservable.
      // POO-620 审查口径修正: the same selected-restore shape appears when
      // undoing a NATIVE select→delete (no execCommand involved) — the
      // collapse in handleInput covers that restored segment too (W2 scope
      // superset), not just the execCommand edits these tests drive.
      const restoredSelection = window.getSelection()
      if (restoredSelection) {
        const restoredRange = document.createRange()
        restoredRange.selectNodeContents(editor)
        restoredSelection.removeAllRanges()
        restoredSelection.addRange(restoredRange)
      }
      // Chromium fires an input event with the history inputType.
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'historyUndo' }))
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

/** Collapse the caret at the editor's very end (multi-text-node safe — the
 * execCommand stub does not normalize adjacent text nodes). */
function setModelCaretAtEnd(editor: HTMLElement) {
  const range = document.createRange()
  range.selectNodeContents(editor)
  range.collapse(false)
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
  /** Every frame the editor publishes through onInput (value + caret + inputType). */
  inputs: Array<{ value: string; caret: number; inputType?: string }>
  /** Pushes a new value through the CONTROLLED prop (full value-sync rebuild). */
  setEditorValue: (value: string) => void
}

/** Controlled editor whose value follows onChange (the composer contract). */
function renderControlledEditor(changes: string[], initialValue = 'hi '): ControlledEditor {
  const handle = createRef<RichTextInputHandle>()
  const setValueHolder = { current: (_value: string) => {} }
  const inputs: Array<{ value: string; caret: number; inputType?: string }> = []
  function Harness() {
    const [value, setValue] = useState(initialValue)
    setValueHolder.current = setValue
    return createElement(RichTextInput, {
      ref: handle,
      value,
      onChange: (next: string) => { changes.push(next); setValue(next) },
      onInput: (next: string, caret: number, inputType?: string) => { inputs.push({ value: next, caret, inputType }) },
      skills: [REVIEWER],
    })
  }
  render(createElement(Harness))
  return {
    handle,
    changes,
    inputs,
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

  // POO-619 r2 (P1-3) — the LIVE selection may sit in ANOTHER contenteditable
  // (a popover input, a second composer). execCommand would render the badge
  // THERE (the stub models Chromium: the insert goes where the selection
  // lives). The attribution guard refuses first, so the caller keeps the
  // controlled write and the badge lands in THIS editor only.
  it('refuses to insert when the selection belongs to a foreign contenteditable', () => {
    const changes: string[] = []
    editor = renderControlledEditor(changes)
    const box = screen.getByRole('textbox') as HTMLElement
    setModelCaret(box, 3)

    // A second editable owns the caret now. The foreign caret sits at its
    // START, and the foreign editable is a SPAN: the caret measure clones the
    // common-ancestor structure, and an empty cloned foreign DIV would add a
    // phantom '\n' (+1 to the caret) that fails in setModelRange BEFORE
    // execCommand — hiding the guard under test.
    const foreign = document.createElement('span')
    foreign.setAttribute('contenteditable', 'true')
    foreign.textContent = 'elsewhere '
    document.body.appendChild(foreign)
    const foreignRange = document.createRange()
    foreignRange.setStart(foreign.firstChild as Node, 0)
    foreignRange.collapse(true)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(foreignRange)

    let applied = true
    act(() => {
      applied = editor.handle.current!.insertMentionBadge({
        triggerStart: 3,
        nextValue: 'hi [skill:reviewer] ',
        nextCaret: 'hi [skill:reviewer] '.length,
      })
    })

    // The DOM path declined: no badge in the foreign editor, none here yet —
    // the caller falls back to the controlled write.
    expect(applied).toBe(false)
    expect(foreign.querySelector('[data-mention="true"]')).toBeNull()
    expect(foreign.textContent).toBe('elsewhere ')

    act(() => {
      editor.setEditorValue('hi [skill:reviewer] ')
    })
    // The controlled re-render put the badge in THIS editor; state and DOM
    // agree (the pick's value was not lost, and nothing leaked next door).
    expect(box.querySelector('[data-mention="true"]')).toBeTruthy()
    expect(editor.handle.current!.getRenderedInput().value).toBe('hi [skill:reviewer] ')

    foreign.remove()
  })

  // POO-619 r2 (P2-2) — undoing back through a mention must not kill the
  // NEXT undo step: the historyUndo frame restores a DOM the browser already
  // agrees with, so the mention-signature rebuild (an innerHTML assignment —
  // modeled here as a stack wipe) must be skipped for history* frames.
  it('a ⌘Z after a history restore still works (no signature rebuild on historyUndo)', async () => {
    const changes: string[] = []
    editor = renderControlledEditor(changes, 'a')
    const box = screen.getByRole('textbox') as HTMLElement
    act(() => { box.focus() })

    // Step 1 typed through the undo-able path: stack ['a'], DOM 'ab'.
    setModelCaret(box, 1)
    act(() => {
      document.execCommand('insertText', false, 'b')
    })
    expect(editor.handle.current!.getRenderedInput().value).toBe('ab')
    expect(stub.undoStack).toHaveLength(1)

    // Step 2 the mention pick: stack ['a', 'ab'], badge in the DOM.
    setModelCaretAtEnd(box)
    act(() => {
      editor.handle.current!.insertMentionBadge({
        triggerStart: 2,
        nextValue: 'ab[skill:reviewer] ',
        nextCaret: 'ab[skill:reviewer] '.length,
      })
    })
    expect(editor.handle.current!.getRenderedInput().value).toBe('ab[skill:reviewer] ')
    expect(stub.undoStack).toHaveLength(2)

    // ⌘Z #1 reverts the pick. The restore's historyUndo frame must NOT
    // rebuild innerHTML — that would wipe the remaining undo entry.
    let undidOnce = false
    await act(async () => {
      undidOnce = document.execCommand('undo', false)
    })
    expect(undidOnce).toBe(true)
    expect(editor.handle.current!.getRenderedInput().value).toBe('ab')
    expect(box.querySelector('[data-mention="true"]')).toBeNull()
    expect(stub.undoStack).toHaveLength(1)

    // ⌘Z #2 — the pre-pick typing step. Dies when the restore rebuilt.
    let undidTwice = false
    await act(async () => {
      undidTwice = document.execCommand('undo', false)
    })
    expect(undidTwice).toBe(true)
    expect(editor.handle.current!.getRenderedInput().value).toBe('a')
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
    // POO-619 COR-05 removed the `--` (en-dash) rule — the example rides a
    // SURVIVING rule: `-> ` → `→ ` (the exact span applySmartTypography
    // reports for 'log -> ').
    const changes: string[] = []
    editor = renderControlledEditor(changes, 'log ->')
    const box = screen.getByRole('textbox') as HTMLElement
    act(() => { box.focus() })
    setModelCaret(box, 6)

    act(() => {
      editor.handle.current!.applyLocalTextEdit({ start: 4, end: 6, replacement: '→', caret: 6 })
    })
    expect(editor.handle.current!.getRenderedInput().value).toBe('log →')
    expect(stub.undoStack).toHaveLength(1)

    await act(async () => {
      document.execCommand('undo', false)
    })
    expect(editor.handle.current!.getRenderedInput().value).toBe('log ->')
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

  // POO-620 (W2 review fix) — Chromium restores the replaced text SELECTED
  // after undo; left selected, the next keystroke REPLACES the restored text.
  // The history frame must collapse the selection to the restored range's
  // end, so typing after ⌘Z appends and the restored text survives.
  it('⌘Z collapses the post-undo selected range — the next keystroke appends, not replaces', async () => {
    const changes: string[] = []
    editor = renderControlledEditor(changes)
    const box = screen.getByRole('textbox') as HTMLElement
    act(() => { box.focus() })
    setModelCaret(box, 2)

    act(() => {
      editor.handle.current!.applyLocalTextEdit({ start: 0, end: 1, replacement: 'H', caret: 2 })
    })
    expect(editor.handle.current!.getRenderedInput().value).toBe('Hi ')

    await act(async () => {
      document.execCommand('undo', false)
    })
    // The restored text is NOT selected anymore: the history frame collapsed
    // the selection to the restored range's end…
    const selection = window.getSelection()!
    expect(selection.rangeCount).toBe(1)
    expect(selection.getRangeAt(0).collapsed).toBe(true)
    // …and the caret sits after the restored content (the stub models the
    // restored range as the whole content, so the collapsed caret lands at
    // the content's end — model position 3 of 'hi ').
    expect(editor.handle.current!.getRenderedInput().selectionStart).toBe(3)
    // POO-620 审查 P3-6a — the history frame PUBLISHES the collapsed caret:
    // onInput carries the restored value with the caret at the restored
    // segment's end, so the composer's caret state agrees with where typing
    // continues.
    expect(editor.inputs.at(-1)).toEqual({ value: 'hi ', caret: 3, inputType: 'historyUndo' })
    // The behavior that motivated the fix: typing now APPENDS — the restored
    // text is not wiped by a replacement. POO-620 审查 P3-5: NO manual caret
    // reset before this insert — the execCommand must run against the
    // selection the history frame left behind; that is exactly what makes
    // replace-vs-append decidable here.
    act(() => {
      document.execCommand('insertText', false, 'x')
    })
    expect(editor.handle.current!.getRenderedInput().value).toBe('hi x')
    expect(changes[changes.length - 1]).toBe('hi x')
  })

  // POO-620 审查 P3-6b — the collapse guard stays in bounds: a historyUndo
  // frame that fires while the live selection belongs to a FOREIGN editable
  // (the focus raced elsewhere mid-restore) must not collapse that foreign
  // selection.
  it('a historyUndo frame does not touch a selection living in a foreign editable', () => {
    const changes: string[] = []
    editor = renderControlledEditor(changes)
    const box = screen.getByRole('textbox') as HTMLElement
    act(() => { box.focus() })

    // The selection lives next door: a non-collapsed range inside a foreign
    // contenteditable (non-collapsed is what reaches the element.contains
    // guard — an already-collapsed range returns earlier on its own).
    const foreign = document.createElement('span')
    foreign.setAttribute('contenteditable', 'true')
    foreign.textContent = 'elsewhere '
    document.body.appendChild(foreign)
    const foreignRange = document.createRange()
    foreignRange.setStart(foreign.firstChild as Node, 4)
    foreignRange.setEnd(foreign.firstChild as Node, 6)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(foreignRange)

    // A history frame fires on THIS editor (e.g. the restore raced with the
    // focus move): the element.contains guard must leave the out-of-bounds
    // selection alone.
    act(() => {
      box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'historyUndo' }))
    })

    // The foreign selection is untouched — still the same non-collapsed range
    // at offsets 4..6 (a guard-less collapse would collapse it to the range
    // end: collapsed at 6).
    expect(selection.rangeCount).toBe(1)
    const range = selection.getRangeAt(0)
    expect(range.collapsed).toBe(false)
    expect(range.startContainer).toBe(foreign.firstChild!)
    expect(range.startOffset).toBe(4)
    expect(range.endOffset).toBe(6)
    // This editor's content is untouched by the out-of-bounds frame.
    expect(editor.handle.current!.getRenderedInput().value).toBe('hi ')

    foreign.remove()
  })

  it('a plain-typing ⌘Z also ends collapsed at the restored end (undo chain intact)', async () => {
    const changes: string[] = []
    editor = renderControlledEditor(changes, 'a')
    const box = screen.getByRole('textbox') as HTMLElement
    act(() => { box.focus() })
    setModelCaret(box, 1)
    act(() => {
      document.execCommand('insertText', false, 'b')
    })
    expect(editor.handle.current!.getRenderedInput().value).toBe('ab')

    // No span-selection modeling here: place a COLLAPSED caret before the
    // history frame — the collapse must be a no-op for it.
    setModelCaret(box, 1)
    await act(async () => {
      document.execCommand('undo', false)
    })
    const selection = window.getSelection()!
    expect(selection.rangeCount).toBe(1)
    expect(selection.getRangeAt(0).collapsed).toBe(true)
    expect(editor.handle.current!.getRenderedInput().value).toBe('a')
  })
})
