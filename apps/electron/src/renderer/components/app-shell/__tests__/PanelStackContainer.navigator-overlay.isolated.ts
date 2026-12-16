/**
 * POO-221 D7 — floating session list (small desktop) on the PanelStackContainer
 * desktop branch.
 *
 * Isolated-process pattern (see PanelHeader.title-accessory.isolated.ts):
 * happy-dom + fake jotai store; PanelSlot/PanelResizeSash/CompactPanelTransition
 * are stubbed (their behavior has its own tests). The dismissible-layer hook is
 * recorded instead of mounting the App-level provider — the Esc dispatch through
 * the real bridge is covered by AppShell integration, here we pin the contract
 * that the overlay registers itself while open and not while closed.
 * Run per-file: `bun test --isolate ./src/renderer/components/app-shell/__tests__/PanelStackContainer.navigator-overlay.isolated.ts`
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

// --- Fake jotai (same topology discipline as RightSidebarPane.interaction) ---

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

// Plain object refs so the fake store's Map<object, _> can key them.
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

// Record the dismissible layer the overlay registers (Esc contract).
let lastDismissibleLayer: Record<string, unknown> | null = null
mock.module('@/context/DismissibleLayerContext', () => ({
  useRegisterDismissibleLayer: (layer: Record<string, unknown> | null) => {
    lastDismissibleLayer = layer
  },
}))

// motion.div → plain div (animation props dropped), as in the sibling tests.
// The overlay passes a ref to its motion.div, so the stub must forward refs
// (a bare function component would drop it and break the outside-click probe).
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
const { PanelStackContainer } = await import('../PanelStackContainer')

const PROBE_TEXT = 'NAVIGATOR-SLOT-PROBE'

function navigatorSlot() {
  return createElement('div', { 'data-testid': 'navigator-slot-probe' }, PROBE_TEXT)
}

function mountPanelStack(overrides: Record<string, unknown> = {}) {
  store.set(panelStackAtomRef, [{ id: 'panel-1', route: 'chat:sess-1', proportion: 1 }])
  store.set(focusedPanelIdAtomRef, 'panel-1')
  store.set(focusedPanelRouteAtomRef, null)
  const props = {
    sidebarSlot: createElement('div', { 'data-testid': 'sidebar-slot-probe' }),
    sidebarWidth: 0,
    navigatorSlot: navigatorSlot(),
    navigatorWidth: 300,
    isSidebarAndNavigatorHidden: false,
    ...overrides,
  }
  return render(createElement(PanelStackContainer, props as any))
}

function countProbe(): number {
  return document.querySelectorAll('[data-testid="navigator-slot-probe"]').length
}

afterEach(() => {
  cleanup()
  lastDismissibleLayer = null
})

describe('PanelStackContainer floating session list (POO-221 D7)', () => {
  it('overlay + open: the list renders ONCE, inside the open floating layer, not in the column', () => {
    const view = mountPanelStack({
      navigatorAsOverlay: true,
      navigatorOverlayOpen: true,
      navigatorOverlayWidth: 300,
      onNavigatorOverlayClose: () => {},
    })

    const overlay = document.querySelector('[data-session-list-overlay="true"][data-state="open"]')
    expect(overlay).toBeTruthy()
    expect(overlay!.querySelector('[data-testid="navigator-slot-probe"]')).toBeTruthy()
    // Exactly one mounted session list — the column stays empty in overlay mode.
    expect(countProbe()).toBe(1)
    // FX3 (P3): the overlay must NOT carry the column material marker — the
    // light flat-surface rule keys on it and would square the rounded corners
    // (the overlay keeps its inline rounding + shadow).
    expect(overlay!.getAttribute('data-session-list-column')).toBeNull()
    expect(getComputedStyle(overlay!).visibility).toBe('visible')
    // POO-221: the inline `position: absolute` must survive — the .shadow-* class
    // ships `position: relative` and would otherwise turn the overlay into the
    // 4th flex item of the row, squeezing the conversation column.
    expect((overlay! as HTMLElement).style.position).toBe('absolute')
    // FX3 (P3): the overlay hangs below the TopBar band (inline top), not at
    // the container's padding-box top.
    expect((overlay! as HTMLElement).style.top).not.toBe('0px')
    // FX4 (N7): the floor sits on the panel band's bottom edge (inline bottom),
    // not on the container's padding-box floor.
    expect((overlay! as HTMLElement).style.bottom).not.toBe('0px')
    // FX4 (N1): an OPEN overlay is fully interactive — no inert, not hidden
    // from assistive tech.
    expect(overlay!.hasAttribute('inert')).toBe(false)
    expect(overlay!.getAttribute('aria-hidden')).toBeNull()
    expect(view.getByTestId('panel-slot-panel-1')).toBeTruthy()
  })

  it('overlay + closed: stays mounted (state preserved) but click-transparent (FX3 P3: no visibility flip)', () => {
    mountPanelStack({
      navigatorAsOverlay: true,
      navigatorOverlayOpen: false,
      navigatorOverlayWidth: 300,
      onNavigatorOverlayClose: () => {},
    })

    const overlay = document.querySelector('[data-session-list-overlay="true"]') as HTMLElement | null
    expect(overlay).toBeTruthy()
    expect(overlay!.getAttribute('data-state')).toBe('closed')
    // Closed hides through x:-100% + opacity:0 (animation runtime) — the
    // element itself stays visible so the slide-out can animate; the click
    // transparency is what the DOM must guarantee statically.
    expect(getComputedStyle(overlay!).visibility).toBe('visible')
    expect(overlay!.style.pointerEvents).toBe('none')
    expect(countProbe()).toBe(1)
    // FX4 (N1): staying `visible` for the exit animation means the DOM must
    // keep the closed layer out of the Tab order and the a11y tree explicitly
    // (GoalStrip's collapsed-panel contract).
    expect(overlay!.hasAttribute('inert')).toBe(true)
    expect(overlay!.getAttribute('aria-hidden')).toBe('true')
  })

  it('outside pointerdown closes the overlay; a pointerdown inside does not', () => {
    const closeSpy = mock(() => {})
    const view = mountPanelStack({
      navigatorAsOverlay: true,
      navigatorOverlayOpen: true,
      navigatorOverlayWidth: 300,
      onNavigatorOverlayClose: closeSpy,
    })

    const overlay = document.querySelector('[data-session-list-overlay="true"]')!
    // Inside: click on the slot probe (a descendant of the overlay).
    fireEvent.pointerDown(view.getByTestId('navigator-slot-probe'))
    expect(closeSpy).toHaveBeenCalledTimes(0)
    // Outside: dispatch on document.body — capture-phase listener sees a target
    // that is not contained by the overlay.
    fireEvent.pointerDown(document.body)
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(overlay).toBeTruthy()
  })

  it('FX3 (P2-8): a pointerdown inside a PORTAL menu/popover layer never closes the overlay', () => {
    const closeSpy = mock(() => {})
    mountPanelStack({
      navigatorAsOverlay: true,
      navigatorOverlayOpen: true,
      navigatorOverlayWidth: 300,
      onNavigatorOverlayClose: closeSpy,
    })

    // Radix mounts floating content in a body-level wrapper — geometrically
    // outside the overlay, but picking an item there is interacting WITH the
    // session list, not clicking away from it.
    const wrapper = document.createElement('div')
    wrapper.setAttribute('data-radix-popper-content-wrapper', '')
    const menuContent = document.createElement('div')
    menuContent.setAttribute('data-slot', 'dropdown-menu-content')
    const item = document.createElement('div')
    menuContent.appendChild(item)
    wrapper.appendChild(menuContent)
    document.body.appendChild(wrapper)

    try {
      fireEvent.pointerDown(item)
      expect(closeSpy).toHaveBeenCalledTimes(0)
      // The sibling selectors in the same closest() call behave the same.
      const listbox = document.createElement('ul')
      listbox.setAttribute('role', 'listbox')
      const listboxItem = document.createElement('li')
      listbox.appendChild(listboxItem)
      document.body.appendChild(listbox)
      fireEvent.pointerDown(listboxItem)
      expect(closeSpy).toHaveBeenCalledTimes(0)

      // FX4 (N5): the exclusion list is overlay-detection's shared one, so a
      // dialog opened FROM the list (rename → dialog) counts as interacting
      // with the list too — clicking inside it must not close the overlay.
      const dialog = document.createElement('div')
      dialog.setAttribute('role', 'dialog')
      const dialogButton = document.createElement('button')
      dialog.appendChild(dialogButton)
      document.body.appendChild(dialog)
      fireEvent.pointerDown(dialogButton)
      expect(closeSpy).toHaveBeenCalledTimes(0)

      // A plain outside target still closes.
      fireEvent.pointerDown(document.body)
      expect(closeSpy).toHaveBeenCalledTimes(1)
    } finally {
      wrapper.remove()
      document.querySelector('[role="listbox"]')?.remove()
      document.querySelector('[role="dialog"]')?.remove()
    }
  })

  it('while open, the overlay registers itself with the dismissible-layer bridge (Esc contract)', () => {
    mountPanelStack({
      navigatorAsOverlay: true,
      navigatorOverlayOpen: true,
      navigatorOverlayWidth: 300,
      onNavigatorOverlayClose: () => {},
    })
    expect(lastDismissibleLayer).toBeTruthy()
    expect(lastDismissibleLayer!['id']).toBe('session-list-overlay')
    expect(lastDismissibleLayer!['type']).toBe('custom')
    expect(lastDismissibleLayer!['isOpen']).toBe(true)
    expect(typeof lastDismissibleLayer!['close']).toBe('function')
  })

  it('non-overlay mode: no floating layer, the list lives in the navigator column', () => {
    const view = mountPanelStack({ navigatorAsOverlay: false })

    expect(document.querySelector('[data-session-list-overlay]')).toBeNull()
    expect(view.getByTestId('navigator-slot-probe')).toBeTruthy()
    expect(countProbe()).toBe(1)
    // The desktop navigator column carries the material marker + role.
    const column = document.querySelector('[data-panel-role="navigator"][data-session-list-column="true"]')
    expect(column).toBeTruthy()
    expect(column!.querySelector('[data-testid="navigator-slot-probe"]')).toBeTruthy()
    expect(column!.getAttribute('data-collapse-preview')).toBeNull()
    expect(document.querySelector('[data-testid="session-list-hover-zone"]')).toBeNull()
    expect(lastDismissibleLayer).toBeNull()
  })

  it('POO-249 PROJ-UI-09: navigatorCollapsePreview marks the desktop navigator column with data-collapse-preview="true"', () => {
    mountPanelStack({
      navigatorAsOverlay: false,
      navigatorWidth: 240,
      navigatorCollapsePreview: true,
    })

    const column = document.querySelector('[data-panel-role="navigator"][data-session-list-column="true"]')
    expect(column).toBeTruthy()
    expect(column!.getAttribute('data-collapse-preview')).toBe('true')
  })

  it('POO-249 PROJ-UI-09: left-edge 12px hover zone starts at top:42px and wires enter/leave; overlay wires enter/leave too', () => {
    const hoverEnter = mock(() => {})
    const hoverLeave = mock(() => {})

    const view = mountPanelStack({
      navigatorAsOverlay: true,
      navigatorOverlayOpen: false,
      navigatorOverlayWidth: 300,
      onNavigatorHoverEnter: hoverEnter,
      onNavigatorHoverLeave: hoverLeave,
    })

    const hoverZone = view.getByTestId('session-list-hover-zone') as HTMLElement
    expect(hoverZone.className).toBe('z-panel')
    expect(hoverZone.style.position).toBe('absolute')
    expect(hoverZone.style.left).toBe('0px')
    expect(hoverZone.style.top).toBe('42px')
    expect(hoverZone.style.width).toBe('12px')
    expect(hoverZone.style.pointerEvents).toBe('auto')

    fireEvent.mouseEnter(hoverZone)
    expect(hoverEnter).toHaveBeenCalledTimes(1)
    fireEvent.mouseLeave(hoverZone)
    expect(hoverLeave).toHaveBeenCalledTimes(1)

    // When the overlay is open, the hover zone narrows to the 6px gutter
    // (PANEL_EDGE_INSET) left of the overlay (x = 0..6) with pointerEvents:auto
    // and z-[2] (< overlay z-[3]), preventing a dead-gap flicker loop at x=0..5
    // while never overlapping interactive pixels inside the overlay (x >= 6).
    cleanup()
    hoverEnter.mockClear()
    hoverLeave.mockClear()
    const closeSpy = mock(() => {})

    const openView = mountPanelStack({
      navigatorAsOverlay: true,
      navigatorOverlayOpen: true,
      navigatorOverlayWidth: 300,
      onNavigatorHoverEnter: hoverEnter,
      onNavigatorHoverLeave: hoverLeave,
      onNavigatorOverlayClose: closeSpy,
    })

    const openHoverZone = openView.getByTestId('session-list-hover-zone') as HTMLElement
    const overlay = document.querySelector('[data-session-list-overlay="true"]') as HTMLElement
    expect(openHoverZone.className).toBe('z-[2]')
    expect(openHoverZone.style.left).toBe('0px')
    expect(openHoverZone.style.width).toBe(`${PANEL_EDGE_INSET}px`)
    expect(openHoverZone.style.pointerEvents).toBe('auto')
    expect(overlay.style.left).toBe(`${PANEL_EDGE_INSET}px`)

    fireEvent.mouseEnter(openHoverZone)
    expect(hoverEnter).toHaveBeenCalledTimes(1)
    fireEvent.mouseLeave(openHoverZone)
    expect(hoverLeave).toHaveBeenCalledTimes(1)

    // Clicking the 6px gutter outside the overlay still dismisses it.
    fireEvent.pointerDown(openHoverZone)
    expect(closeSpy).toHaveBeenCalledTimes(1)

    fireEvent.mouseEnter(overlay)
    expect(hoverEnter).toHaveBeenCalledTimes(2)
    fireEvent.mouseLeave(overlay)
    expect(hoverLeave).toHaveBeenCalledTimes(2)
  })

  it('POO-398 规则 05/07 (LSB-10): right-drag from session-list-overlay-resize-handle adjusts the width ONLY (no restore)', () => {
    const widthSpy = mock((_w: number) => {})
    const resizeEndSpy = mock(() => {})
    const draggingStates: boolean[] = []
    const view = mountPanelStack({
      navigatorAsOverlay: true,
      navigatorOverlayOpen: true,
      navigatorOverlayWidth: 300,
      onNavigatorOverlayWidthChange: widthSpy,
      onNavigatorOverlayResizeEnd: resizeEndSpy,
      onNavigatorOverlayDraggingChange: (dragging: boolean) => draggingStates.push(dragging),
    })

    const handle = view.getByTestId('session-list-overlay-resize-handle') as HTMLElement
    expect(handle.style.position).toBe('absolute')
    expect(handle.style.right).toBe('0px')
    expect(handle.style.width).toBe('8px')

    // Any drag delta adjusts the width live (clamped [240, 480]) — no threshold.
    fireEvent.mouseDown(handle, { clientX: 300 })
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 330 }))
    expect(widthSpy).toHaveBeenCalledTimes(1)
    expect(widthSpy).toHaveBeenCalledWith(330)
    expect(draggingStates).toEqual([true])

    // Over-dragging past 480 clamps to 480.
    widthSpy.mockClear()
    fireEvent.mouseDown(handle, { clientX: 460 })
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 540 }))
    expect(widthSpy).toHaveBeenCalledTimes(1)
    expect(widthSpy).toHaveBeenCalledWith(480)

    // Mouseup fires the persist hook and ends the drag. 复查 P3: EVERY drag
    // end persists through finishDrag — the first drag above was already
    // ended by the re-mousedown (its cleanup persisted the pointer's last
    // width), the second ends here.
    widthSpy.mockClear()
    window.dispatchEvent(new MouseEvent('mouseup', { clientX: 540 }))
    expect(widthSpy).toHaveBeenCalledTimes(1)
    expect(resizeEndSpy).toHaveBeenCalledTimes(2)
    expect(draggingStates).toEqual([true, false, true, false])
  })

  it('POO-398 规则 03 (LSB-07): the left-edge 3px handle is mounted while the overlay is closed and hides when open', () => {
    const closedView = mountPanelStack({
      navigatorAsOverlay: true,
      navigatorOverlayOpen: false,
      navigatorOverlayWidth: 300,
    })
    const handle = closedView.getByTestId('session-list-hover-handle') as HTMLElement
    expect(handle.className).toContain('rounded-full')
    expect(handle.className).toContain('bg-accent/40')
    expect(handle.style.position).toBe('absolute')
    expect(handle.style.left).toBe('0px')
    expect(handle.style.top).toBe('42px')
    expect(handle.style.width).toBe('3px')
    expect(handle.style.opacity).toBe('1')
    expect(handle.style.pointerEvents).toBe('none')

    cleanup()
    const openView = mountPanelStack({
      navigatorAsOverlay: true,
      navigatorOverlayOpen: true,
      navigatorOverlayWidth: 300,
    })
    const openHandle = openView.getByTestId('session-list-hover-handle') as HTMLElement
    expect(openHandle.style.opacity).toBe('0')
    expect(openHandle.style.pointerEvents).toBe('none')
  })

  it('POO-398 规则 05/07: window blur during overlay width drag persists the width and cleans up dragging state', () => {
    const widthSpy = mock((_w: number) => {})
    const resizeEndSpy = mock(() => {})
    const draggingStates: boolean[] = []
    const view = mountPanelStack({
      navigatorAsOverlay: true,
      navigatorOverlayOpen: true,
      navigatorOverlayWidth: 300,
      onNavigatorOverlayWidthChange: widthSpy,
      onNavigatorOverlayResizeEnd: resizeEndSpy,
      onNavigatorOverlayDraggingChange: (dragging: boolean) => draggingStates.push(dragging),
    })

    const handle = view.getByTestId('session-list-overlay-resize-handle') as HTMLElement
    fireEvent.mouseDown(handle, { clientX: 300 })
    expect(draggingStates).toEqual([true])

    window.dispatchEvent(new Event('blur'))
    expect(draggingStates).toEqual([true, false])
    expect(resizeEndSpy).toHaveBeenCalledTimes(1)

    // Subsequent mousemove/mouseup after blur must NOT fire extra drag state updates.
    const widthCallsBefore = widthSpy.mock.calls.length
    const endCallsBefore = resizeEndSpy.mock.calls.length
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 400 }))
    window.dispatchEvent(new MouseEvent('mouseup', { clientX: 400 }))
    expect(widthSpy.mock.calls.length).toBe(widthCallsBefore)
    expect(resizeEndSpy.mock.calls.length).toBe(endCallsBefore)
    expect(draggingStates).toEqual([true, false])
  })

  it('POO-398 规则 05/07: dragged width subtracts overlayLeft offset from clientX', () => {
    const widthSpy = mock((_w: number) => {})
    const view = mountPanelStack({
      navigatorAsOverlay: true,
      navigatorOverlayOpen: true,
      navigatorOverlayWidth: 300,
      onNavigatorOverlayWidthChange: widthSpy,
    })

    const overlay = document.querySelector('[data-session-list-overlay="true"]') as HTMLElement
    overlay.getBoundingClientRect = () => ({
      left: 24,
      top: 0,
      right: 324,
      bottom: 600,
      width: 300,
      height: 600,
      x: 24,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect)

    const handle = view.getByTestId('session-list-overlay-resize-handle') as HTMLElement
    fireEvent.mouseDown(handle, { clientX: 324 })
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 380 }))
    // 380 - 24 (overlayLeft) = 356
    expect(widthSpy).toHaveBeenCalledTimes(1)
    expect(widthSpy).toHaveBeenCalledWith(356)
  })
})

// ============================================================================
// POO-253 v2 (render-review R1-12): while the skills contentOverlay covers the
// content panel area, the chat panels underneath stay MOUNTED — and must leave
// the Tab order / a11y tree via `inert` (FX4 N1 contract).
// ============================================================================

describe('PanelStackContainer content overlay (POO-253 v2 R1-12)', () => {
  it('desktop: the covered panel is inert while contentOverlay is active, and interactive again after it clears', () => {
    const view = mountPanelStack({
      contentOverlay: createElement('div', { 'data-testid': 'content-overlay-probe' }, 'SKILLS DETAIL'),
    })

    expect(view.getByTestId('content-overlay-probe')).toBeTruthy()
    // The chat panel is still mounted (never unmounted) but now inert.
    const panel = view.getByTestId('panel-slot-panel-1')
    expect(panel.parentElement!.hasAttribute('inert')).toBe(true)
    expect(panel.parentElement!.style.display).toBe('contents')

    cleanup()
    // Without the overlay the same panel keeps its Tab stops.
    const plain = mountPanelStack({})
    const plainPanel = plain.getByTestId('panel-slot-panel-1')
    expect(plainPanel.parentElement!.hasAttribute('inert')).toBe(false)
  })

  it('compact: the covered chat panel is inert too while the overlay slides in over it', () => {
    const view = mountPanelStack({
      isCompact: true,
      contentOverlay: createElement('div', { 'data-testid': 'content-overlay-probe' }, 'SKILLS DETAIL'),
    })

    expect(view.getByTestId('content-overlay-probe')).toBeTruthy()
    const panel = view.getByTestId('panel-slot-panel-1')
    expect(panel).toBeTruthy()
    expect(panel.parentElement!.hasAttribute('inert')).toBe(true)
  })

  it('R3-4/N3: crossing the 768px boundary re-applies inert to the NEW covered wrapper', () => {
    const base = {
      sidebarSlot: createElement('div', { 'data-testid': 'sidebar-slot-probe' }),
      sidebarWidth: 0,
      navigatorSlot: navigatorSlot(),
      navigatorWidth: 300,
      isSidebarAndNavigatorHidden: false,
      contentOverlay: createElement('div', { 'data-testid': 'content-overlay-probe' }),
    }
    const view = render(createElement(PanelStackContainer, { ...base, isCompact: true } as any))
    const compactPanel = view.getByTestId('panel-slot-panel-1')
    expect(compactPanel.parentElement!.hasAttribute('inert')).toBe(true)

    // The boundary flips the branch — a DIFFERENT wrapper element mounts, and
    // the effect (now keyed on isCompact too) must re-apply inert there.
    view.rerender(createElement(PanelStackContainer, { ...base, isCompact: false } as any))
    const desktopPanel = view.getByTestId('panel-slot-panel-1')
    expect(desktopPanel).not.toBe(compactPanel)
    expect(desktopPanel.parentElement!.hasAttribute('inert')).toBe(true)
  })

  it('R3-5/N4: opening the overlay moves focus INTO it; closing hands focus back to the prior holder', () => {
    const outside = document.createElement('button')
    outside.setAttribute('data-testid', 'outside-focus-probe')
    document.body.appendChild(outside)
    outside.focus()
    expect(document.activeElement).toBe(outside)

    const base = {
      sidebarSlot: createElement('div', { 'data-testid': 'sidebar-slot-probe' }),
      sidebarWidth: 0,
      navigatorSlot: navigatorSlot(),
      navigatorWidth: 300,
      isSidebarAndNavigatorHidden: false,
    }
    const view = render(createElement(PanelStackContainer, {
      ...base,
      contentOverlay: createElement('button', { 'data-testid': 'overlay-back-probe', type: 'button' }, '返回对话'),
    } as any))

    // The overlay's first interactive control (the 返回对话 top bar in real
    // content) receives focus.
    expect(document.activeElement).toBe(view.getByTestId('overlay-back-probe'))

    // Closing the overlay returns focus to the element that held it before.
    view.rerender(createElement(PanelStackContainer, { ...base, contentOverlay: null } as any))
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('R4-4: crossing the 768px boundary with the overlay open refocuses the REBUILT overlay and keeps the original restore target', () => {
    const outside = document.createElement('button')
    outside.setAttribute('data-testid', 'outside-focus-probe')
    document.body.appendChild(outside)
    outside.focus()

    const base = {
      sidebarSlot: createElement('div', { 'data-testid': 'sidebar-slot-probe' }),
      sidebarWidth: 0,
      navigatorSlot: navigatorSlot(),
      navigatorWidth: 300,
      isSidebarAndNavigatorHidden: false,
      contentOverlay: createElement('button', { 'data-testid': 'overlay-back-probe', type: 'button' }, '返回对话'),
    }
    const view = render(createElement(PanelStackContainer, { ...base, isCompact: true } as any))
    expect(document.activeElement).toBe(view.getByTestId('overlay-back-probe'))

    // The boundary flips: the overlay ELEMENT is rebuilt (new branch, new div).
    // Focus must land back inside the REBUILT overlay…
    view.rerender(createElement(PanelStackContainer, { ...base, isCompact: false } as any))
    expect(view.getByTestId('overlay-back-probe')).toBeTruthy()
    expect(document.activeElement).toBe(view.getByTestId('overlay-back-probe'))

    // …and the ORIGINAL holder (not the body the unmounted overlay dropped
    // focus onto) is still the restore target when the overlay closes.
    view.rerender(createElement(PanelStackContainer, { ...base, isCompact: false, contentOverlay: null } as any))
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })
})
