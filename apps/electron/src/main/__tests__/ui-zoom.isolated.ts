/**
 * POO-391 U4 — the ui-zoom executor (isolated: config storage and the
 * window/broadcast bridge are doubles, nothing touches the real config.json).
 *
 * Proven contracts:
 * - the four 「界面大小」 presets convert scale → zoomLevel exactly:
 *   0.9 → -0.578, 1 → 0, 1.25 → 1.224, 1.5 → 2.224 (3 decimals) and the
 *   display percent round-trips (90 / 100 / 125 / 150);
 * - every change applies the SAME level to all bridged MAIN windows, writes
 *   the config key and broadcasts `uiZoom:changed` with the new value;
 * - non-finite levels are rejected, out-of-range levels are clamped into the
 *   existing window-zoom factor 0.5–3.0 range, and results keep 3 decimals;
 * - a config that never had the key (`null`) ADOPTS the window's current
 *   zoom on first load (upgraders keep their habit); a written value is
 *   applied as-is (clamped) on load.
 */
import { describe, expect, it, mock } from 'bun:test'

// The storage double: ui-zoom must never touch the real config.json in tests.
let persistedLevel: number | null = null
let persistedWrites: Array<number | null> = []
mock.module('@polo-ai/shared/config/storage', () => ({
  getUiZoomLevel: () => persistedLevel,
  setUiZoomLevel: (level: number | null) => {
    persistedWrites.push(level)
    persistedLevel = level
  },
}))

const {
  normalizeZoomLevel,
  setZoomLevel,
  stepZoom,
  resetZoom,
  applyPersistedZoomOnLoad,
  setUiZoomBridge,
} = await import('../ui-zoom')
// POO-391 review-A: the scale ↔ zoomLevel conversion lives in the shared
// module (ui-zoom.ts only re-exports it) — tests reference the source.
const { UI_ZOOM_PRESET_LEVELS, zoomLevelForScale, scalePercentForLevel } = await import('../../shared/ui-zoom-levels')
const { ZOOM_LEVEL_MAX, ZOOM_LEVEL_MIN, ZOOM_LEVEL_STEP } = await import('../window-zoom')

interface FakeContents {
  level: number
  applied: number[]
  destroyed: boolean
}

function fakeContents(initial: number): FakeContents & {
  webContents: { getZoomLevel(): number; setZoomLevel(level: number): void; isDestroyed(): boolean }
} {
  const state: FakeContents = { level: initial, applied: [], destroyed: false }
  const webContents = {
    getZoomLevel: () => state.level,
    setZoomLevel: (level: number) => {
      state.applied.push(level)
      state.level = level
    },
    isDestroyed: () => state.destroyed,
  }
  return Object.assign(state, { webContents })
}

interface Broadcast {
  levels: number[]
}

interface BridgeHarness {
  mains: ReturnType<typeof fakeContents>[]
  auxes: ReturnType<typeof fakeContents>[]
  broadcast: Broadcast
}

function wireBridge(mains: ReturnType<typeof fakeContents>[], auxes: ReturnType<typeof fakeContents>[] = []): BridgeHarness {
  const broadcast: Broadcast = { levels: [] }
  setUiZoomBridge({
    broadcast: (level: number) => { broadcast.levels.push(level) },
    getMainWindows: () => {
      const asWindow = (contents: ReturnType<typeof fakeContents>) => ({
        isDestroyed: () => contents.destroyed,
        webContents: contents.webContents,
      })
      // The production seam (windowManager.getMainWindowWebContents) already
      // excludes aux windows — the double mirrors that, keeping an aux list
      // only so the test can assert nothing reached it.
      return mains.map(asWindow)
    },
  })
  return { mains, auxes, broadcast }
}

function resetStorageDouble(): void {
  persistedLevel = null
  persistedWrites = []
}

describe('POO-391 U4: preset scale ↔ zoomLevel conversion', () => {
  it('the four presets convert exactly (3 decimals)', () => {
    expect(zoomLevelForScale(0.9)).toBe(-0.578)
    expect(zoomLevelForScale(1)).toBe(0)
    expect(zoomLevelForScale(1.25)).toBe(1.224)
    expect(zoomLevelForScale(1.5)).toBe(2.224)
    expect(UI_ZOOM_PRESET_LEVELS).toEqual([-0.578, 0, 1.224, 2.224])
  })

  it('display percent round-trips the presets and rounds custom levels', () => {
    expect(scalePercentForLevel(-0.578)).toBe(90)
    expect(scalePercentForLevel(0)).toBe(100)
    expect(scalePercentForLevel(1.224)).toBe(125)
    expect(scalePercentForLevel(2.224)).toBe(150)
    // ⌘+ once from 标准: factor 1.2^0.5 ≈ 109.54% → shows as 110%.
    expect(scalePercentForLevel(0.5)).toBe(110)
  })

  it('results keep 3 decimals', () => {
    // log(1.1)/log(1.2) = 0.52279... → exactly 3 decimals, nothing more.
    const level = zoomLevelForScale(1.1)
    expect(level).toBe(0.523)
    expect(String(level).split('.')[1]?.length ?? 0).toBeLessThanOrEqual(3)
  })
})

describe('POO-391 U4: validation', () => {
  it('rejects NaN and Infinity', () => {
    expect(() => normalizeZoomLevel(Number.NaN)).toThrow()
    expect(() => normalizeZoomLevel(Number.POSITIVE_INFINITY)).toThrow()
    expect(() => normalizeZoomLevel(Number.NEGATIVE_INFINITY)).toThrow()
    expect(() => setZoomLevel(Number.NaN)).toThrow()
  })

  it('clamps out-of-range levels into the shared factor 0.5–3.0 bound', () => {
    expect(normalizeZoomLevel(999)).toBe(ZOOM_LEVEL_MAX)
    expect(normalizeZoomLevel(-999)).toBe(ZOOM_LEVEL_MIN)
    // ZOOM_LEVEL_MIN/MAX themselves are irrational; the clamp rounds to 3 decimals.
    expect(normalizeZoomLevel(ZOOM_LEVEL_MAX)).toBeLessThanOrEqual(ZOOM_LEVEL_MAX)
    expect(normalizeZoomLevel(ZOOM_LEVEL_MIN)).toBeGreaterThanOrEqual(ZOOM_LEVEL_MIN)
  })
})

describe('POO-391 U4: apply + persist + broadcast', () => {
  it('setZoomLevel drives every main window, writes config and broadcasts the new value', () => {
    resetStorageDouble()
    const main1 = fakeContents(0)
    const main2 = fakeContents(0)
    const aux = fakeContents(0)
    const harness = wireBridge([main1, main2], [aux])

    const applied = setZoomLevel(1.224)

    expect(applied).toBe(1.224)
    expect(main1.applied).toEqual([1.224])
    expect(main2.applied).toEqual([1.224])
    expect(aux.applied).toEqual([])
    expect(persistedWrites).toEqual([1.224])
    expect(harness.broadcast.levels).toEqual([1.224])
    setUiZoomBridge(null)
  })

  it('a clamped set persists and broadcasts the clamped value, not the input', () => {
    resetStorageDouble()
    const main = fakeContents(0)
    const harness = wireBridge([main])

    const applied = setZoomLevel(999)

    expect(applied).toBeLessThanOrEqual(ZOOM_LEVEL_MAX)
    expect(main.applied).toEqual([applied])
    expect(persistedWrites).toEqual([applied])
    expect(harness.broadcast.levels).toEqual([applied])
    setUiZoomBridge(null)
  })

  it('stepZoom walks ±0.5 zoom level from the window state and persists each step', () => {
    resetStorageDouble()
    const main = fakeContents(0)
    wireBridge([main])

    expect(stepZoom('in')).toBe(ZOOM_LEVEL_STEP)
    expect(main.level).toBe(ZOOM_LEVEL_STEP)
    expect(stepZoom('out')).toBe(0)
    expect(persistedWrites).toEqual([ZOOM_LEVEL_STEP, 0])
    setUiZoomBridge(null)
  })

  it('resetZoom returns to zoom level 0 (标准) and persists it', () => {
    resetStorageDouble()
    const main = fakeContents(2.224)
    const harness = wireBridge([main])

    expect(resetZoom()).toBe(0)
    expect(main.applied).toEqual([0])
    expect(persistedWrites).toEqual([0])
    expect(harness.broadcast.levels).toEqual([0])
    setUiZoomBridge(null)
  })

  it('works without a wired bridge (persists, no broadcast, no throw)', () => {
    resetStorageDouble()
    setUiZoomBridge(null)

    expect(setZoomLevel(1.224)).toBe(1.224)
    expect(persistedWrites).toEqual([1.224])
  })

  it('skips destroyed windows', () => {
    resetStorageDouble()
    const dead = fakeContents(0)
    dead.destroyed = true
    wireBridge([dead])

    expect(setZoomLevel(1.224)).toBe(1.224)
    expect(dead.applied).toEqual([])
    setUiZoomBridge(null)
  })
})

describe('POO-391 U4: first-load application / adoption', () => {
  it('applies the persisted level to the loading window', () => {
    resetStorageDouble()
    persistedLevel = 1.224
    const contents = fakeContents(0)

    applyPersistedZoomOnLoad(contents.webContents)

    expect(contents.applied).toEqual([1.224])
    expect(persistedWrites).toEqual([]) // applying is not a new write
    resetStorageDouble()
  })

  it('clamps a corrupt persisted value instead of throwing', () => {
    resetStorageDouble()
    persistedLevel = 12345
    const contents = fakeContents(0)

    expect(() => applyPersistedZoomOnLoad(contents.webContents)).not.toThrow()
    expect(contents.applied).toEqual([ZOOM_LEVEL_MAX])
    resetStorageDouble()
  })

  it('never-written config adopts the window\'s CURRENT zoom (upgrader keeps their size)', () => {
    resetStorageDouble()
    persistedLevel = null
    const contents = fakeContents(1.7)
    const harness = wireBridge([contents])

    applyPersistedZoomOnLoad(contents.webContents)

    expect(persistedWrites).toEqual([1.7])
    expect(persistedLevel as number | null).toBe(1.7)
    expect(harness.broadcast.levels).toEqual([1.7])
    setUiZoomBridge(null)
    resetStorageDouble()
  })

  it('adoption clamps an out-of-range current level to 3 decimals within the bound', () => {
    resetStorageDouble()
    persistedLevel = null
    const contents = fakeContents(Number.POSITIVE_INFINITY)
    wireBridge([contents])

    applyPersistedZoomOnLoad(contents.webContents)

    expect(persistedWrites).toEqual([])
    setUiZoomBridge(null)

    const huge = fakeContents(99)
    persistedLevel = null
    wireBridge([huge])
    applyPersistedZoomOnLoad(huge.webContents)
    expect(persistedWrites).toEqual([ZOOM_LEVEL_MAX])
    setUiZoomBridge(null)
    resetStorageDouble()
  })
})
