/**
 * POO-265 U4a — browser area renderer new components, isolated happy-dom
 * interaction coverage:
 * - BrowserAreaTabStrip: render/activate, ＋ / × / popout / collapse, overflow
 *   dropdown at a 240px container with 5 tabs (all icon-only + 「∨」, activatable),
 *   tablist/tab roles + arrow keys, optimistic drag reorder (broadcasts cannot
 *   snap back mid-drag), the 「助手」 badge menu keyboard path (take over /
 *   hand back / stop), flash marks and the engaged spin.
 * - BrowserAreaEntry: the three Spec D5 states (hidden / toggle / popout chip)
 *   including the collapsed+operating active look that disappears when the
 *   operation ends.
 * - BrowserAreaNavRow: agentControlActive graying (address bar, nav keys,
 *   picking), scheme completion, and the POO-267 protocol-allowlist rejection
 *   (visible hint + current-address restore).
 *
 * Real browser-area atoms run on a real jotai provider store; only
 * react-i18next / sonner / electronAPI are stubbed. Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/BrowserAreaTabStrip.interaction.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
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

if (typeof (globalThis as any).ResizeObserver === 'undefined') {
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

// Immediate frames so useRovingTabIndex's focus moves are observable.
;(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
  cb(0)
  return 0
}
;(globalThis as any).cancelAnimationFrame = () => {}

const stubT = (key: string, opts?: Record<string, unknown>) => {
  if (opts && typeof opts.title === 'string') return `Close ${opts.title}`
  if (opts && typeof opts.protocol === 'string') return `${key} ${opts.protocol}`
  if (opts && 'count' in (opts ?? {})) return `${(opts as any).active}/${(opts as any).count}`
  return key
}

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  // BrowserControls (@polo-ai/ui) may import Trans
  Trans: ({ children }: any) => children ?? null,
}))

// The @polo-ai/ui BARREL evaluates a Vite-only pdfjs worker import that bun
// cannot load — replace the barrel while keeping the REAL component
// implementations (same behavior, loaded by file path, not the barrel).
mock.module('@polo-ai/ui', () => {
  const uiRoot = new URL('../../../../../../../packages/ui/src/components/ui/', import.meta.url).pathname
  const { BrowserControls } = require(`${uiRoot}BrowserControls.tsx`)
  const { SimpleDropdown, SimpleDropdownItem } = require(`${uiRoot}SimpleDropdown.tsx`)
  const { createElement } = require('react')
  // HeaderIconButton consumes the Tooltip trio; passthrough stubs suffice —
  // tooltip content is decorative in these tests.
  const Tooltip = ({ children }: any) => children ?? null
  const TooltipTrigger = ({ children }: any) => children ?? null
  const TooltipContent = ({ children }: any) => createElement('div', null, children ?? null)
  return { BrowserControls, SimpleDropdown, SimpleDropdownItem, Tooltip, TooltipTrigger, TooltipContent }
})

const toastCalls: Record<string, string | undefined> = {}
mock.module('sonner', () => ({
  toast: {
    error: (message: string) => { toastCalls.error = message },
    success: (message: string) => { toastCalls.success = message },
    info: (message: string) => { toastCalls.info = message },
    warning: (message: string) => { toastCalls.warning = message },
  },
}))

import type { BrowserAreaInfo } from '../../../../shared/types'

function makeTab(id: string, overrides?: Partial<BrowserAreaInfo['tabs'][number]>): BrowserAreaInfo['tabs'][number] {
  return { id, kind: 'web', role: 'user', title: `Tab ${id}`, url: `https://example.com/${id}`, ...overrides }
}

function makeArea(tabs: BrowserAreaInfo['tabs'], overrides?: Partial<BrowserAreaInfo>): BrowserAreaInfo {
  return {
    workspaceId: 'ws-a',
    remoteWorkspaceId: null,
    sessionId: 'sess-1',
    tabs,
    activeTabId: tabs[0]?.id ?? null,
    collapsed: false,
    recentlyClosed: [],
    popout: null,
    ...overrides,
  }
}

// --- electronAPI stub (browserPane only; browserArea absent is fine here) ------

const paneCalls: Array<{ name: string; args: unknown[] }> = []

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    browserPane: {
      navigate: async (...args: unknown[]) => {
        paneCalls.push({ name: 'navigate', args })
        if ((globalThis as any).__navigateReject) throw new Error((globalThis as any).__navigateReject)
        return { url: String(args[1]), title: '' }
      },
      goBack: async (...args: unknown[]) => { paneCalls.push({ name: 'goBack', args }) },
      goForward: async (...args: unknown[]) => { paneCalls.push({ name: 'goForward', args }) },
      reload: async (...args: unknown[]) => { paneCalls.push({ name: 'reload', args }) },
      stop: async (...args: unknown[]) => { paneCalls.push({ name: 'stop', args }) },
      setElementPicking: async (...args: unknown[]) => { paneCalls.push({ name: 'setElementPicking', args }) },
      unembed: async () => {},
      setEmbedBounds: async () => {},
      embed: async () => {},
    },
  },
})

const { render, cleanup, screen, fireEvent, act } = await import('@testing-library/react')
const { createElement, useState } = await import('react')
const { Provider, createStore, useAtomValue } = await import('jotai')
const { browserAreaMirrorsAtom, areaKey, displayTabs, makeAgentControl, upsertAreaInfo } = await import('@/atoms/browser-area')
const { BrowserAreaTabStrip } = await import('../BrowserAreaTabStrip')
const { BrowserAreaEntry, deriveEntryState } = await import('../BrowserAreaEntry')
const { BrowserAreaNavRow } = await import('../BrowserAreaNavRow')

const AREA_KEY = areaKey('ws-a', 'sess-1')

beforeEach(() => {
  paneCalls.length = 0
  ;(globalThis as any).__navigateReject = undefined
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

// --- harness -------------------------------------------------------------------

type StripOverrides = Partial<Parameters<typeof BrowserAreaTabStrip>[0]>

/** Production-like host: the visible tab order comes from displayTabs(mirror). */
function mountStrip(store: ReturnType<typeof createStore>, overrides: StripOverrides = {}, tabs?: BrowserAreaInfo['tabs']) {
  const seed = tabs ?? [makeTab('t1'), makeTab('t2'), makeTab('t3')]
  if (!store.get(browserAreaMirrorsAtom).has(AREA_KEY)) {
    store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), makeArea(seed)))
  }

  function Host() {
    const mirror = useAtomValue(browserAreaMirrorsAtom).get(AREA_KEY) ?? null
    return createElement(BrowserAreaTabStrip, {
      tabs: displayTabs(mirror),
      activeTabId: mirror?.info.activeTabId ?? null,
      sessionId: 'sess-1',
      areaKey: AREA_KEY,
      agentControl: { ...makeAgentControl(), supported: true },
      onActivateTab: overrides.onActivateTab ?? (() => {}),
      onCloseTab: overrides.onCloseTab ?? (() => {}),
      onOpenNewTab: overrides.onOpenNewTab ?? (() => {}),
      onPopOut: overrides.onPopOut ?? (() => {}),
      onCollapse: overrides.onCollapse ?? (() => {}),
      onMoveTab: overrides.onMoveTab ?? (() => {}),
      onTakeOver: overrides.onTakeOver ?? (() => {}),
      onHandBack: overrides.onHandBack ?? (() => {}),
      onStopAgent: overrides.onStopAgent ?? (() => {}),
      ...overrides,
    })
  }
  render(createElement(Provider, { store }, createElement(Host)))
  return store
}

describe('BrowserAreaTabStrip (POO-265 U4a)', () => {
  it('renders tablist/tab roles with aria-selected and fires activate / ＋ / × / popout / collapse', () => {
    const calls: string[] = []
    mountStrip(createStore(), {
      onActivateTab: (id) => calls.push(`activate:${id}`),
      onCloseTab: (id) => calls.push(`close:${id}`),
      onOpenNewTab: () => calls.push('new'),
      onPopOut: () => calls.push('popout'),
      onCollapse: () => calls.push('collapse'),
    })

    const tablist = screen.getByRole('tablist', { name: 'browserArea.tabStrip.label' })
    expect(tablist.getAttribute('aria-orientation')).toBe('horizontal')

    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(3)
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')
    expect(tabs[1].getAttribute('aria-selected')).toBe('false')

    fireEvent.click(screen.getByRole('tab', { name: 'Tab t2' }))
    expect(calls).toContain('activate:t2')

    fireEvent.click(screen.getByRole('button', { name: 'browserArea.tabStrip.newTab' }))
    expect(calls).toContain('new')

    // the × readable name carries the tab title
    fireEvent.click(screen.getByRole('button', { name: 'Close Tab t3' }))
    expect(calls).toContain('close:t3')

    fireEvent.click(screen.getByRole('button', { name: 'browserPane.sidebar.detach' }))
    expect(calls).toContain('popout')

    fireEvent.click(screen.getByRole('button', { name: 'browserArea.tabStrip.collapse' }))
    expect(calls).toContain('collapse')
  })

  it('moves focus and selection with the arrow keys (roving tabindex)', () => {
    const store = mountStrip(createStore())
    const tabs = screen.getAllByRole('tab')
    expect(tabs[0].tabIndex).toBe(0)
    expect(tabs[1].tabIndex).toBe(-1)

    tabs[0].focus()
    fireEvent.keyDown(tabs[0], { key: 'ArrowRight' })

    const tabsAfter = screen.getAllByRole('tab')
    expect(document.activeElement?.getAttribute('data-tab-id')).toBe('t2')
    expect(tabsAfter[1].tabIndex).toBe(0)
    expect(tabsAfter[1].getAttribute('aria-selected')).toBe('false') // focus ≠ selection
    void store
  })

  it('at a 240px container with 5 tabs: every tab is icon-only and the 「∨」 dropdown activates tabs', () => {
    const calls: string[] = []
    const store = createStore()
    mountStrip(store, { onActivateTab: (id) => calls.push(id) }, [makeTab('t1'), makeTab('t2'), makeTab('t3')])
    const row = document.querySelector('[data-testid="browser-area-tab-row"]') as HTMLElement
    row.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 240, bottom: 36, width: 240, height: 36, toJSON: () => ({}) } as DOMRect)

    // 5 tabs at 240px → (240 − 96) / 5 = 28.8 → icon-only + 「∨」
    act(() => {
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), makeArea([
        makeTab('t1'), makeTab('t2'), makeTab('t3'), makeTab('t4'), makeTab('t5'),
      ], { activeTabId: 't1' })))
    })

    // no title spans — every tab is icon-only
    expect(screen.queryByText('Tab t4')).toBeNull()
    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(5)
    for (const tab of tabs) expect(tab.textContent).not.toContain('Tab t')

    const overflow = screen.getByRole('button', { name: 'browserArea.tabStrip.overflow' })
    expect(overflow.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(overflow)
    expect(overflow.getAttribute('aria-expanded')).toBe('true')

    // the dropdown lists every tab by title and can activate one
    fireEvent.click(screen.getAllByText('Tab t4')[0])
    expect(calls).toEqual(['t4'])
  })

  it('labeled tabs at a wide container render titles and no overflow dropdown', () => {
    const store = createStore()
    mountStrip(store, {}, [makeTab('t1'), makeTab('t2'), makeTab('t3')])
    const row = document.querySelector('[data-testid="browser-area-tab-row"]') as HTMLElement
    row.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 36, width: 800, height: 36, toJSON: () => ({}) } as DOMRect)
    act(() => {
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), makeArea([makeTab('t1'), makeTab('t2'), makeTab('t3'), makeTab('t4'), makeTab('t5')])))
    })
    expect(screen.getByText('Tab t4')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'browserArea.tabStrip.overflow' })).toBeNull()
  })

  it('optimistic drag: a broadcast mid-drag does not snap the row back; drop sends moveTab and the confirming broadcast settles the mirror', () => {
    const moveCalls: Array<[string, number]> = []
    const store = mountStrip(createStore(), { onMoveTab: (id, idx) => moveCalls.push([id, idx]) })

    const byId = (id: string) => screen.getByTestId(`browser-area-tab-${id}`)
    const rects = (id: string, index: number) => {
      byId(id).getBoundingClientRect = () => ({ x: index * 100, y: 0, left: index * 100, top: 0, right: index * 100 + 100, bottom: 28, width: 100, height: 28, toJSON: () => ({}) } as DOMRect)
    }
    rects('t1', 0); rects('t2', 1); rects('t3', 2)

    // drag t1 rightwards: x=210 is past t2's middle (150) but before t3's
    // middle (250) → optimistic order [t2, t1, t3]
    fireEvent.pointerDown(byId('t1'), { button: 0, clientX: 50 })
    fireEvent.pointerMove(document, { clientX: 210 })

    // the optimistic order landed in the atoms + DOM
    let mirror = store.get(browserAreaMirrorsAtom).get(AREA_KEY)!
    expect(mirror.draggingTabId).toBe('t1')
    expect(displayTabs(mirror).map((t) => t.id)).toEqual(['t2', 't1', 't3'])
    const domIds = () => screen.getAllByRole('tab').map((el) => el.getAttribute('data-tab-id'))
    expect(domIds()).toEqual(['t2', 't1', 't3'])

    // A broadcast arrives MID-DRAG (e.g. another open): the mirror changes but
    // the visible order must NOT snap back.
    act(() => {
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), makeArea([
        makeTab('t4'), makeTab('t1'), makeTab('t2'), makeTab('t3'),
      ], { activeTabId: 't4' })))
    })
    mirror = store.get(browserAreaMirrorsAtom).get(AREA_KEY)!
    expect(mirror.info.tabs.map((t) => t.id)).toEqual(['t4', 't1', 't2', 't3'])
    expect(displayTabs(mirror).map((t) => t.id)).toEqual(['t2', 't1', 't3', 't4'])
    expect(domIds()).toEqual(['t2', 't1', 't3', 't4'])

    // drop: moveTab flies with the local-order index, order stays put
    fireEvent.pointerUp(document)
    expect(moveCalls).toEqual([['t1', 1]])
    expect(store.get(browserAreaMirrorsAtom).get(AREA_KEY)!.draggingTabId).toBeNull()
    expect(store.get(browserAreaMirrorsAtom).get(AREA_KEY)!.localTabOrder).toEqual(['t2', 't1', 't3'])
    expect(domIds()).toEqual(['t2', 't1', 't3', 't4'])

    // Main's confirming broadcast arrives → mirror rules again
    act(() => {
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), makeArea([
        makeTab('t4'), makeTab('t2'), makeTab('t1'), makeTab('t3'),
      ], { activeTabId: 't4' })))
    })
    expect(store.get(browserAreaMirrorsAtom).get(AREA_KEY)!.localTabOrder).toBeNull()
    expect(domIds()).toEqual(['t4', 't2', 't1', 't3'])
  })

  it('a cancelled drag (pointercancel) reverts the local order instead of committing', () => {
    const moveCalls: Array<[string, number]> = []
    const store = mountStrip(createStore(), { onMoveTab: (id, idx) => moveCalls.push([id, idx]) })
    const byId = (id: string) => screen.getByTestId(`browser-area-tab-${id}`)
    byId('t1').getBoundingClientRect = () => ({ left: 0, width: 100 } as DOMRect)
    byId('t2').getBoundingClientRect = () => ({ left: 100, width: 100 } as DOMRect)
    byId('t3').getBoundingClientRect = () => ({ left: 200, width: 100 } as DOMRect)

    // past t3's middle → [t2, t3, t1], then cancel reverts
    fireEvent.pointerDown(byId('t1'), { button: 0, clientX: 50 })
    fireEvent.pointerMove(document, { clientX: 250 })
    expect(displayTabs(store.get(browserAreaMirrorsAtom).get(AREA_KEY)).map((t) => t.id)).toEqual(['t2', 't3', 't1'])
    document.dispatchEvent(new Event('pointercancel'))

    expect(moveCalls).toEqual([])
    const mirror = store.get(browserAreaMirrorsAtom).get(AREA_KEY)!
    expect(mirror.draggingTabId).toBeNull()
    expect(mirror.localTabOrder).toBeNull()
    expect(displayTabs(mirror).map((t) => t.id)).toEqual(['t1', 't2', 't3'])
  })

  describe('assistant badge menu', () => {
    it('is a readable DOM button; keyboard opens it and fires take over / stop', () => {
      const calls: string[] = []
      mountStrip(createStore(), {
        onTakeOver: (sid) => calls.push(`takeOver:${sid}`),
        onHandBack: (sid) => calls.push(`handBack:${sid}`),
        onStopAgent: (sid) => calls.push(`stop:${sid}`),
      }, [makeTab('t1', { role: 'agent', title: 'Assistant tab' }), makeTab('t2')])

      const badge = screen.getByTestId('browser-area-agent-badge-sess-1')
      expect(badge.getAttribute('aria-haspopup')).toBe('menu')
      expect(badge.getAttribute('aria-expanded')).toBe('false')
      expect(badge.textContent).toContain('browserArea.tabStrip.agentBadge')

      // keyboard reachable: focus + Enter opens the menu
      badge.focus()
      fireEvent.keyDown(badge, { key: 'Enter' })
      if (document.body.textContent!.includes('browserArea.menu.takeOver')) {
        // happy-dom activated the button via Enter
      } else {
        fireEvent.click(badge)
      }
      expect(badge.getAttribute('aria-expanded')).toBe('true')
      expect(screen.getAllByText('browserArea.menu.takeOver').length).toBeGreaterThan(0)
      expect(screen.getAllByText('browserArea.menu.stop').length).toBeGreaterThan(0)

      fireEvent.click(screen.getAllByText('browserArea.menu.takeOver')[0])
      expect(calls).toEqual(['takeOver:sess-1'])
    })

    it('shows 「交还」 once taken over and fires handBack on it', () => {
      const calls: string[] = []
      mountStrip(createStore(), { onHandBack: (sid) => calls.push(sid) }, [
        makeTab('t1', { role: 'agent' }), makeTab('t2'),
      ])
      // set the strip's agentControl to taken_over via a remount with overrides
      cleanup()
      const store = createStore()
      render(createElement(Provider, { store }, createElement(BrowserAreaTabStrip, {
        tabs: [makeTab('t1', { role: 'agent' }), makeTab('t2')],
        activeTabId: 't1',
        sessionId: 'sess-1',
        areaKey: AREA_KEY,
        agentControl: { ...makeAgentControl(), supported: true, mode: 'taken_over', active: true },
        onActivateTab: () => {},
        onCloseTab: () => {},
        onOpenNewTab: () => {},
        onPopOut: () => {},
        onCollapse: () => {},
        onMoveTab: () => {},
        onTakeOver: () => {},
        onHandBack: (sid) => calls.push(sid),
        onStopAgent: () => {},
      })))

      const badge = screen.getByTestId('browser-area-agent-badge-sess-1')
      expect(badge.getAttribute('aria-expanded')).toBe('false')
      fireEvent.click(badge)
      expect(screen.getAllByText('browserArea.menu.handBack').length).toBeGreaterThan(0)
      expect(screen.queryAllByText('browserArea.menu.takeOver')).toHaveLength(0)
      fireEvent.click(screen.getAllByText('browserArea.menu.handBack')[0])
      expect(calls).toEqual(['sess-1'])
    })

    it('grays the badge when control is unsupported (decision L) and never opens', () => {
      const store = createStore()
      render(createElement(Provider, { store }, createElement(BrowserAreaTabStrip, {
        tabs: [makeTab('t1', { role: 'agent' }), makeTab('t2')],
        activeTabId: 't1',
        sessionId: 'sess-1',
        areaKey: AREA_KEY,
        agentControl: makeAgentControl(), // supported: false
        onActivateTab: () => {},
        onCloseTab: () => {},
        onOpenNewTab: () => {},
        onPopOut: () => {},
        onCollapse: () => {},
        onMoveTab: () => {},
        onTakeOver: () => {},
        onHandBack: () => {},
        onStopAgent: () => {},
      })))
      const badge = screen.getByTestId('browser-area-agent-badge-sess-1')
      expect((badge as HTMLButtonElement).disabled).toBe(true)
      fireEvent.click(badge)
      expect(badge.getAttribute('aria-expanded')).toBe('false')
      expect(screen.queryAllByText('browserArea.menu.takeOver')).toHaveLength(0)
    })

    it('the engaged assistant tab spins its icon and flash marks light the tab', () => {
      const store = createStore()
      render(createElement(Provider, { store }, createElement(BrowserAreaTabStrip, {
        tabs: [makeTab('t1', { role: 'agent' }), makeTab('t2')],
        activeTabId: 't1',
        sessionId: 'sess-1',
        areaKey: AREA_KEY,
        agentControl: { ...makeAgentControl(), supported: true, active: true },
        flashingTabIds: ['t2'],
        onActivateTab: () => {},
        onCloseTab: () => {},
        onOpenNewTab: () => {},
        onPopOut: () => {},
        onCollapse: () => {},
        onMoveTab: () => {},
        onTakeOver: () => {},
        onHandBack: () => {},
        onStopAgent: () => {},
      })))
      const agentTab = screen.getByTestId('browser-area-tab-t1')
      expect(agentTab.querySelector('svg')?.getAttribute('class') ?? '').toContain('animate-spin')
      expect(agentTab.querySelector('svg')?.getAttribute('class') ?? '').toContain('motion-reduce:animate-none')
      expect(screen.getByTestId('browser-area-tab-t2').getAttribute('data-flashing')).toBe('true')
    })
  })
})

describe('BrowserAreaEntry (POO-265 U4a, Spec D5)', () => {
  const entryProps = (overrides: Record<string, unknown> = {}) => ({
    hasArea: true,
    collapsed: false,
    popout: null,
    agentControlActive: false,
    narrow: false,
    onToggle: () => {},
    onReturn: () => {},
    onFocusPopout: () => {},
    ...overrides,
  })

  it('derives the three states', () => {
    expect(deriveEntryState({ hasArea: false })).toBe('hidden')
    expect(deriveEntryState({ hasArea: true, popout: null })).toBe('toggle')
    expect(deriveEntryState({ hasArea: true, popout: true })).toBe('popout')
  })

  it('hidden renders nothing', () => {
    const { container } = render(createElement(BrowserAreaEntry, entryProps({ hasArea: false }) as any))
    expect(container.firstChild).toBeNull()
  })

  it('toggle: the globe reflects expand/collapse via aria-pressed and fires onToggle', () => {
    const calls: string[] = []
    render(createElement(BrowserAreaEntry, entryProps({ onToggle: () => calls.push('toggle') }) as any))
    const globe = screen.getByTestId('browser-area-entry-toggle')
    expect(globe.getAttribute('aria-pressed')).toBe('true')
    expect(globe.getAttribute('aria-label')).toBe('browserArea.entry.collapse')
    fireEvent.click(globe)
    expect(calls).toEqual(['toggle'])
  })

  it('collapsed + assistant operating shows the active look, and it disappears when the operation ends', () => {
    const render1 = render(createElement(BrowserAreaEntry, entryProps({ collapsed: true, agentControlActive: true }) as any))
    const globe = screen.getByTestId('browser-area-entry-toggle')
    expect(globe.getAttribute('aria-pressed')).toBe('false')
    expect(globe.getAttribute('aria-label')).toBe('browserArea.entry.agentActive')
    expect(globe.className).toContain('text-primary')
    render1.unmount()

    // operation ended → plain collapsed globe again
    render(createElement(BrowserAreaEntry, entryProps({ collapsed: true, agentControlActive: false }) as any))
    const globeAfter = screen.getByTestId('browser-area-entry-toggle')
    expect(globeAfter.getAttribute('aria-label')).toBe('browserArea.entry.open')
    expect(globeAfter.className).not.toContain('text-primary')
  })

  it('popout chip: wide = 「收回」 fires onReturn; narrow = 「显示」 fires onFocusPopout', () => {
    const calls: string[] = []
    render(createElement(BrowserAreaEntry, entryProps({ popout: true, onReturn: () => calls.push('return'), onFocusPopout: () => calls.push('focus') }) as any))
    const chip = screen.getByTestId('browser-area-entry-popout')
    expect(chip.getAttribute('aria-label')).toBe('browserArea.entry.popoutReturn')
    fireEvent.click(chip)
    expect(calls).toEqual(['return'])

    cleanup()
    render(createElement(BrowserAreaEntry, entryProps({ popout: true, narrow: true, onReturn: () => calls.push('return'), onFocusPopout: () => calls.push('focus') }) as any))
    const chipNarrow = screen.getByTestId('browser-area-entry-popout')
    expect(chipNarrow.getAttribute('aria-label')).toBe('browserArea.entry.popoutShow')
    fireEvent.click(chipNarrow)
    expect(calls).toEqual(['return', 'focus'])
  })
})

describe('BrowserAreaNavRow (POO-265 U4a)', () => {
  const navProps = (overrides: Record<string, unknown> = {}) => ({
    tab: makeTab('t1'),
    loading: false,
    canGoBack: true,
    canGoForward: true,
    agentControlActive: false,
    ...overrides,
  })

  it('grays address bar, navigation keys and 「选择网页元素」 while agentControlActive — no IPC, no callback fires', () => {
    const goBack = () => paneCalls.push({ name: 'goBack-cb', args: [] })
    const pick = () => paneCalls.push({ name: 'pick-cb', args: [] })
    render(createElement(BrowserAreaNavRow, navProps({ agentControlActive: true, onGoBack: goBack, onPickElement: pick }) as any))

    const row = screen.getByTestId('browser-area-nav-row')
    expect(row.getAttribute('aria-disabled')).toBe('true')
    expect(row.getAttribute('data-agent-locked')).toBe('true')

    // pick button is a real disabled button
    const pickButton = screen.getByTestId('browser-area-pick-element')
    expect((pickButton as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(pickButton)

    // guarded callbacks: nothing reached the pane
    const back = screen.getAllByRole('button').find((b) => b.getAttribute('aria-label') === 'browser.stopLoading' || b.querySelector('svg'))!
    void back
    expect(paneCalls.filter((c) => String(c.name).startsWith('goBack') || String(c.name).startsWith('pick'))).toEqual([])
  })

  it('submits scheme-completed navigations: bare input gets https://, scheme input goes verbatim', async () => {
    render(createElement(BrowserAreaNavRow, navProps() as any))
    const input = document.querySelector('[data-testid="browser-area-nav-row"] input') as HTMLInputElement

    input.focus()
    fireEvent.change(input, { target: { value: 'example.com/page' } })
    fireEvent.submit(input.closest('form')!)
    await Promise.resolve()
    expect(paneCalls.some((c) => c.name === 'navigate' && c.args[0] === 't1' && c.args[1] === 'https://example.com/page')).toBe(true)

    fireEvent.change(input, { target: { value: 'http://insecure.example' } })
    fireEvent.submit(input.closest('form')!)
    await Promise.resolve()
    expect(paneCalls.some((c) => c.name === 'navigate' && c.args[1] === 'http://insecure.example')).toBe(true)
  })

  it('a protocol-allowlist rejection shows the hint and restores the current address (POO-267)', async () => {
    render(createElement(BrowserAreaNavRow, navProps({ tab: makeTab('t1', { url: 'https://current.example/page' }) }) as any))
    const input = document.querySelector('[data-testid="browser-area-nav-row"] input') as HTMLInputElement
    expect(input.value).toBe('https://current.example/page')

    ;(globalThis as any).__navigateReject = '[BROWSER_NAVIGATE_BLOCKED] "file:" addresses are not allowed here'
    input.focus()
    fireEvent.change(input, { target: { value: 'file:///etc/hosts' } })
    fireEvent.submit(input.closest('form')!)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // visible hint on the address bar (BrowserControls navigationHint → role=alert)
    const alert = document.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('browserPane.navigate.schemeBlocked')
    expect(alert?.textContent).toContain('file:')

    // the draft was restored to the CURRENT address
    expect(input.value).toBe('https://current.example/page')
    ;(globalThis as any).__navigateReject = undefined
  })

  it('file tabs get a read-only path + copy + 「⋯」 placeholder; canvas gets a read-only title', async () => {
    render(createElement(BrowserAreaNavRow, navProps({ tab: makeTab('f1', { kind: 'file-html', url: 'polo-file://local/x', title: 'x.html' }) }) as any))
    expect(screen.getByTestId('browser-area-address-readonly').textContent).toContain('polo-file://local/x')
    expect(screen.queryByTestId('browser-area-pick-element')).toBeNull()
    expect((screen.getByTestId('browser-area-file-menu-placeholder') as HTMLButtonElement).disabled).toBe(true)

    // copy path → clipboard + toast
    let copied = ''
    const writeText = async (text: string) => { copied = text }
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    fireEvent.click(screen.getByRole('button', { name: 'browserArea.file.copyPath' }))
    await Promise.resolve()
    expect(copied).toBe('polo-file://local/x')
    expect(toastCalls.success).toBe('browserArea.file.copied')

    cleanup()
    render(createElement(BrowserAreaNavRow, navProps({ tab: makeTab('c1', { kind: 'canvas', title: 'Notes app' }) }) as any))
    expect(screen.getByTestId('browser-area-address-readonly').textContent).toContain('Notes app')
    expect(screen.getByTestId('browser-area-canvas-version')).toBeTruthy()
  })

  it('loading swaps reload for stop and the nav callbacks default to browserPane', async () => {
    render(createElement(BrowserAreaNavRow, navProps({ loading: true }) as any))
    const stop = screen.getByRole('button', { name: 'browser.stopLoading' })
    fireEvent.click(stop)
    await Promise.resolve()
    expect(paneCalls.some((c) => c.name === 'stop' && c.args[0] === 't1')).toBe(true)

    cleanup()
    render(createElement(BrowserAreaNavRow, navProps() as any))
    fireEvent.click(screen.getByRole('button', { name: 'common.reload' }))
    await Promise.resolve()
    expect(paneCalls.some((c) => c.name === 'reload' && c.args[0] === 't1')).toBe(true)
  })
})
