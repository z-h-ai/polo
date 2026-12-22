/**
 * POO-449 U5 — pdf-zoom pure math: the three render modes (fit-width −2×16
 * padding, fit-page min-ratio, manual scale), the −/+ gear table relative to
 * the current EFFECTIVE zoom, and the clamps/fallbacks for unmeasured
 * containers or pages.
 *
 * Run per-file: `bun test ./packages/ui/src/components/pdf/__tests__/pdf-zoom.isolated.ts`
 */

import { describe, expect, it } from 'bun:test'
import {
  PDF_ZOOM_MAX,
  PDF_ZOOM_MIN,
  PDF_ZOOM_STEPS,
  clampPdfScale,
  computePdfRenderWidth,
  effectivePdfZoomScale,
  fitPageScale,
  fitWidthScale,
  nextPdfZoomStep,
} from '../pdf-zoom'

const CONTAINER = { width: 800, height: 600 }
const PAGE = { width: 612, height: 792 } // US Letter portrait

describe('pdf-zoom gears (POO-449 U5)', () => {
  it('the gear table is ascending and bounded', () => {
    expect(PDF_ZOOM_STEPS[0]).toBe(0.25)
    expect(PDF_ZOOM_STEPS[PDF_ZOOM_STEPS.length - 1]).toBe(4)
    expect([...PDF_ZOOM_STEPS]).toEqual(
      [...PDF_ZOOM_STEPS].sort((a, b) => a - b),
    )
    expect(PDF_ZOOM_MIN).toBe(0.25)
    expect(PDF_ZOOM_MAX).toBe(4)
  })

  it('−/+ walk the table relative to the current scale', () => {
    expect(nextPdfZoomStep(1, 1)).toBe(1.1)
    expect(nextPdfZoomStep(1, -1)).toBe(0.9)
    expect(nextPdfZoomStep(0.9, 1)).toBe(1)
    expect(nextPdfZoomStep(2.5, -1)).toBe(2)
  })

  it('steps land on the next gear even from an off-table (fit) scale', () => {
    expect(nextPdfZoomStep(1.04, 1)).toBe(1.1)
    expect(nextPdfZoomStep(0.8, -1)).toBe(0.75)
    expect(nextPdfZoomStep(3.9, 1)).toBe(4)
  })

  it('clamps at the table ends', () => {
    expect(nextPdfZoomStep(4, 1)).toBe(4)
    expect(nextPdfZoomStep(0.25, -1)).toBe(0.25)
  })

  it('clampPdfScale bounds non-finite and out-of-range values', () => {
    expect(clampPdfScale(9)).toBe(4)
    expect(clampPdfScale(0.01)).toBe(0.25)
    expect(clampPdfScale(Number.NaN)).toBe(0.25)
    expect(clampPdfScale(1.3)).toBe(1.3)
  })
})

describe('pdf-zoom render width (POO-449 U5)', () => {
  it('fit-width subtracts 2×16 padding from the container', () => {
    expect(computePdfRenderWidth({ mode: 'fit-width', scale: 1 }, CONTAINER, PAGE)).toBe(768)
    expect(fitWidthScale(800, 612)).toBeCloseTo(768 / 612, 10)
  })

  it('fit-page takes the min of both ratios over the p-4-inset container so the page fully fits (review P2-6)', () => {
    const width = computePdfRenderWidth({ mode: 'fit-page', scale: 1 }, CONTAINER, PAGE)
    expect(width).not.toBeNull()
    const scale = fitPageScale(CONTAINER, PAGE)
    // The p-4 body padding is subtracted from BOTH axes before the ratios.
    expect(scale).toBeCloseTo(Math.min(768 / 612, 568 / 792), 10) // height-bound
    expect(width).toBeCloseTo(612 * scale, 6)
    // The rendered page height fits within the INSET container height — the
    // bottom 16px no longer sits under the fold (review P2-6's defect).
    expect(792 * scale).toBeLessThanOrEqual(568)
    expect(792 * (Math.min(800 / 612, 600 / 792))).toBeGreaterThan(568) // the old math WOULD have overflowed
  })

  it('manual uses the scale directly (clamped)', () => {
    expect(computePdfRenderWidth({ mode: 'manual', scale: 1.5 }, CONTAINER, PAGE)).toBe(918)
    expect(computePdfRenderWidth({ mode: 'manual', scale: 100 }, CONTAINER, PAGE)).toBe(2448) // 4 × 612
  })

  it('returns null until container and page are measurable', () => {
    expect(computePdfRenderWidth({ mode: 'fit-width', scale: 1 }, { width: 0, height: 0 }, PAGE)).toBeNull()
    expect(computePdfRenderWidth({ mode: 'fit-page', scale: 1 }, CONTAINER, null)).toBeNull()
    // Manual still renders from the scale alone… but needs the page size.
    expect(computePdfRenderWidth({ mode: 'manual', scale: 1.5 }, null, PAGE)).toBe(918)
    expect(computePdfRenderWidth({ mode: 'manual', scale: 1.5 }, null, null)).toBeNull()
  })
})

describe('pdf-zoom effective scale (POO-449 U5)', () => {
  it('manual reports its own scale', () => {
    expect(effectivePdfZoomScale({ mode: 'manual', scale: 1.3 }, CONTAINER, PAGE)).toBe(1.3)
  })

  it('fit modes derive the displayed scale from live sizes', () => {
    expect(effectivePdfZoomScale({ mode: 'fit-width', scale: 1 }, CONTAINER, PAGE)).toBeCloseTo(768 / 612, 10)
    expect(effectivePdfZoomScale({ mode: 'fit-page', scale: 1 }, CONTAINER, PAGE)).toBeCloseTo(fitPageScale(CONTAINER, PAGE), 10)
  })

  it('falls back to the manual scale when nothing is measurable yet', () => {
    expect(effectivePdfZoomScale({ mode: 'fit-width', scale: 1.2 }, null, PAGE)).toBe(1.2)
    expect(effectivePdfZoomScale({ mode: 'fit-page', scale: 0.8 }, CONTAINER, null)).toBe(0.8)
  })
})
