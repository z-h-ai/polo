import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { getDefaultStore } from 'jotai'
import {
  CANVAS_PANE_DEFAULT_RATIO,
  CANVAS_PANE_MAX_RATIO,
  CANVAS_PANE_MIN_RATIO,
  canvasPaneRatioFromPointer,
  clampCanvasPaneRatio,
  canvasPaneAppAtomFamily,
  canvasPanePopoutAtomFamily,
  canvasPaneStoredWidthRatio,
  canvasPaneWidthAtomFamily,
  canvasTabOfArea,
  canvasTabsOfArea,
} from '../canvas-pane'
import { browserAreaMirrorsAtom, upsertAreaInfo, areaKey } from '@/atoms/browser-area'
import { browserAreaCanvasTabId } from '@polo-ai/shared/protocol'

const APP = { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 }
const APP_B = { appId: 'app-2', title: 'Notes Card', indexPath: '/bundles/app-2/index.html', version: 1 }

/** Seed one area into the default store (the derived atoms read that atom). */
function seedArea(store: ReturnType<typeof getDefaultStore>, info: Record<string, unknown>) {
  const mirrors = upsertAreaInfo(store.get(browserAreaMirrorsAtom), info as never)
  store.set(browserAreaMirrorsAtom, mirrors)
}

function makeInfo(tabs: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    workspaceId: 'ws-a',
    remoteWorkspaceId: null,
    sessionId: 'sess-1',
    tabs,
    activeTabId: tabs[0] ? (tabs[0] as { id: string }).id : null,
    collapsed: false,
    recentlyClosed: [],
    popout: null,
    ...overrides,
  }
}

describe('clampCanvasPaneRatio', () => {
  it('keeps in-band ratios untouched', () => {
    expect(clampCanvasPaneRatio(CANVAS_PANE_DEFAULT_RATIO)).toBe(0.45)
    expect(clampCanvasPaneRatio(0.33)).toBe(0.33)
  })

  it('clamps drags into the 25%-70% band', () => {
    expect(clampCanvasPaneRatio(0.05)).toBe(CANVAS_PANE_MIN_RATIO)
    expect(clampCanvasPaneRatio(0.95)).toBe(CANVAS_PANE_MAX_RATIO)
  })

  it('falls back to the default for unusable values', () => {
    expect(clampCanvasPaneRatio(Number.NaN)).toBe(CANVAS_PANE_DEFAULT_RATIO)
    expect(clampCanvasPaneRatio(Number.POSITIVE_INFINITY)).toBe(CANVAS_PANE_DEFAULT_RATIO)
  })
})

describe('canvas atoms as area-mirror derivations (POO-265 U5 / POO-341 per-app tabs)', () => {
  it('the ACTIVE app tab derives the app; an inactive app tab or a web active tab derives null', () => {
    const store = getDefaultStore()
    expect(store.get(canvasPaneAppAtomFamily('sess-1'))).toBeNull()

    seedArea(store, makeInfo([
      { id: 't-web', kind: 'web', role: 'user', title: 'Tab', url: 'https://example.com' },
      { id: browserAreaCanvasTabId('sess-1', APP.appId), kind: 'canvas', role: 'user', title: APP.title, url: '', app: APP },
    ], { activeTabId: browserAreaCanvasTabId('sess-1', APP.appId) }))
    expect(store.get(canvasPaneAppAtomFamily('sess-1'))).toEqual(APP)

    // POO-341: TWO app tabs side by side — the derivation follows the ACTIVE
    // tab, not "the" canvas tab (the mirror is Main's truth).
    seedArea(store, makeInfo([
      { id: browserAreaCanvasTabId('sess-1', APP.appId), kind: 'canvas', role: 'user', title: APP.title, url: '', app: APP },
      { id: browserAreaCanvasTabId('sess-1', APP_B.appId), kind: 'canvas', role: 'user', title: APP_B.title, url: '', app: APP_B },
    ], { activeTabId: browserAreaCanvasTabId('sess-1', APP_B.appId) }))
    expect(store.get(canvasPaneAppAtomFamily('sess-1'))).toEqual(APP_B)

    // Switching to a web tab drops the derivation — app tabs exist but are
    // not on screen.
    seedArea(store, makeInfo([
      { id: 't-web', kind: 'web', role: 'user', title: 'Tab', url: 'https://example.com' },
      { id: browserAreaCanvasTabId('sess-1', APP.appId), kind: 'canvas', role: 'user', title: APP.title, url: '', app: APP },
    ], { activeTabId: 't-web' }))
    expect(store.get(canvasPaneAppAtomFamily('sess-1'))).toBeNull()

    // Closing the app tabs (area without them) keeps it null.
    seedArea(store, makeInfo([{ id: 't-web', kind: 'web', role: 'user', title: 'Tab', url: 'https://example.com' }]))
    expect(store.get(canvasPaneAppAtomFamily('sess-1'))).toBeNull()
  })

  it('the popout derivation reads the U6 field (always null until U6)', () => {
    const store = getDefaultStore()
    expect(store.get(canvasPanePopoutAtomFamily('sess-1'))).toBeNull()

    seedArea(store, makeInfo([
      { id: browserAreaCanvasTabId('sess-1', APP.appId), kind: 'canvas', role: 'user', title: APP.title, url: '', app: APP },
    ]))
    expect(store.get(canvasPanePopoutAtomFamily('sess-1'))).toBeNull()

    seedArea(store, makeInfo([
      { id: browserAreaCanvasTabId('sess-1', APP.appId), kind: 'canvas', role: 'user', title: APP.title, url: '', app: APP },
    ], { popout: { windowId: 'w-1' } as never }))
    expect(store.get(canvasPanePopoutAtomFamily('sess-1'))).toEqual({ sessionId: 'sess-1', poppedOut: true })
  })

  it('canvasTabOfArea exposes the ACTIVE tab only; canvasTabsOfArea lists every app tab', () => {
    const store = getDefaultStore()
    seedArea(store, makeInfo([{ id: 't-web', kind: 'web', role: 'user', title: 'Tab', url: 'https://example.com' }]))
    expect(store.get(canvasPaneAppAtomFamily('sess-1'))).toBeNull()

    const webActive = store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', 'sess-1')) ?? null
    expect(canvasTabOfArea(webActive)).toBeNull()
    expect(canvasTabsOfArea(webActive)).toEqual([])

    seedArea(store, makeInfo([
      { id: browserAreaCanvasTabId('sess-1', APP.appId), kind: 'canvas', role: 'user', title: APP.title, url: '', app: APP },
      { id: browserAreaCanvasTabId('sess-1', APP_B.appId), kind: 'canvas', role: 'user', title: APP_B.title, url: '', app: APP_B },
    ], { activeTabId: browserAreaCanvasTabId('sess-1', APP_B.appId) }))
    const bothActiveB = store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', 'sess-1')) ?? null
    expect(canvasTabOfArea(bothActiveB)).toEqual({ id: browserAreaCanvasTabId('sess-1', APP_B.appId), app: APP_B, title: APP_B.title })
    expect(canvasTabsOfArea(bothActiveB)).toEqual([
      { id: browserAreaCanvasTabId('sess-1', APP.appId), app: APP, title: APP.title },
      { id: browserAreaCanvasTabId('sess-1', APP_B.appId), app: APP_B, title: APP_B.title },
    ])

    // A canvas tab without an app payload (defensive shape) never counts.
    seedArea(store, makeInfo([
      { id: browserAreaCanvasTabId('sess-1', 'app-x'), kind: 'canvas', role: 'user', title: 'Bare', url: '' },
    ]))
    const bare = store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', 'sess-1')) ?? null
    expect(canvasTabOfArea(bare)).toBeNull()
    expect(canvasTabsOfArea(bare)).toEqual([])
  })

  it('width memory stays writable and isolated per key', () => {
    const store = getDefaultStore()
    expect(store.get(canvasPaneWidthAtomFamily('ws-a:sess-1'))).toBe(CANVAS_PANE_DEFAULT_RATIO)
    expect(canvasPaneWidthAtomFamily('ws-a:sess-1')).toBe(canvasPaneWidthAtomFamily('ws-a:sess-1'))
    store.set(canvasPaneWidthAtomFamily('ws-a:sess-1'), 0.62)
    store.set(canvasPaneWidthAtomFamily('ws-a:sess-2'), 0.3)
    expect(store.get(canvasPaneWidthAtomFamily('ws-a:sess-1'))).toBe(0.62)
    expect(store.get(canvasPaneWidthAtomFamily('ws-a:sess-2'))).toBe(0.3)
  })

  it('POO-341: a fresh width atom starts from the persisted ratio in localStorage (clamped into the band)', () => {
    // The storage helper catches a missing localStorage; the restore path
    // needs one — a minimal shim is enough (the util only getItem/setItem).
    const backing = new Map<string, string>()
    ;(globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => void backing.set(key, value),
      removeItem: (key: string) => void backing.delete(key),
      clear: () => backing.clear(),
    }
    const fullKey = (layoutKey: string) => `craft-right-pane-layout:${layoutKey}`
    try {
      // Stored ratio → restored; out-of-band ratio → clamped; junk → default.
      backing.set(fullKey('ws-a:sess-p1'), '0.58')
      backing.set(fullKey('ws-a:sess-p2'), '0.99')
      backing.set(fullKey('ws-a:sess-p3'), 'not-a-number')
      expect(canvasPaneStoredWidthRatio('ws-a:sess-p1')).toBe(0.58)
      expect(canvasPaneStoredWidthRatio('ws-a:sess-p2')).toBe(CANVAS_PANE_MAX_RATIO)
      expect(canvasPaneStoredWidthRatio('ws-a:sess-p3')).toBe(CANVAS_PANE_DEFAULT_RATIO)
      expect(canvasPaneStoredWidthRatio('ws-a:sess-never-stored')).toBe(CANVAS_PANE_DEFAULT_RATIO)

      // The ATOM reads the same entry at family creation (restart restore).
      const store = getDefaultStore()
      expect(store.get(canvasPaneWidthAtomFamily('ws-a:sess-p1'))).toBe(0.58)
      // A fresh conversation key starts at the default, not another's ratio.
      expect(store.get(canvasPaneWidthAtomFamily('ws-a:sess-p4'))).toBe(CANVAS_PANE_DEFAULT_RATIO)
    } finally {
      delete (globalThis as { localStorage?: unknown }).localStorage
    }
  })
})

describe('canvasPaneRatioFromPointer', () => {
  // A 1000px row with a 6px right inset: content box spans [0, 994].
  const rectRight = 1000
  const inset = 6
  const innerWidth = 994

  it('maps the pointer linearly across the row (before clamping)', () => {
    // In-band probe points: 0.7 of the content box and 0.25 of it.
    expect(canvasPaneRatioFromPointer(rectRight, inset, innerWidth, 994 - 0.7 * 994)).toBeCloseTo(0.7)
    expect(canvasPaneRatioFromPointer(rectRight, inset, innerWidth, 994 - 0.25 * 994)).toBeCloseTo(0.25)
    expect(canvasPaneRatioFromPointer(rectRight, inset, innerWidth, 994 - 0.5 * 994)).toBeCloseTo(0.5)
  })

  it('clamps into the pane band and ignores the border-box remainder', () => {
    expect(canvasPaneRatioFromPointer(rectRight, inset, innerWidth, 1000)).toBe(CANVAS_PANE_MIN_RATIO)
    expect(canvasPaneRatioFromPointer(rectRight, inset, innerWidth, -100)).toBe(CANVAS_PANE_MAX_RATIO)
  })

  it('falls back to the default ratio on a degenerate row', () => {
    expect(canvasPaneRatioFromPointer(rectRight, inset, 0, 500)).toBe(CANVAS_PANE_DEFAULT_RATIO)
    expect(canvasPaneRatioFromPointer(rectRight, inset, -5, 500)).toBe(CANVAS_PANE_DEFAULT_RATIO)
  })
})
