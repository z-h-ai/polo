/**
 * POO-265 real-bug #1 regression — the tab-strip width judgment must be a
 * FIXED POINT at any container width (the row width is itself an input to the
 * layout decision through the mounted 「∨」: whatever width w produces must
 * still hold after rendering at w — otherwise the strip oscillates).
 *
 * The bug (diag 2026-12-05): at a narrow right-panel spring start the row
 * measured w > 0 that only fits WITHOUT the 「∨」 → the layout overflowed →
 * the 「∨」 mounted → the flex row collapsed to 0 → the zero-width judgment
 * said "everything fits" → the 「∨」 unmounted → the row recovered → … Each
 * step is a synchronous setState in the measure useLayoutEffect, so the
 * nested-update counter trips and React throws #185 into the root error
 * boundary. The zero/negative-width verdict must therefore agree with the
 * "extremely narrow" verdict: the overflow branch, at least one tab rendered.
 *
 * Two layers, mirroring the diagnosis contract:
 * - pure `computeStripLayout` at widths 0 / 1 / 10 / 20 / 30 (mode /
 *   visibleIds / overflowIds), plus the fixed-point property for 1 and 2 tabs:
 *   computing at the width the layout itself implies (w − 28 when the
 *   「∨」 mounts — the w-6 button + the row gap) returns the SAME layout;
 * - the component over a DOM whose row width is COUPLED to the 「∨」 exactly
 *   like the real flex row: width = max(0, base − (「∨」 present ? 28 : 0)).
 *   Bases 16.85 / 20 / 27 drive the row to 0 as soon as the 「∨」 mounts (the
 *   production oscillation band); base 80 is a labeled control. Rendering must
 *   not throw #185 and must converge to a stable DOM.
 *
 * Isolated happy-dom, real component + real atoms on a jotai provider store;
 * only react-i18next / the @polo-ai/ui barrel are stubbed (barrel: Vite-only
 * pdfjs import bun cannot load — real SimpleDropdown loaded by file path).
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/BrowserAreaTabStrip.layout.isolated.ts`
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

if (typeof (globalThis as any).ResizeObserver === 'undefined') {
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

// Immediate frames so useRovingTabIndex's focus moves stay synchronous.
;(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
  cb(0)
  return 0
}
;(globalThis as any).cancelAnimationFrame = () => {}

const stubT = (key: string, opts?: Record<string, unknown>) => {
  if (opts && typeof opts.title === 'string') return `Close ${opts.title}`
  return key
}

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
}))

// Real SimpleDropdown/SimpleDropdownItem by file path; the Tooltip trio the
// barrel also exports are passthrough stubs (decorative here).
mock.module('@polo-ai/ui', () => {
  const uiRoot = new URL('../../../../../../../packages/ui/src/components/ui/', import.meta.url).pathname
  const { SimpleDropdown, SimpleDropdownItem } = require(`${uiRoot}SimpleDropdown.tsx`)
  const { createElement } = require('react')
  const Tooltip = ({ children }: any) => children ?? null
  const TooltipTrigger = ({ children }: any) => children ?? null
  const TooltipContent = ({ children }: any) => createElement('div', null, children ?? null)
  // POO-585 U10: BrowserAreaTabStrip name-imports usePlatform (the file pill's
  // context menu) — the suite mounts web tabs only, so a noop keeps the named
  // import resolvable without touching the heavy real barrel.
  const usePlatform = () => ({ onOpenFileExternal: () => {}, onRevealInFinder: () => {} })
  return { SimpleDropdown, SimpleDropdownItem, Tooltip, TooltipTrigger, TooltipContent, usePlatform }
})

import type { BrowserAreaTabInfo } from '../../../../shared/types'

const { render, cleanup, screen, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { Provider, createStore } = await import('jotai')
const { areaKey } = await import('@/atoms/browser-area')
const { BrowserAreaTabStrip, computeStripLayout, TAB_STRIP_GAP } = await import('../BrowserAreaTabStrip')

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

// --- the coupled row-width DOM -------------------------------------------------

/** The 「∨」 costs its w-6 button (24) plus the parent's gap-1 (4). */
const OVERFLOW_COST = 28

const rectOf = (width: number, left = 0) =>
  ({ x: left, y: 0, left, top: 0, right: left + width, bottom: 36, width, height: 36, toJSON: () => ({}) }) as DOMRect

const OVERFLOW_BUTTON_SELECTOR = 'button[aria-haspopup="menu"][aria-label="browserArea.tabStrip.overflow"]'

/**
 * Couple the measured row width to the mounted 「∨」 exactly like the real
 * flex row (`min-w-0 flex-1` shrinks when the button mounts): every
 * getBoundingClientRect on the row returns max(0, base − (「∨」 present ? 28
 * : 0)); other elements keep happy-dom's zero rects (so `labeledWidths`
 * stays empty and the tabs weigh the TAB_ICON_MIN*2 fallback — the same
 * unmeasured shape a real mount starts from).
 */
function installCoupledRowRects(base: number): () => void {
  const divProto = (globalThis as any).HTMLDivElement.prototype
  const original = divProto.getBoundingClientRect ?? (globalThis as any).Element.prototype.getBoundingClientRect
  divProto.getBoundingClientRect = function (this: HTMLElement) {
    if (this.getAttribute?.('data-testid') === 'browser-area-tab-row') {
      const overflowMounted = !!document.querySelector(OVERFLOW_BUTTON_SELECTOR)
      return rectOf(Math.max(0, base - (overflowMounted ? OVERFLOW_COST : 0)))
    }
    return original.call(this)
  }
  return () => {
    divProto.getBoundingClientRect = original
  }
}

function makeTab(id: string): BrowserAreaTabInfo {
  return { id, kind: 'web', role: 'user', title: `Tab ${id}`, url: `https://example.com/${id}` }
}

function renderStrip(tabIds: string[], make: (id: string) => BrowserAreaTabInfo = makeTab) {
  const noop = () => {}
  const store = createStore()
  const props = {
    tabs: tabIds.map(make),
    activeTabId: tabIds[0] ?? null,
    sessionId: 'sess-1',
    areaKey: areaKey('ws-a', 'sess-1'),
    onActivateTab: noop,
    onCloseTab: noop,
    onOpenNewTab: noop,
    onPopOut: noop,
    onCollapse: noop,
    onMoveTab: noop,
    onTakeOver: noop,
    onHandBack: noop,
    onStopAgent: noop,
  }
  const view = render(createElement(Provider, { store }, createElement(BrowserAreaTabStrip, props)))
  // Re-commit a few times: each commit re-runs the measure useLayoutEffect,
  // so a NON-fixed-point judgment keeps oscillating here instead of settling.
  for (let i = 0; i < 5; i++) {
    act(() => {
      view.rerender(createElement(Provider, { store }, createElement(BrowserAreaTabStrip, props)))
    })
  }
  return view
}

/** The stable overflow shape: the first tab stays rendered, the 「∨」 is mounted. */
function expectConvergedOverflow(visible: string[]) {
  expect(screen.getAllByRole('tab').map((tab) => tab.getAttribute('data-tab-id'))).toEqual(visible)
  expect(screen.queryByRole('button', { name: 'browserArea.tabStrip.overflow' })).not.toBeNull()
}

// --- pure: the width judgment is a fixed point ---------------------------------

describe('computeStripLayout — fixed point at any width (POO-265 real-bug #1)', () => {
  const oneTab = [{ id: 't1', width: 110 }]
  const twoTabs = [
    { id: 't1', width: 110 },
    { id: 't2', width: 110 },
  ]

  it('zero and sliver widths take the overflow branch: at least one tab, the rest in 「∨」', () => {
    for (const w of [0, 1, 10, 20, 30]) {
      expect(computeStripLayout(twoTabs, w)).toEqual({ mode: 'icons', visibleIds: ['t1'], overflowIds: ['t2'] })
    }
  })

  it('a single tab fits the overflow-branch floor at any width — no 「∨」, nothing to interlock', () => {
    for (const w of [0, 1, 10, 20, 30]) {
      expect(computeStripLayout(oneTab, w)).toEqual({ mode: 'icons', visibleIds: ['t1'], overflowIds: [] })
    }
  })

  it('no tabs at all stays the labeled-empty layout', () => {
    expect(computeStripLayout([], 0)).toEqual({ mode: 'labeled', visibleIds: [], overflowIds: [] })
  })

  it('three tabs at zero keep exactly one tab rendered', () => {
    const three = [
      { id: 't1', width: 110 },
      { id: 't2', width: 110 },
      { id: 't3', width: 110 },
    ]
    expect(computeStripLayout(three, 0)).toEqual({ mode: 'icons', visibleIds: ['t1'], overflowIds: ['t2', 't3'] })
  })

  it('fixed point: the layout computed at the width ITSELF produces (w − 28 when 「∨」 mounts) is the same layout', () => {
    for (const widths of [oneTab, twoTabs]) {
      for (const w of [0, 1, 10, 16.85, 20, 27, 30, 40, 68, 80]) {
        const first = computeStripLayout(widths, w)
        const renderedWidth = first.overflowIds.length > 0 ? Math.max(0, w - OVERFLOW_COST) : w
        expect(computeStripLayout(widths, renderedWidth)).toEqual(first)
      }
    }
  })
})

// --- component: the coupled row never oscillates into React #185 ---------------

describe('BrowserAreaTabStrip — row width coupled to the mounted 「∨」 (POO-265 real-bug #1)', () => {
  // 16.85px is the row width captured at the real oscillation (diag hook
  // trace BrowserAreaTabStrip[20]); 20 / 27 land in the same band — the row
  // bottoms out at 0 the moment the 「∨」 mounts. Every case must render
  // WITHOUT #185 and converge to 1 tab + 「∨」.
  for (const base of [16.85, 20, 27]) {
    it(`base ${base}px: rendering does not throw #185 and converges (1 tab + 「∨」)`, () => {
      const restore = installCoupledRowRects(base)
      try {
        renderStrip(['t1', 't2'])
        expectConvergedOverflow(['t1'])
        // Icon-only survivor: no title span, the name rides the title attr.
        const survivor = screen.getByTestId('browser-area-tab-t1')
        expect(survivor.textContent).not.toContain('Tab t1')
        expect(survivor.getAttribute('title')).toBe('Tab t1')
      } finally {
        restore()
      }
    })
  }

  it('base 40px (control, exactly the two-icon fit 2×22−4): both tabs icon-only, no 「∨」, stable', () => {
    const restore = installCoupledRowRects(40)
    try {
      renderStrip(['t1', 't2'])
      expect(screen.getAllByRole('tab').map((tab) => tab.getAttribute('data-tab-id'))).toEqual(['t1', 't2'])
      expect(screen.queryByRole('button', { name: 'browserArea.tabStrip.overflow' })).toBeNull()
      expect(screen.getByTestId('browser-area-tab-t1').textContent).not.toContain('Tab t1')
    } finally {
      restore()
    }
  })

  it('base 80px (control): both tabs stay labeled — no 「∨」, stable', () => {
    const restore = installCoupledRowRects(80)
    try {
      renderStrip(['t1', 't2'])
      expect(screen.getAllByRole('tab').map((tab) => tab.getAttribute('data-tab-id'))).toEqual(['t1', 't2'])
      expect(screen.queryByRole('button', { name: 'browserArea.tabStrip.overflow' })).toBeNull()
      expect(screen.getByText('Tab t1')).not.toBeNull()
      expect(screen.getByText('Tab t2')).not.toBeNull()
    } finally {
      restore()
    }
  })
})

// ---------------------------------------------------------------------------
// POO-585 U10 (plan §1-⑥) — titles FLEX: the `max-w-[120px]` cap is gone,
// computeStripLayout untouched (fits = natural width, cramped = the equal
// per-tab budget). A single file tab keeps its labeled pill at any width; a
// cramped multi-tab row splits the budget EQUALLY (every tab the same width,
// titles clipped not dropped).
// ---------------------------------------------------------------------------

describe('POO-585 U10 — flexing tab titles (max-w cap removed, equal split preserved)', () => {
  function makeFileTab(id: string): BrowserAreaTabInfo {
    return { id, kind: 'file-html', role: 'user', title: `notes-${id}.txt`, url: `/tmp/sess/${id}.txt` } as BrowserAreaTabInfo
  }

  it('a single file tab renders its labeled pill with an UNCAPPED title span (flex-1 by natural width)', () => {
    const restore = installCoupledRowRects(400)
    try {
      const view = renderStrip(['f1'], makeFileTab)
      const pill = view.getByTestId('browser-area-tab-f1')
      const span = pill.querySelector('span.truncate') as HTMLElement | null
      expect(span).toBeTruthy()
      expect(span!.className).not.toContain('max-w-[120px]')
      // the POO-585 two-line hover title rides along (filename + parent dir)
      expect(pill.getAttribute('title')).toBe('notes-f1.txt\n/tmp/sess')
    } finally {
      restore()
    }
  })

  it('multi-tab under pressure: the truncated budget is EQUALLY split and every rendered tab gets that width', () => {
    // Pure level: 4 wide tabs, 500px row → budget (500 − 3×4) / 4 = 122 for ALL.
    const widths = Array.from({ length: 4 }, (_, i) => ({ id: `t${i + 1}`, width: 300 }))
    const layout = computeStripLayout(widths, 500)
    expect(layout.mode).toBe('truncated')
    expect(layout.truncatedWidth).toBe(Math.floor((500 - 3 * TAB_STRIP_GAP) / 4))
  })
})
