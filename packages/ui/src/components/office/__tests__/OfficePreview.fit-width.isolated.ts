/**
 * POO-304 (U4 修复批 P1-6) — the 适合宽度 behavior on the REAL OfficePreview:
 *
 * - a document OPENS at 100% (定案 final-q5-a-office — the old onReady→
 *   fit-width opened a non-overflowing docx at 98%);
 * - fit-width only SHRINKS an actual overflow (a narrower document stays at
 *   100%);
 * - NO compounding: scrollWidth under CSS zoom is already the element's own
 *   natural width — the old `/ scaleRef.current` divided a second time, so
 *   repeated clicks walked 98%→95%→89%→78%→60% (measured in the review).
 *   Here scrollWidth is stubbed to the same constant regardless of scale —
 *   exactly the zoom-baked shape — and repeated clicks must hold the value.
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/office/__tests__/OfficePreview.fit-width.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}))

const React = await import('react')
const { createElement } = React

// --- docx-preview: paints one page section of a known natural width ---------
mock.module('docx-preview', () => ({
  renderAsync: async (
    _bytes: unknown,
    body: HTMLElement,
    _styleHost: HTMLElement,
    options: { className: string },
  ) => {
    body.innerHTML = `<div class="${options.className}-wrapper"><section class="${options.className}">文档第 1 页</section></div>`
  },
}))

// Only the docx kind is exercised here; keep the other lazy chunks inert.
mock.module('@extend-ai/react-xlsx', () => ({
  setWasmSource: () => {},
  useXlsxViewerController: () => ({ error: null, isLoading: true, sheets: [], tabs: [] }),
  XlsxViewer: () => createElement('div'),
}))
mock.module('@extend-ai/react-xlsx/duke_sheets_wasm_bg.wasm?url', () => ({
  default: 'data:application/wasm;base64,AAAA',
}))
mock.module('@aiden0z/pptx-renderer/browser', () => ({
  RECOMMENDED_ZIP_LIMITS: {},
  parseZipLazyMedia: async () => ({ files: [] }),
  buildPresentation: () => ({ width: 720, height: 405, slides: [] }),
  materializeSlideNodes: () => {},
  renderSlide: () => ({ element: createElement('div'), ready: Promise.resolve(), dispose: () => {} }),
}))

const { render, cleanup, fireEvent, waitFor } = await import('@testing-library/react')
const { OfficePreview } = await import('../OfficePreview')

afterEach(cleanup)

const baseProps = {
  kind: 'docx' as const,
  bytes: new Uint8Array([1, 2, 3]),
  fileName: '需求文档V2.3.docx',
  isDark: false,
  onOpenLink: () => {},
  onClose: () => {},
  onRenderFailed: () => {},
}

/** Stub the measured geometry: the scroll pane `clientWidth` and the content
 * `scrollWidth` (constant — the zoom-baked reading the real DOM gives). */
function stubGeometry(container: HTMLElement, clientWidth: number, scrollWidth: () => number): void {
  const scroll = container.querySelector('[data-testid="office-preview-scroll"]') as HTMLElement
  const content = container.querySelector('[data-testid="office-preview-content"]') as HTMLElement
  Object.defineProperty(scroll, 'clientWidth', { configurable: true, get: () => clientWidth })
  Object.defineProperty(content, 'scrollWidth', { configurable: true, get: scrollWidth })
}

async function renderDocx(): Promise<{ container: HTMLElement; getByTitle: ReturnType<typeof import('@testing-library/react')['getByTitle']> }> {
  const rendered = render(createElement(OfficePreview, baseProps))
  await waitFor(() => expect(rendered.getByTestId('office-docx-content')).toBeTruthy())
  return rendered
}

describe('OfficePreview 适合宽度', () => {
  it('opens at 100% — no auto fit on ready', async () => {
    const { container } = await renderDocx()
    expect(container.textContent ?? '').toContain('100%')
  })

  it('shrinks a real overflow to fit, WITHOUT compounding on repeated clicks', async () => {
    const { container, getByTitle } = await renderDocx()
    // 2000px content in a 1000px pane: (1000 - 16) / 2000 → 49%.
    stubGeometry(container, 1000, () => 2000)
    fireEvent.click(getByTitle('overlay.fitWidth'))
    expect(container.textContent ?? '').toContain('49%')
    // The second click reads the SAME zoom-baked scrollWidth — the scale must
    // hold (the old division recomputed 49% × 98% … and walked down).
    fireEvent.click(getByTitle('overlay.fitWidth'))
    fireEvent.click(getByTitle('overlay.fitWidth'))
    expect(container.textContent ?? '').toContain('49%')
    expect(container.textContent ?? '').not.toContain('48%')
    expect(container.textContent ?? '').not.toContain('47%')
  })

  it('leaves a non-overflowing document at 100%', async () => {
    const { container, getByTitle } = await renderDocx()
    stubGeometry(container, 1000, () => 800)
    fireEvent.click(getByTitle('overlay.fitWidth'))
    expect(container.textContent ?? '').toContain('100%')
  })
})
