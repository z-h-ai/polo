/**
 * POO-449 U6a — OfficePptxContent.search.isolated: the PptxViewApi exercised
 * over the COMMITTED real fixture `deck-budget-12.pptx` (12 slides, 「预算」
 * guaranteed on slides 3 and 7) through the REAL @aiden0z/pptx-renderer —
 * no library stubs here.
 *
 * - search('预算') groups per slide ascending: pages {3, 7} with 2 hits each;
 *   a blank query and a no-match query return [];
 * - highlight draws the `.polo-pptx-search-hit` overlay INSIDE the slide host
 *   at the result's intrinsic bounds (left/top/width/height), and the active
 *   variant carries `.is-active`;
 * - goToSlide scrolls the target frame (scrollIntoView, block:start) and
 *   reports the target slide immediately (onCurrentSlideChange(index, total));
 * - clearHighlights removes every overlay.
 *
 * happy-dom gaps patched here (the REALDOC e2e harness runs the same library
 * in real Chromium, where these exist natively):
 * - `Attr.prototype.lookupNamespaceURI` — the renderer's XML attribute
 *   namespace resolution walks `xmlns:*` declarations by hand;
 * - ResizeObserver/rAF stubs so the build's sizing ladder can run; the
 *   current-slide IntersectionObserver is ABSENT in happy-dom and the
 *   component degrades to no tracking (goToSlide still reports directly).
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/office/__tests__/OfficePptxContent.search.isolated.tsx`
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

if (typeof window === 'undefined') GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}

// --- happy-dom namespace gap (see header) -----------------------------------
const XMLNS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
function lookupNamespaceByWalk(prefix: string, start: Element | null): string | null {
  let node: Element | null = start
  while (node) {
    const declared = prefix ? node.getAttribute?.(`xmlns:${prefix}`) : node.getAttribute?.('xmlns')
    if (typeof declared === 'string' && declared.length > 0) return declared
    node = node.parentElement
  }
  return null
}
const AttrProto = (document.createAttribute('data-probe') as unknown as { constructor: { prototype: Record<string, unknown> } }).constructor.prototype
if (typeof AttrProto.lookupNamespaceURI !== 'function') {
  AttrProto.lookupNamespaceURI = function (this: Attr & { ownerElement?: Element | null }, prefix: string) {
    return lookupNamespaceByWalk(prefix, this.ownerElement ?? null)
  }
}
const elementProto = window.Element.prototype as unknown as Record<string, unknown>
if (typeof elementProto.lookupNamespaceURI !== 'function') {
  elementProto.lookupNamespaceURI = function (this: Element, prefix: string) {
    return lookupNamespaceByWalk(prefix, this)
  }
}

// --- the sizing ladder's geometry stubs -------------------------------------
const resizeCallbacks: Array<ResizeObserverCallback> = []
;(globalThis as any).ResizeObserver = class {
  constructor(cb: ResizeObserverCallback) {
    resizeCallbacks.push(cb)
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}
;(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
  cb(0)
  return 0
}
;(globalThis as any).cancelAnimationFrame = () => {}

// --- the REAL fixture bytes (committed for the poo449-pane-view harness) ----
const FIXTURE_PATH = fileURLToPath(
  new URL('../../../../../../apps/electron/e2e/poo449-pane-view/fixtures/deck-budget-12.pptx', import.meta.url),
)
const DECK_BYTES = new Uint8Array(readFileSync(FIXTURE_PATH))

const React = await import('react')
const { createElement } = React
const { render, cleanup, waitFor } = await import('@testing-library/react')
const { default: OfficePptxContent } = await import('../OfficePptxContent')
const { ViewerStateKeyProvider } = await import('../../../context/viewer-state')
const { resetViewerStateForTests, writeViewerViewState } = await import('../../../lib/viewer-state')

/** One scrollIntoView call per frame element (happy-dom's is a noop). */
function spyScrollIntoView(): { calls: Array<{ el: HTMLElement; options: unknown }>; install(): void } {
  const calls: Array<{ el: HTMLElement; options: unknown }> = []
  const original = HTMLElement.prototype.scrollIntoView
  return {
    calls,
    install() {
      HTMLElement.prototype.scrollIntoView = function (this: HTMLElement, options?: unknown) {
        calls.push({ el: this, options })
      } as typeof HTMLElement.prototype.scrollIntoView
    },
    restore() {
      HTMLElement.prototype.scrollIntoView = original
    },
  }
}

afterEach(cleanup)

function renderDeck(props: Record<string, unknown> = {}) {
  const viewApiRef = { current: null } as { current: unknown }
  const slides: Array<[number, number]> = []
  const report = (index: number, total: number) => slides.push([index, total])
  const rendered = render(
    createElement(OfficePptxContent, {
      bytes: DECK_BYTES,
      fileName: 'deck-budget-12.pptx',
      isDark: false,
      onOpenLink: () => {},
      onReady: () => {},
      onFailed: (error: unknown) => {
        throw error
      },
      viewApiRef,
      onCurrentSlideChange: report,
      ...props,
    }),
  )
  return { ...rendered, viewApiRef: viewApiRef as { current: import('../pptx-view-api').PptxViewApi | null }, slides }
}

describe('PptxViewApi over the real deck-budget-12 fixture (POO-449 U6a)', () => {
  it('builds the deck: 12 slides, the chrome receives slideCount through the ref', async () => {
    const { viewApiRef } = renderDeck()
    const api = await waitFor(() => {
      expect(viewApiRef.current).toBeTruthy()
      return viewApiRef.current!
    })
    expect(api.slideCount).toBe(12)
  })

  it('search 「预算」 hits pages 3 and 7 (indexes 2 and 6), 2 matches each, ascending', async () => {
    const { viewApiRef } = renderDeck()
    const api = await waitFor(() => {
      expect(viewApiRef.current).toBeTruthy()
      return viewApiRef.current!
    })
    const hits = api.search('预算')
    expect(hits.map((hit) => hit.slideIndex)).toEqual([2, 6])
    expect(hits.map((hit) => hit.count)).toEqual([2, 2])
    // Every hit carries its per-slide results for the highlights…
    for (const hit of hits) expect(hit.results.length).toBe(hit.count)
    // …and a snippet from the slide's own text.
    expect(hits[0]!.snippet).toContain('预算')
    // Blank / no-match queries are empty.
    expect(api.search('   ')).toEqual([])
    expect(api.search('根本不存在的词组')).toEqual([])
  })

  it('highlight draws the overlay inside the slide host at the intrinsic bounds', async () => {
    const { viewApiRef, container } = renderDeck()
    const api = await waitFor(() => {
      expect(viewApiRef.current).toBeTruthy()
      return viewApiRef.current!
    })
    const hit = api.search('预算')[0]!
    const result = hit.results[0]!
    await api.highlight(result)
    const host = container.querySelectorAll('.polo-pptx-frame')[2]!.firstElementChild as HTMLElement
    const overlay = host.querySelector('.polo-pptx-search-hit') as HTMLElement
    expect(overlay).toBeTruthy()
    // happy-dom truncates style values to 6 decimals — compare numerically.
    const stylePx = (value: string): number => Number.parseFloat(value)
    expect(Math.abs(stylePx(overlay.style.left) - result.bounds.x)).toBeLessThan(1e-4)
    expect(Math.abs(stylePx(overlay.style.top) - result.bounds.y)).toBeLessThan(1e-4)
    expect(Math.abs(stylePx(overlay.style.width) - result.bounds.w)).toBeLessThan(1e-4)
    expect(Math.abs(stylePx(overlay.style.height) - result.bounds.h)).toBeLessThan(1e-4)
    expect(overlay.dataset.hitSlide).toBe('2')
    // The active variant carries `.is-active`; the plain one does not.
    await api.highlight(hit.results[1]!, { active: true })
    const overlays = host.querySelectorAll('.polo-pptx-search-hit')
    expect(overlays.length).toBe(2)
    expect(overlays[1]!.classList.contains('is-active')).toBe(true)
    expect(overlays[0]!.classList.contains('is-active')).toBe(false)
  })

  it('goToSlide scrolls the target frame and reports (target, total) immediately', async () => {
    const spy = spyScrollIntoView()
    spy.install()
    try {
      const { viewApiRef, slides } = renderDeck()
      const api = await waitFor(() => {
        expect(viewApiRef.current).toBeTruthy()
        return viewApiRef.current!
      })
      slides.length = 0
      api.goToSlide(5)
      expect(slides).toEqual([[5, 12]])
      expect(spy.calls.length).toBe(1)
      expect((spy.calls[0]!.options as Record<string, unknown>).block).toBe('start')
      // The scrolled element IS the slide-6 frame.
      expect(spy.calls[0]!.el.dataset.slideIndex).toBe('5')
      // Out-of-range requests clamp instead of throwing / misreporting.
      api.goToSlide(99)
      expect(slides.at(-1)).toEqual([11, 12])
    } finally {
      spy.restore()
    }
  })

  it('clearHighlights removes every overlay from every slide', async () => {
    const { viewApiRef, container } = renderDeck()
    const api = await waitFor(() => {
      expect(viewApiRef.current).toBeTruthy()
      return viewApiRef.current!
    })
    for (const hit of api.search('预算')) {
      for (const result of hit.results) await api.highlight(result)
    }
    expect(container.querySelectorAll('.polo-pptx-search-hit').length).toBe(4)
    api.clearHighlights()
    expect(container.querySelectorAll('.polo-pptx-search-hit').length).toBe(0)
  })

  it('renderThumbnail renders a slide into an external container and the dispose releases it', async () => {
    const { viewApiRef } = renderDeck()
    const api = await waitFor(() => {
      expect(viewApiRef.current).toBeTruthy()
      return viewApiRef.current!
    })
    const container = document.createElement('div')
    document.body.appendChild(container)
    try {
      const dispose = await api.renderThumbnail(2, container, 64)
      // The thumbnail renders at the slide's intrinsic size under a scale
      // transform — never a main frame.
      expect(container.querySelector('svg')).toBeTruthy()
      expect(container.dataset.slideIndex).toBeUndefined()
      dispose()
      expect(container.firstElementChild).toBeNull()
    } finally {
      container.remove()
    }
  })

  it('restores the saved slide from viewer-state at the first frame-ready moment (UEV-01)', async () => {
    resetViewerStateForTests()
    // A previous session left slide 6 (index 5) in the bucket.
    writeViewerViewState('pptx-restore-bucket', { slideIndex: 5 })
    const spy = spyScrollIntoView()
    spy.install()
    try {
      const viewApiRef = { current: null } as { current: unknown }
      const slides: Array<[number, number]> = []
      const rendered = render(
        createElement(
          ViewerStateKeyProvider,
          { stateKey: 'pptx-restore-bucket' },
          createElement(OfficePptxContent, {
            bytes: DECK_BYTES,
            fileName: 'deck-budget-12.pptx',
            isDark: false,
            onOpenLink: () => {},
            onReady: () => {},
            onFailed: (error: unknown) => {
              throw error
            },
            viewApiRef,
            onCurrentSlideChange: (index: number, total: number) => slides.push([index, total]),
          }),
        ),
      )
      // A real pane width so the BUILD-time layout runs and the restore fires
      // at the first frame-ready moment (the sizing test's stub pattern).
      const root = rendered.container.querySelector('[data-testid="office-pptx-content"]') as HTMLElement
      Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 900 })
      // The restore reports the saved slide (5) with the deck total — and it
      // scrolled the target frame.
      await waitFor(() => {
        expect(slides).toContainEqual([5, 12])
        expect(viewApiRef.current).toBeTruthy()
      })
      const frame6 = rendered.container.querySelectorAll('.polo-pptx-frame')[5] as HTMLElement
      expect(spy.calls.some((call) => call.el === frame6)).toBe(true)
      rendered.unmount()
    } finally {
      spy.restore()
      resetViewerStateForTests()
    }
  })
})
