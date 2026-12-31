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
const { createViewerChromeRegistry, ViewerChromeProvider, ViewerChromeOutlet, useViewerChromeLayout } = await import('../../overlay/viewer-chrome')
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

// ── POO-585 (U6): the tabbed-host chrome mount — a scoped registry + outlet
// wrap the viewer, exactly the shape the U10 hosts wire. ────────────────────
function mountViewerInChromeHost(
  registry: ReturnType<typeof createViewerChromeRegistry>,
  props: Record<string, unknown> = {},
) {
  const viewer = createElement(PdfPagedViewer, {
    filePath: '/tmp/guide.pdf',
    loadPdfData: async () => new Uint8Array([1, 2, 3]),
    onClose: () => {},
    ...props,
  })
  return render(
    createElement(I18nextProvider, { i18n },
      createElement(ViewerChromeProvider, { registry },
        createElement(ViewerChromeOutlet, { registry }),
        viewer,
      ),
    ),
  )
}

function chromeOutlet(): HTMLElement {
  const outlet = document.querySelector('[data-testid="browser-area-row2-controls"]') as HTMLElement | null
  expect(outlet).toBeTruthy()
  return outlet!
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

// ── POO-585 (U6): inside a tabbed host (a scoped registry above) the header
// is NOT rendered — the controls portal into the second row's outlet, the
// host's layout ladder drives the forms, and Main's zoom nudges step the
// SAME gear table (never replaying pre-mount requests, plan §8-③).
describe('PdfPagedViewer 页签第二行接入 (POO-585 U6)', () => {
  it('caps ping-pong regression (复查 #185): an inline headerExtra element under a layout-subscribing parent must NOT loop the caps effect', async () => {
    // Pre-fix shape: the parent re-renders on every registry emission (the
    // layout hook), recreating the inline `<headerExtra />` element; the
    // viewer's caps memo depended on that ELEMENT, so every render re-ran the
    // caps effect — cleanup publishes ZERO (emit) → subscribers re-render →
    // setup republishes (emit) → … up to React's nested-update limit.
    const registry = createViewerChromeRegistry()
    let renders = 0
    const Parent = () => {
      useViewerChromeLayout()
      renders += 1
      return createElement(PdfPagedViewer, {
        filePath: '/tmp/guide.pdf',
        loadPdfData: async () => new Uint8Array([1, 2, 3]),
        onClose: () => {},
        headerExtra: createElement('div', { 'data-testid': 'pdf-quiet-marker' }, 'AI 3'),
      })
    }
    const view = render(createElement(I18nextProvider, { i18n },
      createElement(ViewerChromeProvider, { registry },
        createElement(ViewerChromeOutlet, { registry }),
        createElement(Parent),
      ),
    ))
    await waitFor(() => expect(screen.getByTestId('pdf-fake-page')).toBeTruthy())
    expect(registry.getCaps().marker).toBe(true)
    await flush()
    await flush()
    // A healthy mount settles: a handful of renders, not a nested-update storm.
    expect(renders).toBeLessThan(30)
    view.unmount()
  })

  it('chrome mode: no self header — page nav + zoom portal into the row outlet', async () => {
    const registry = createViewerChromeRegistry()
    mountViewerInChromeHost(registry)
    await waitFor(() => expect(screen.getByTestId('pdf-page-input')).toBeTruthy())

    // The self header is gone (close button + badges live in the tab strip / row 1).
    expect(screen.queryByTitle('Close (Esc)')).toBeNull()
    expect(screen.queryByText('PDF')).toBeNull()
    // The controls teleported into the outlet; the default (pre-ladder)
    // layout keeps the page total and the full zoom middle.
    const outlet = chromeOutlet()
    expect(outlet.contains(screen.getByTestId('pdf-prev'))).toBe(true)
    expect(outlet.contains(screen.getByTestId('pdf-next'))).toBe(true)
    expect(outlet.contains(screen.getByTestId('viewer-zoom'))).toBe(true)
    expect(screen.getByTestId('pdf-page-total')).toBeTruthy()
    expect(screen.getByTestId('viewer-zoom-menu-toggle')).toBeTruthy()
  })

  it('publishes caps: the quiet marker rides headerExtra (and stays in the row), the outline toggle is the one labeled toggle', async () => {
    fakeOutline = [{ title: 'Intro', dest: [{ num: 1, gen: 0 }] }]
    const registry = createViewerChromeRegistry()
    const view = mountViewerInChromeHost(registry, {
      headerExtra: createElement('div', { 'data-testid': 'pdf-quiet-marker' }, 'AI 3'),
    })
    await waitFor(() => expect(screen.getByTestId('pdf-page-input')).toBeTruthy())

    // Caps publish through a post-mount effect: page-input 就位 ≠ caps 已发布，
    // gate 负载下两者间会慢一拍（gate 实测断言提前拿到旧 caps 假红）——等 caps
    // 到位再断言，语义不变。
    const expectedCaps = {
      marker: true,
      toggleCount: 1,
      toggleLabeled: true,
      pageNav: true,
      zoom: true,
      editChips: false,
      editToggle: false,
    }
    await waitFor(() => expect(registry.getCaps()).toEqual(expectedCaps))
    // The marker renders INSIDE the portal (the row), not a self header.
    expect(chromeOutlet().contains(screen.getByTestId('pdf-quiet-marker'))).toBe(true)
    expect(chromeOutlet().contains(screen.getByTestId('pdf-toc-toggle'))).toBe(true)
    view.unmount()

    // No outline → no toggle in the caps (the budget must not reserve for it).
    fakeOutline = null
    const bare = createViewerChromeRegistry()
    const bareView = mountViewerInChromeHost(bare)
    await waitFor(() => expect(bareView.getByTestId('pdf-fake-document')).toBeTruthy())
    // 同上：等 caps 发布到位再断言（发布是 post-mount effect）。
    await waitFor(() => expect(bare.getCaps().toggleCount).toBe(0))
    expect(bare.getCaps().marker).toBe(false)
    bareView.unmount()
    // Unmount resets to zero caps — a gone viewer reserves no row budget.
    expect(bare.getCaps()).toEqual({
      marker: false, toggleCount: 0, toggleLabeled: false, pageNav: false, zoom: false, editChips: false, editToggle: false,
    })
  })

  it('zoom nudges: only post-mount requests step the gear table (no replay); 复原 = fit-width', async () => {
    const registry = createViewerChromeRegistry()
    // A nudge fired BEFORE the viewer mounts…
    act(() => { registry.requestZoom('zoomIn') })
    mountViewerInChromeHost(registry)
    await waitFor(() => expect(screen.getByTestId('pdf-fake-page')).toBeTruthy())
    // …is NOT replayed: the viewer stays at fit-width (unmeasured container →
    // natural page width, the middle label names the fit).
    expect(screen.getByTestId('pdf-fake-page').getAttribute('data-render-width')).toBe('natural')
    expect(screen.getByTestId('viewer-zoom-menu-toggle').textContent).toContain('Fit width')

    // A real nudge steps ONE gear relative to the effective zoom (1 → 110%).
    act(() => { registry.requestZoom('zoomIn') })
    await waitFor(() => expect(screen.getByTestId('viewer-zoom-menu-toggle').textContent).toContain('110%'))
    expect(screen.getByTestId('pdf-fake-page').getAttribute('data-render-width')).toBe('673.2')

    // 复原 (plan §1-③): zoomReset returns the viewer to fit-width.
    act(() => { registry.requestZoom('zoomReset') })
    await waitFor(() => expect(screen.getByTestId('viewer-zoom-menu-toggle').textContent).toContain('Fit width'))
    expect(screen.getByTestId('pdf-fake-page').getAttribute('data-render-width')).toBe('natural')
  })

  it('the host layout ladder drives the row forms: stage-5 forms hide total, menu and toggles', async () => {
    fakeOutline = [{ title: 'Intro', dest: [{ num: 1, gen: 0 }] }]
    const registry = createViewerChromeRegistry()
    mountViewerInChromeHost(registry)
    await waitFor(() => expect(screen.getByTestId('pdf-toc-toggle')).toBeTruthy())
    expect(screen.getByTestId('pdf-page-total')).toBeTruthy()

    act(() => {
      registry.setLayout({
        showSource: false, showToggles: false, showPageTotal: false, zoomForm: 'mini',
        markerForm: 'compact', editToggleForm: 'icon', showSaveStatus: false, syncChipCompact: true,
      })
    })
    await waitFor(() => expect(screen.queryByTestId('pdf-page-total')).toBeNull())
    expect(screen.queryByTestId('viewer-zoom-menu-toggle')).toBeNull()
    expect(screen.queryByTestId('pdf-toc-toggle')).toBeNull()
    // The step pair survives the narrowest tier.
    expect(screen.getByTestId('viewer-zoom-out')).toBeTruthy()
    expect(screen.getByTestId('viewer-zoom-in')).toBeTruthy()
    expect(screen.getByTestId('pdf-page-input')).toBeTruthy()
  })

  it('the scroll column width feeds registry.setWidth (silent bookkeeping, no crash)', async () => {
    const registry = createViewerChromeRegistry()
    mountViewerInChromeHost(registry)
    await waitFor(() => expect(screen.getByTestId('pdf-page-input')).toBeTruthy())
    const scroll = document.querySelector('[data-testid="pdf-viewer"] .min-h-0.flex-1.overflow-auto') as HTMLElement | null
    expect(scroll).toBeTruthy()
    Object.defineProperty(scroll, 'clientWidth', { configurable: true, get: () => 430 })
    expect(() => act(() => { fireResize() })).not.toThrow()
  })
})
