/**
 * POO-450 U8 — OfficeXlsxContent.selection.isolated: the selection adapter
 * over a CONTROLLED library controller (react-xlsx is mocked — the real
 * worker engine is covered by OfficeXlsxContent.controller.isolated).
 *
 * - idle (no host): no FileSelection ever reaches a context, no markers
 *   (UEE-33);
 * - `selectedRangeAddress` + parsed `selection` → the context captures
 *   `FileSelection{kind:'xlsx', sheetName, range}` with the display values
 *   of the covered cells (≤50 cap);
 * - the SAME selection re-emitted through a controller identity change does
 *   not bump the selection version (no re-render loop);
 * - a cleared grid selection (null) clears the context selection.
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/office/__tests__/OfficeXlsxContent.selection.isolated.tsx`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const React = await import('react')
const { createElement } = React
const { render, cleanup, act } = await import('@testing-library/react')

// --- the controlled controller ---------------------------------------------
let controlledController: Record<string, unknown> = {}
let controllerReads = 0

mock.module('@extend-ai/react-xlsx', () => ({
  setWasmSource: () => {},
  useXlsxViewerController: () => {
    controllerReads += 1
    return controlledController
  },
  XlsxViewer: () => createElement('div', { 'data-testid': 'xlsx-viewer-stub' }),
}))

// The engine preparation (worker text + wasm bytes) must succeed for the
// inner view to mount — answer both fetches with dummies.
const realFetch = globalThis.fetch
;(globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL) => {
  const url = String(input)
  if (url.includes('xlsx-worker')) {
    return new Response('/* stub worker */', { status: 200 })
  }
  return new Response(new Uint8Array([0, 1, 2, 3]).buffer as ArrayBuffer, { status: 200 })
}) as typeof fetch

const { FileEditorViewerContextProvider } = await import('../../file-editor')
type FileEditorViewerController = import('../../file-editor').FileEditorViewerController
type FileSelection = import('../../file-editor').FileSelection
const { default: OfficeXlsxContent } = await import('../OfficeXlsxContent')

interface ProbeController extends FileEditorViewerController {
  updates: Array<{ selection: FileSelection | null }>
}

function makeController(): ProbeController {
  const updates: Array<{ selection: FileSelection | null }> = []
  let current: FileSelection | null = null
  return {
    realPath: '/tmp/book.xlsx',
    fileName: 'book.xlsx',
    selectionAllowed: true,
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

function installControllerState(overrides: Record<string, unknown> = {}) {
  controlledController = {
    error: null,
    isLoading: false,
    sheets: [{ name: 'Sheet1' }],
    selection: { start: { row: 0, col: 0 }, end: { row: 1, col: 1 } },
    selectedRangeAddress: 'A1:B2',
    activeTab: { id: 't1', index: 0, kind: 'sheet', name: '预算表' },
    tabs: [{ id: 't1', index: 0, kind: 'sheet', name: '预算表' }],
    activeTabIndex: 0,
    getCellDisplayValue: (cell?: { row: number; col: number } | null) =>
      cell ? `r${cell.row}c${cell.col}` : '',
    ...overrides,
  }
}

beforeEach(() => {
  controllerReads = 0
  installControllerState()
})

afterEach(() => {
  cleanup()
})

describe('XLSX selection adapter (POO-450 U8)', () => {
  it('idle (no host): nothing records and no selection markers render', async () => {
    const { container } = render(createElement(OfficeXlsxContent, {
      bytes: new Uint8Array([1]),
      fileName: 'book.xlsx',
      isDark: false,
      onOpenLink: () => {},
      onReady: () => {},
      onFailed: () => {},
    }))
    await act(async () => {})
    expect(container.querySelector('[data-testid="xlsx-viewer-stub"]')).toBeTruthy()
    expect(container.querySelectorAll('[data-file-editor]').length).toBe(0)
  })

  it('the watched controller selection reduces to an xlsx FileSelection with cell display values', async () => {
    const controller = makeController()
    render(
      createElement(
        FileEditorViewerContextProvider,
        { value: controller as never },
        createElement(OfficeXlsxContent, {
          bytes: new Uint8Array([1]),
          fileName: 'book.xlsx',
          isDark: false,
          onOpenLink: () => {},
          onReady: () => {},
          onFailed: () => {},
        }),
      ),
    )
    await act(async () => {})

    expect(controller.updates.length).toBe(1)
    const selection = controller.updates[0]!.selection
    expect(selection).toBeTruthy()
    expect(selection!.format).toBe('xlsx')
    expect(selection!.anchor.kind).toBe('xlsx')
    if (selection!.anchor.kind === 'xlsx') {
      expect(selection!.anchor.sheetName).toBe('预算表')
      expect(selection!.anchor.range).toBe('A1:B2')
    }
    // text = 各格显示值 (2×2 range → 4 cells, row-major)
    expect(selection!.text).toBe('r0c0\nr0c1\nr1c0\nr1c1')
    expect(selection!.locate.sheet).toBe('预算表')
    expect(selection!.locate.range).toBe('A1:B2')
  })

  it('a controller identity change with the SAME selection does not re-emit (no loop)', async () => {
    const controller = makeController()
    render(
      createElement(
        FileEditorViewerContextProvider,
        { value: controller as never },
        createElement(OfficeXlsxContent, {
          bytes: new Uint8Array([1]),
          fileName: 'book.xlsx',
          isDark: false,
          onOpenLink: () => {},
          onReady: () => {},
          onFailed: () => {},
        }),
      ),
    )
    await act(async () => {})
    expect(controller.updates.length).toBe(1)
    // A re-render where the controller identity changed but the values did not:
    const render2 = render(
      createElement(
        FileEditorViewerContextProvider,
        { value: controller as never },
        createElement(OfficeXlsxContent, {
          bytes: new Uint8Array([1]),
          fileName: 'book.xlsx',
          isDark: false,
          onOpenLink: () => {},
          onReady: () => {},
          onFailed: () => {},
        }),
      ),
    )
    void render2
    await act(async () => {})
    expect(controller.updates.length).toBe(1)
  })

  it('a cleared grid selection clears the context selection', async () => {
    const controller = makeController()
    render(
      createElement(
        FileEditorViewerContextProvider,
        { value: controller as never },
        createElement(OfficeXlsxContent, {
          bytes: new Uint8Array([1]),
          fileName: 'book.xlsx',
          isDark: false,
          onOpenLink: () => {},
          onReady: () => {},
          onFailed: () => {},
        }),
      ),
    )
    await act(async () => {})
    expect(controller.updates.length).toBe(1)
    installControllerState({ selection: null, selectedRangeAddress: null })
    // A controller identity change rides a re-render (as in the library).
    render(
      createElement(
        FileEditorViewerContextProvider,
        { value: controller as never },
        createElement(OfficeXlsxContent, {
          bytes: new Uint8Array([1]),
          fileName: 'book.xlsx',
          isDark: false,
          onOpenLink: () => {},
          onReady: () => {},
          onFailed: () => {},
        }),
      ),
    )
    await act(async () => {})
    expect(controller.updates.length).toBe(2)
    expect(controller.updates[1]!.selection).toBeNull()
  })

  it('the cell text caps at 50 cells', async () => {
    const controller = makeController()
    // A 8×10 = 80-cell range → exactly 50 display values.
    installControllerState({
      selection: { start: { row: 0, col: 0 }, end: { row: 7, col: 9 } },
      selectedRangeAddress: 'A1:J8',
      getCellDisplayValue: (cell?: { row: number; col: number } | null) =>
        cell ? `v${cell.row}-${cell.col}` : '',
    })
    render(
      createElement(
        FileEditorViewerContextProvider,
        { value: controller as never },
        createElement(OfficeXlsxContent, {
          bytes: new Uint8Array([1]),
          fileName: 'book.xlsx',
          isDark: false,
          onOpenLink: () => {},
          onReady: () => {},
          onFailed: () => {},
        }),
      ),
    )
    await act(async () => {})
    const selection = controller.updates[0]!.selection
    expect(selection!.text.split('\n').length).toBe(50)
  })
})
