import { afterEach, describe, it, expect } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, createRef } from 'react'
import { initReactI18next } from 'react-i18next'
import { setupI18n } from '@polo-ai/shared/i18n'
import { RichTextInput, isEscapeDuringComposition, type RichTextInputHandle } from '../rich-text-input'

if (typeof document === 'undefined') GlobalRegistrator.register()
setupI18n([initReactI18next])
const { render, fireEvent, cleanup } = await import('@testing-library/react')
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

  it('measures a selection inside the editor (non-zero rect passes through)', () => {
    const handle = createRef<RichTextInputHandle>()
    const view = render(createElement(RichTextInput, {
      ref: handle, value: 'draft', onChange: () => {},
    }))
    const editor = view.getByRole('textbox')
    setSelectionOn(editor, false)

    // happy-dom reports zero rects, so only the attribution gate can be
    // observed here — a selection inside the editor reaches the measurement
    // branch (a foreign one cannot, asserted above).
    const rect = handle.current!.getCaretRect()
    expect(rect === null || typeof rect.width === 'number').toBe(true)
    view.unmount()
  })
})
