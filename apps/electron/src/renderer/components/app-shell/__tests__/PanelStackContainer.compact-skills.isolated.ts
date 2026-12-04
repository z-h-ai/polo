/**
 * POO-253 v2 (render-review R3) — the COMPACT (<768px window: AppShell passes
 * isCompact) skills-view drill-in sequence on the REAL CompactPanelTransition
 * (no stub — the whole point is the off-screen navigator's inert /
 * pointer-events / aria-hidden contract):
 *
 *   open the skills view, nothing selected
 *     → contentOverlay is NULL (AppShell's overlay reduction returns 'hidden')
 *     → the navigator list is the interactive foreground;
 *   tap a row (selection) → overlay appears
 *     → the navigator slides off-screen: inert + pointer-events:none;
 *   「返回技能列表」/ delete (selection cleared) → overlay null again
 *     → the navigator is interactive once more.
 *
 * Scaffolding mirrors PanelStackContainer.navigator-overlay.isolated.ts
 * (fake jotai store, ref-forwarding motion proxy, PanelSlot stubs).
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

// --- Fake jotai (same topology as PanelStackContainer.navigator-overlay) ---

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
// POO-253 v2 (render-review R4-1): stateful so a test can model a focused
// CHAT detail route (draft card opened a session) under the skills view.
let detailFocused = false
mock.module('@/lib/nav-helpers', () => ({
  isDetailNavState: () => detailFocused,
}))
mock.module('@/context/DismissibleLayerContext', () => ({
  useRegisterDismissibleLayer: () => {},
}))

// motion.div → plain div with forwarded ref (animation props dropped).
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
// NOTE: ../CompactPanelTransition is intentionally REAL here.

const { render, cleanup } = await import('@testing-library/react')
const { PanelStackContainer } = await import('../PanelStackContainer')

function baseProps(overrides: Record<string, unknown> = {}) {
  store.set(panelStackAtomRef, [{ id: 'panel-1', route: 'chat:sess-1', proportion: 1 }])
  store.set(focusedPanelIdAtomRef, 'panel-1')
  store.set(focusedPanelRouteAtomRef, null)
  return {
    sidebarSlot: createElement('div', { 'data-testid': 'sidebar-slot-probe' }),
    sidebarWidth: 0,
    navigatorSlot: createElement('div', { 'data-testid': 'navigator-slot-probe' }, 'SKILLS LIST'),
    navigatorWidth: 300,
    isSidebarAndNavigatorHidden: false,
    isCompact: true,
    ...overrides,
  }
}

/** The real CompactPanelTransition wrapper around the navigator slot. */
function navigatorTransition(root: HTMLElement): HTMLElement {
  const probe = root.querySelector('[data-testid="navigator-slot-probe"]')!
  let el: HTMLElement | null = probe.parentElement as HTMLElement | null
  while (el && !el.style.pointerEvents && el.getAttribute('aria-hidden') === null && !el.hasAttribute('inert')) {
    el = el.parentElement
  }
  expect(el).toBeTruthy()
  return el!
}

afterEach(() => {
  detailFocused = false
  cleanup()
})

describe('PanelStackContainer compact skills sequence (POO-253 v2 R3, real CompactPanelTransition)', () => {
  it('700px sequence: open (no overlay) → navigator interactive; select → overlay + navigator inert; back to list → interactive again', () => {
    const props = baseProps()

    // Step 1 — view open, NOTHING selected: AppShell returns contentOverlay
    // null (overlay reduction 'hidden') → no overlay element in the DOM, the
    // navigator slot is fully interactive (no inert, no aria-hidden,
    // pointerEvents auto on its transition wrapper).
    const view = render(createElement(PanelStackContainer, props as any))
    expect(document.querySelector('[data-testid="panel-content-overlay"]')).toBeNull()
    const nav1 = navigatorTransition(view.container)
    expect(nav1.hasAttribute('inert')).toBe(false)
    expect(nav1.getAttribute('aria-hidden')).toBeNull()
    expect(nav1.style.pointerEvents).toBe('auto')
    const panel1 = view.getByTestId('panel-slot-panel-1')
    expect(panel1.parentElement!.hasAttribute('inert')).toBe(false)

    // Step 2 — a row tap selects a skill: the detail overlay slides in and the
    // navigator goes off-screen inert (no taps, no Tab stops, no AT exposure).
    view.rerender(createElement(PanelStackContainer, {
      ...props,
      contentOverlay: createElement('button', { 'data-testid': 'overlay-back-probe', type: 'button' }, '返回技能列表'),
    } as any))
    expect(view.getByTestId('panel-content-overlay')).toBeTruthy()
    const nav2 = navigatorTransition(view.container)
    expect(nav2.hasAttribute('inert')).toBe(true)
    expect(nav2.getAttribute('aria-hidden')).toBe('true')
    expect(nav2.style.pointerEvents).toBe('none')
    // The covered chat panel (same mounted element — compact keeps it mounted)
    // leaves the Tab order too.
    const panel2 = view.getByTestId('panel-slot-panel-1')
    expect(panel2.parentElement!.hasAttribute('inert')).toBe(true)
    // Focus moved INTO the overlay (R3-5/N4).
    expect(document.activeElement).toBe(view.getByTestId('overlay-back-probe'))

    // Step 3 — 「返回技能列表」 clears the selection on compact → contentOverlay
    // null again → the navigator regains interactivity (taps + header X).
    view.rerender(createElement(PanelStackContainer, props as any))
    expect(document.querySelector('[data-testid="panel-content-overlay"]')).toBeNull()
    const nav3 = navigatorTransition(view.container)
    expect(nav3.hasAttribute('inert')).toBe(false)
    expect(nav3.getAttribute('aria-hidden')).toBeNull()
    expect(nav3.style.pointerEvents).toBe('auto')
  })

  it('R4-1: a focused CHAT route cannot steal the foreground — 返回技能列表 lands on the LIST, not on the chat', () => {
    // The only compact skills-view entry is the conversation draft card, which
    // leaves a chat/detail ROUTE focused (isDetailNavState true) under the
    // skills view.
    detailFocused = true
    const props = baseProps()

    // Pre-condition (pre-R4 regression shape): skills view open, nothing
    // selected, NO force — the chat owns the foreground and the navigator
    // (list + header X) sits off-screen inert.
    const view = render(createElement(PanelStackContainer, props as any))
    const navBefore = navigatorTransition(view.container)
    expect(navBefore.style.pointerEvents).toBe('none')

    // AppShell now passes forceNavigatorVisible for overlay state 'hidden':
    // the LIST is pulled to the foreground — not the chat.
    view.rerender(createElement(PanelStackContainer, { ...props, forceNavigatorVisible: true } as any))
    const navList = navigatorTransition(view.container)
    expect(navList.hasAttribute('inert')).toBe(false)
    expect(navList.getAttribute('aria-hidden')).toBeNull()
    expect(navList.style.pointerEvents).toBe('auto')

    // Selecting a skill still drills in (overlay above the off-screen list).
    view.rerender(createElement(PanelStackContainer, {
      ...props,
      forceNavigatorVisible: true,
      contentOverlay: createElement('button', { 'data-testid': 'overlay-back-probe', type: 'button' }, '返回技能列表'),
    } as any))
    expect(view.getByTestId('panel-content-overlay')).toBeTruthy()
    const navDetail = navigatorTransition(view.container)
    expect(navDetail.hasAttribute('inert')).toBe(true)
    expect(navDetail.style.pointerEvents).toBe('none')

    // 「返回技能列表」: selection cleared → overlay null → the navigator returns
    // to the foreground — NOT the chat detail the user came from.
    view.rerender(createElement(PanelStackContainer, { ...props, forceNavigatorVisible: true } as any))
    expect(document.querySelector('[data-testid="panel-content-overlay"]')).toBeNull()
    const navBack = navigatorTransition(view.container)
    expect(navBack.hasAttribute('inert')).toBe(false)
    expect(navBack.getAttribute('aria-hidden')).toBeNull()
    expect(navBack.style.pointerEvents).toBe('auto')
  })
})
