import { describe, it, expect } from 'bun:test'
import { getDefaultStore } from 'jotai'
import {
  CANVAS_PANE_DEFAULT_RATIO,
  CANVAS_PANE_MAX_RATIO,
  CANVAS_PANE_MIN_RATIO,
  canvasPaneRatioFromPointer,
  clampCanvasPaneRatio,
  canvasPaneAppAtomFamily,
  canvasPanePopoutAtomFamily,
  canvasPaneWidthAtomFamily,
  canvasTabOfArea,
} from '../canvas-pane'
import { browserAreaMirrorsAtom, upsertAreaInfo, areaKey } from '@/atoms/browser-area'
import { browserAreaCanvasTabId } from '@polo-ai/shared/protocol'

const APP = { appId: 'app-1', title: 'Weather Card', indexPath: '/bundles/app-1/index.html', version: 3 }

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

describe('canvas atoms as area-mirror derivations (POO-265 U5)', () => {
  it('the canvas tab derives the app; no canvas tab derives null', () => {
    const store = getDefaultStore()
    expect(store.get(canvasPaneAppAtomFamily('sess-1'))).toBeNull()

    seedArea(store, makeInfo([
      { id: 't-web', kind: 'web', role: 'user', title: 'Tab', url: 'https://example.com' },
      { id: browserAreaCanvasTabId('sess-1', APP.appId), kind: 'canvas', role: 'user', title: APP.title, url: '', app: APP },
    ], { activeTabId: browserAreaCanvasTabId('sess-1', APP.appId) }))
    expect(store.get(canvasPaneAppAtomFamily('sess-1'))).toEqual(APP)

    // Opening a NEWER app replaces the older bundle on the same tab (one
    // canvas app per conversation — the mirror is Main's truth).
    const newer = { ...APP, appId: 'app-2', version: 4 }
    seedArea(store, makeInfo([
      { id: browserAreaCanvasTabId('sess-1', newer.appId), kind: 'canvas', role: 'user', title: newer.title, url: '', app: newer },
    ]))
    expect(store.get(canvasPaneAppAtomFamily('sess-1'))).toEqual(newer)

    // Closing the canvas tab (area without it) drops the derived app.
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

  it('web tabs never produce a derived app; canvasTabOfArea exposes the tab id', () => {
    const store = getDefaultStore()
    seedArea(store, makeInfo([{ id: 't-web', kind: 'web', role: 'user', title: 'Tab', url: 'https://example.com' }]))
    expect(store.get(canvasPaneAppAtomFamily('sess-1'))).toBeNull()

    const mirror = store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', 'sess-1')) ?? null
    expect(canvasTabOfArea(mirror)).toBeNull()

    seedArea(store, makeInfo([
      { id: browserAreaCanvasTabId('sess-1', APP.appId), kind: 'canvas', role: 'user', title: APP.title, url: '', app: APP },
    ]))
    const withCanvas = store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', 'sess-1')) ?? null
    expect(canvasTabOfArea(withCanvas)).toEqual({ id: browserAreaCanvasTabId('sess-1', APP.appId), app: APP, title: APP.title })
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
