/**
 * POO-585 U7 — ImagePreviewOverlay's 换装, isolated:
 *
 * - inside a tabbed host (a scoped ViewerChromeRegistry above): the old
 *   header is NOT rendered (PreviewOverlay's W1 suppression), the merged
 *   ZoomControl + ItemNavigator portal into the second row's outlet, the
 *   menu carries 适合宽度/适合整页 + presets and NO separate reset button,
 *   适合宽度 = scale-1 rendered width fills the container width (§1-④), and
 *   the overlay's own ⌘+/−/0 window keydown is OFF (Main's nudge is the
 *   single owner, §1-③); the HOST's ladder drives the zoom forms (review
 *   P2-1) and a single image publishes NO navigator toggles (review P2-1:
 *   file tabs are always single);
 * - outside any host (null registry): the header — now with the SAME merged
 *   ZoomControl (review P2-2: the old ZoomControls + standalone reset key
 *   are gone) — renders as before, and the overlay's own keyboard shortcuts
 *   stay on;
 * - review P2-3: a MODAL overlay (embedded=false) opened INSIDE a tabbed
 *   host's provider keeps its own header, never portals into row 2, leaves
 *   the host viewer's caps untouched, and keeps its own zoom shortcuts.
 *
 * The image load path is stubbed (loadDataUrl resolves a data URL at once);
 * geometry is the repo's rect-model convention — getBoundingClientRect is
 * fed by hand, real-Chromium layout stays with the e2e harness.
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/overlay/__tests__/ImagePreviewOverlay.isolated.tsx`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const { render, screen, cleanup, fireEvent, waitFor, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { setupI18n, i18n } = await import('@polo-ai/shared/i18n')
const { I18nextProvider } = await import('react-i18next')
const { createViewerChromeRegistry, ViewerChromeProvider, ViewerChromeOutlet } = await import('../viewer-chrome')
const { ImagePreviewOverlay } = await import('../ImagePreviewOverlay')

const ITEMS = [
  { src: '/tmp/one.png', label: 'one' },
  { src: '/tmp/two.png', label: 'two' },
  { src: '/tmp/three.png', label: 'three' },
]

const DATA_URL = 'data:image/png;base64,AAAA'

beforeEach(() => {
  setupI18n().changeLanguage('en')
})

afterEach(cleanup)

function mountOverlay(props: Record<string, unknown> = {}) {
  const viewer = createElement(ImagePreviewOverlay, {
    embedded: true,
    isOpen: true,
    onClose: () => {},
    filePath: '/tmp/one.png',
    items: ITEMS,
    loadDataUrl: async () => DATA_URL,
    ...props,
  })
  return render(createElement(I18nextProvider, { i18n }, viewer))
}

function mountOverlayInChromeHost(
  registry: ReturnType<typeof createViewerChromeRegistry>,
  props: Record<string, unknown> = {},
) {
  const viewer = createElement(ImagePreviewOverlay, {
    embedded: true,
    isOpen: true,
    onClose: () => {},
    filePath: '/tmp/one.png',
    items: ITEMS,
    loadDataUrl: async () => DATA_URL,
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

/** The rendered <img> once the (stubbed) load resolves. */
async function waitForImage(): Promise<HTMLImageElement> {
  return await waitFor(() => {
    const img = document.querySelector('img[src="' + DATA_URL + '"]') as HTMLImageElement | null
    expect(img).toBeTruthy()
    return img!
  })
}

describe('ImagePreviewOverlay 页签第二行接入 (POO-585 U7)', () => {
  it('chrome mode: no self header — navigator + merged zoom portal into the row outlet', async () => {
    const registry = createViewerChromeRegistry()
    mountOverlayInChromeHost(registry)
    await waitForImage()

    // The old header is gone (close button, path badge — the tab strip/row 1 own them).
    expect(screen.queryByTitle('Close (Esc)')).toBeNull()
    expect(screen.queryByTitle('Copy path')).toBeNull()
    // The row-2 cluster carries the navigator and the merged zoom control.
    const outlet = chromeOutlet()
    expect(outlet.contains(screen.getByTitle('Previous item'))).toBe(true)
    expect(outlet.contains(screen.getByTestId('viewer-zoom'))).toBe(true)
    // caps: the navigator's prev/pick/next cluster, no page nav, no marker.
    expect(registry.getCaps()).toEqual({
      marker: false, toggleCount: 3, toggleLabeled: false, pageNav: false, zoom: true, editChips: false, editToggle: false,
    })
  })

  it('chrome zoom menu offers 适合宽度/适合整页 + presets, and NO separate reset button', async () => {
    const registry = createViewerChromeRegistry()
    mountOverlayInChromeHost(registry)
    await waitForImage()

    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))
    const menu = screen.getByTestId('viewer-zoom-menu')
    expect(menu.contains(screen.getByTestId('viewer-zoom-fit-width'))).toBe(true)
    expect(menu.contains(screen.getByTestId('viewer-zoom-fit-page'))).toBe(true)
    expect(menu.contains(screen.getByTestId('viewer-zoom-preset-100'))).toBe(true)
    expect(menu.contains(screen.getByTestId('viewer-zoom-preset-200'))).toBe(true)
    // The standalone 复原 key is gone (100% preset answers it).
    expect(screen.queryByTitle('Reset zoom (⌘0)')).toBeNull()
  })

  it('适合宽度: the scale-1 rendered width fills the container width, translate resets, clamped 0.25–4', async () => {
    const registry = createViewerChromeRegistry()
    mountOverlayInChromeHost(registry)
    const img = await waitForImage()

    // Rect model (§1-④): at scale 1 the image renders 400px wide inside an
    // 800px container → 适合宽度 lands exactly 200%.
    const container = img.parentElement as HTMLElement
    Object.defineProperty(container, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ width: 800, height: 600, left: 0, top: 0 } as DOMRect),
    })
    Object.defineProperty(img, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ width: 400, height: 300, left: 0, top: 0 } as DOMRect),
    })

    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))
    fireEvent.click(screen.getByTestId('viewer-zoom-fit-width'))
    expect(img.style.transform).toContain('scale(2)')
    // Translate reset with the fit (§1-④).
    expect(img.style.transform).toContain('translate(0px, 0px)')

    // The clamp ceiling: a 40px scale-1 width in an 800px container wants
    // 2000% — clamped to 400% (RICH_BLOCK maxScale 4).
    Object.defineProperty(img, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ width: 40, height: 30, left: 0, top: 0 } as DOMRect),
    })
    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))
    fireEvent.click(screen.getByTestId('viewer-zoom-fit-width'))
    expect(img.style.transform).toContain('scale(4)')
  })

  it('chrome mode: the overlay drops its own ⌘+/−/0 window keydown (Main is the single owner)', async () => {
    const registry = createViewerChromeRegistry()
    mountOverlayInChromeHost(registry)
    const img = await waitForImage()

    // One ⌘= stroke reaches ONLY the nudge channel; with no nudge fired the
    // DOM sees no second handler — the scale must stay 1.
    fireEvent.keyDown(window, { key: '=', ctrlKey: true })
    expect(img.style.transform).toContain('scale(1)')

    // The nudge steps once per request through the SAME hook as the buttons.
    act(() => { registry.requestZoom('zoomIn') })
    await waitFor(() => expect(img.style.transform).toContain('scale(1.25)'))
    act(() => { registry.requestZoom('zoomReset') })
    await waitFor(() => expect(img.style.transform).toContain('scale(1)'))
  })

  it('chrome mode with a SINGLE image (file tabs): the navigator renders nothing and toggleCount is 0 (review P2-1)', async () => {
    const registry = createViewerChromeRegistry()
    mountOverlayInChromeHost(registry, { items: undefined })
    await waitForImage()

    const outlet = chromeOutlet()
    expect(outlet.contains(screen.getByTestId('viewer-zoom'))).toBe(true)
    expect(screen.queryByTitle('Previous item')).toBeNull()
    // ItemNavigator returns null for ≤1 items — the caps must not reserve a
    // navigator budget the row never renders.
    expect(registry.getCaps().toggleCount).toBe(0)
    expect(registry.getCaps().zoom).toBe(true)
  })

  it('chrome mode follows the host ladder (review P2-1): zoom mini drops the middle menu, compact narrows it', async () => {
    const registry = createViewerChromeRegistry()
    const view = mountOverlayInChromeHost(registry)
    await waitForImage()
    expect(view.getByTestId('viewer-zoom-menu-toggle')).toBeTruthy()

    await act(async () => {
      registry.setLayout({
        showSource: false, showToggles: true, showPageTotal: true, zoomForm: 'mini',
        markerForm: 'full', editToggleForm: 'full', showSaveStatus: true, syncChipCompact: false,
      })
    })
    await waitFor(() => expect(view.queryByTestId('viewer-zoom-menu-toggle')).toBeNull())
    expect(view.getByTestId('viewer-zoom-out')).toBeTruthy()
    expect(view.getByTestId('viewer-zoom-in')).toBeTruthy()

    await act(async () => {
      registry.setLayout({
        showSource: false, showToggles: true, showPageTotal: true, zoomForm: 'compact',
        markerForm: 'full', editToggleForm: 'full', showSaveStatus: true, syncChipCompact: false,
      })
    })
    await waitFor(() => expect(view.getByTestId('viewer-zoom-menu-toggle').className).toContain('min-w-[56px]'))
  })

  it('closed in a tabbed host: no row controls, zero caps (no budget reserved)', async () => {
    const registry = createViewerChromeRegistry()
    const view = mountOverlayInChromeHost(registry)
    await waitForImage()
    expect(chromeOutlet().contains(screen.getByTestId('viewer-zoom'))).toBe(true)

    view.rerender(
      createElement(I18nextProvider, { i18n },
        createElement(ViewerChromeProvider, { registry },
          createElement(ViewerChromeOutlet, { registry }),
          createElement(ImagePreviewOverlay, {
            embedded: true,
            isOpen: false,
            onClose: () => {},
            filePath: '/tmp/one.png',
            items: ITEMS,
            loadDataUrl: async () => DATA_URL,
          }),
        ),
      ),
    )
    expect(screen.queryByTestId('viewer-zoom')).toBeNull()
    expect(registry.getCaps().toggleCount).toBe(0)
    expect(registry.getCaps().zoom).toBe(false)
  })
})

describe('ImagePreviewOverlay 旧浮层面目 (null chrome, 非页签宿主零改动)', () => {
  it('keeps the old header: the SAME merged ZoomControl rides it (review P2-2 — both paths one control, 适合宽度 in the menu, no standalone reset key)', async () => {
    mountOverlay()
    await waitForImage()

    // The header is present (close + the merged control), no row outlet exists.
    expect(screen.getByTitle('Close (Esc)')).toBeTruthy()
    expect(screen.getByTestId('viewer-zoom')).toBeTruthy()
    expect(screen.queryByTitle('Reset zoom (⌘0)')).toBeNull()
    // The merged control's menu: fit width / fit page + presets — one control
    // answers 「怎么让内容大小合适」 in both the header and the row.
    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))
    expect(screen.getByTestId('viewer-zoom-fit-width')).toBeTruthy()
    expect(screen.getByTestId('viewer-zoom-fit-page')).toBeTruthy()
    expect(screen.getByTestId('viewer-zoom-preset-100')).toBeTruthy()
    expect(document.querySelector('[data-testid="browser-area-row2-controls"]')).toBeNull()
  })

  it('keeps the overlay-own ⌘+/−/0 window keydown (no host owns zoom here)', async () => {
    mountOverlay()
    const img = await waitForImage()
    expect(img.style.transform).toContain('scale(1)')

    fireEvent.keyDown(window, { key: '=', metaKey: true })
    await waitFor(() => expect(img.style.transform).toContain('scale(1.25)'))
    fireEvent.keyDown(window, { key: '0', metaKey: true })
    await waitFor(() => expect(img.style.transform).toContain('scale(1)'))
  })
})

describe('ImagePreviewOverlay 嵌套浮层 (review P2-3: a MODAL overlay inside a tabbed host never joins the chrome)', () => {
  it('embedded=false inside a provider: keeps its own header, does NOT portal into row 2, host caps untouched, zoom shortcuts stay on', async () => {
    const registry = createViewerChromeRegistry()
    // The host viewer's caps (what a markdown tab's pane would have published).
    const HOST_CAPS = { marker: false, toggleCount: 1, toggleLabeled: false, pageNav: true, zoom: true, editChips: false, editToggle: false }
    act(() => { registry.setCaps(HOST_CAPS) })

    const view = mountOverlayInChromeHost(registry, { embedded: false })
    await waitForImage()

    // Own header (the modal branch is never suppressed), with the merged control.
    expect(screen.getByTitle('Close (Esc)')).toBeTruthy()
    expect(screen.getByTestId('viewer-zoom')).toBeTruthy()
    // The row-2 outlet exists but stays EMPTY — the overlay's controls did not
    // teleport into it.
    const outlet = chromeOutlet()
    expect(outlet.querySelector('[data-testid="viewer-zoom"]')).toBeNull()
    expect(outlet.querySelector('[title="Previous item"]')).toBeNull()
    // The overlay published NOTHING: the host viewer's caps survive mount…
    expect(registry.getCaps()).toEqual(HOST_CAPS)
    // …its own zoom shortcuts are NOT disabled (⌘= steps 1.25)…
    const img = await waitForImage()
    fireEvent.keyDown(window, { key: '=', metaKey: true })
    await waitFor(() => expect(img.style.transform).toContain('scale(1.25)'))
    // …and the unmount publishes no zero-caps stomp either.
    view.unmount()
    expect(registry.getCaps()).toEqual(HOST_CAPS)
  })
})
