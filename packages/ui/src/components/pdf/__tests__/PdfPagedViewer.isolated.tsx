/**
 * POO-449 U5 — PdfPagedViewer against a mocked react-pdf: the header's
 * page nav (‹ input / N › with disabled bounds), page jumping (buttons and
 * the numeric input with its revert rule), the TOC (entries + click jump +
 * toggle only when an outline exists), keyboard paging, and the viewer
 * restoring its page from viewer-state across remounts.
 *
 * Run per-file: `bun test ./packages/ui/src/components/pdf/__tests__/PdfPagedViewer.isolated.tsx`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

if (typeof (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver === 'undefined') {
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

// Review P1-2 ②-1: a CONTROLLABLE ResizeObserver (the passive stub above
// never fires) — the narrow-header cases feed the scroll column's clientWidth
// by hand, the same rect-model discipline OfficePreview.isolated documents.
// disconnect() drops the callback so unmounted viewers stop receiving fires.
const resizeCallbacks: Array<ResizeObserverCallback> = []
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  private readonly cb: ResizeObserverCallback
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb
    resizeCallbacks.push(cb)
  }
  observe() {}
  unobserve() {}
  disconnect() {
    const index = resizeCallbacks.indexOf(this.cb)
    if (index >= 0) resizeCallbacks.splice(index, 1)
  }
}
const fireResize = () => {
  for (const cb of [...resizeCallbacks]) cb([], {} as ResizeObserver)
}

// react-pdf stands-ins: Document fires the load-success with a FAKE doc
// proxy (numPages + outline + page viewport); Page echoes its props into
// the DOM so the tests can assert which page renders at which width.
let fakeOutline: Array<{ title: string; dest?: unknown; items?: unknown[] }> | null = null
let renderedPages: Array<{ pageNumber: number; width?: number }> = []

const { createElement, useEffect } = await import('react')
const FakePage = (props: { pageNumber: number; width?: number }) => {
  renderedPages.push({ pageNumber: props.pageNumber, width: props.width })
  return createElement('div', {
    'data-testid': 'pdf-fake-page',
    'data-page-number': String(props.pageNumber),
    'data-render-width': props.width == null ? 'natural' : String(props.width),
  })
}

function FakeDocument({ file, onLoadSuccess, onLoadError, children }: {
  file: unknown
  onLoadSuccess?: (doc: FakeDocProxy) => void
  onLoadError?: (error: Error) => void
  children?: unknown
}) {
  // Fire ONCE per mount (a body-level fire would re-fire on every parent
  // render and loop the viewer's doc state forever).
  useEffect(() => {
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      try {
        onLoadSuccess?.(makeFakeDoc())
      } catch (error) {
        onLoadError?.(error as Error)
      }
    })
    return () => { cancelled = true }
  }, [file])
  void onLoadSuccess
  void onLoadError
  return createElement('div', { 'data-testid': 'pdf-fake-document' }, children)
}

class FakeDocProxy {
  numPages = 3
  async getOutline() {
    return fakeOutline
  }
  async getPage(_pageNumber: number) {
    return {
      getViewport: ({ scale }: { scale: number }) => ({ width: 612 * scale, height: 792 * scale }),
    }
  }
  async getDestination(_id: string) {
    return [{ num: 3, gen: 0 }]
  }
  async getPageIndex({ num }: { num: number; gen: number }) {
    return num - 1
  }
}

function makeFakeDoc() {
  return new FakeDocProxy()
}

mock.module('react-pdf', () => ({
  __esModule: true,
  Document: FakeDocument,
  Page: FakePage,
  pdfjs: { GlobalWorkerOptions: { workerSrc: '' } },
}))
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))

const { render, screen, fireEvent, cleanup, waitFor, act } = await import('@testing-library/react')
const { setupI18n, i18n } = await import('@polo-ai/shared/i18n')
const { I18nextProvider } = await import('react-i18next')
const { ViewerStateKeyProvider } = await import('../../../context/viewer-state')
const { resetViewerStateForTests, writeViewerViewState, readViewerViewState } = await import('../../../lib/viewer-state')
const { PdfPagedViewer } = await import('../PdfPagedViewer')

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  resetViewerStateForTests()
  fakeOutline = null
  renderedPages = []
  setupI18n().changeLanguage('en')
})

afterEach(cleanup)

function mountViewer(props: Record<string, unknown> = {}, stateKey?: string) {
  const viewer = createElement(PdfPagedViewer, {
    filePath: '/tmp/guide.pdf',
    loadPdfData: async () => new Uint8Array([1, 2, 3]),
    onClose: () => {},
    ...props,
  })
  const wrapped = stateKey
    ? createElement(ViewerStateKeyProvider, { stateKey }, viewer)
    : viewer
  return render(createElement(I18nextProvider, { i18n }, wrapped))
}

describe('PdfPagedViewer (POO-449 U5)', () => {
  it('renders the paged header and starts at page 1 of N', async () => {
    mountViewer()
    await waitFor(() => expect(screen.getByTestId('pdf-page-total').textContent).toContain('3'))

    expect(screen.getByTestId('pdf-viewer')).toBeTruthy()
    expect(screen.getByTestId('pdf-page-input')).toBeTruthy()
    expect((screen.getByTestId('pdf-page-input') as HTMLInputElement).value).toBe('1')
    expect((screen.getByTestId('pdf-prev') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('pdf-next') as HTMLButtonElement).disabled).toBe(false)
  })

  it('jumps with the arrows and disables them at the bounds', async () => {
    mountViewer()
    await waitFor(() => expect(screen.getByTestId('pdf-page-total').textContent).toContain('3'))

    fireEvent.click(screen.getByTestId('pdf-next'))
    expect((screen.getByTestId('pdf-page-input') as HTMLInputElement).value).toBe('2')

    fireEvent.click(screen.getByTestId('pdf-next'))
    expect((screen.getByTestId('pdf-next') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('pdf-prev') as HTMLButtonElement).disabled).toBe(false)

    fireEvent.click(screen.getByTestId('pdf-prev'))
    expect((screen.getByTestId('pdf-page-input') as HTMLInputElement).value).toBe('2')
  })

  it('jumps via the page input; a bad value reverts to the current page', async () => {
    mountViewer()
    await waitFor(() => expect(screen.getByTestId('pdf-page-total').textContent).toContain('3'))

    const input = screen.getByTestId('pdf-page-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: '3' } })
    fireEvent.blur(input)
    expect(input.value).toBe('3')

    fireEvent.change(input, { target: { value: '99' } })
    fireEvent.blur(input)
    expect(input.value).toBe('3')

    fireEvent.change(input, { target: { value: '0' } })
    fireEvent.blur(input)
    expect(input.value).toBe('3')
  })

  it('pages with ←/→/Home/End when focus is inside the viewer', async () => {
    mountViewer()
    await waitFor(() => expect(screen.getByTestId('pdf-page-total').textContent).toContain('3'))

    const viewer = screen.getByTestId('pdf-viewer')
    fireEvent.keyDown(viewer, { key: 'ArrowRight' })
    expect((screen.getByTestId('pdf-page-input') as HTMLInputElement).value).toBe('2')
    fireEvent.keyDown(viewer, { key: 'End' })
    expect((screen.getByTestId('pdf-page-input') as HTMLInputElement).value).toBe('3')
    fireEvent.keyDown(viewer, { key: 'Home' })
    expect((screen.getByTestId('pdf-page-input') as HTMLInputElement).value).toBe('1')
    fireEvent.keyDown(viewer, { key: 'PageDown' })
    expect((screen.getByTestId('pdf-page-input') as HTMLInputElement).value).toBe('2')
  })

  it('shows the TOC toggle only when an outline exists; entries jump pages', async () => {
    // No outline → no toggle, no panel.
    fakeOutline = null
    const noToc = mountViewer()
    await waitFor(() => expect(screen.getByTestId('pdf-page-total').textContent).toContain('3'))
    expect(screen.queryByTestId('pdf-toc-toggle')).toBeNull()
    noToc.unmount()

    // A named destination entry resolving to page 3.
    fakeOutline = [
      { title: 'Intro', dest: [{ num: 1, gen: 0 }] },
      { title: 'Details', dest: 'chapter-details' },
    ]
    mountViewer()
    await waitFor(() => expect(screen.getByTestId('pdf-toc-toggle')).toBeTruthy())

    fireEvent.click(screen.getByTestId('pdf-toc-toggle'))
    const toc = screen.getByTestId('pdf-toc')
    expect(toc).toBeTruthy()
    expect(screen.getByTestId('pdf-toc-item-0').textContent).toContain('Intro')
    expect(screen.getByTestId('pdf-toc-item-1').textContent).toContain('Details')

    // The named dest resolves through getDestination → getPageIndex → page 3.
    fireEvent.click(screen.getByTestId('pdf-toc-item-1'))
    expect((screen.getByTestId('pdf-page-input') as HTMLInputElement).value).toBe('3')
  })

  it('renders one <Page> at a time for the current page', async () => {
    mountViewer()
    await waitFor(() => expect(screen.getByTestId('pdf-page-total').textContent).toContain('3'))
    fireEvent.click(screen.getByTestId('pdf-next'))

    const pages = screen.getAllByTestId('pdf-fake-page')
    expect(pages).toHaveLength(1)
    expect(pages[0]?.getAttribute('data-page-number')).toBe('2')
  })

  it('restores the persisted page across a remount under the same state key', async () => {
    writeViewerViewState('viewer-key', { pageNumber: 2 })

    const first = mountViewer({}, 'viewer-key')
    await waitFor(() => expect(screen.getByTestId('pdf-page-total').textContent).toContain('3'))
    expect((screen.getByTestId('pdf-page-input') as HTMLInputElement).value).toBe('2')
    first.unmount()

    // A different key (a different file bucket) starts at page 1.
    mountViewer({ filePath: '/tmp/other.pdf' }, 'other-key')
    await waitFor(() => expect(screen.getByTestId('pdf-page-total').textContent).toContain('3'))
    expect((screen.getByTestId('pdf-page-input') as HTMLInputElement).value).toBe('1')
  })

  it('persists page navigation into the viewer-state bucket', async () => {
    mountViewer({}, 'capture-key')
    await waitFor(() => expect(screen.getByTestId('pdf-page-total').textContent).toContain('3'))
    fireEvent.click(screen.getByTestId('pdf-next'))
    await act(async () => { await flush() })
    expect(readViewerViewState('capture-key')?.pageNumber).toBe(2)
  })

  it('shows the localized load-failed banner with retry when the bytes fail', async () => {
    mountViewer({ loadPdfData: async () => { throw new Error('disk gone') } })
    await waitFor(() => expect(screen.getByTestId('pdf-viewer-retry')).toBeTruthy())
    // overlay.loadFailed + loadPdfFailedDetail copy.
    expect(screen.getByText('Load Failed')).toBeTruthy()
    expect(screen.getByText(/disk gone/)).toBeTruthy()
  })
})

// ── review P1-2 ②-1: the PDF header's narrow tiers ──────────────────────────
//
// happy-dom does no layout — the GEOMETRY side is the repo's rect-model
// convention (BrowserAreaTabStrip.layout / OfficePreview.isolated): constant
// intrinsic widths from the class names, coupled to the mounted DOM facts.
// The REAL rect assertions at 240px run in the poo449 e2e harness (UEV-15's
// PDF leg, real Chromium layout).
describe('PdfPagedViewer 窄栏头部 (review P1-2 ②-1)', () => {
  /** Feed the scroll column's clientWidth (the header's measured width) and
   * fire the observer — the viewer re-renders its header tiers. */
  async function feedPaneWidth(width: number) {
    const scroll = document.querySelector('[data-testid="pdf-viewer"] .min-h-0.flex-1.overflow-auto') as HTMLElement | null
    expect(scroll).toBeTruthy()
    Object.defineProperty(scroll, 'clientWidth', { configurable: true, get: () => width })
    fireResize()
    await act(async () => { await flush() })
  }

  it('240px floor: total dropped, zoom goes mini (−/+ only), the shrink-0 content fits the line', async () => {
    mountViewer()
    await waitFor(() => expect(screen.getByTestId('pdf-page-total')).toBeTruthy())
    await feedPaneWidth(240)

    // Tier: the pill loses 「/ N」 and the zoom loses its menu — steps remain.
    await waitFor(() => expect(screen.queryByTestId('pdf-page-total')).toBeNull())
    expect(screen.queryByTestId('viewer-zoom-menu-toggle')).toBeNull()
    expect(screen.getByTestId('viewer-zoom-out')).toBeTruthy()
    expect(screen.getByTestId('viewer-zoom-in')).toBeTruthy()
    expect(screen.getByTestId('pdf-page-input')).toBeTruthy()
    const close = screen.getByTitle('Close (Esc)')

    // Rect model: pill (px-1 8 + arrows 24×2 + input 36 + gaps 2×2) +
    // mini zoom (28+1+28) + close (p-1.5×2 + 16 icon) + the two gap-2 gaps,
    // against the line minus the header's px-3.
    const pill = 8 + 24 + 36 + 24 + 4
    const zoomMini = 28 + 1 + 28
    const closeButton = 28
    const rightSide = pill + zoomMini + closeButton + 8 + 8
    expect(rightSide).toBeLessThanOrEqual(240 - 24)
    // The close button stays inside the viewer root (the e2e UEV-15 PDF leg
    // asserts the real rect at this width).
    expect(screen.getByTestId('pdf-viewer').contains(close)).toBe(true)
  })

  it('306px: pill-narrow tier — total stays out, the compact zoom middle returns', async () => {
    mountViewer()
    await waitFor(() => expect(screen.getByTestId('pdf-page-total')).toBeTruthy())
    await feedPaneWidth(306)

    await waitFor(() => expect(screen.queryByTestId('pdf-page-total')).toBeNull())
    expect(screen.getByTestId('viewer-zoom-menu-toggle')).toBeTruthy()
    const middle = screen.getByTestId('viewer-zoom-menu-toggle')
    expect(middle.className).toContain('min-w-[56px]')
    expect(middle.className).not.toContain('min-w-[84px]')
    const close = screen.getByTitle('Close (Esc)')

    // Rect model: pill 96 + compact zoom (28+1+56+1+28) + close + gaps.
    const pill = 8 + 24 + 36 + 24 + 4
    const zoomCompact = 28 + 1 + 56 + 1 + 28
    const rightSide = pill + zoomCompact + 28 + 8 + 8
    expect(rightSide).toBeLessThanOrEqual(306 - 24)
    expect(screen.getByTestId('pdf-viewer').contains(close)).toBe(true)
  })

  it('above the pill threshold the full header returns (total + normal middle)', async () => {
    mountViewer()
    await waitFor(() => expect(screen.getByTestId('pdf-page-total')).toBeTruthy())
    await feedPaneWidth(360)

    await waitFor(() => expect(screen.getByTestId('pdf-page-total').textContent).toContain('3'))
    expect(screen.getByTestId('viewer-zoom-menu-toggle').className).toContain('min-w-[84px]')
    // aria-label mirrors the title's full 「N / M」 text (②偏离条件 3).
    expect(screen.getByTestId('pdf-page-input').parentElement?.getAttribute('aria-label')).toContain('1')
  })
})
