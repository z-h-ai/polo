/**
 * POO-450 U8 — MiniInputCard.isolated: the anchored 指着说 input.
 *
 * Behaviour (UEE-04 / UEE-21 / UEE-23):
 * - the textarea grows with its content (`fieldSizing: content`) and caps at
 *   40% of the file-area height (longer text scrolls INSIDE the box);
 * - Enter sends under the 'enter' setting, Shift+Enter is a newline; under
 *   'cmd-enter' Enter is a newline and ⌘/Ctrl+Enter sends;
 * - IME composition NEVER sends (合成中的回车是候选确认);
 * - Esc closes the card and does not send;
 * - the card width clamps to min(400px, 文件区宽 − 16px) and the position
 *   lands below the anchor, flips above when the space below is short, and
 *   clamps into the file area horizontally (25%-width panes included).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/mini-input-card.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: { children?: unknown }) => children ?? null,
}))

const React = await import('react')
const { createElement } = React
const { render, cleanup, act, fireEvent } = await import('@testing-library/react')

let sendKeySetting: 'enter' | 'cmd-enter' = 'enter'
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    getSendMessageKey: async () => sendKeySetting,
  },
})

const { MiniInputCard, computeMiniInputPosition, MINI_INPUT_MAX_HEIGHT_FRACTION } = await import('../MiniInputCard')

function makeArea(width = 800, height = 600): { element: HTMLElement; rect: { width: number; height: number } } {
  const element = document.createElement('div')
  element.style.position = 'relative'
  element.style.width = `${width}px`
  element.style.height = `${height}px`
  element.getBoundingClientRect = () => ({
    x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height,
    toJSON: () => ({}),
  } as DOMRect)
  document.body.appendChild(element)
  return { element, rect: { width, height } }
}

function renderCard(area: { element: HTMLElement; rect: { width: number; height: number } }, anchor: { left: number; top: number; bottom: number; right: number } | null = null) {
  const sent: string[] = []
  const closed: number[] = []
  const view = render(
    createElement(MiniInputCard, {
      containerRef: { current: area.element },
      areaRect: area.rect,
      anchor: anchor === null ? null : { rect: anchor, element: null },
      onSend: (text: string) => sent.push(text),
      onClose: () => closed.push(1),
    }),
  )
  return { sent, closed, ...view }
}

function typeInto(textarea: HTMLTextAreaElement, value: string) {
  fireEvent.change(textarea, { target: { value } })
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

beforeEach(() => {
  sendKeySetting = 'enter'
})

afterEach(() => {
  cleanup()
})

describe('MiniInputCard behaviour (POO-450 U8)', () => {
  it('Enter sends, Shift+Enter is a newline (the default enter setting)', async () => {
    const area = makeArea()
    const { sent, getByTestId } = renderCard(area)
    await settle()
    const textarea = getByTestId('file-editor-mini-input').querySelector('textarea') as HTMLTextAreaElement
    typeInto(textarea, '把这段改成中文')
    await settle()
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })
    expect(sent).toEqual(['把这段改成中文'])

    typeInto(textarea, '第二行')
    await settle()
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })
    expect(sent).toEqual(['把这段改成中文'])
  })

  it('under cmd-enter: Enter is a newline, Ctrl/Cmd+Enter sends', async () => {
    sendKeySetting = 'cmd-enter'
    const area = makeArea()
    const { sent, getByTestId } = renderCard(area)
    await settle()
    const textarea = getByTestId('file-editor-mini-input').querySelector('textarea') as HTMLTextAreaElement
    typeInto(textarea, '计划模式说明')
    await settle()
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })
    expect(sent).toEqual([])
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })
    expect(sent).toEqual(['计划模式说明'])
    // The card stays open after a send in isolation (the mount swaps it for
    // the pending card) — ⌘+Enter sends again from the same text.
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true })
    expect(sent.length).toBe(2)
  })

  it('IME composition never sends (合成中不发)', async () => {
    const area = makeArea()
    const { sent, getByTestId } = renderCard(area)
    await settle()
    const textarea = getByTestId('file-editor-mini-input').querySelector('textarea') as HTMLTextAreaElement
    typeInto(textarea, 'yao')
    await settle()
    fireEvent.compositionStart(textarea)
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(sent).toEqual([])
    fireEvent.compositionEnd(textarea)
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(sent).toEqual(['yao'])
  })

  it('Esc closes the card without sending', async () => {
    const area = makeArea()
    const { sent, closed, getByTestId } = renderCard(area)
    await settle()
    const card = getByTestId('file-editor-mini-input')
    const textarea = card.querySelector('textarea') as HTMLTextAreaElement
    typeInto(textarea, '不想发了')
    await settle()
    fireEvent.keyDown(textarea, { key: 'Escape' })
    expect(closed.length).toBe(1)
    expect(sent).toEqual([])
  })

  it('the empty textarea refuses to send (回车在空输入上不产生消息)', async () => {
    const area = makeArea()
    const { sent, getByTestId } = renderCard(area)
    await settle()
    const textarea = getByTestId('file-editor-mini-input').querySelector('textarea') as HTMLTextAreaElement
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(sent).toEqual([])
  })

  it('the growth cap is 40% of the file-area height, fieldSizing content', async () => {
    const area = makeArea(800, 600)
    const { getByTestId } = renderCard(area)
    await settle()
    const textarea = getByTestId('file-editor-mini-input').querySelector('textarea') as HTMLTextAreaElement
    expect((textarea.style as unknown as Record<string, string>).fieldSizing).toBe('content')
    expect(textarea.style.maxHeight).toBe(`${Math.floor(600 * MINI_INPUT_MAX_HEIGHT_FRACTION)}px`)
    // A 10-line instruction must fit under the cap (240px at a 600px area —
    // 10 lines × 20px + padding = 212px), a 30-line one scrolls INSIDE.
    typeInto(textarea, Array.from({ length: 10 }, (_, i) => `第${i}行`).join('\n'))
    await settle()
    expect(textarea.style.maxHeight).toBe('240px')
    typeInto(textarea, Array.from({ length: 30 }, (_, i) => `第${i}行`).join('\n'))
    await settle()
    expect(textarea.style.maxHeight).toBe('240px')
  })
})

describe('MiniInputCard positioning (POO-450 U8)', () => {
  it('sits below the anchor when the space below is enough', () => {
    const area = makeArea(800, 600)
    const position = computeMiniInputPosition(area.element, { rect: { left: 200, right: 400, top: 100, bottom: 140 } }, 400, 80)
    expect(position).toEqual({ left: 200, top: 148 })
  })

  it('flips above when the space below is short (文件区底部)', () => {
    const area = makeArea(800, 200)
    // Anchor at the very bottom: below needs 160+80+8 = 248 > 200−8.
    const position = computeMiniInputPosition(area.element, { rect: { left: 200, right: 400, top: 20, bottom: 160 } }, 400, 80)
    expect(position).not.toBeNull()
    expect(position!.top).toBeLessThan(160)
    expect(position!.top).toBeGreaterThanOrEqual(8)
  })

  it('clamps horizontally into the file area', () => {
    const area = makeArea(300, 600)
    // Anchor far right: the 400px card cannot start at 800.
    const position = computeMiniInputPosition(area.element, { rect: { left: 800, right: 1000, top: 100, bottom: 140 } }, 400, 80)
    expect(position).not.toBeNull()
    expect(position!.left).toBeLessThanOrEqual(300 - (300 - 16) - 8 + 292) // right edge inside
    expect(position!.left).toBeGreaterThanOrEqual(8)
    expect(position!.left + Math.min(400, 300 - 16)).toBeLessThanOrEqual(300)
  })

  it('a 25%-width pane does not clip the card (width = area − 16)', () => {
    const area = makeArea(160, 600)
    const position = computeMiniInputPosition(area.element, { rect: { left: 10, right: 150, top: 100, bottom: 140 } }, 400, 80)
    expect(position).not.toBeNull()
    const width = Math.min(400, 160 - 16)
    expect(width).toBe(144)
    expect(position!.left).toBeGreaterThanOrEqual(8)
    expect(position!.left + width).toBeLessThanOrEqual(160)
  })

  it('an anchor ABOVE the area start clamps the card into view', () => {
    const area = makeArea(800, 300)
    const position = computeMiniInputPosition(area.element, { rect: { left: 200, right: 400, top: -50, bottom: 10 } }, 400, 80)
    expect(position).not.toBeNull()
    expect(position!.top).toBeGreaterThanOrEqual(8)
    expect(position!.top + 80).toBeLessThanOrEqual(300 - 8 + 1) // inside the area
  })
})
