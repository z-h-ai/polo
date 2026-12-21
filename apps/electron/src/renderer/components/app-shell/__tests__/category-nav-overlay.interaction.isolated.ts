/**
 * POO-434 U3 (Q16-A) — the yield-band category navigation overlay on the
 * PanelStackContainer desktop branch.
 *
 * Scenario shape: 让位带点开关 → 浮层出现 → 点外面或 Esc → 收起 → 拉宽后关闭.
 * The switch click and the widen-close live in AppShell (covered by the
 * session-list-layout source contract); this file pins the floating layer
 * itself against the real PanelStackContainer:
 * - the sidebar slot mounts ONCE, in the floating layer, never in the column;
 * - closed stays mounted (state preserved) but inert + aria-hidden +
 *   click-transparent — the same FX4 (N1) contract as the session overlay;
 * - outside pointerdown closes it, portal overlay content does not;
 * - Esc rides the shared dismissible-layer bridge under its own layer id;
 * - it never coexists with the floating session list (mutually exclusive by
 *   AppShell's derivation; the component renders exactly what it is told).
 *
 * Isolated-process pattern (see PanelStackContainer.navigator-overlay.isolated.ts):
 * happy-dom + fake jotai store; PanelSlot/PanelResizeSash/CompactPanelTransition
 * stubbed; the dismissible-layer hook recorded.
 * Run per-file: `bun test --isolate ./src/renderer/components/app-shell/__tests__/category-nav-overlay.interaction.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

HTMLElement.prototype.scrollIntoView ??= () => {}

// --- Fake jotai (same topology discipline as the sibling overlay test) ---

function makeFakeStore() {
  const values = new Map<object, unknown>()
  const get = (a: any): unknown => {
    if (!values.has(a)) values.set(a, typeof a.read === 'function' ? undefined : a.init)
    return values.get(a)
  }
  const set = (a: any, ...args: unknown[]): unknown => {
    if (typeof a.write === 'function') {
      a.write((x: any) => get(x), (x: any, v: unknown) => set(x, v), ...args)
      return undefined
    }
    values.set(a, args[0])
    return args[0]
  }
  return { values, get, set }
}

const store = makeFakeStore()

mock.module('jotai', () => ({
  atom: (init?: unknown) => ({ init }),
  getDefaultStore: () => store,
  useStore: () => store,
  useAtomValue: (a: any) => store.get(a),
  useSetAtom: (a: any) => (...args: unknown[]) => store.set(a, ...args),
  useAtom: (a: any) => [store.get(a), (...args: unknown[]) => store.set(a, ...args)],
}))
mock.module('jotai/utils', () => ({
  atomFamily: (factory: (key: string) => any) => {
    const cache = new Map<string, any>()
    return (key: string) => {
      if (!cache.has(key)) cache.set(key, factory(key))
      return cache.get(key)
    }
  },
}))

const panelStackAtomRef: object = { id: 'panelStackAtom' }
const focusedPanelIdAtomRef: object = { id: 'focusedPanelIdAtom' }
const focusedPanelRouteAtomRef: object = { id: 'focusedPanelRouteAtom' }
mock.module('@/atoms/panel-stack', () => ({
  panelStackAtom: panelStackAtomRef,
  focusedPanelIdAtom: focusedPanelIdAtomRef,
  focusedPanelRouteAtom: focusedPanelRouteAtomRef,
}))

mock.module('../../../shared/route-parser', () => ({
  parseRouteToNavigationState: () => null,
}))
mock.module('@/lib/nav-helpers', () => ({
  isDetailNavState: () => false,
}))

// Record the dismissible layers the overlays register (Esc contract). The
// category overlay must ride its OWN layer id, never the session list's.
const dismissibleLayers: Record<string, unknown>[] = []
mock.module('@/context/DismissibleLayerContext', () => ({
  useRegisterDismissibleLayer: (layer: Record<string, unknown> | null) => {
    if (layer) dismissibleLayers.push(layer)
  },
}))

// motion.div → ref-forwarding plain div (animation props dropped), as in the
// sibling tests — both overlays pass refs to their motion.div.
const { createElement, forwardRef } = await import('react')
const motionTags = new Map<string, any>()
const motionProxy: any = new Proxy({}, {
  get: (_target, tag: string) => {
    if (!motionTags.has(tag)) {
      const MotionTag = forwardRef((props: Record<string, unknown>, ref: unknown) => {
        const { initial: _i, animate: _a, transition: _t, exit: _e, whileHover: _h, whileTap: _p, ...rest } = props
        return (createElement as any)(tag, { ...rest, ref })
      })
      motionTags.set(tag, MotionTag)
    }
    return motionTags.get(tag)
  },
})
mock.module('motion/react', () => ({
  motion: motionProxy,
  useReducedMotion: () => true,
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
}))

mock.module('../PanelSlot', () => ({
  PanelSlot: ({ entry }: { entry: { id: string } }) =>
    (createElement as any)('div', { 'data-testid': `panel-slot-${entry.id}` }),
}))
mock.module('../PanelResizeSash', () => ({
  PanelResizeSash: () => (createElement as any)('div', { 'data-testid': 'panel-resize-sash' }),
}))
mock.module('../CompactPanelTransition', () => ({
  CompactPanelTransition: ({ children }: { children: React.ReactNode }) => children,
}))

const { render, cleanup, fireEvent } = await import('@testing-library/react')
const { PANEL_EDGE_INSET } = await import('../panel-constants')
const { CATEGORY_NAV_OVERLAY_LAYER_ID, SESSION_LIST_OVERLAY_LAYER_ID } = await import('../session-list-layout')
const { PanelStackContainer } = await import('../PanelStackContainer')

const SIDEBAR_PROBE_ID = 'sidebar-slot-probe'

function sidebarSlot() {
  return createElement('button', { 'data-testid': SIDEBAR_PROBE_ID, type: 'button' }, '分类导航')
}

function navigatorSlot() {
  return createElement('div', { 'data-testid': 'navigator-slot-probe' })
}

function mountPanelStack(overrides: Record<string, unknown> = {}) {
  store.set(panelStackAtomRef, [{ id: 'panel-1', route: 'chat:sess-1', proportion: 1 }])
  store.set(focusedPanelIdAtomRef, 'panel-1')
  store.set(focusedPanelRouteAtomRef, null)
  const props = {
    sidebarSlot: sidebarSlot(),
    sidebarWidth: 0,
    navigatorSlot: navigatorSlot(),
    navigatorWidth: 300,
    isSidebarAndNavigatorHidden: false,
    ...overrides,
  }
  return render(createElement(PanelStackContainer, props as any))
}

function categoryOverlay(): HTMLElement | null {
  return document.querySelector('[data-category-nav-overlay="true"]')
}

afterEach(() => {
  cleanup()
  dismissibleLayers.length = 0
})

describe('PanelStackContainer floating category navigation overlay (POO-434 U3, Q16-A)', () => {
  it('让位带点开关 → 浮层出现：sidebar slot renders ONCE, inside the open floating layer, not in the column', () => {
    const view = mountPanelStack({
      sidebarAsOverlay: true,
      sidebarOverlayOpen: true,
      sidebarOverlayWidth: 220,
      onSidebarOverlayClose: () => {},
    })

    const overlay = categoryOverlay()
    expect(overlay).toBeTruthy()
    expect(overlay!.getAttribute('data-state')).toBe('open')
    expect(overlay!.querySelector(`[data-testid="${SIDEBAR_PROBE_ID}"]`)).toBeTruthy()
    // Exactly one mounted classification sidebar — the yielded column stays
    // empty in overlay mode (no double mount).
    expect(document.querySelectorAll(`[data-testid="${SIDEBAR_PROBE_ID}"]`).length).toBe(1)
    expect(document.querySelector(`[data-panel-role="sidebar"] [data-testid="${SIDEBAR_PROBE_ID}"]`)).toBeNull()
    // Reused session-overlay container geometry: pinned absolute (the
    // .shadow-* class ships position: relative), hangs below the TopBar band,
    // floor on the band's bottom edge, left edge inset.
    expect((overlay! as HTMLElement).style.position).toBe('absolute')
    expect((overlay! as HTMLElement).style.top).not.toBe('0px')
    expect((overlay! as HTMLElement).style.bottom).not.toBe('0px')
    expect((overlay! as HTMLElement).style.left).toBe(`${PANEL_EDGE_INSET}px`)
    // Open overlay is fully interactive — no inert, not hidden from AT.
    expect(overlay!.hasAttribute('inert')).toBe(false)
    expect(overlay!.getAttribute('aria-hidden')).toBeNull()
    expect(view.getByTestId('panel-slot-panel-1')).toBeTruthy()
  })

  it('收起（closed）：stays mounted (state preserved) but inert + aria-hidden + click-transparent', () => {
    mountPanelStack({
      sidebarAsOverlay: true,
      sidebarOverlayOpen: false,
      sidebarOverlayWidth: 220,
      onSidebarOverlayClose: () => {},
    })

    const overlay = categoryOverlay() as HTMLElement | null
    expect(overlay).toBeTruthy()
    expect(overlay!.getAttribute('data-state')).toBe('closed')
    // Closed hides through x:-100% + opacity:0 (animation runtime); the DOM
    // guarantees the static half: click transparency + out of Tab/a11y tree.
    expect(overlay!.style.pointerEvents).toBe('none')
    expect(overlay!.hasAttribute('inert')).toBe(true)
    expect(overlay!.getAttribute('aria-hidden')).toBe('true')
    expect(document.querySelectorAll(`[data-testid="${SIDEBAR_PROBE_ID}"]`).length).toBe(1)
  })

  it('点浮层外面收起：outside pointerdown closes it; a pointerdown inside (or in a portal menu) does not', () => {
    const closeSpy = mock(() => {})
    const view = mountPanelStack({
      sidebarAsOverlay: true,
      sidebarOverlayOpen: true,
      sidebarOverlayWidth: 220,
      onSidebarOverlayClose: closeSpy,
    })

    // Inside: the slot probe is a descendant of the overlay.
    fireEvent.pointerDown(view.getByTestId(SIDEBAR_PROBE_ID))
    expect(closeSpy).toHaveBeenCalledTimes(0)
    // A portal overlay opened FROM the sidebar (Radix popper wrapper) counts
    // as interacting WITH it — not an outside click.
    const wrapper = document.createElement('div')
    wrapper.setAttribute('data-radix-popper-content-wrapper', '')
    const menuContent = document.createElement('div')
    menuContent.setAttribute('data-slot', 'dropdown-menu-content')
    menuContent.appendChild(document.createElement('div'))
    wrapper.appendChild(menuContent)
    document.body.appendChild(wrapper)
    try {
      fireEvent.pointerDown(menuContent.firstChild as Element)
      expect(closeSpy).toHaveBeenCalledTimes(0)
    } finally {
      wrapper.remove()
    }
    // Outside: document.body — capture-phase listener sees a target the
    // overlay does not contain.
    fireEvent.pointerDown(document.body)
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('Esc 契约：the open overlay registers its OWN dismissible-layer id; closed registers nothing', () => {
    mountPanelStack({
      sidebarAsOverlay: true,
      sidebarOverlayOpen: true,
      sidebarOverlayWidth: 220,
      onSidebarOverlayClose: () => {},
    })
    expect(dismissibleLayers).toHaveLength(1)
    expect(dismissibleLayers[0]!['id']).toBe(CATEGORY_NAV_OVERLAY_LAYER_ID)
    expect(dismissibleLayers[0]!['id']).not.toBe(SESSION_LIST_OVERLAY_LAYER_ID)
    expect(dismissibleLayers[0]!['type']).toBe('custom')
    expect(dismissibleLayers[0]!['isOpen']).toBe(true)
    expect(typeof dismissibleLayers[0]!['close']).toBe('function')

    cleanup()
    dismissibleLayers.length = 0
    mountPanelStack({
      sidebarAsOverlay: true,
      sidebarOverlayOpen: false,
      sidebarOverlayWidth: 220,
      onSidebarOverlayClose: () => {},
    })
    expect(dismissibleLayers).toHaveLength(0)
  })

  it('复审 S1 + 第二轮复查（中）：点浮层里的分类导航行才收起——账户菜单触发按钮、空白处、chevron、关闭态都不收', () => {
    const closeSpy = mock(() => {})
    const view = mountPanelStack({
      sidebarAsOverlay: true,
      sidebarOverlayOpen: true,
      sidebarOverlayWidth: 220,
      onSidebarOverlayClose: closeSpy,
    })
    const overlayEl = categoryOverlay()!

    // A category NAVIGATION ROW (a button inside LeftSidebar's
    // [role="navigation"] landmark) is an activation — the transient overlay
    // collapses.
    const nav = document.createElement('div')
    nav.setAttribute('role', 'navigation')
    const item = document.createElement('button')
    item.setAttribute('data-testid', 'category-item-probe')
    nav.appendChild(item)
    overlayEl.appendChild(nav)
    fireEvent.click(view.getByTestId('category-item-probe'))
    expect(closeSpy).toHaveBeenCalledTimes(1)

    // The account-menu trigger lives OUTSIDE the navigation landmark
    // (LeftSidebar's SidebarUserMenu): its click must keep the overlay open,
    // or the portal menu would open over an inert trigger.
    closeSpy.mockClear()
    const accountTrigger = document.createElement('button')
    accountTrigger.setAttribute('data-testid', 'sidebar-user-menu-trigger')
    overlayEl.appendChild(accountTrigger)
    fireEvent.click(accountTrigger)
    expect(closeSpy).toHaveBeenCalledTimes(0)

    // Blank areas of the overlay (padding, section headers) are not
    // activations either.
    closeSpy.mockClear()
    const blank = document.createElement('div')
    blank.className = 'section-header-probe'
    overlayEl.appendChild(blank)
    fireEvent.click(blank)
    expect(closeSpy).toHaveBeenCalledTimes(0)

    // An expand chevron ([data-no-dnd="true"], LeftSidebar's hover toggle,
    // inside a nav row) toggles in place — it must NOT close the overlay.
    closeSpy.mockClear()
    const chevron = document.createElement('span')
    chevron.setAttribute('data-no-dnd', 'true')
    item.appendChild(chevron)
    fireEvent.click(chevron)
    expect(closeSpy).toHaveBeenCalledTimes(0)

    // The capture rides the overlay container only — a click on the column
    // surface (overlay closed) is nobody's close signal.
    closeSpy.mockClear()
    cleanup()
    const columnCloseSpy = mock(() => {})
    mountPanelStack({
      sidebarAsOverlay: false,
      sidebarWidth: 220,
      onSidebarOverlayClose: columnCloseSpy,
    })
    fireEvent.click(document.querySelector('[data-panel-role="sidebar"]')!)
    expect(columnCloseSpy).toHaveBeenCalledTimes(0)
  })

  it('两个浮层互斥：the category overlay never renders beside the session-list overlay surface', () => {
    // Structural exclusivity (AppShell's derivation): the category overlay is
    // keyed on sidebarAsOverlay, the session overlay on navigatorAsOverlay —
    // the component renders each exactly when told, so with the category
    // overlay active no session-list overlay layer mounts.
    const view = mountPanelStack({
      sidebarAsOverlay: true,
      sidebarOverlayOpen: true,
      sidebarOverlayWidth: 220,
      navigatorAsOverlay: false,
      navigatorOverlayOpen: true,
      onSidebarOverlayClose: () => {},
    })
    expect(categoryOverlay()).toBeTruthy()
    expect(document.querySelector('[data-session-list-overlay="true"]')).toBeNull()
    expect(view.getByTestId('navigator-slot-probe')).toBeTruthy()
    expect(view.getByTestId(SIDEBAR_PROBE_ID)).toBeTruthy()
  })

  it('非让位带（sidebarAsOverlay false）：no floating layer, the sidebar lives in its column, no Esc layer', () => {
    const view = mountPanelStack({
      sidebarAsOverlay: false,
      sidebarWidth: 220,
    })

    expect(categoryOverlay()).toBeNull()
    // The slot mounts in the column wrapper, exactly once.
    expect(document.querySelector(`[data-panel-role="sidebar"] [data-testid="${SIDEBAR_PROBE_ID}"]`)).toBeTruthy()
    expect(document.querySelectorAll(`[data-testid="${SIDEBAR_PROBE_ID}"]`).length).toBe(1)
    expect(dismissibleLayers).toHaveLength(0)
    // The navigator column keeps its own material marker (untouched path).
    expect(document.querySelector('[data-panel-role="navigator"][data-session-list-column="true"]')).toBeTruthy()
  })
})
