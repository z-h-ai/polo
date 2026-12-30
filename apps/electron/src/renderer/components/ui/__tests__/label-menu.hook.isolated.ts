import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import * as React from 'react'

/**
 * POO-619 COR-01 — the # label menu's caret anchor goes through the SHARED
 * `resolveComposerFloatAnchor` (one cadence with every composer float), not
 * the hand-copied hardcoded-20px fallback that used to live in
 * useInlineLabelMenu.handleInputChange.
 *
 * Run per-file:
 *   bun test --isolate ./apps/electron/src/renderer/components/ui/__tests__/label-menu.hook.isolated.ts
 */

GlobalRegistrator.register()
setupI18n()

// The hook test never renders label rows; stub the icon so the import chain
// stops before ThemeContext (import.meta.glob is Vite-only, unavailable to bun).
mock.module('@/components/ui/label-icon', () => ({ LabelIcon: () => null }))

const { act, cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { createElement, useRef, useState } = React

const { useInlineLabelMenu, InlineLabelMenu } = await import('../label-menu')

function makeRect(init: { left: number; top: number; width: number; height: number }): DOMRect {
  return {
    left: init.left,
    top: init.top,
    width: init.width,
    height: init.height,
    right: init.left + init.width,
    bottom: init.top + init.height,
    x: init.left,
    y: init.top,
    toJSON: () => ({}),
  } as unknown as DOMRect
}

function Harness(props: {
  caretRect?: DOMRect | null
  containerRect?: DOMRect
  handles: { current: ReturnType<typeof useInlineLabelMenu> | null }
}) {
  const inputRef = useRef<{
    getBoundingClientRect: () => DOMRect
    getCaretRect: () => DOMRect | null
    value: string
    selectionStart: number
  } | null>(null)
  const [value, setValue] = useState('')
  const hook = useInlineLabelMenu({
    inputRef: inputRef as never,
    labels: [{ id: 'bug', name: 'Bug' }],
    onSelect: () => {},
  })
  props.handles.current = hook
  return createElement(
    'div',
    null,
    createElement('input', {
      'data-testid': 'feed',
      value,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
        const el = event.currentTarget
        const next = el.value
        const caret = el.selectionStart ?? next.length
        inputRef.current = {
          getBoundingClientRect: () => props.containerRect ?? el.getBoundingClientRect(),
          getCaretRect: () => (props.caretRect !== undefined ? props.caretRect : null),
          value: next,
          selectionStart: caret,
        }
        setValue(next)
        hook.handleInputChange(next, caret)
      },
    }),
  )
}

function type(text: string) {
  const feed = screen.getByTestId('feed') as HTMLInputElement
  fireEvent.change(feed, { target: { value: text, selectionStart: text.length } })
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
})
afterEach(cleanup)

describe('useInlineLabelMenu caret anchor (POO-619 shared resolver)', () => {
  it('prefers the editor caret rect for the anchor (primary path)', () => {
    const handles = { current: null as ReturnType<typeof useInlineLabelMenu> | null }
    render(createElement(I18nextProvider, { i18n }, createElement(Harness, {
      caretRect: makeRect({ left: 321, top: 445, width: 1, height: 18 }),
      handles,
    })))
    type('#bug')
    expect(handles.current!.isOpen).toBe(true)
    expect(handles.current!.position).toEqual({ x: 321, y: 445 })
  })

  it('falls back to the container estimate when the caret is not measurable', () => {
    const handles = { current: null as ReturnType<typeof useInlineLabelMenu> | null }
    render(createElement(I18nextProvider, { i18n }, createElement(Harness, {
      caretRect: null,
      containerRect: makeRect({ left: 100, top: 200, width: 400, height: 200 }),
      handles,
    })))
    // No caret rect → the resolver anchors to the container's left edge and
    // estimates the caret row's bottom edge (top + 1 × 20 — the single-line
    // stub feed has no newline before the caret; no `element` is exposed on
    // the stub, so the resolver's default line-height applies).
    type('#bug')
    expect(handles.current!.isOpen).toBe(true)
    expect(handles.current!.position).toEqual({ x: 100, y: 200 + 1 * 20 })
  })

  it('keeps the last anchor when the container rect carries no layout (zero-rect defense)', () => {
    const handles = { current: null as ReturnType<typeof useInlineLabelMenu> | null }
    render(createElement(I18nextProvider, { i18n }, createElement(Harness, {
      caretRect: null,
      handles,
    })))
    type('#bug')
    expect(handles.current!.isOpen).toBe(true)
    // happy-dom reports an all-zero container rect — the shared resolver
    // refuses to anchor (the old hand-copied fallback "anchored" blindly).
    expect(handles.current!.position).toEqual({ x: 0, y: 0 })
  })
})

// ============================================================================
// POO-619 COR-03 — the # menu's keyboard Enter branch must let Shift+Enter
// break a line in the draft (no preventDefault, no selection, menu stays
// open), exactly like the @ menu and the flat panels.
// ============================================================================
describe('InlineLabelMenu Shift+Enter (POO-619 COR-03)', () => {
  function renderMenu(props: {
    onSelect: (labelId: string) => void
    onOpenChange: (open: boolean) => void
  }) {
    render(createElement(I18nextProvider, { i18n }, createElement(InlineLabelMenu, {
      open: true,
      onOpenChange: props.onOpenChange,
      items: [{ id: 'bug', label: 'Bug', config: { id: 'bug', name: 'Bug' } }],
      onSelect: props.onSelect,
      position: { x: 100, y: 100 },
    })))
  }

  it('Shift+Enter neither picks nor preventDefaults; plain Enter still picks', () => {
    const selected: string[] = []
    const openChanges: boolean[] = []
    renderMenu({
      onSelect: (id) => selected.push(id),
      onOpenChange: (open) => openChanges.push(open),
    })

    expect(screen.getByTestId('inline-label-menu')).toBeTruthy()
    const event = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
    act(() => {
      document.dispatchEvent(event)
    })
    expect(selected).toEqual([])
    expect(openChanges).toEqual([])
    expect(event.defaultPrevented).toBe(false)

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(selected).toEqual(['bug'])
  })
})
