import { describe, expect, it } from 'vitest'
import {
  clampScale,
  computeFitScale,
  cursorAnchoredTranslate,
  useRichBlockInteractions,
  zoomStepScale,
} from '../useRichBlockInteractions'

// The keyboardShortcuts probes below render the hook — DOM + testing library
// are registered HERE (top level; the library arms beforeAll at import time,
// so it can never be imported inside a running test).
if (typeof window === 'undefined') {
  const { GlobalRegistrator } = await import('@happy-dom/global-registrator')
  GlobalRegistrator.register()
}
const { render, screen, fireEvent, cleanup } = await import('@testing-library/react')
const { createElement, useRef } = await import('react')

describe('useRichBlockInteractions helpers', () => {
  it('clamps scale within bounds', () => {
    expect(clampScale(0.1, 0.25, 4)).toBe(0.25)
    expect(clampScale(10, 0.25, 4)).toBe(4)
    expect(clampScale(1.5, 0.25, 4)).toBe(1.5)
  })

  it('computes step zoom in and out', () => {
    expect(zoomStepScale(1, 'in', 1.25, 0.25, 4)).toBe(1.25)
    expect(zoomStepScale(1, 'out', 1.25, 0.25, 4)).toBeCloseTo(0.8)
  })

  it('keeps cursor-anchored point stable when zooming', () => {
    const result = cursorAnchoredTranslate({ x: 20, y: -10 }, { x: 100, y: 50 }, 1.5)
    expect(result).toEqual({ x: -20, y: -40 })
  })

  it('computes zoom-to-fit scale with 90% padding', () => {
    const fit = computeFitScale(
      { width: 1000, height: 800 },
      { width: 2000, height: 1000 },
      0.25,
      4,
    )
    // min((1000*0.9)/2000 = 0.45, (800*0.9)/1000 = 0.72) = 0.45
    expect(fit).toBeCloseTo(0.45)
  })
})

// ── POO-585 (U7): the keyboardShortcuts option wiring — inside a tabbed host
// Main owns ⌘+/−/0 (the nudge is the single owner), so the overlay passes
// `keyboardShortcuts: false` and the hook must NOT bind its window keydown;
// outside a host (default true) the overlay's own shortcuts stay on.
describe('useRichBlockInteractions keyboardShortcuts option (POO-585 U7)', () => {
  it('default (true): ⌘+ steps and ⌘0 resets the scale', () => {
    function Probe() {
      const containerRef = useRef<HTMLDivElement | null>(null)
      const { scale } = useRichBlockInteractions({ isOpen: true, containerRef })
      return createElement('div', { 'data-testid': 'probe-scale' }, String(scale))
    }
    render(createElement(Probe))
    expect(screen.getByTestId('probe-scale').textContent).toBe('1')

    fireEvent.keyDown(window, { key: '=', metaKey: true })
    expect(screen.getByTestId('probe-scale').textContent).toBe('1.25')
    fireEvent.keyDown(window, { key: '0', metaKey: true })
    expect(screen.getByTestId('probe-scale').textContent).toBe('1')
    cleanup()
  })

  it('false: the window keydown handlers are not bound — a stroke steps nothing', () => {
    function Probe() {
      const containerRef = useRef<HTMLDivElement | null>(null)
      const { scale } = useRichBlockInteractions({ isOpen: true, containerRef, keyboardShortcuts: false })
      return createElement('div', { 'data-testid': 'probe-scale' }, String(scale))
    }
    render(createElement(Probe))

    fireEvent.keyDown(window, { key: '=', metaKey: true })
    fireEvent.keyDown(window, { key: '-', metaKey: true })
    fireEvent.keyDown(window, { key: '0', metaKey: true })
    expect(screen.getByTestId('probe-scale').textContent).toBe('1')
    cleanup()
  })
})
