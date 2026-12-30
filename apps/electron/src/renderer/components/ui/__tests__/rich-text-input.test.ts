import { afterEach, describe, it, expect, jest } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, createRef } from 'react'
import { initReactI18next } from 'react-i18next'
import { setupI18n } from '@polo-ai/shared/i18n'
import { RichTextInput, isEscapeDuringComposition, type RichTextInputHandle } from '../rich-text-input'

if (typeof document === 'undefined') GlobalRegistrator.register()
setupI18n([initReactI18next])
const { render, fireEvent, cleanup, act } = await import('@testing-library/react')
afterEach(cleanup)

describe('isEscapeDuringComposition', () => {
  it('returns true for Escape when local composition ref is active', () => {
    expect(isEscapeDuringComposition({ key: 'Escape' }, true)).toBe(true)
  })

  it('returns true for Escape when nativeEvent.isComposing is true', () => {
    expect(
      isEscapeDuringComposition(
        { key: 'Escape', nativeEvent: { isComposing: true } },
        false
      )
    ).toBe(true)
  })

  it('returns true for Escape when event.isComposing is true', () => {
    expect(isEscapeDuringComposition({ key: 'Escape', isComposing: true }, false)).toBe(true)
  })

  it('returns false for Escape when no composition signal is active', () => {
    expect(isEscapeDuringComposition({ key: 'Escape' }, false)).toBe(false)
  })

  it('returns false for non-Escape keys even if composing', () => {
    expect(isEscapeDuringComposition({ key: 'Enter', isComposing: true }, true)).toBe(false)
  })
})


describe('RichTextInput placeholder during IME composition', () => {
  it('hides the overlay and transparent text while composing without publishing unfinished text', () => {
    const values: string[] = []
    const inputs: string[] = []
    const view = render(createElement(RichTextInput, {
      value: '', onChange: value => values.push(value),
      onInput: value => inputs.push(value), placeholder: '输入消息',
    }))
    const editor = view.getByRole('textbox')
    expect(view.queryByText('输入消息') !== null).toBe(true)

    fireEvent.compositionStart(editor)
    editor.textContent = '中'
    fireEvent.input(editor, { data: '中', inputType: 'insertCompositionText', isComposing: true })

    expect(view.queryByText('输入消息') === null).toBe(true)
    expect(editor.classList.contains('text-transparent')).toBe(false)
    expect(values).toEqual([])
    expect(inputs).toEqual([])

    fireEvent.compositionEnd(editor, { data: '中' })
    expect(values).toEqual(['中'])
    expect(inputs).toEqual(['中'])
    // A controlled consumer may apply the committed value on its next render.
    expect(view.queryByText('输入消息') === null).toBe(true)
  })

  it('restores the empty placeholder when composition text is cancelled, and keeps Escape inside IME', () => {
    const values: string[] = []
    let forwardedEscape = 0
    const view = render(createElement(RichTextInput, {
      value: '', onChange: value => values.push(value), placeholder: '输入消息',
      onKeyDown: event => { if (event.key === 'Escape') forwardedEscape += 1 },
    }))
    const editor = view.getByRole('textbox')
    fireEvent.compositionStart(editor)
    editor.textContent = 'ni'
    fireEvent.input(editor, { data: 'ni', inputType: 'insertCompositionText', isComposing: true })
    expect(view.queryByText('输入消息') === null).toBe(true)
    fireEvent.keyDown(editor, { key: 'Escape', isComposing: true })
    expect(forwardedEscape).toBe(0)
    editor.textContent = ''
    fireEvent.input(editor, { data: '', inputType: 'insertCompositionText', isComposing: true })
    fireEvent.compositionEnd(editor, { data: '' })
    expect(view.queryByText('输入消息') !== null).toBe(true)
    expect(values).toEqual([''])
  })

  it('follows external draft fill and clear after composing', () => {
    const onChange = () => {}
    const view = render(createElement(RichTextInput, { value: '', onChange, placeholder: '输入消息' }))
    const editor = view.getByRole('textbox')
    fireEvent.compositionStart(editor)
    editor.textContent = '中'
    fireEvent.input(editor, { data: '中', inputType: 'insertCompositionText', isComposing: true })
    fireEvent.compositionEnd(editor, { data: '中' })
    view.rerender(createElement(RichTextInput, { value: '外部草稿\n第二行', onChange, placeholder: '输入消息' }))
    expect(editor.textContent).toContain('外部草稿')
    expect(view.queryByText('输入消息') === null).toBe(true)
    view.rerender(createElement(RichTextInput, { value: '', onChange, placeholder: '输入消息' }))
    expect(view.queryByText('输入消息') !== null).toBe(true)
    expect(editor.textContent).not.toContain('外部草稿')
  })
})

// ============================================================================
// POO-619 COR-01 — getCaretRect hardening: the measurement belongs to THIS
// editor only, and the "insert a temporary ZWS span" DOM probe is gone.
// ============================================================================

describe('RichTextInput getCaretRect (POO-619)', () => {
  function setSelectionOn(node: Node, collapseToStart = true) {
    const range = document.createRange()
    range.selectNodeContents(node)
    if (collapseToStart) range.collapse(true)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
  }

  it('returns null when the global selection belongs to another element', () => {
    const handle = createRef<RichTextInputHandle>()
    const view = render(createElement(RichTextInput, {
      ref: handle, value: 'draft', onChange: () => {},
    }))
    const foreign = document.createElement('div')
    foreign.textContent = 'somewhere else'
    document.body.appendChild(foreign)
    setSelectionOn(foreign)

    expect(handle.current!.getCaretRect()).toBeNull()
    view.unmount()
    foreign.remove()
  })

  it('returns null with no active selection', () => {
    const handle = createRef<RichTextInputHandle>()
    const view = render(createElement(RichTextInput, {
      ref: handle, value: 'draft', onChange: () => {},
    }))
    window.getSelection()!.removeAllRanges()
    expect(handle.current!.getCaretRect()).toBeNull()
    view.unmount()
  })

  it('returns null for an unmeasurable (zero-rect) selection WITHOUT mutating the editor DOM', () => {
    const handle = createRef<RichTextInputHandle>()
    const view = render(createElement(RichTextInput, {
      ref: handle, value: 'draft', onChange: () => {},
    }))
    const editor = view.getByRole('textbox')
    const htmlBefore = editor.innerHTML
    setSelectionOn(editor)

    // happy-dom measures every range as a zero rect — exactly the case the old
    // code answered by inserting a temporary ZWS span into the live DOM.
    expect(handle.current!.getCaretRect()).toBeNull()
    expect(editor.innerHTML).toBe(htmlBefore)
    expect(editor.querySelectorAll('span')).toHaveLength(0)
    // The selection survived (the old probe removed and restored it).
    expect(window.getSelection()!.rangeCount).toBeGreaterThan(0)
    view.unmount()
  })

  // POO-619 r2 (P3): happy-dom reports zero rects for every range, so the
  // measurement branch is only observable with a STUBBED range rect. With a
  // controllable rect the pass-through becomes a REAL assertion: a non-zero
  // rect is returned as-is, a controlled zero rect still drops to null.
  it('returns the measured rect as-is, and null for a controlled zero rect (stubbed range rect)', () => {
    const handle = createRef<RichTextInputHandle>()
    const view = render(createElement(RichTextInput, {
      ref: handle, value: 'draft', onChange: () => {},
    }))
    const editor = view.getByRole('textbox')
    const originalMeasure = Range.prototype.getBoundingClientRect
    const measured = {
      x: 12, y: 34, left: 12, top: 34, width: 1, height: 18,
      right: 13, bottom: 52, toJSON: () => ({}),
    } as DOMRect
    const zero = {
      x: 0, y: 0, left: 0, top: 0, width: 0, height: 0,
      right: 0, bottom: 0, toJSON: () => ({}),
    } as DOMRect
    try {
      // A non-zero measurement passes through untouched.
      Range.prototype.getBoundingClientRect = () => measured
      setSelectionOn(editor)
      expect(handle.current!.getCaretRect()).toBe(measured)

      // A zero rect means nothing was measured — the null branch (the same
      // gate the un-stubbed happy-dom environment always exercises above).
      Range.prototype.getBoundingClientRect = () => zero
      expect(handle.current!.getCaretRect()).toBeNull()
    } finally {
      Range.prototype.getBoundingClientRect = originalMeasure
    }
    view.unmount()
  })
})

// ============================================================================
// POO-619 r2 (P1-2) — the editor forwards the native inputType to onInput so
// the composer can skip its transforms on history frames (⌘Z/⌘⇧Z restores).
// ============================================================================

describe('RichTextInput onInput forwards inputType (POO-619)', () => {
  it('passes the native inputType as the third argument (typing and history frames)', () => {
    const inputs: Array<{ value: string; caret: number; inputType?: string }> = []
    const view = render(createElement(RichTextInput, {
      value: '', onChange: () => {},
      onInput: (value, caret, inputType) => inputs.push({ value, caret, inputType }),
    }))
    const editor = view.getByRole('textbox')
    const placeCaretAtEnd = () => {
      const range = document.createRange()
      range.selectNodeContents(editor)
      range.collapse(false)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
    }

    editor.textContent = 'h'
    placeCaretAtEnd()
    fireEvent.input(editor, { data: 'h', inputType: 'insertText' })
    editor.textContent = 'hi '
    placeCaretAtEnd()
    fireEvent.input(editor, { data: ' ', inputType: 'historyUndo' })

    expect(inputs[0]).toEqual({ value: 'h', caret: 1, inputType: 'insertText' })
    expect(inputs[1]).toEqual({ value: 'hi ', caret: 3, inputType: 'historyUndo' })
    view.unmount()
  })
})

// ============================================================================
// POO-620 — 打磨项回归：defaultParagraphSeparator 每文档一次（不再随 focus 重
// 放）；占位符可见时照常轮换（PSH-03 可见行为零变化的守护面）。
// ============================================================================
describe('RichTextInput defaultParagraphSeparator — one application per document (POO-620)', () => {
  it('focuses fire the global command once, not once per focus', () => {
    const calls: string[][] = []
    const owner = document as unknown as { execCommand?: (command: string, ui?: boolean, value?: string) => boolean }
    const original = owner.execCommand
    owner.execCommand = (command, ui, value) => { calls.push([command, String(ui), String(value)]); return true }
    try {
      const view = render(createElement(RichTextInput, { value: '', onChange: () => {} }))
      const editor = view.getByRole('textbox')
      fireEvent.focus(editor)
      fireEvent.blur(editor)
      fireEvent.focus(editor)
      expect(calls).toEqual([['defaultParagraphSeparator', 'false', 'br']])
      view.unmount()
    } finally {
      if (original === undefined) delete owner.execCommand
      else owner.execCommand = original
    }
  })
})

describe('RichTextInput placeholder rotation — visible placeholder still rotates (POO-620 PSH-03)', () => {
  it('swaps to the next placeholder after the interval while the input is empty (fake timers)', () => {
    jest.useFakeTimers()
    try {
      const view = render(createElement(RichTextInput, {
        value: '', onChange: () => {},
        placeholder: ['轮播甲', '轮播乙'],
      }))
      // The first placeholder shows immediately.
      expect(view.getByText('轮播甲')).toBeTruthy()
      // One rotation period + the 300ms fade — the second placeholder shows.
      // Faked clock: the interval and swap-timer state updates ride act().
      act(() => { jest.advanceTimersByTime(5000 + 300) })
      expect(view.getByText('轮播乙')).toBeTruthy()
    } finally {
      jest.useRealTimers()
    }
  })

  // POO-620 审查 P3-7 — unmount must clear BOTH timers: the rotation interval
  // AND the in-flight 300ms swap timer (a leaked swap timer fires setState
  // into an unmounted component). The clears are spied directly so the
  // cleanup is observable, not inferred from "no crash".
  it('unmount clears the rotation interval AND the pending swap timer', () => {
    jest.useFakeTimers()
    const clearedTimeouts: unknown[] = []
    const clearedIntervals: unknown[] = []
    const owner = globalThis as unknown as {
      clearTimeout: (id?: unknown) => void
      clearInterval: (id?: unknown) => void
    }
    const originalClearTimeout = owner.clearTimeout
    const originalClearInterval = owner.clearInterval
    owner.clearTimeout = (id?: unknown) => { clearedTimeouts.push(id); originalClearTimeout(id as never) }
    owner.clearInterval = (id?: unknown) => { clearedIntervals.push(id); originalClearInterval(id as never) }
    try {
      const view = render(createElement(RichTextInput, {
        value: '', onChange: () => {},
        placeholder: ['轮播甲', '轮播乙'],
      }))
      // One rotation beat — the swap timer is armed and pending mid-fade.
      act(() => { jest.advanceTimersByTime(5000) })
      expect(clearedIntervals).toHaveLength(0)
      view.unmount()
      // The cleanup reached the interval and the pending swap timer.
      expect(clearedIntervals).toHaveLength(1)
      expect(clearedTimeouts).toHaveLength(1)
    } finally {
      owner.clearTimeout = originalClearTimeout
      owner.clearInterval = originalClearInterval
      jest.useRealTimers()
    }
  })
})
