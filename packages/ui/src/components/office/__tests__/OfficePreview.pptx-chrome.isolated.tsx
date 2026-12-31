/**
 * POO-449 U6b — OfficePreview's pptx chrome, isolated:
 *
 * - the header indicator 「N / M」 follows the content's
 *   `onCurrentSlideChange` reports; ‹/› navigate through the view API's
 *   goToSlide; the arrows disable at the first/last slide;
 * - the thumbnail toggle shows/hides the rail; thumbs navigate (goToSlide)
 *   and render through the api's SERIAL queue;
 * - the search panel: debounced input → result rows (「第 N 页 · k 处」 shape,
 *   keyed by slide), a row click navigates + highlights that page's hits
 *   (first hit active), a no-match query shows 没有找到, closing clears the
 *   highlights;
 * - a ⌘F nonce bump opens the panel and focuses the input (UEV-11);
 * - docx/xlsx never see the pptx chrome, and only pptx offers 适合整页.
 *
 * The CONTENT renderer is a stub (the view API itself is covered over the
 * real fixture in OfficePptxContent.search.isolated.tsx); the chrome drives a
 * controllable api. react-i18next is a key-returning stub, so text assertions
 * match keys + data attributes instead of localized strings.
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/office/__tests__/OfficePreview.pptx-chrome.isolated.tsx`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}

// happy-dom has no IntersectionObserver — the thumbnail rail's lazy render
// runs through this STUB that reports every observed item intersecting at
// once (the lazy/serial discipline itself is structural in the rail; the
// search test + REALDOC harness cover the queue's behavior end to end).
;(globalThis as any).IntersectionObserver = class {
  callback: IntersectionObserverCallback
  constructor(cb: IntersectionObserverCallback) {
    this.callback = cb
  }
  observe(target: Element) {
    this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
  }
  unobserve() {}
  disconnect() {}
}

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}))

const React = await import('react')
const { createElement } = React

// --- the controllable view api the stub content hands to the chrome ---------
const RESULTS_PAGE_3 = [
  { slideIndex: 2, nodeId: 'n1', nodePath: 'p1', nodeType: 'shape', textKind: 'shape', text: '预算总览', bounds: { x: 10, y: 10, w: 100, h: 20 }, matchStart: 0, matchEnd: 2, snippet: '预算总览' },
  { slideIndex: 2, nodeId: 'n2', nodePath: 'p2', nodeType: 'shape', textKind: 'shape', text: '预算明细', bounds: { x: 10, y: 40, w: 100, h: 20 }, matchStart: 0, matchEnd: 2, snippet: '预算明细' },
]
const RESULTS_PAGE_7 = [
  { slideIndex: 6, nodeId: 'n3', nodePath: 'p3', nodeType: 'shape', textKind: 'shape', text: '预算执行', bounds: { x: 10, y: 10, w: 100, h: 20 }, matchStart: 0, matchEnd: 2, snippet: '预算执行' },
]
const HITS = [
  { slideIndex: 2, count: 2, snippet: '预算总览', results: RESULTS_PAGE_3 },
  { slideIndex: 6, count: 1, snippet: '预算执行', results: RESULTS_PAGE_7 },
]

const apiCalls = {
  goTo: [] as number[],
  highlights: [] as Array<{ result: unknown; active?: boolean }>,
  clears: 0,
  thumbnails: [] as number[],
}

// --- the stub content: reports through the chrome's callback ----------------
type ReportFn = (index: number, total: number) => void
let emitCurrentSlide: ReportFn | null = null
let stubReported = false

const viewApi = {
  slideCount: 12,
  goToSlide: (index: number) => {
    apiCalls.goTo.push(index)
    // The REAL api reports its target immediately (§U6a) — the mock mimics
    // that so the chrome's indicator flips without the content's tracking.
    emitCurrentSlide?.(index, 12)
  },
  search: (query: string) => (query.trim() === '预算' ? HITS : []),
  highlight: async (result: unknown, options?: { active?: boolean }) => {
    apiCalls.highlights.push({ result, ...(options ? { active: options.active } : {}) })
  },
  clearHighlights: () => {
    apiCalls.clears += 1
  },
  renderThumbnail: async (index: number, container: HTMLElement) => {
    apiCalls.thumbnails.push(index)
    container.dataset.rendered = String(index)
    return () => {
      delete container.dataset.rendered
    }
  },
}
mock.module('../OfficePptxContent', () => ({
  default: (props: {
    viewApiRef?: { current: unknown }
    onCurrentSlideChange?: ReportFn
  }) => {
    props.viewApiRef.current = viewApi
    return createElement(() => {
      React.useEffect(() => {
        emitCurrentSlide = props.onCurrentSlideChange ?? null
        // ONE initial report per mount (the real content reports via its
        // top-edge observer + restore path — this stub just seeds 0/12).
        if (!stubReported) {
          stubReported = true
          props.onCurrentSlideChange?.(0, viewApi.slideCount)
        }
        return () => {
          emitCurrentSlide = null
        }
      })
      return createElement('div', { 'data-testid': 'stub-pptx-content' })
    })
  },
}))

const { render, cleanup, fireEvent, waitFor, act } = await import('@testing-library/react')
const { createViewerChromeRegistry, ViewerChromeProvider, ViewerChromeOutlet } = await import('../../overlay/viewer-chrome')
const { OfficePreview } = await import('../OfficePreview')

afterEach(() => {
  cleanup()
  apiCalls.goTo.length = 0
  apiCalls.highlights.length = 0
  apiCalls.clears = 0
  apiCalls.thumbnails.length = 0
  emitCurrentSlide = null
  stubReported = false
})

const baseProps = (overrides: Record<string, unknown> = {}) => ({
  kind: 'pptx' as const,
  bytes: new Uint8Array([1, 2, 3]),
  fileName: 'deck-budget-12.pptx',
  isDark: false,
  onOpenLink: () => {},
  onClose: () => {},
  onRenderFailed: () => {},
  ...overrides,
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

// POO-585 (U6): a CONTROLLABLE ResizeObserver — the chrome-mode width feed
// publishes the scroller's clientWidth through it (happy-dom does no layout).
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

describe('OfficePreview pptx chrome (POO-449 U6b)', () => {
  it('the indicator follows onCurrentSlideChange; ‹/› navigate; arrows disable at the ends', async () => {
    const { getByTestId } = render(createElement(OfficePreview, baseProps()))
    const indicator = await waitFor(() => {
      const element = getByTestId('office-page-indicator')
      expect(element.textContent).toContain('1 / 12')
      return element
    })
    // At the first slide ‹ is disabled.
    expect((getByTestId('office-prev-slide') as HTMLButtonElement).disabled).toBe(true)
    expect((getByTestId('office-next-slide') as HTMLButtonElement).disabled).toBe(false)

    // The content reports slide 3 (index 2) — the indicator flips, no user
    // navigation happened yet.
    act(() => emitCurrentSlide?.(2, 12))
    expect(indicator.textContent).toContain('3 / 12')

    // › navigates via goToSlide(3)…
    fireEvent.click(getByTestId('office-next-slide'))
    expect(apiCalls.goTo).toEqual([3])
    // …and goToSlide reports its target immediately: the indicator flips even
    // before the content's own tracking would confirm.
    expect(indicator.textContent).toContain('4 / 12')

    // At the last slide › disables.
    act(() => emitCurrentSlide?.(11, 12))
    expect(indicator.textContent).toContain('12 / 12')
    expect((getByTestId('office-next-slide') as HTMLButtonElement).disabled).toBe(true)
    expect((getByTestId('office-prev-slide') as HTMLButtonElement).disabled).toBe(false)
  })

  it('the thumbnail toggle shows the rail; thumbs render serially and navigate', async () => {
    const { getByTestId, queryByTestId, getAllByTestId } = render(createElement(OfficePreview, baseProps()))
    await waitFor(() => expect(getByTestId('stub-pptx-content')).toBeTruthy())
    // Closed by default.
    expect(queryByTestId('office-thumb-rail')).toBeNull()

    fireEvent.click(getByTestId('office-thumbs-toggle'))
    const rail = getByTestId('office-thumb-rail')
    // 12 items for the 12-slide deck (64px thumb column).
    expect(getAllByTestId(/^office-thumb-\d+$/).length).toBe(12)
    // The (stubbed-immediate) lazy observer queued the visible items through
    // the api's renderThumbnail; the current slide's thumb carries the ring.
    await waitFor(() => expect(apiCalls.thumbnails.length).toBeGreaterThan(0))
    expect(rail.querySelector('[data-testid="office-thumb-0"] .polo-pptx-search-hit')).toBeNull()

    // Clicking thumb 5 navigates to slide 6 (index 5).
    fireEvent.click(getByTestId('office-thumb-5'))
    expect(apiCalls.goTo).toEqual([5])

    // Toggling off removes the rail.
    fireEvent.click(getByTestId('office-thumbs-toggle'))
    expect(queryByTestId('office-thumb-rail')).toBeNull()
  })

  it('the search panel: debounced query, grouped rows, click navigates + highlights, no-match copy', async () => {
    const { getByTestId, queryByTestId, queryAllByTestId, container } = render(
      createElement(OfficePreview, baseProps()),
    )
    await waitFor(() => expect(getByTestId('stub-pptx-content')).toBeTruthy())
    expect(queryByTestId('office-search-panel')).toBeNull()

    fireEvent.click(getByTestId('office-search-toggle'))
    const input = getByTestId('office-search-input') as HTMLInputElement

    // The 200ms debounce: no results before it fires.
    fireEvent.change(input, { target: { value: '预算' } })
    await flush()
    expect(queryAllByTestId(/^office-search-hit-\d+$/).length).toBe(0)

    const rows = await waitFor(
      () => {
        const found = queryAllByTestId(/^office-search-hit-\d+$/)
        expect(found.length).toBe(2)
        return found
      },
      { timeout: 1500 },
    )
    expect(rows[0]!.dataset.slide).toBe('2')
    expect(rows[1]!.dataset.slide).toBe('6')

    // A row click: clear (the previous page's overlays), jump, then highlight
    // EVERY hit of the page, first one active.
    fireEvent.click(rows[0]!)
    expect(apiCalls.goTo).toEqual([2])
    await waitFor(() => expect(apiCalls.highlights.length).toBe(2))
    expect(apiCalls.highlights[0]!.active).toBe(true)
    expect(apiCalls.highlights[1]!.active).toBe(false)
    expect(apiCalls.clears).toBe(1)

    // A no-match query shows the 没有找到 copy.
    fireEvent.change(input, { target: { value: '不存在的词' } })
    await waitFor(
      () => expect(container.textContent).toContain('viewer.pptx.searchNoResults'),
      { timeout: 1500 },
    )

    // Closing clears the highlights (关掉清高亮) — the second clear (the row
    // click cleared the stale overlays first) and unmounts the panel.
    fireEvent.click(getByTestId('office-search-close'))
    expect(apiCalls.clears).toBe(2)
    expect(queryByTestId('office-search-panel')).toBeNull()
  })

  it('a ⌘F nonce bump opens the search panel and focuses its input (UEV-11)', async () => {
    const rendered = render(createElement(OfficePreview, baseProps({ findNonce: 0 })))
    await waitFor(() => expect(rendered.getByTestId('stub-pptx-content')).toBeTruthy())
    expect(rendered.queryByTestId('office-search-panel')).toBeNull()

    // The host re-renders with a fresh nonce (viewerFindRequestAtomFamily bump).
    rendered.rerender(createElement(OfficePreview, baseProps({ findNonce: 1 })))
    const input = await waitFor(() => {
      const panel = rendered.getByTestId('office-search-panel')
      expect(panel).toBeTruthy()
      return rendered.getByTestId('office-search-input') as HTMLInputElement
    })
    expect(document.activeElement).toBe(input)
  })

  it('MOUNTING with an already-consumed nonce stays closed; only a bump AFTER mount opens (review P1-3)', async () => {
    // The find counter lives in the host's atomFamily and never resets, so a
    // tab switch / pane collapse REMOUNTS this component carrying whatever
    // nonce the process already consumed. That remount must not re-open (or
    // re-focus) the panel the user closed — 「unchanged → no-op」 has to hold
    // across remounts, not just within one mount.
    const rendered = render(createElement(OfficePreview, baseProps({ findNonce: 1 })))
    await waitFor(() => expect(rendered.getByTestId('stub-pptx-content')).toBeTruthy())
    await flush()
    // Still closed — the mount-time nonce was already consumed.
    expect(rendered.queryByTestId('office-search-panel')).toBeNull()

    // A REAL ⌘F after the mount (2 > 1) opens + focuses exactly as before.
    rendered.rerender(createElement(OfficePreview, baseProps({ findNonce: 2 })))
    const input = await waitFor(() => {
      const panel = rendered.getByTestId('office-search-panel')
      expect(panel).toBeTruthy()
      return rendered.getByTestId('office-search-input') as HTMLInputElement
    })
    expect(document.activeElement).toBe(input)
  })

  it('docx gets NO pptx chrome and no 适合整页; pptx offers it', async () => {
    const docx = render(createElement(OfficePreview, baseProps({ kind: 'docx', fileName: '文档.docx' })))
    await waitFor(() => expect(docx.getByTestId('office-docx-content')).toBeTruthy())
    expect(docx.queryByTestId('office-page-indicator')).toBeNull()
    expect(docx.queryByTestId('office-thumbs-toggle')).toBeNull()
    expect(docx.queryByTestId('office-search-toggle')).toBeNull()
    // Only 适合宽度 in the menu — no 适合整页 without onFitPage.
    fireEvent.click(docx.getByTitle('viewer.zoomOptions'))
    expect(docx.getByTestId('viewer-zoom-fit-width')).toBeTruthy()
    expect(docx.queryByTestId('viewer-zoom-fit-page')).toBeNull()
    docx.unmount()

    const pptx = render(createElement(OfficePreview, baseProps()))
    await waitFor(() => expect(pptx.getByTestId('stub-pptx-content')).toBeTruthy())
    fireEvent.click(pptx.getByTitle('viewer.zoomOptions'))
    expect(pptx.getByTestId('viewer-zoom-fit-page')).toBeTruthy()
  })
})

// ── POO-585 (U6): inside a tabbed host (a scoped registry above) the self
// header is NOT rendered — the same controls portal into the second row's
// outlet, the host's layout ladder drives the forms, and Main's zoom nudges
// ride the viewer's own ×1.2 steps (no replay of pre-mount requests).
describe('OfficePreview 页签第二行接入 (POO-585 U6)', () => {
  /** Mount inside a scoped registry + outlet (the U10 host shape). */
  function mountInChromeHost(
    registry: ReturnType<typeof createViewerChromeRegistry>,
    props: Record<string, unknown> = {},
  ) {
    return render(
      createElement(ViewerChromeProvider, { registry },
        createElement(ViewerChromeOutlet, { registry }),
        createElement(OfficePreview, baseProps(props)),
      ),
    )
  }

  function chromeOutlet(): HTMLElement {
    const outlet = document.querySelector('[data-testid="browser-area-row2-controls"]') as HTMLElement | null
    expect(outlet).toBeTruthy()
    return outlet!
  }

  it('chrome mode: no self header — page nav + toggles + zoom portal into the row outlet', async () => {
    const registry = createViewerChromeRegistry()
    const view = mountInChromeHost(registry)
    await waitFor(() => expect(view.getByTestId('stub-pptx-content')).toBeTruthy())

    // The self header is gone (close lives in the tab strip / row 1). This
    // file stubs i18n with raw keys, so the title is the key, not the copy.
    expect(view.queryByTitle('common.closeEsc')).toBeNull()
    // The controls teleported into the outlet.
    const outlet = chromeOutlet()
    expect(outlet.contains(view.getByTestId('office-page-indicator'))).toBe(true)
    expect(outlet.contains(view.getByTestId('office-thumbs-toggle'))).toBe(true)
    expect(outlet.contains(view.getByTestId('office-search-toggle'))).toBe(true)
    expect(outlet.contains(view.getByTestId('viewer-zoom'))).toBe(true)
    // The search panel still docks INLINE at the top of the viewer body
    // (POO-449 U6b docking unchanged — chrome mode only drops the header).
    fireEvent.click(view.getByTestId('office-search-toggle'))
    expect(view.getByTestId('office-search-panel')).toBeTruthy()
  })

  it('null chrome keeps the old self header (非页签宿主零改动)', async () => {
    const view = render(createElement(OfficePreview, baseProps()))
    await waitFor(() => expect(view.getByTestId('stub-pptx-content')).toBeTruthy())
    // The self header is present, no row outlet exists, and the pill carries
    // NO separate 适合宽度 button anymore (its testid disappeared repo-wide).
    expect(view.getByTitle('common.closeEsc')).toBeTruthy()
    expect(document.querySelector('[data-testid="browser-area-row2-controls"]')).toBeNull()
    expect(view.queryByTestId('office-preview-fit-width')).toBeNull()
  })

  it('caps: pptx publishes the two ICON toggles + page nav — toggleLabeled stays FALSE at any width (review P1-3: the toggles are icon-only in every form, so a labeled budget made the ladder non-monotonic); the quiet marker rides headerExtra', async () => {
    const registry = createViewerChromeRegistry()
    const view = mountInChromeHost(registry, {
      headerExtra: createElement('div', { 'data-testid': 'office-quiet-marker' }, 'AI 2'),
    })
    await waitFor(() => expect(view.getByTestId('stub-pptx-content')).toBeTruthy())

    expect(registry.getCaps()).toEqual({
      marker: true, toggleCount: 2, toggleLabeled: false, pageNav: true, zoom: true, editChips: false, editToggle: false,
    })
    expect(chromeOutlet().contains(view.getByTestId('office-quiet-marker'))).toBe(true)

    // The old chromeWidth feed claimed ≥380 → labeled budget. The toggles are
    // ALWAYS w-7 icons, so the cap must stay false no matter what the scroller
    // measures — the ladder's forms come from the HOST's layout, not this width.
    const scroll = view.getByTestId('office-preview-scroll') as HTMLElement
    Object.defineProperty(scroll, 'clientWidth', { configurable: true, get: () => 500 })
    act(() => { fireResize() })
    expect(registry.getCaps().toggleLabeled).toBe(false)

    // docx: no toggles, no page nav — the caps reserve nothing for them.
    const docxRegistry = createViewerChromeRegistry()
    const docx = mountInChromeHost(docxRegistry, { kind: 'docx', fileName: '文档.docx' })
    await waitFor(() => expect(docx.getByTestId('office-docx-content')).toBeTruthy())
    expect(docxRegistry.getCaps()).toEqual({
      marker: false, toggleCount: 0, toggleLabeled: false, pageNav: false, zoom: true, editChips: false, editToggle: false,
    })
    docx.unmount()

    // Unmount resets to zero caps — a gone viewer reserves no row budget.
    view.unmount()
    expect(registry.getCaps()).toEqual({
      marker: false, toggleCount: 0, toggleLabeled: false, pageNav: false, zoom: false, editChips: false, editToggle: false,
    })
  })

  it('portal order (review P2, spec rule 3): marker → thumbs toggle → search toggle → page nav → zoom', async () => {
    const registry = createViewerChromeRegistry()
    const view = mountInChromeHost(registry, {
      headerExtra: createElement('div', { 'data-testid': 'office-quiet-marker' }, 'AI 2'),
    })
    await waitFor(() => expect(view.getByTestId('stub-pptx-content')).toBeTruthy())

    const order = Array.from(chromeOutlet().children)
      .map((child) => child.getAttribute('data-testid') ?? child.firstElementChild?.getAttribute('data-testid'))
    expect(order).toEqual([
      'office-quiet-marker',
      'office-thumbs-toggle',
      'office-search-toggle',
      'office-page-indicator',
      'viewer-zoom',
    ])
  })

  it('zoom nudges: ×1.2 steps through the viewer step setter, 复原 = 100%, no pre-mount replay', async () => {
    const registry = createViewerChromeRegistry()
    act(() => { registry.requestZoom('zoomIn') })
    const view = mountInChromeHost(registry)
    await waitFor(() => expect(view.getByTestId('stub-pptx-content')).toBeTruthy())
    // No replay: still at the opened 100%.
    expect(view.getByTestId('viewer-zoom-menu-toggle').textContent).toContain('100%')

    act(() => { registry.requestZoom('zoomIn') })
    await waitFor(() => expect(view.getByTestId('viewer-zoom-menu-toggle').textContent).toContain('120%'))

    act(() => { registry.requestZoom('zoomReset') })
    await waitFor(() => expect(view.getByTestId('viewer-zoom-menu-toggle').textContent).toContain('100%'))
    expect(view.getByTestId('viewer-zoom-menu-toggle').textContent).not.toContain('99%')
    expect(view.getByTestId('viewer-zoom-menu-toggle').textContent).not.toContain('120%')
  })

  it('the host layout ladder drives the row forms: stage-5 forms hide total, menu and toggles', async () => {
    const registry = createViewerChromeRegistry()
    const view = mountInChromeHost(registry)
    await waitFor(() => expect(view.getByTestId('stub-pptx-content')).toBeTruthy())
    expect(view.getByTestId('office-thumbs-toggle')).toBeTruthy()
    expect(view.getByTestId('office-search-toggle')).toBeTruthy()
    expect(view.getByTestId('office-page-indicator').textContent).toContain('1 / 12')

    act(() => {
      registry.setLayout({
        showSource: false, showToggles: false, showPageTotal: false, zoomForm: 'mini',
        markerForm: 'compact', editToggleForm: 'icon', showSaveStatus: false, syncChipCompact: true,
      })
    })
    await waitFor(() => expect(view.queryByTestId('office-thumbs-toggle')).toBeNull())
    expect(view.queryByTestId('office-search-toggle')).toBeNull()
    expect(view.queryByTestId('viewer-zoom-menu-toggle')).toBeNull()
    // The pill keeps its arrows; the visible 「N / M」 label yields (the
    // accessible name on the capsule still carries the full text).
    expect(view.getByTestId('office-page-indicator').textContent).not.toContain('1 / 12')
    expect(view.getByTestId('office-prev-slide')).toBeTruthy()
    expect(view.getByTestId('viewer-zoom-out')).toBeTruthy()
    expect(view.getByTestId('viewer-zoom-in')).toBeTruthy()
  })
})
