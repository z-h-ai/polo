/**
 * POO-450 (U10) — format-strip.isolated: the markdown format strip's button
 * set is EXACTLY the 裁决 1 narrow set (bold + heading level 正文/H1/H2/H3),
 * never color; actions go through the editor handle; the strip reflects the
 * selection's active state. The text/code family has no strip at all — that
 * rule lives in the faces (PlainTextFileEditor never mounts one) and the
 * markdown face hides it in source mode (covered in their isolated files).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/format-strip.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({})
}

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: { children?: unknown }) => children ?? null,
}))

const React = await import('react')
const { createElement } = React
const { render, cleanup, act, fireEvent } = await import('@testing-library/react')
const { FormatStrip } = await import('../FormatStrip')
import type { TiptapMarkdownEditorHandle } from '@polo-ai/ui/tiptap'

function stubHandle(active: { bold: boolean; heading: 0 | 1 | 2 | 3 }): {
  handle: TiptapMarkdownEditorHandle
  calls: string[]
} {
  const calls: string[] = []
  const handle = {
    getMarkdown: () => '',
    setMarkdown: () => {},
    applyTextChange: () => false,
    focus: () => {},
    blur: () => {},
    undo: () => true,
    canUndo: () => true,
    selectRange: () => {},
    toggleBold: () => {
      calls.push('bold')
      return true
    },
    setHeadingLevel: (level: 1 | 2 | 3 | 0) => {
      calls.push(`heading:${level}`)
      return true
    },
    isBoldActive: () => active.bold,
    activeHeadingLevel: () => active.heading,
    lineCol: () => ({ line: 1, col: 1 }),
  } as unknown as TiptapMarkdownEditorHandle
  return { handle, calls }
}

beforeEach(() => {
  cleanup()
})

afterEach(() => {
  cleanup()
})

describe('POO-450 U10 format strip (裁决 1)', () => {
  it('renders bold + a four-step heading level, and NOTHING else (no color)', () => {
    const { handle } = stubHandle({ bold: false, heading: 0 })
    const view = render(createElement(FormatStrip, { getHandle: () => handle }))
    expect(view.container.querySelector('[data-testid="format-bold"]')).not.toBeNull()
    expect(view.container.querySelector('[data-testid="format-heading"]')).not.toBeNull()
    const options = Array.from(view.container.querySelectorAll('[data-testid="format-heading"] option'))
    expect(options.map((option) => option.getAttribute('value'))).toEqual(['0', '1', '2', '3'])
    // No color control anywhere in the strip (no <input type=color>, no
    // color-style affordance — Markdown has no color syntax to store).
    expect(view.container.querySelectorAll('input[type="color"]')).toHaveLength(0)
    expect(view.container.innerHTML).not.toContain('type="color"')
  })

  it('routes the bold click through the editor handle', async () => {
    const { handle, calls } = stubHandle({ bold: false, heading: 0 })
    const view = render(createElement(FormatStrip, { getHandle: () => handle }))
    await act(async () => {
      fireEvent.click(view.container.querySelector('[data-testid="format-bold"]')!)
    })
    expect(calls).toEqual(['bold'])
  })

  it('routes the heading level through the editor handle', async () => {
    const { handle, calls } = stubHandle({ bold: false, heading: 0 })
    const view = render(createElement(FormatStrip, { getHandle: () => handle }))
    await act(async () => {
      fireEvent.change(view.container.querySelector('[data-testid="format-heading"]')!, { target: { value: '2' } })
    })
    expect(calls).toEqual(['heading:2'])
  })

  it('reflects the selection state (bold pressed, current heading selected)', async () => {
    const { handle } = stubHandle({ bold: true, heading: 3 })
    const view = render(createElement(FormatStrip, { getHandle: () => handle }))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    expect(view.container.querySelector('[data-testid="format-bold"]')?.getAttribute('aria-pressed')).toBe('true')
    const select = view.container.querySelector('[data-testid="format-heading"]') as HTMLSelectElement
    expect(select.value).toBe('3')
  })

  it('disables the controls while the surface blocks editing', () => {
    const { handle } = stubHandle({ bold: false, heading: 0 })
    const view = render(createElement(FormatStrip, { getHandle: () => handle, disabled: true }))
    expect(view.container.querySelector('[data-testid="format-bold"]')?.hasAttribute('disabled')).toBe(true)
    expect(view.container.querySelector('[data-testid="format-heading"]')?.hasAttribute('disabled')).toBe(true)
  })
})
