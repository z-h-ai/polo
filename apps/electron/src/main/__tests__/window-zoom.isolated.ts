/** POO-326 U2: the shared zoom stepping module. The main-process RPC handlers
 * (menu.ZOOM_IN / ZOOM_OUT / ZOOM_RESET in handlers/system.ts) delegate here,
 * so the step size, clamp range and reset level live in exactly one place.
 */
import { describe, expect, it } from 'bun:test'
import {
  ZOOM_FACTOR_STEP,
  ZOOM_FACTOR_MIN,
  ZOOM_FACTOR_MAX,
  ZOOM_FACTOR_RESET,
  zoomContentsIn,
  zoomContentsOut,
  resetContentsZoom,
} from '../window-zoom'

function fakeContents(initial: number) {
  const calls: number[] = []
  return {
    calls,
    getZoomFactor: () => calls.length === 0 ? initial : calls[calls.length - 1]!,
    setZoomFactor: (factor: number) => { calls.push(factor) },
  }
}

describe('window zoom stepping (POO-326 U2)', () => {
  it('zoom in steps +0.1', () => {
    const contents = fakeContents(1.0)
    zoomContentsIn(contents)
    expect(contents.calls).toEqual([1.0 + ZOOM_FACTOR_STEP])
  })

  it('zoom in clamps at the 3.0 ceiling', () => {
    const contents = fakeContents(ZOOM_FACTOR_MAX)
    zoomContentsIn(contents)
    expect(contents.calls).toEqual([ZOOM_FACTOR_MAX])
  })

  it('zoom in near the ceiling clamps to exactly 3.0', () => {
    const contents = fakeContents(ZOOM_FACTOR_MAX - ZOOM_FACTOR_STEP / 2)
    zoomContentsIn(contents)
    expect(contents.calls).toEqual([ZOOM_FACTOR_MAX])
  })

  it('zoom out steps -0.1', () => {
    const contents = fakeContents(1.0)
    zoomContentsOut(contents)
    expect(contents.calls).toEqual([1.0 - ZOOM_FACTOR_STEP])
  })

  it('zoom out clamps at the 0.5 floor', () => {
    const contents = fakeContents(ZOOM_FACTOR_MIN)
    zoomContentsOut(contents)
    expect(contents.calls).toEqual([ZOOM_FACTOR_MIN])
  })

  it('reset returns to exactly 1.0 from any level', () => {
    const contents = fakeContents(2.7)
    resetContentsZoom(contents)
    expect(contents.calls).toEqual([ZOOM_FACTOR_RESET])
  })
})
