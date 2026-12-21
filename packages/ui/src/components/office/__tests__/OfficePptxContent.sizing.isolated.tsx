/**
 * POO-321 (OFFSZ-01/03) — OfficePptxContent 尺寸自适应 isolated coverage:
 *
 * - ZERO-WIDTH mount (the production parking→embed flow, a hidden pane, the
 *   646px-panel walkthrough bug): the build must NOT clamp to 200px — frames
 *   stay unmeasured, the first slide does NOT render, onReady does NOT fire;
 * - the ResizeObserver's real-width callback sizes the frames
 *   (pane − GAP*2), renders the first slide and THEN reports onReady (就绪时
 *   内容必须已可见、有真实宽度);
 * - a following resize re-fits frame width/height/scale with STYLE updates
 *   only — rendered slides are NOT re-rendered, onReady does not re-fire;
 * - a mount that already has a real width sizes + reports ready at build time,
 *   exactly once, even when more ResizeObserver callbacks follow.
 *
 * The renderer module is stubbed (the library itself is exercised by the
 * REALDOC harness); geometry rides the established
 * `Object.defineProperty(el, 'clientWidth', …)` stub — happy-dom has no
 * layout, `clientWidth` reads 0 until patched, which IS the zero-width mount.
 * ResizeObserver is a controllable stub (happy-dom has none; the passive
 * stubs in the browser-area tests never fire) and rAF is synchronous so each
 * fired callback lands its layout immediately.
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/office/__tests__/OfficePptxContent.sizing.isolated.tsx`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}

// Synchronous frames — the component's rAF throttle resolves immediately.
;(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
  cb(0)
  return 0
}
;(globalThis as any).cancelAnimationFrame = () => {}

// --- controllable ResizeObserver: callbacks fired by hand per instance. ----
const resizeCallbacks: Array<ResizeObserverCallback> = []
class FakeResizeObserver {
  constructor(cb: ResizeObserverCallback) {
    resizeCallbacks.push(cb)
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}
;(globalThis as any).ResizeObserver = FakeResizeObserver
const fireResize = () => {
  for (const cb of [...resizeCallbacks]) cb([], {} as ResizeObserver)
}

// --- @aiden0z/pptx-renderer/browser: a 720×405 two-slide deck. -------------
let renderSlideCalls = 0
mock.module('@aiden0z/pptx-renderer/browser', () => ({
  RECOMMENDED_ZIP_LIMITS: {},
  parseZipLazyMedia: async () => ({ files: [] }),
  buildPresentation: () => ({
    width: 720,
    height: 405,
    slides: [{ id: 'slide-1' }, { id: 'slide-2' }],
  }),
  materializeSlideNodes: () => {},
  // POO-449 U6a: the view API imports the search surface from the same module.
  searchPresentation: () => [],
  // POO-450 U8/U9: the selection adapter + the change highlight import the
  // text-index surface from the same module (unused by these sizing tests).
  buildTextIndex: () => [],
  renderSlide: () => {
    renderSlideCalls++
    const element = document.createElement('div')
    element.dataset.testid = 'pptx-slide-stub'
    element.textContent = `第 ${renderSlideCalls} 张幻灯片`
    return { element, ready: Promise.resolve(), dispose: () => {} }
  },
}))

const React = await import('react')
const { createElement } = React
const { render, cleanup, waitFor } = await import('@testing-library/react')
const { default: OfficePptxContent } = await import('../OfficePptxContent')

afterEach(() => {
  cleanup()
  renderSlideCalls = 0
  resizeCallbacks.length = 0
})

const BYTES = new Uint8Array([1, 2, 3])
const baseProps = (overrides: Record<string, unknown> = {}) => ({
  bytes: BYTES,
  fileName: '需求文档V2.3.pptx',
  isDark: false,
  onOpenLink: () => {},
  onReady: () => {},
  onFailed: () => {},
  ...overrides,
})

/** The component's scroll root (the ResizeObserver's observed node). */
function scrollRoot(container: HTMLElement): HTMLElement {
  return container.querySelector('[data-testid="office-pptx-content"]') as HTMLElement
}

/** Patch the pane geometry the way the real DOM would report it. */
function stubClientWidth(root: HTMLElement, clientWidth: number): void {
  Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => clientWidth })
}

function frames(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('.polo-pptx-frame')]
}

describe('OfficePptxContent 尺寸自适应 (POO-321)', () => {
  it('zero-width mount: NO 200px clamp — frames unmeasured, no render, no onReady', async () => {
    const ready: number[] = []
    const { container } = render(createElement(OfficePptxContent, baseProps({ onReady: () => ready.push(1) })))
    const root = scrollRoot(container)
    // happy-dom reports clientWidth 0 — exactly the parking→embed mount shape.
    stubClientWidth(root, 0)
    // The build settles (two frames in the DOM)…
    await waitFor(() => expect(frames(container).length).toBe(2))
    // …but the zero-width guard kept EVERYTHING unrendered: no size, no
    // 200px strip, no slide canvas, no readiness.
    await new Promise((resolve) => setTimeout(resolve, 20))
    for (const frame of frames(container)) {
      expect(frame.style.width).toBe('')
      expect(frame.style.height).toBe('')
    }
    expect(container.querySelector('[data-testid="pptx-slide-stub"]')).toBeNull()
    expect(ready).toEqual([])
  })

  it('the real-width ResizeObserver callback sizes the frames, renders slide 1, THEN reports onReady', async () => {
    const ready: number[] = []
    const { container } = render(createElement(OfficePptxContent, baseProps({ onReady: () => ready.push(1) })))
    const root = scrollRoot(container)
    stubClientWidth(root, 0)
    await waitFor(() => expect(frames(container).length).toBe(2))
    expect(container.querySelector('[data-testid="pptx-slide-stub"]')).toBeNull()

    // First REAL width (a 646px panel walkthrough: clientWidth 646 − 32 = 614).
    stubClientWidth(root, 646)
    fireResize()
    const sized = await waitFor(() => {
      const list = frames(container)
      expect(list[0]!.style.width).toBe('614px')
      return list
    })
    // 614/720 scale — heights follow the built aspect ratio, never 200, never 0.
    expect(sized[0]!.style.height).toBe(`${Math.round(405 * (614 / 720))}px`)
    expect(sized[1]!.style.width).toBe('614px')
    const host = sized[0]!.firstElementChild as HTMLElement
    expect(host.style.transform).toBe(`scale(${614 / 720})`)
    // The first frame painted and readiness came AFTER the layout — exactly once.
    expect(container.querySelector('[data-testid="pptx-slide-stub"]')).toBeTruthy()
    expect(renderSlideCalls).toBe(1)
    await waitFor(() => expect(ready).toEqual([1]))
  })

  it('a following resize re-fits with STYLE updates only — no re-render, no onReady re-fire', async () => {
    const ready: number[] = []
    const { container } = render(createElement(OfficePptxContent, baseProps({ onReady: () => ready.push(1) })))
    const root = scrollRoot(container)
    stubClientWidth(root, 0)
    await waitFor(() => expect(frames(container).length).toBe(2))
    stubClientWidth(root, 646)
    fireResize()
    await waitFor(() => expect(frames(container)[0]!.style.width).toBe('614px'))
    expect(ready).toEqual([1])

    // Panel drag → narrower pane: frame geometry follows, the painted slide
    // keeps its DOM node (style-only update), readiness stays single-shot.
    stubClientWidth(root, 446)
    fireResize()
    const refit = await waitFor(() => {
      const list = frames(container)
      expect(list[0]!.style.width).toBe(`${446 - 32}px`)
      return list
    })
    expect(refit[0]!.style.height).toBe(`${Math.round(405 * (414 / 720))}px`)
    expect(refit[1]!.style.width).toBe(`${446 - 32}px`)
    expect((refit[0]!.firstElementChild as HTMLElement).style.transform).toBe(`scale(${414 / 720})`)
    expect(renderSlideCalls).toBe(1)
    const stub = container.querySelector('[data-testid="pptx-slide-stub"]')
    expect(stub?.textContent).toContain('第 1 张')
    expect(ready).toEqual([1])
  })

  it('mount with a real width sizes + reports ready at BUILD time, exactly once', async () => {
    const ready: number[] = []
    const { container } = render(createElement(OfficePptxContent, baseProps({ onReady: () => ready.push(1) })))
    // The pane already had its width when the build ran — no ResizeObserver
    // callback needed for readiness.
    stubClientWidth(scrollRoot(container), 900)
    const list = await waitFor(() => {
      const framesNow = frames(container)
      expect(framesNow[0]!.style.width).toBe(`${900 - 32}px`)
      return framesNow
    })
    expect(container.querySelector('[data-testid="pptx-slide-stub"]')).toBeTruthy()
    expect(renderSlideCalls).toBe(1)
    await waitFor(() => expect(ready).toEqual([1]))
    // Extra ResizeObserver noise (panel drag, the spring tail) must not
    // duplicate readiness or re-render the painted slide.
    fireResize()
    fireResize()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(ready).toEqual([1])
    expect(renderSlideCalls).toBe(1)
    expect(list[0]!.style.width).toBe(`${900 - 32}px`)
  })
})
