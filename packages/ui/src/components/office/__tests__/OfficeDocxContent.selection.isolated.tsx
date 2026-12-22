/**
 * POO-450 U8 — OfficeDocxContent.selection.isolated: the selection adapter
 * over the COMMITTED real fixture `probe-docx.docx` rendered through the REAL
 * docx-preview.
 *
 * - idle (no host): the rendered document stays marker-free (UEE-33);
 * - a non-collapsed DOM selection inside a rendered paragraph captures
 *   `FileSelection{kind:'docx', contextBefore?, contextAfter?}` with
 *   text = the selected words — the TEXT-based anchor (plan 机制 2: docx-
 *   preview 拆跨页段落，段落下标不可靠);
 * - a collapsed selection (clicking the mini input) records nothing.
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/office/__tests__/OfficeDocxContent.selection.isolated.tsx`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

if (typeof window === 'undefined') GlobalRegistrator.register()

// --- the REAL fixture bytes --------------------------------------------------
const FIXTURE_PATH = fileURLToPath(
  new URL('../../../../../../apps/electron/e2e/poo304-file-preview/fixtures/probe-docx.docx', import.meta.url),
)
const DOC_BYTES = new Uint8Array(readFileSync(FIXTURE_PATH))

const React = await import('react')
const { createElement } = React
const { render, cleanup, act, waitFor } = await import('@testing-library/react')
const { default: OfficeDocxContent } = await import('../OfficeDocxContent')
const { FileEditorViewerContextProvider } = await import('../../file-editor')
type FileEditorViewerController = import('../../file-editor').FileEditorViewerController
type FileSelection = import('../../file-editor').FileSelection

interface ProbeController extends FileEditorController {
  updates: Array<{ selection: FileSelection | null }>
}
interface FileEditorController extends FileEditorViewerController {}

function makeController(options: { selectionAllowed?: boolean } = {}): ProbeController {
  const updates: Array<{ selection: FileSelection | null }> = []
  let current: FileSelection | null = null
  return {
    realPath: '/tmp/probe.docx',
    fileName: 'probe.docx',
    selectionAllowed: options.selectionAllowed ?? true,
    get currentSelection() { return current },
    get selectionVersion() { return updates.length },
    setSelection(selection: FileSelection) {
      current = selection
      updates.push({ selection })
    },
    clearSelection() {
      current = null
      updates.push({ selection: null })
    },
    updates,
  } as ProbeController
}

function renderDoc(controller: FileEditorViewerController | null) {
  const rendered = render(
    createElement(
      FileEditorViewerContextProvider,
      { value: controller as never },
      createElement(OfficeDocxContent, {
        bytes: DOC_BYTES,
        fileName: 'probe.docx',
        isDark: false,
        onOpenLink: () => {},
        onReady: () => {},
        onFailed: (error: unknown) => {
          throw error
        },
      }),
    ),
  )
  return rendered
}

/** Select `count` characters starting at `offset` inside a rendered <p>,
 * mirroring what a user drag-selection produces (window selection + a real
 * Range), then fire the selectionchange event the adapter listens to. */
function selectInParagraph(paragraph: HTMLElement, offset: number, count: number): { selected: string; before: string; after: string } {
  const walker = document.createTreeWalker(paragraph, window.NodeFilter.SHOW_TEXT)
  let remaining = offset
  let startNode: Text | null = null
  let startOffset = 0
  while (walker.nextNode()) {
    const textNode = walker.currentNode as Text
    const length = (textNode.textContent ?? '').length
    if (remaining <= length) {
      startNode = textNode
      startOffset = remaining
      break
    }
    remaining -= length
  }
  if (!startNode) throw new Error('offset beyond paragraph text')
  const endWalker = document.createTreeWalker(paragraph, window.NodeFilter.SHOW_TEXT)
  let endRemaining = offset + count
  let endNode: Text | null = null
  let endOffset = 0
  while (endWalker.nextNode()) {
    const textNode = endWalker.currentNode as Text
    const length = (textNode.textContent ?? '').length
    if (endRemaining <= length) {
      endNode = textNode
      endOffset = endRemaining
      break
    }
    endRemaining -= length
  }
  if (!endNode) throw new Error('count beyond paragraph text')
  const range = document.createRange()
  range.setStart(startNode, startOffset)
  range.setEnd(endNode, endOffset)
  const domSelection = window.getSelection()!
  domSelection.removeAllRanges()
  domSelection.addRange(range)
  const paragraphText = paragraph.textContent ?? ''
  return {
    selected: domSelection.toString(),
    before: paragraphText.slice(0, offset),
    after: paragraphText.slice(offset + count),
  }
}

beforeEach(() => {})

afterEach(() => {
  cleanup()
  window.getSelection()?.removeAllRanges()
})

describe('DOCX selection adapter over the real probe-docx fixture (POO-450 U8)', () => {
  it('idle (no host): the rendered document stays marker-free and nothing records (UEE-33)', async () => {
    const { container } = renderDoc(null)
    await waitFor(() => expect(container.querySelector('p')).toBeTruthy())
    const paragraph = container.querySelector('p') as HTMLElement
    expect(paragraph.textContent).toBeTruthy()
    // addRange fires selectionchange natively (happy-dom mirrors Chromium).
    selectInParagraph(paragraph, 0, 3)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.querySelectorAll('[data-file-editor]').length).toBe(0)
  })

  it('a selection inside a paragraph captures text + context windows into the context', async () => {
    const controller = makeController()
    const { container } = renderDoc(controller)
    await waitFor(() => expect(container.querySelector('p')).toBeTruthy())
    const paragraph = container.querySelector('p') as HTMLElement
    const text = paragraph.textContent ?? ''
    expect(text.length).toBeGreaterThan(6)
    const offset = 2
    const count = 4
    const windowed = selectInParagraph(paragraph, offset, count)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    // One event per native selectionchange fire (≥1 across engines); the
    // LAST record is the selection.
    expect(controller.updates.length).toBeGreaterThanOrEqual(1)
    const selection = controller.updates[controller.updates.length - 1]!.selection
    expect(selection).toBeTruthy()
    expect(selection!.format).toBe('docx')
    expect(selection!.anchor.kind).toBe('docx')
    expect(selection!.text).toBe(windowed.selected)
    expect(selection!.text.length).toBe(count)
    if (selection!.anchor.kind === 'docx') {
      expect(selection!.anchor.contextBefore).toBe(windowed.before.slice(Math.max(0, offset - 80), offset))
      expect(selection!.anchor.contextAfter).toBe(windowed.after.slice(0, 80))
    }
  })

  it('a collapsed selection records nothing (the live selection survives for the card)', async () => {
    const controller = makeController()
    const { container } = renderDoc(controller)
    await waitFor(() => expect(container.querySelector('p')).toBeTruthy())
    const paragraph = container.querySelector('p') as HTMLElement
    await act(async () => {
      selectInParagraph(paragraph, 0, 3)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(controller.updates.length).toBeGreaterThanOrEqual(1)
    const recorded = controller.updates.length
    // Collapse (what focusing the card does to the DOCUMENT selection) — the
    // adapter must NOT clear: the captured selection survives until Esc.
    window.getSelection()?.removeAllRanges()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(controller.updates.length).toBe(recorded)
    expect(controller.updates[controller.updates.length - 1]!.selection).not.toBeNull()
  })
})
