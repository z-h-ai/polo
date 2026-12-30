/**
 * POO-585 U2 — the ViewerChrome registry + portal infrastructure (plan §2.1):
 * context scoping (a viewer OUTSIDE a provider keeps its own header), the
 * portal's outlet lifecycle, the zoom hook's no-replay discipline, and the
 * 「⋯」-menu action publication path.
 *
 * Run per-file: `bun test ./packages/ui/src/components/overlay/__tests__/viewer-chrome.isolated.tsx`
 */

import { afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { ViewerChromeCapabilities, ViewerChromeMenuAction, ViewerChromeRegistry, ViewerChromeZoomRequest } from '../viewer-chrome'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const { render, screen, cleanup, act } = await import('@testing-library/react')
const { createElement, Fragment, StrictMode } = await import('react')
const { setupI18n, i18n } = await import('@polo-ai/shared/i18n')
const { I18nextProvider } = await import('react-i18next')
const {
  createViewerChromeRegistry,
  ViewerChromeProvider,
  ViewerChromeOutlet,
  ViewerChromePortal,
  useViewerChromeLayout,
  useViewerChromeCapabilities,
  useViewerChromeMenuActions,
  useViewerChromeZoom,
} = await import('../viewer-chrome')
const { PreviewOverlay } = await import('../PreviewOverlay')

beforeAll(async () => {
  setupI18n().changeLanguage('en')
})

afterEach(cleanup)

/** The deferred clear rides one microtask hop (Promise.resolve().then) —
 * yield past it before asserting what survived the cleanup. */
async function flushDeferredClear(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function LayoutProbe() {
  const layout = useViewerChromeLayout()
  return createElement('div', { 'data-testid': 'chrome-layout' }, layout === null ? 'null' : JSON.stringify(layout))
}

function ZoomProbe(props: { delivered: ViewerChromeZoomRequest[] }) {
  useViewerChromeZoom((request) => props.delivered.push(request))
  return createElement('div', { 'data-testid': 'zoom-probe' })
}

function MenuActionsProbe(props: { actions: ViewerChromeMenuAction[] }) {
  useViewerChromeMenuActions(props.actions)
  return createElement('div', { 'data-testid': 'menu-probe' })
}

function CapsProbe(props: { caps: ViewerChromeCapabilities }) {
  useViewerChromeCapabilities(props.caps)
  return null
}

function renderWithI18n(node: ReturnType<typeof createElement>) {
  return render(createElement(I18nextProvider, { i18n }, node))
}

const MARKDOWN_CAPS: ViewerChromeCapabilities = { marker: false, toggleCount: 1, toggleLabeled: true, pageNav: true, zoom: true, editChips: false, editToggle: false }

const COPY_ALL_ACTION: ViewerChromeMenuAction = { id: 'copy-all', i18nKey: 'browserArea.fileMenu.copyAll', icon: 'copy', run: () => {} }

describe('viewer-chrome provider scoping (plan §1-①/②)', () => {
  it('outside a provider the embedded PreviewOverlay keeps its own header (非页签宿主零改动)', () => {
    renderWithI18n(
      createElement(PreviewOverlay, {
        isOpen: true,
        embedded: true,
        onClose: () => {},
        title: 'Doc',
        typeBadge: { icon: FileTextStubIcon, label: 'TXT', variant: 'neutral' },
      }, createElement('div', null, 'body-content')),
    )
    expect(screen.queryByText('Doc')).not.toBeNull()
    expect(screen.getByText('body-content')).not.toBeNull()
  })

  it('inside a tabbed host the embedded PreviewOverlay drops its header (structured props ignored)', () => {
    const registry = createViewerChromeRegistry()
    renderWithI18n(
      createElement(ViewerChromeProvider, { registry },
        createElement(PreviewOverlay, {
          isOpen: true,
          embedded: true,
          onClose: () => {},
          title: 'Doc',
          typeBadge: { icon: FileTextStubIcon, label: 'TXT', variant: 'neutral' },
        }, createElement('div', null, 'body-content')),
      ),
    )
    expect(screen.queryByText('Doc')).toBeNull()
    expect(screen.getByText('body-content')).not.toBeNull()
    // Outside the provider the same probe reads null layout (非页签宿主为 null).
    renderWithI18n(createElement(LayoutProbe))
    expect(screen.getByTestId('chrome-layout').textContent).toBe('null')
  })
})

describe('ViewerChromeOutlet / ViewerChromePortal', () => {
  it('portals its children into the registered outlet element', () => {
    const registry = createViewerChromeRegistry()
    renderWithI18n(
      createElement(ViewerChromeProvider, { registry },
        createElement(ViewerChromeOutlet, { registry }),
        createElement(ViewerChromePortal, null, createElement('div', { 'data-testid': 'portal-probe' }, 'portal-content')),
      ),
    )
    const outlet = document.querySelector('[data-testid="browser-area-row2-controls"]')
    expect(outlet).not.toBeNull()
    expect(outlet!.contains(screen.getByTestId('portal-probe'))).toBe(true)
    expect(screen.getByText('portal-content')).not.toBeNull()
  })

  it('renders null without an outlet and follows the outlet mounting live', () => {
    const registry = createViewerChromeRegistry()
    const view = renderWithI18n(
      createElement(ViewerChromeProvider, { registry },
        createElement(ViewerChromePortal, null, createElement('div', { 'data-testid': 'portal-probe' }, 'portal-content')),
      ),
    )
    expect(screen.queryByTestId('portal-probe')).toBeNull()
    // The outlet mounts later — the registry notify flips the portal on.
    act(() => {
      view.rerender(
        createElement(I18nextProvider, { i18n },
          createElement(ViewerChromeProvider, { registry },
            createElement(ViewerChromeOutlet, { registry }),
            createElement(ViewerChromePortal, null, createElement('div', { 'data-testid': 'portal-probe' }, 'portal-content')),
          ),
        ),
      )
    })
    expect(screen.getByTestId('portal-probe')).not.toBeNull()
  })

  it('a portal outside any provider renders nothing (context scoping, no module-global map)', () => {
    renderWithI18n(createElement(ViewerChromePortal, null, createElement('div', { 'data-testid': 'portal-probe' })))
    expect(screen.queryByTestId('portal-probe')).toBeNull()
  })
})

describe('useViewerChromeZoom — no-replay discipline (plan §1-③ / §8-③)', () => {
  it('delivers only requests that arrive AFTER mount, n monotonically increasing', () => {
    const registry: ViewerChromeRegistry = createViewerChromeRegistry()
    // A nudge fired BEFORE the viewer mounts…
    act(() => { registry.requestZoom('zoomIn') })
    expect(registry.getZoomRequest()).toEqual({ action: 'zoomIn', n: 1 })

    const delivered: ViewerChromeZoomRequest[] = []
    const view = renderWithI18n(
      createElement(ViewerChromeProvider, { registry }, createElement(ZoomProbe, { delivered })),
    )
    // …is NOT replayed on mount.
    expect(delivered).toEqual([])

    // New requests deliver, with the monotonic n.
    act(() => { registry.requestZoom('zoomOut') })
    expect(delivered).toEqual([{ action: 'zoomOut', n: 2 }])

    // A remounting viewer does not see the history either.
    view.unmount()
    const remounted: ViewerChromeZoomRequest[] = []
    renderWithI18n(
      createElement(ViewerChromeProvider, { registry }, createElement(ZoomProbe, { delivered: remounted })),
    )
    expect(remounted).toEqual([])
    act(() => { registry.requestZoom('zoomReset') })
    expect(remounted).toEqual([{ action: 'zoomReset', n: 3 }])
    expect(registry.getZoomRequest()).toEqual({ action: 'zoomReset', n: 3 })
  })
})

describe('useViewerChromeMenuActions — publish / replace / clear', () => {
  it('publishes into the registry, replaces on id change, clears on unmount', async () => {
    const registry = createViewerChromeRegistry()
    const actions = [COPY_ALL_ACTION]
    const view = renderWithI18n(
      createElement(ViewerChromeProvider, { registry }, createElement(MenuActionsProbe, { actions })),
    )
    expect(registry.getMenuActions()).toHaveLength(1)
    expect(registry.getMenuActions()[0].id).toBe('copy-all')

    // Same ids republished (fresh closures every render) — no duplication.
    // POO-585 复查 fix (P1-A): the superseded cleanup's deferred clear must
    // NOT land — flush the microtask BEFORE asserting (this case used to
    // pass only because it asserted pre-flush, hiding the wipe).
    view.rerender(
      createElement(I18nextProvider, { i18n },
        createElement(ViewerChromeProvider, { registry }, createElement(MenuActionsProbe, { actions: [{ ...COPY_ALL_ACTION, run: () => {} }] })),
      ),
    )
    await flushDeferredClear()
    expect(registry.getMenuActions()).toHaveLength(1)
    expect(registry.getMenuActions()[0].id).toBe('copy-all')

    // A different id set replaces the list.
    const other: ViewerChromeMenuAction[] = [{ id: 'copy-selection', i18nKey: 'x', icon: 'copy', run: () => {} }]
    act(() => {
      view.rerender(
        createElement(I18nextProvider, { i18n },
          createElement(ViewerChromeProvider, { registry }, createElement(MenuActionsProbe, { actions: other })),
        ),
      )
    })
    expect(registry.getMenuActions().map((action) => action.id)).toEqual(['copy-selection'])

    // Unmount clears — a gone viewer must not leave menu entries behind.
    // 复查 #185 fix: the clear is DEFERRED one microtask (a synchronous emit
    // inside the unmount's passive phase ping-pongs the registry's
    // subscribers to the nested-update limit) — flush before asserting.
    view.unmount()
    await flushDeferredClear()
    expect(registry.getMenuActions()).toEqual([])
  })

  it('StrictMode-shaped double setup→cleanup→setup keeps the actions (P1-C)', async () => {
    const registry = createViewerChromeRegistry()
    // Dev main.tsx mounts under <React.StrictMode>: the effect runs, its
    // cleanup runs, the effect runs again — all within the mount. The second
    // setup's generation must cancel the first cleanup's deferred clear.
    const view = renderWithI18n(
      createElement(ViewerChromeProvider, { registry },
        createElement(Fragment, null,
          createElement(StrictMode, null, createElement(MenuActionsProbe, { actions: [COPY_ALL_ACTION] })),
        ),
      ),
    )
    expect(registry.getMenuActions()).toHaveLength(1)
    await flushDeferredClear()
    expect(registry.getMenuActions()).toHaveLength(1)
    expect(registry.getMenuActions()[0].id).toBe('copy-all')
    view.unmount()
    await flushDeferredClear()
    expect(registry.getMenuActions()).toEqual([])
  })

  it('same-commit keyed handover: unmount A + mount B with the same id keeps the menu (P1-B)', async () => {
    const registry = createViewerChromeRegistry()
    // FileTabContent switches read-only tabs by `key={path}`: the old viewer
    // unmounts and the new one mounts IN THE SAME COMMIT, both publishing
    // id 'copy-all'. Ids are not ownership — the successor's element must
    // survive the predecessor's deferred clear.
    const successorAction: ViewerChromeMenuAction = { ...COPY_ALL_ACTION, run: () => {} }
    const view = renderWithI18n(
      createElement(ViewerChromeProvider, { registry }, createElement(MenuActionsProbe, { key: 'tab-a', actions: [COPY_ALL_ACTION] })),
    )
    expect(registry.getMenuActions()[0]).toBe(COPY_ALL_ACTION)
    act(() => {
      view.rerender(
        createElement(I18nextProvider, { i18n },
          createElement(ViewerChromeProvider, { registry }, createElement(MenuActionsProbe, { key: 'tab-b', actions: [successorAction] })),
        ),
      )
    })
    await flushDeferredClear()
    // Still exactly one entry, and it is the SUCCESSOR's element (fresh run
    // closure) — not the predecessor's, and not cleared.
    expect(registry.getMenuActions()).toHaveLength(1)
    expect(registry.getMenuActions()[0]).toBe(successorAction)
  })

  it('deferred clear: no successor clears; a different-id successor is preserved', async () => {
    const registry = createViewerChromeRegistry()
    const view = renderWithI18n(
      createElement(ViewerChromeProvider, { registry }, createElement(MenuActionsProbe, { actions: [COPY_ALL_ACTION] })),
    )
    // (c) Unmount with NO successor — the stale entry still goes away.
    view.unmount()
    await flushDeferredClear()
    expect(registry.getMenuActions()).toEqual([])

    // A different-id successor (published in the same commit as the
    // predecessor's unmount) is NOT wiped by the predecessor's cleanup.
    const other: ViewerChromeMenuAction = { id: 'copy-selection', i18nKey: 'x', icon: 'copy', run: () => {} }
    const view2 = renderWithI18n(
      createElement(ViewerChromeProvider, { registry }, createElement(MenuActionsProbe, { key: 'tab-a', actions: [COPY_ALL_ACTION] })),
    )
    act(() => {
      view2.rerender(
        createElement(I18nextProvider, { i18n },
          createElement(ViewerChromeProvider, { registry }, createElement(MenuActionsProbe, { key: 'tab-b', actions: [other] })),
        ),
      )
    })
    await flushDeferredClear()
    expect(registry.getMenuActions().map((action) => action.id)).toEqual(['copy-selection'])
  })
})

describe('useViewerChromeCapabilities / useViewerChromeLayout', () => {
  it('publishes caps and the host layout; caps reset to zero on unmount', () => {
    const registry = createViewerChromeRegistry()
    const view = renderWithI18n(
      createElement(ViewerChromeProvider, { registry },
        createElement(Fragment, null, createElement(CapsProbe, { caps: MARKDOWN_CAPS }), createElement(LayoutProbe)),
      ),
    )
    expect(registry.getCaps()).toEqual(MARKDOWN_CAPS)
    // Before the host publishes a layout the consumers read the full-form default.
    expect(JSON.parse(screen.getByTestId('chrome-layout').textContent!)).toMatchObject({ zoomForm: 'full', showPageTotal: true })

    act(() => {
      registry.setLayout({ showSource: true, showToggles: false, showPageTotal: false, zoomForm: 'mini', markerForm: 'compact', editToggleForm: 'icon', showSaveStatus: false, syncChipCompact: true })
    })
    expect(JSON.parse(screen.getByTestId('chrome-layout').textContent!)).toMatchObject({ zoomForm: 'mini', showPageTotal: false })

    view.unmount()
    // Zero caps after unmount — a gone viewer reserves no row budget.
    expect(registry.getCaps()).toEqual({ marker: false, toggleCount: 0, toggleLabeled: false, pageNav: false, zoom: false, editChips: false, editToggle: false })
  })

  it('setWidth is host-internal bookkeeping (no throw, no crash)', () => {
    const registry = createViewerChromeRegistry()
    expect(() => registry.setWidth(430)).not.toThrow()
  })
})

/** lucide icon stub — PreviewOverlay only needs a component reference for the badge. */
function FileTextStubIcon(): null {
  return null
}
