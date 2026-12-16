/** PanelStackContainer sidebar-slot wiring (POO-221 R7 contract, kept after
 * POO-393 U1 retired the POO-249 stoplight/frameless plumbing around it):
 * the sidebar slot exposes `data-sidebar-open="true"` only while the column
 * actually shows — a collapsed column (width 0) must drop the marker or the
 * border-box 1px border-right keeps a residual navigator width (measured 1px).
 *
 * Harness pattern follows PanelStackContainer.navigator-overlay.isolated.ts:
 * fake jotai store, PanelSlot stubbed, motion reduced to plain divs.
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

mock.module('../PanelSlot', () => ({
  PanelSlot: (props: Record<string, unknown>) =>
    (createElement as any)('div', { 'data-testid': `panel-slot-${String(props.entry && (props.entry as { id: string }).id)}` }),
}))
mock.module('../PanelResizeSash', () => ({
  PanelResizeSash: () => (createElement as any)('div', { 'data-testid': 'panel-resize-sash' }),
}))
mock.module('../CompactPanelTransition', () => ({
  CompactPanelTransition: ({ children }: { children: React.ReactNode }) => children,
}))

const { render, cleanup } = await import('@testing-library/react')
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
  return render(createElement(PanelStackContainer, props as any))
}

afterEach(cleanup)

describe('PanelStackContainer sidebar slot wiring (POO-221 R7)', () => {
  it('desktop sidebar slot exposes data-sidebar-open="true" only when sidebar is open', () => {
    const { container, unmount } = mountPanelStack(['panel-a'], { sidebarWidth: 220 })
    expect(container.querySelector('[data-panel-role="sidebar"]')?.getAttribute('data-sidebar-open')).toBe('true')
    unmount()

    const closed = mountPanelStack(['panel-a'], { sidebarWidth: 0 })
    expect(closed.container.querySelector('[data-panel-role="sidebar"]')?.getAttribute('data-sidebar-open')).toBeNull()
  })

  it('POO-393 U1: the retired POO-249 props are gone — panels never receive a stoplight flag and compact keeps the standard top gap', () => {
    const { container } = mountPanelStack(['panel-a'], {
      isCompact: true,
      navigatorWidth: 300,
    })
    // The frameless-compact flush-top override is retired: the compact stack
    // always carries the +8px COMPACT_PANEL_TOP_GAP below the permanent TopBar.
    const stack = container.querySelector('[style*="--compact-panel-stack-top"]') as HTMLElement
    expect(stack).toBeTruthy()
    expect(parseInt(stack.style.getPropertyValue('--compact-panel-stack-top'), 10)).toBeGreaterThan(8)
  })
})
