/**
 * POO-304 (U4 判据) — OfficePreview isolated coverage:
 *
 * - the header's LEFT side carries NO type badge, NO file name, NO path
 *   (定案 Q5-A 备注) while the RIGHT side has zoom (−/%/+ via the existing
 *   ZoomControls), 适合宽度 and close;
 * - the Suspense fallback is a SPINNER (转圈) until the lazy renderer is up;
 * - a renderer failure reaches `onRenderFailed` (the host continues the
 *   fallback chain to the text version) — exercised through the REAL xlsx
 *   renderer reporting a controller error;
 * - the TEXT VERSION has NO header at all — only the dismissible notice bar
 *   (with 用默认应用打开) and the minimal markdown body.
 *
 * The three lazy renderers run REAL; only the heavy LIBRARIES are stubbed
 * (docx-preview / react-xlsx + its ?url wasm / pptx-renderer). bun's
 * module-mock registry keys on the importing file's resolution, so bare
 * specifiers are used throughout.
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/office/__tests__/OfficePreview.isolated.tsx`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}

// POO-321: OfficePptxContent sizes its frames through a ResizeObserver —
// happy-dom has none and the passive stubs elsewhere never fire, so the
// pptx cases here drive a CONTROLLABLE one by hand (see the sizing test
// file for the dedicated coverage).
const resizeCallbacks: Array<ResizeObserverCallback> = []
;(globalThis as any).ResizeObserver = class {
  constructor(cb: ResizeObserverCallback) {
    resizeCallbacks.push(cb)
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}
// Synchronous frames so a fired callback lands its layout immediately.
;(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
  cb(0)
  return 0
}
;(globalThis as any).cancelAnimationFrame = () => {}
const fireResize = () => {
  for (const cb of [...resizeCallbacks]) cb([], {} as ResizeObserver)
}

// The xlsx renderer's ENGINE gate fetches the worker asset + wasm BEFORE the
// controller mounts (U4 修复批 P1-4) — about:blank permits no relative
// fetches, so both requests are served from memory here.
const EngineOriginalFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input)
  if (url.includes('assets/xlsx-worker.js')) {
    return { ok: true, text: async () => 'worker bundle' } as Response
  }
  if (url.startsWith('data:')) {
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) } as Response
  }
  return EngineOriginalFetch(input)
}) as typeof fetch
const EngineGlobalScope = globalThis as typeof globalThis & {
  URL: typeof URL & { createObjectURL?: (blob: Blob) => string }
}
EngineGlobalScope.URL.createObjectURL ??= () => `blob:office-preview-test-${Math.random()}`

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}))
// The Markdown import chain (OfficeTextVersion → Markdown → pdf block) needs
// the pdf worker ?url to resolve.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/pdf' }))

const React = await import('react')
// POO-678: the narrowing cases below feed state updates through fireResize —
// they MUST run inside act(). An outside-act update only renders when React's
// Scheduler macrotask dispatch fires, and under CNB Linux load that dispatch
// has been observed to stall for seconds (the narrowing waitFor then races
// bun's 5000ms per-test cap and loses — the isolated lane's one red file).
// act() flushes the re-render synchronously, so the following waitFor sees
// the converged DOM on its first check regardless of machine load.
const { act } = React

// --- docx-preview: synchronous paint of a wrapper + one page section. -----
let docxRenderCount = 0
mock.module('docx-preview', () => ({
  renderAsync: async (
    _bytes: unknown,
    body: HTMLElement,
    _styleHost: HTMLElement,
    options: { className: string },
  ) => {
    docxRenderCount++
    body.innerHTML = `<div class="${options.className}-wrapper"><section class="${options.className}">文档第 1 页</section></div>`
  },
}))

// --- @extend-ai/react-xlsx: the controller is driven by a test hook. -------
let xlsxControllerError: Error | null = null
mock.module('@extend-ai/react-xlsx', () => ({
  setWasmSource: () => {},
  useXlsxViewerController: () => ({
    error: xlsxControllerError,
    isLoading: false,
    sheets: [{ name: 'Sheet1' }],
    tabs: [{ id: 'tab-1', name: 'Sheet1' }],
    activeTabIndex: 0,
    setActiveTabIndex: () => {},
  }),
  XlsxViewer: ({ loadingState }: { loadingState?: React.ReactNode }) =>
    React.createElement('div', { 'data-testid': 'xlsx-viewer-stub' }, loadingState ?? null),
}))
mock.module('@extend-ai/react-xlsx/duke_sheets_wasm_bg.wasm?url', () => ({
  default: 'data:application/wasm;base64,AAAA',
}))

// --- @aiden0z/pptx-renderer/browser: one synthetic slide. ------------------
mock.module('@aiden0z/pptx-renderer/browser', () => ({
  RECOMMENDED_ZIP_LIMITS: {},
  parseZipLazyMedia: async () => ({ files: [] }),
  buildPresentation: () => ({ width: 720, height: 405, slides: [{ id: 'slide-1' }] }),
  materializeSlideNodes: () => {},
  // POO-449 U6a: the view API imports the search surface from the same module.
  searchPresentation: () => [],
  // POO-450 U8/U9: the selection adapter + the change highlight import the
  // text-index surface from the same module (unused by these tests).
  buildTextIndex: () => [],
  renderSlide: () => {
    const element = document.createElement('div')
    element.dataset.testid = 'pptx-slide-stub'
    element.textContent = '第 1 张幻灯片'
    return { element, ready: Promise.resolve(), dispose: () => {} }
  },
}))

const { render, cleanup, fireEvent, waitFor } = await import('@testing-library/react')
const { OfficePreview } = await import('../OfficePreview')
const { OfficeTextVersion } = await import('../OfficeTextVersion')

afterEach(cleanup)

const BYTES = new Uint8Array([1, 2, 3])
const baseProps = (overrides: Record<string, unknown> = {}) => ({
  bytes: BYTES,
  fileName: '需求文档V2.3.docx',
  isDark: false,
  onOpenLink: () => {},
  onClose: () => {},
  onRenderFailed: () => {},
  ...overrides,
})

describe('OfficePreview', () => {
  it('shows the Suspense spinner first, then the lazy content', async () => {
    const { getByTestId, queryByTestId } = render(
      React.createElement(OfficePreview, baseProps({ kind: 'docx' })),
    )
    // First paint — the lazy chunk has not resolved yet.
    expect(getByTestId('office-preview-pending').getAttribute('aria-busy')).toBe('true')
    await waitFor(() => expect(getByTestId('office-docx-content')).toBeTruthy())
    expect(queryByTestId('office-preview-pending')).toBeNull()
    expect(docxRenderCount).toBeGreaterThan(0)
    // The (stubbed) render produced the paper sections inside the content root.
    expect(getByTestId('office-docx-content').querySelector('section.polo-docx-preview-1')).toBeTruthy()
  })

  it('the header left side is EMPTY — no badge, no file name, no path', async () => {
    // U4b 随批改进 7: the file NAME here IS a full path — the shape assertions
    // below were vacuous while the input carried no path shape at all (a
    // header that leaked filePath would now be caught by the POSIX/drive
    // assertions instead of passing on an empty read).
    const { container, getByTestId } = render(
      React.createElement(OfficePreview, baseProps({ kind: 'docx', fileName: '/Users/me/需求文档V2.3.docx' })),
    )
    await waitFor(() => expect(getByTestId('office-docx-content')).toBeTruthy())
    const text = container.textContent ?? ''
    expect(text).not.toContain('需求文档V2.3.docx')
    expect(text).not.toContain('需求文档')
    // No PATH-SHAPED text anywhere (U4 修复批 P2-12 — the old assertion named
    // one string; these are shape assertions): POSIX absolute paths and
    // Windows drive paths alike.
    expect(text).not.toContain('/Users/')
    expect(text).not.toMatch(/[A-Za-z]:[\\/]/)
    // The only title'd chrome is the merged zoom control (POO-449 U6b: the
    // − / N% / + cluster; fit-width lives INSIDE its menu — no title'd button
    // anymore) and the header close.
    const titles = [...container.querySelectorAll('button[title]')].map((button) => button.getAttribute('title'))
    for (const expected of ['viewer.zoomOut', 'viewer.zoomIn', 'viewer.zoomOptions', 'common.closeEsc']) {
      expect(titles).toContain(expected)
    }
    for (const title of titles) {
      expect(title === 'common.closeEsc' || title.startsWith('viewer.') || title.startsWith('overlay.')).toBe(true)
    }
  })

  it('the right side has working zoom controls, fit-width and close', async () => {
    const closeCalls: number[] = []
    const { container, getByTestId, getByTitle, queryByTestId } = render(
      React.createElement(OfficePreview, baseProps({ kind: 'pptx', onClose: () => closeCalls.push(1) })),
    )
    await waitFor(() => expect(getByTestId('office-pptx-content')).toBeTruthy())
    // POO-321: the first slide paints only at a REAL pane width (the zero-width
    // mount waits for the ResizeObserver instead of clamping to 200px) — stub
    // the geometry and fire the observer to reach the painted first frame.
    // POO-321 复查 (P1, 契约适配): the pptx component now OBSERVES AND MEASURES
    // the unzoomed scroll container through OfficePreview's getOuterSizing —
    // stub THAT scroller's width (the content root's own clientWidth is no
    // longer read while the hook is present).
    act(() => {
      Object.defineProperty(getByTestId('office-preview-scroll'), 'clientWidth', {
        configurable: true,
        get: () => 646,
      })
      fireResize()
    })
    // The FIRST slide painted at the real width; the mock renderer's element carries the testid.
    const slide = await waitFor(() => {
      const element = container.querySelector('[data-testid="pptx-slide-stub"]')
      expect(element).toBeTruthy()
      return element as HTMLElement
    })
    expect(slide.textContent).toContain('第 1 张幻灯片')
    // Zoom in via the merged ZoomControl's + (POO-449 U6b) — the percent
    // readout updates in the middle button.
    fireEvent.click(getByTitle('viewer.zoomIn'))
    expect(container.textContent ?? '').toContain('120%')
    // 适合宽度 lives in the ZoomControl's menu now: open it and fire the item
    // (widths are 0 in happy-dom → the fit itself is a no-op); the menu
    // closes after the item fires.
    fireEvent.click(getByTitle('viewer.zoomOptions'))
    fireEvent.click(getByTestId('viewer-zoom-fit-width'))
    expect(queryByTestId('viewer-zoom-fit-width')).toBeNull()
    // Close rides the header's own button.
    fireEvent.click(getByTitle('common.closeEsc'))
    expect(closeCalls).toEqual([1])
  })

  it('a renderer failure reaches onRenderFailed (fallback chain continues)', async () => {
    xlsxControllerError = new Error('worker request failed')
    const failures: unknown[] = []
    try {
      render(
        React.createElement(
          OfficePreview,
          baseProps({ kind: 'xlsx', onRenderFailed: (error: unknown) => failures.push(error) }),
        ),
      )
      await waitFor(() => expect(failures.length).toBeGreaterThan(0))
      expect((failures[0] as Error).message).toBe('worker request failed')
    } finally {
      xlsxControllerError = null
    }
  })
})

// --- U4b 复查 (阻塞 2 连带): the inner-scroll structure ----------------------
//
// The height fix (U4 修复批 P1) gave the xlsx zoom wrapper `h-full min-h-0`
// so the grid fills the pane and scrolls INSIDE — reverting it to the flowing
// `w-fit min-w-full` made high-row-count workbooks render blank (the page
// scrolled as a whole) while all office tests stayed green: nothing pinned
// the shape. These cases pin it.

describe('OfficePreview 内滚结构', () => {
  it('xlsx fills the pane and scrolls INSIDE — the zoom wrapper keeps the h-full/min-h-0 chain', async () => {
    const { container, getByTestId } = render(
      React.createElement(OfficePreview, baseProps({ kind: 'xlsx' })),
    )
    await waitFor(() => expect(getByTestId('office-xlsx-content')).toBeTruthy())
    const scroll = container.querySelector('[data-testid="office-preview-scroll"]') as HTMLElement
    // The pane scroller owns the outer scrolling.
    expect(scroll.className).toContain('overflow-auto')
    expect(scroll.className).toContain('flex-1')
    expect(scroll.className).toContain('min-h-0')
    const content = getByTestId('office-preview-content')
    expect(content.className).toContain('h-full')
    expect(content.className).toContain('min-h-0')
    expect(content.className).toContain('w-full')
    expect(content.className).not.toContain('w-fit')
  })

  it('docx keeps the flowing shape — natural size, the OUTER scroller scrolls (w-fit min-w-full)', async () => {
    const { container, getByTestId } = render(
      React.createElement(OfficePreview, baseProps({ kind: 'docx' })),
    )
    await waitFor(() => expect(getByTestId('office-docx-content')).toBeTruthy())
    const content = getByTestId('office-preview-content')
    expect(content.className).toContain('w-fit')
    expect(content.className).toContain('min-w-full')
    expect(content.className).not.toContain('h-full')
  })
})

// ── review P1-2 (UEV-15): the narrow-pane header ────────────────────────────
//
// The sidebar pane's floor is 240px (right-pane-layout.ts). At that width the
// header must keep every remaining control clickable and the close button
// inside the pane. Collapse order (plan §U4, adapted): `embedded` drops the
// traffic-light spacer AND (PreviewHeader) protects the right side's content
// width (min-w-fit); below 340px the thumbs/search toggles come out and the
// zoom middle goes compact (bare N%, ≈56px); the page-nav label truncates
// under flex pressure.
//
// happy-dom does no layout — the GEOMETRY side is the repo's rect-model
// convention (BrowserAreaTabStrip.layout): constant intrinsic widths from the
// class names, coupled to the mounted DOM facts. The REAL rect assertion at
// 240px runs in the poo449 e2e harness (UEV-15, real Chromium layout).
describe('OfficePreview 窄栏头部 (review P1-2)', () => {
  it('240px pptx: toggles come out, the zoom middle goes compact, and the shrink-0 content still fits the line', async () => {
    const rendered = render(React.createElement(OfficePreview, baseProps({ kind: 'pptx', embedded: true })))
    await waitFor(() => expect(rendered.getByTestId('office-pptx-content')).toBeTruthy())
    // Feed the root observer a 240px pane (the sidebar floor).
    act(() => {
      Object.defineProperty(rendered.getByTestId('office-preview'), 'clientWidth', {
        configurable: true,
        get: () => 240,
      })
      fireResize()
    })

    // Collapse tier: the thumbs/search toggles are GONE (page nav + zoom +
    // close remain), and the zoom middle really narrows (bare N%, ≈56px).
    await waitFor(() => expect(rendered.queryByTestId('office-thumbs-toggle')).toBeNull())
    expect(rendered.queryByTestId('office-search-toggle')).toBeNull()
    expect(rendered.getByTestId('office-page-indicator')).toBeTruthy()
    const middle = rendered.getByTestId('viewer-zoom-menu-toggle')
    expect(middle.className).toContain('min-w-[56px]')
    expect(middle.className).not.toContain('min-w-[84px]')
    // The close button is still mounted.
    const close = rendered.getByTitle('common.closeEsc')

    // Rect model (the convention BrowserAreaTabStrip.layout uses): intrinsic
    // widths from the class names, coupled to the mounted facts above.
    const zoomCompact = 28 + 1 + 56 + 1 + 28 // − / N% / + with the compact middle
    const closeButton = 28 // p-1.5 ×2 + 16px icon
    const rightSide = zoomCompact + 8 + closeButton // gap-2 between zoom and close
    const pageNavFloor = 8 + 24 + 24 // capsule px-1 + two w-6 arrows (label truncates to 0)
    const line = 240 - 24 // PreviewHeader px-3
    // The shrink-0 content must fit the 240px line — this is what keeps the
    // close button's rect non-zero and inside the container in real layout.
    expect(rightSide + pageNavFloor).toBeLessThanOrEqual(line)
    // And the close button lives inside the preview root (DOM containment —
    // the e2e UEV-15 scenario asserts the real rect at this width).
    expect(rendered.getByTestId('office-preview').contains(close)).toBe(true)
  })

  it('240px docx: embedded header fits with room to spare; the close button stays mounted', async () => {
    const rendered = render(React.createElement(OfficePreview, baseProps({ kind: 'docx', embedded: true })))
    await waitFor(() => expect(rendered.getByTestId('office-docx-content')).toBeTruthy())
    act(() => {
      Object.defineProperty(rendered.getByTestId('office-preview'), 'clientWidth', {
        configurable: true,
        get: () => 240,
      })
      fireResize()
    })
    await waitFor(() => {
      const middle = rendered.getByTestId('viewer-zoom-menu-toggle')
      expect(middle.className).toContain('min-w-[56px]')
    })
    const close = rendered.getByTitle('common.closeEsc')
    expect(rendered.getByTestId('office-preview').contains(close)).toBe(true)
    // Rect model: no center content at all — the compact right side alone
    // fits the line with 66px to spare.
    const zoomCompact = 28 + 1 + 56 + 1 + 28
    expect(zoomCompact + 8 + 28).toBeLessThanOrEqual(240 - 24)
  })

  it('embedded drops the traffic-light spacer (right side min-w-fit); popout keeps the symmetric default', async () => {
    const sidebar = render(React.createElement(OfficePreview, baseProps({ kind: 'docx', embedded: true })))
    await waitFor(() => expect(sidebar.getByTestId('office-docx-content')).toBeTruthy())
    // PreviewHeader's right side switches to the content-width minimum.
    const headerEl = sidebar.getByTestId('office-preview').firstElementChild as HTMLElement
    expect(headerEl.lastElementChild!.className).toContain('min-w-fit')
    sidebar.unmount()

    const popout = render(React.createElement(OfficePreview, baseProps({ kind: 'docx' })))
    await waitFor(() => expect(popout.getByTestId('office-docx-content')).toBeTruthy())
    const popoutHeader = popout.getByTestId('office-preview').firstElementChild as HTMLElement
    expect(popoutHeader.lastElementChild!.className).toContain('min-w-[70px]')
    expect(popoutHeader.lastElementChild!.className).not.toContain('min-w-fit')
  })

  it('above the narrow threshold the toggles stay and the zoom middle keeps its width', async () => {
    const rendered = render(React.createElement(OfficePreview, baseProps({ kind: 'pptx', embedded: true })))
    await waitFor(() => expect(rendered.getByTestId('office-pptx-content')).toBeTruthy())
    act(() => {
      Object.defineProperty(rendered.getByTestId('office-preview'), 'clientWidth', {
        configurable: true,
        get: () => 420,
      })
      fireResize()
    })
    await waitFor(() => expect(rendered.getByTestId('office-thumbs-toggle')).toBeTruthy())
    expect(rendered.getByTestId('office-search-toggle')).toBeTruthy()
    expect(rendered.getByTestId('viewer-zoom-menu-toggle').className).toContain('min-w-[84px]')
  })
})

describe('OfficeTextVersion', () => {
  it('has NO header — only the notice bar (with open-external) and the body', () => {
    const openExternalCalls: number[] = []
    const { container, getByTestId, queryByTestId, queryByTitle } = render(
      React.createElement(OfficeTextVersion, {
        text: '正文内容',
        onOpenExternal: () => openExternalCalls.push(1),
      }),
    )
    // No header chrome at all: no zoom cluster, no header close button, no
    // host preview container.
    expect(queryByTitle('overlay.zoomOut')).toBeNull()
    expect(queryByTitle('common.closeEsc')).toBeNull()
    expect(queryByTestId('office-preview')).toBeNull()
    // The dismissible notice bar + its 用默认应用打开 action.
    expect(getByTestId('office-text-version-notice').textContent).toContain('browserArea.file.textVersionNotice')
    fireEvent.click(getByTestId('office-text-version-open-external'))
    expect(openExternalCalls).toEqual([1])
    // The minimal markdown body renders the text.
    expect(getByTestId('office-text-version-body').textContent).toContain('正文内容')
    // Dismissing removes the notice bar but keeps the body.
    fireEvent.click(getByTestId('office-text-version-dismiss'))
    expect(queryByTestId('office-text-version-notice')).toBeNull()
    expect(getByTestId('office-text-version-body')).toBeTruthy()
    expect((container.textContent ?? '').length).toBeGreaterThan(0)
  })

  it('omits the open-external action when the host provides none', () => {
    const { queryByTestId, getByTestId } = render(
      React.createElement(OfficeTextVersion, { text: '内容' }),
    )
    expect(getByTestId('office-text-version-notice')).toBeTruthy()
    expect(queryByTestId('office-text-version-open-external')).toBeNull()
  })
})
