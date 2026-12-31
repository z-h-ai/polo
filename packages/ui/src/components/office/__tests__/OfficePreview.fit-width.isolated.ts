/**
 * POO-304 (U4 修复批 P1-6 / U4b 复查 阻塞 2) — the 适合宽度 behavior on the
 * REAL OfficePreview:
 *
 * - a document OPENS at 100% (定案 final-q5-a-office — the old onReady→
 *   fit-width opened a non-overflowing docx at 98%);
 * - fit-width only SHRINKS an actual overflow of the SCROLL CONTAINER, and it
 *   never zooms IN;
 * - NO compounding on repeated clicks (the fitted document no longer
 *   overflows, so the next click is a no-op).
 *
 * Geometry stub (U4b 复查): the component measures the SCROLL CONTAINER — it
 * carries no zoom, so its scrollWidth is the zoomed wrapper's OUTER width.
 * The stub models the real `w-fit min-w-full` DOM shape: natural width × the
 * CURRENT zoom (read back from the content's inline zoom style), never below
 * the pane itself. The old stub pinned a CONSTANT scrollWidth regardless of
 * scale — exactly the shape the real DOM does NOT have, which is why HEAD
 * passed while the real Electron client cascaded 98%→96%→94% (no overflow)
 * and 60%→58%→56% (a real 520px overflow).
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
  // POO-449 U6a: the view API imports the search surface from the same module.
  searchPresentation: () => [],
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

/**
 * Stub the measured geometry ON THE SCROLL CONTAINER (what the component now
 * reads): `clientWidth` is the pane; `scrollWidth` follows the REAL zoomed
 * DOM shape — the `w-fit min-w-full` wrapper's outer width is its natural
 * width × the CURRENT zoom (never below the pane, the container's own floor).
 * The zoom factor is read back from the content's inline zoom style, so the
 * stub tracks the component's actual scale and the cases discriminate the
 * real shape.
 */
function stubGeometry(container: HTMLElement, clientWidth: number, naturalWidth: number): void {
  const scroll = container.querySelector('[data-testid="office-preview-scroll"]') as HTMLElement
  const content = container.querySelector('[data-testid="office-preview-content"]') as HTMLElement
  Object.defineProperty(scroll, 'clientWidth', { configurable: true, get: () => clientWidth })
  Object.defineProperty(scroll, 'scrollWidth', {
    configurable: true,
    get: () => Math.max(naturalWidth * (Number(content.style.zoom) || 1), clientWidth),
  })
}

/** A below-the-pane scrollWidth reading — a shape the real clamped DOM never
 * gives, stubbed to pin the ONLY-SHRINK semantic (fit must never zoom in). */
function stubBelowPaneReading(container: HTMLElement, clientWidth: number, scrollWidth: number): void {
  const scroll = container.querySelector('[data-testid="office-preview-scroll"]') as HTMLElement
  Object.defineProperty(scroll, 'clientWidth', { configurable: true, get: () => clientWidth })
  Object.defineProperty(scroll, 'scrollWidth', { configurable: true, get: () => scrollWidth })
}

async function renderDocx(): Promise<{
  container: HTMLElement
  getByTitle: ReturnType<typeof import('@testing-library/react')['getByTitle']>
  getByTestId: ReturnType<typeof import('@testing-library/react')['getByTestId']>
  queryByTestId: ReturnType<typeof import('@testing-library/react')['queryByTestId']>
}> {
  const rendered = render(createElement(OfficePreview, baseProps))
  await waitFor(() => expect(rendered.getByTestId('office-docx-content')).toBeTruthy())
  return rendered
}

/**
 * POO-449 U6b: the 「适合宽度」 text button became the merged ZoomControl's
 * MENU item (viewer-zoom-fit-width). One helper performs the same user
 * gesture through the new chrome: open the menu, fire the item (the menu
 * closes with it).
 */
function clickFitWidth(
  getByTitle: (title: string) => HTMLElement,
  getByTestId: (id: string) => HTMLElement,
): void {
  fireEvent.click(getByTitle('viewer.zoomOptions'))
  fireEvent.click(getByTestId('viewer-zoom-fit-width'))
}

describe('OfficePreview 适合宽度', () => {
  it('opens at 100% — no auto fit on ready', async () => {
    const { container } = await renderDocx()
    expect(container.textContent ?? '').toContain('100%')
  })

  it('shrinks a real overflow to fit, WITHOUT compounding on repeated clicks', async () => {
    const { container, getByTitle, getByTestId } = await renderDocx()
    // 2000px natural content in a 1000px pane at zoom 1: the container's
    // scrollWidth reads 2000 → one proportion lands 1 × 1000/2000 = 50%.
    stubGeometry(container, 1000, 2000)
    clickFitWidth(getByTitle, getByTestId)
    expect(container.textContent ?? '').toContain('50%')
    // After the fit the zoomed content no longer overflows (2000 × 0.5 = the
    // pane) — the next clicks read no overflow and must HOLD 50%.
    clickFitWidth(getByTitle, getByTestId)
    clickFitWidth(getByTitle, getByTestId)
    expect(container.textContent ?? '').toContain('50%')
    expect(container.textContent ?? '').not.toContain('49%')
    expect(container.textContent ?? '').not.toContain('48%')
    expect(container.textContent ?? '').not.toContain('47%')
  })

  it('leaves a non-overflowing document at 100% — repeated clicks must NOT cascade (the real-DOM 98/96/94 bug)', async () => {
    const { container, getByTitle, getByTestId } = await renderDocx()
    // 800px natural in a 1000px pane: the container reads scrollWidth ==
    // clientWidth → no overflow → untouched, however often clicked.
    stubGeometry(container, 1000, 800)
    clickFitWidth(getByTitle, getByTestId)
    clickFitWidth(getByTitle, getByTestId)
    clickFitWidth(getByTitle, getByTestId)
    expect(container.textContent ?? '').toContain('100%')
    expect(container.textContent ?? '').not.toContain('98%')
    expect(container.textContent ?? '').not.toContain('96%')
  })

  it('xlsx stays untouched — its w-full grid never overflows the outer scroller (不自动 fit)', async () => {
    const { container, getByTestId, getByTitle } = render(
      createElement(OfficePreview, { ...baseProps, kind: 'xlsx' as const }),
    )
    // The zoom WRAPPER mounts immediately (the engine spinner renders inside
    // it) — the geometry under test is the wrapper/scroller pair, not the
    // grid's own readiness.
    await waitFor(() => expect(getByTestId('office-preview-content')).toBeTruthy())
    // The 520px pane from the review's real measurement: the wrapper is
    // `w-full`, so the outer scrollWidth equals the pane at any zoom.
    const scroll = container.querySelector('[data-testid="office-preview-scroll"]') as HTMLElement
    Object.defineProperty(scroll, 'clientWidth', { configurable: true, get: () => 520 })
    Object.defineProperty(scroll, 'scrollWidth', { configurable: true, get: () => 520 })
    clickFitWidth(getByTitle, getByTestId)
    expect(container.textContent ?? '').toContain('100%')
    expect(container.textContent ?? '').not.toContain('29%')
  })

  it('never ZOOMS IN — a below-the-pane reading holds 100% (only-shrink backstop)', async () => {
    const { container, getByTitle, getByTestId } = await renderDocx()
    // Real DOM clamps a container's scrollWidth to ≥ clientWidth; the guard
    // keeps 适合宽度 one-sided even if a reading ever comes back smaller.
    stubBelowPaneReading(container, 1000, 800)
    clickFitWidth(getByTitle, getByTestId)
    expect(container.textContent ?? '').toContain('100%')
    expect(container.textContent ?? '').not.toContain('125%')
  })

  it('POO-585: the pill no longer carries a separate 适合宽度 button — the menu is the one entry', async () => {
    // POO-585 §0: office-preview-fit-width is one of the three testids that
    // DISAPPEAR — 适合宽度 stays reachable only through the merged ZoomControl
    // menu (the helper above already drives that path for every behavior).
    const { queryByTestId, getByTestId, getByTitle } = await renderDocx()
    expect(queryByTestId('office-preview-fit-width')).toBeNull()
    // The menu path still answers.
    fireEvent.click(getByTitle('viewer.zoomOptions'))
    expect(getByTestId('viewer-zoom-fit-width')).toBeTruthy()
  })
})
