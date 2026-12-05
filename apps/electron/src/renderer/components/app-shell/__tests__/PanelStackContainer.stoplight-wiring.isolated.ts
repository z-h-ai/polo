/** POO-249 PROJ-UI-01 — the frameless desktop project tab's stoplight wiring
 * through PanelStackContainer: `firstPanelCompensateForStoplight` must reach
 * STRICTLY the FIRST content panel (index 0) — a second panel never
 * compensates (never double-pad). With the flag unset (sidebar / session-list
 * column compensates instead, or non-Mac/webui hosts) no panel receives it.
 *
 * Harness pattern follows PanelStackContainer.navigator-overlay.isolated.ts:
 * fake jotai store, PanelSlot stubbed to CAPTURE its props, motion reduced to
 * plain divs.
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

// --- Fake jotai (same topology discipline as the navigator-overlay test) ---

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

mock.module('@/context/DismissibleLayerContext', () => ({
  useRegisterDismissibleLayer: () => {},
}))

// motion.div → plain div (animation props dropped).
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

// The slot stub CAPTURES the props PanelStackContainer forwards — the wiring
// under test is exactly the compensateForStoplight value per index.
const capturedSlotProps: Array<Record<string, unknown>> = []
mock.module('../PanelSlot', () => ({
  PanelSlot: (props: Record<string, unknown>) => {
    capturedSlotProps.push(props)
    return (createElement as any)('div', { 'data-testid': `panel-slot-${String(props.entry && (props.entry as { id: string }).id)}` })
  },
}))
mock.module('../PanelResizeSash', () => ({
  PanelResizeSash: () => (createElement as any)('div', { 'data-testid': 'panel-resize-sash' }),
}))
mock.module('../CompactPanelTransition', () => ({
  CompactPanelTransition: ({ children }: { children: React.ReactNode }) => children,
}))

const { render, cleanup } = await import('@testing-library/react')
const { useCompensateForStoplight } = await import('@/context/StoplightContext')
const { PanelStackContainer } = await import('../PanelStackContainer')

function mountPanelStack(panelIds: string[], overrides: Record<string, unknown> = {}) {
  const entries = panelIds.map(id => ({ id, route: `chat:${id}`, proportion: 1 }))
  store.set(panelStackAtomRef, entries)
  store.set(focusedPanelIdAtomRef, panelIds[0])
  store.set(focusedPanelRouteAtomRef, null)
  const props = {
    sidebarSlot: createElement('div', { 'data-testid': 'sidebar-slot-probe' }),
    sidebarWidth: 0,
    navigatorSlot: createElement('div', { 'data-testid': 'navigator-slot-probe' }),
    navigatorWidth: 0,
    isSidebarAndNavigatorHidden: false,
    ...overrides,
  }
  capturedSlotProps.length = 0
  return render(createElement(PanelStackContainer, props as any))
}

afterEach(cleanup)

describe('PanelStackContainer stoplight wiring (POO-249 PROJ-UI-01)', () => {
  it('firstPanelCompensateForStoplight reaches ONLY the first panel (index 0)', () => {
    mountPanelStack(['panel-a', 'panel-b'], { firstPanelCompensateForStoplight: true })

    expect(capturedSlotProps).toHaveLength(2)
    expect(capturedSlotProps[0].entry && (capturedSlotProps[0].entry as { id: string }).id).toBe('panel-a')
    expect(capturedSlotProps[0].compensateForStoplight).toBe(true)
    expect(capturedSlotProps[1].entry && (capturedSlotProps[1].entry as { id: string }).id).toBe('panel-b')
    expect(capturedSlotProps[1].compensateForStoplight).toBe(false)
  })

  it('unset flag → every panel compensates=false (another column owns the lights)', () => {
    mountPanelStack(['panel-a', 'panel-b'])

    expect(capturedSlotProps).toHaveLength(2)
    expect(capturedSlotProps[0].compensateForStoplight).toBe(false)
    expect(capturedSlotProps[1].compensateForStoplight).toBe(false)
  })

  it('single panel: the flag passes through to the only slot', () => {
    mountPanelStack(['panel-only'], { firstPanelCompensateForStoplight: true })

    expect(capturedSlotProps).toHaveLength(1)
    expect(capturedSlotProps[0].compensateForStoplight).toBe(true)
  })

  it('compact frameless branch: zero top radii, no 8px gap in --compact-panel-stack-top, data-compact-navigator, and compensateForStoplight forwarded', () => {
    // Non-frameless compact includes the +8px COMPACT_PANEL_TOP_GAP
    const nonFrameless = mountPanelStack(['panel-compact-std'], {
      isCompact: true,
      isFramelessCompact: false,
      navigatorWidth: 300,
    })
    const stdStack = nonFrameless.container.querySelector('[style*="--compact-panel-stack-top"]') as HTMLElement
    expect(stdStack).toBeTruthy()
    const stdTop = parseInt(stdStack.style.getPropertyValue('--compact-panel-stack-top'), 10)
    cleanup()

    const { container } = mountPanelStack(['panel-compact'], {
      isCompact: true,
      isFramelessCompact: true,
      firstPanelCompensateForStoplight: true,
      navigatorWidth: 300,
    })

    const framelessStack = container.querySelector('[style*="--compact-panel-stack-top"]') as HTMLElement
    expect(framelessStack).toBeTruthy()
    const framelessTop = parseInt(framelessStack.style.getPropertyValue('--compact-panel-stack-top'), 10)
    expect(stdTop - framelessTop).toBe(8)

    const navEl = container.querySelector('[data-compact-navigator="true"]') as HTMLElement
    expect(navEl).toBeTruthy()
    expect(navEl.style.borderTopLeftRadius).toMatch(/^0(px)?$/)
    expect(navEl.style.borderTopRightRadius).toMatch(/^0(px)?$/)

    expect(capturedSlotProps).toHaveLength(1)
    expect(capturedSlotProps[0].compensateForStoplight).toBe(true)
  })

  it('desktop sidebar slot exposes data-sidebar-open="true" only when sidebar is open', () => {
    const { container, unmount } = mountPanelStack(['panel-a'], { sidebarWidth: 220 })
    expect(container.querySelector('[data-panel-role="sidebar"]')?.getAttribute('data-sidebar-open')).toBe('true')
    unmount()

    const closed = mountPanelStack(['panel-a'], { sidebarWidth: 0 })
    expect(closed.container.querySelector('[data-panel-role="sidebar"]')?.getAttribute('data-sidebar-open')).toBeNull()
  })
})

/**
 * POO-268 — the project-skills content overlay (skills detail / review / empty
 * state) covers the content panels, so when the FIRST panel would compensate
 * for the traffic lights the overlay is the window's leftmost surface instead.
 * Its top bar must therefore receive the same flag through StoplightProvider —
 * before this fix 「返回对话」 sat under the native buttons and swallowed clicks.
 */
describe('PanelStackContainer content-overlay stoplight wiring (POO-268)', () => {
  function OverlayProbe() {
    const compensate = useCompensateForStoplight()
    return (createElement as any)('div', {
      'data-testid': 'overlay-probe',
      'data-compensate': compensate ? 'true' : 'false',
    })
  }

  function mountWithOverlay(overrides: Record<string, unknown> = {}) {
    return mountPanelStack(['panel-a'], {
      contentOverlay: createElement(OverlayProbe),
      ...overrides,
    })
  }

  function overlayCompensates(container: HTMLElement): string | null {
    const overlay = container.querySelector('[data-testid="panel-content-overlay"]')
    expect(overlay).toBeTruthy()
    return overlay!.querySelector('[data-testid="overlay-probe"]')!.getAttribute('data-compensate')
  }

  it('desktop: the overlay inherits firstPanelCompensateForStoplight=true — same flag the first panel gets', () => {
    const { container } = mountWithOverlay({ firstPanelCompensateForStoplight: true })
    expect(capturedSlotProps[0].compensateForStoplight).toBe(true)
    expect(overlayCompensates(container)).toBe('true')
  })

  it('desktop: flag unset (a sidebar / session column is leftmost) → the overlay does NOT compensate', () => {
    const { container } = mountWithOverlay({})
    expect(overlayCompensates(container)).toBe('false')
  })

  it('desktop: explicit false → no compensation (webui / non-Mac hosts)', () => {
    const { container } = mountWithOverlay({ firstPanelCompensateForStoplight: false })
    expect(overlayCompensates(container)).toBe('false')
  })

  it('compact: the overlay hosted over the focused panel receives the flag too', () => {
    const { container } = mountWithOverlay({
      isCompact: true,
      isFramelessCompact: true,
      firstPanelCompensateForStoplight: true,
      navigatorWidth: 300,
    })
    expect(capturedSlotProps[0].compensateForStoplight).toBe(true)
    expect(overlayCompensates(container)).toBe('true')
  })

  it('compact, no focused panel (edge case): the directly-hosted overlay still receives the flag', () => {
    store.set(panelStackAtomRef, [])
    store.set(focusedPanelIdAtomRef, undefined)
    store.set(focusedPanelRouteAtomRef, null)
    const { container } = render(createElement(PanelStackContainer, {
      sidebarSlot: null,
      sidebarWidth: 0,
      navigatorSlot: createElement('div', { 'data-testid': 'navigator-slot-probe' }),
      navigatorWidth: 300,
      isSidebarAndNavigatorHidden: false,
      isCompact: true,
      isFramelessCompact: true,
      firstPanelCompensateForStoplight: true,
      contentOverlay: createElement(OverlayProbe),
    } as any))
    expect(container.querySelectorAll('[data-testid="panel-slot-panel-a"]')).toHaveLength(0)
    expect(overlayCompensates(container)).toBe('true')
  })
})
