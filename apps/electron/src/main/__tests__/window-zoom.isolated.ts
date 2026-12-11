/** POO-326 U2: the shared zoom stepping module. The main-process RPC handlers
 * (menu.ZOOM_IN / ZOOM_OUT / ZOOM_RESET in handlers/system.ts) delegate here,
 * so the step size, clamp range and reset level live in exactly one place.
 *
 * Stepping is in ZOOM LEVEL space (±0.5), aligned with Electron's native
 * menu-bar zoom roles (macOS probe: nonNativeMacOSRole executes
 * `webContents.zoomLevel ±= 0.5`; measured factor 1.0 → 1.0954 → 1.2).
 */
import { describe, expect, it } from 'bun:test'
import {
  ZOOM_LEVEL_STEP,
  ZOOM_LEVEL_MIN,
  ZOOM_LEVEL_MAX,
  ZOOM_LEVEL_RESET,
  zoomContentsIn,
  zoomContentsOut,
  resetContentsZoom,
} from '../window-zoom'

function fakeContents(initial: number) {
  const calls: number[] = []
  return {
    calls,
    getZoomLevel: () => calls.length === 0 ? initial : calls[calls.length - 1]!,
    setZoomLevel: (level: number) => { calls.push(level) },
  }
}

describe('window zoom stepping (POO-326 U2, zoom-level aligned)', () => {
  it('zoom in steps +0.5 zoom level (native role parity)', () => {
    const contents = fakeContents(0)
    zoomContentsIn(contents)
    expect(contents.calls).toEqual([ZOOM_LEVEL_STEP])
  })

  it('zoom in twice reproduces the probed native sequence 1.0 → 1.0954 → 1.2', () => {
    const contents = fakeContents(0)
    zoomContentsIn(contents)
    zoomContentsIn(contents)
    expect(contents.calls).toEqual([0.5, 1.0])
    // factor equivalent of the probed native role clicks
    const factorOf = (level: number) => Math.pow(1.2, level)
    expect(factorOf(contents.calls[0]!)).toBeCloseTo(1.0954451150103321, 10)
    expect(factorOf(contents.calls[1]!)).toBeCloseTo(1.2, 10)
  })

  it('zoom in clamps at the 3.0-factor ceiling (zoom level bound)', () => {
    const contents = fakeContents(ZOOM_LEVEL_MAX)
    zoomContentsIn(contents)
    expect(contents.calls).toEqual([ZOOM_LEVEL_MAX])
  })

  it('zoom in near the ceiling clamps to exactly the bound', () => {
    const contents = fakeContents(ZOOM_LEVEL_MAX - ZOOM_LEVEL_STEP / 2)
    zoomContentsIn(contents)
    expect(contents.calls).toEqual([ZOOM_LEVEL_MAX])
  })

  it('zoom out steps -0.5 zoom level (native role parity)', () => {
    const contents = fakeContents(0)
    zoomContentsOut(contents)
    expect(contents.calls).toEqual([-ZOOM_LEVEL_STEP])
  })

  it('zoom out clamps at the 0.5-factor floor (zoom level bound)', () => {
    const contents = fakeContents(ZOOM_LEVEL_MIN)
    zoomContentsOut(contents)
    expect(contents.calls).toEqual([ZOOM_LEVEL_MIN])
  })

  it('reset returns to zoom level 0 (factor 1.0) from any level', () => {
    const contents = fakeContents(2.7)
    resetContentsZoom(contents)
    expect(contents.calls).toEqual([ZOOM_LEVEL_RESET])
  })
})
