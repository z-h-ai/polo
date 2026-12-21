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
