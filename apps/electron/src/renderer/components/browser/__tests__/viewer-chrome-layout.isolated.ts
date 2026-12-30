/**
 * POO-585 U2 — the second chrome row's BREAKPOINT LADDER (plan §2.3), pure:
 * the three d8 end states (240/300/400), the default 430 with the assistant
 * marker (§7: the badge+number marker shows there, and the source text
 * yields), the editToggle=false budget case, and the source-label's two
 * conditions (W ≥ 340 AND leftover ≥ 28).
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/browser/__tests__/viewer-chrome-layout.isolated.ts`
 */

import { describe, expect, it } from 'bun:test'
import type { ViewerChromeCapabilities } from '@polo-ai/ui'
import { clusterWidthAtStage, computeViewerChromeLayout, controlsBudgetForWidth, resolveViewerChromeStage } from '../viewer-chrome-layout'

/** PDF-tab-like caps: labeled outline toggle + page nav + zoom, no marker/chips/edit. */
const PDF_TAB_CAPS: ViewerChromeCapabilities = { marker: false, toggleCount: 1, toggleLabeled: true, pageNav: true, zoom: true, editChips: false, editToggle: false }
/** The default 430 figure carries the assistant-changes marker (plan §2.3 终态). */
const MARKER_CAPS: ViewerChromeCapabilities = { ...PDF_TAB_CAPS, marker: true }
const MARKDOWN_CAPS: ViewerChromeCapabilities = { ...PDF_TAB_CAPS, editToggle: true }

describe('controlsBudgetForWidth / clusterWidthAtStage (§2.3 nominal widths)', () => {
  it('the budget subtracts the row inset, the 「⋯」 box and its gap', () => {
    expect(controlsBudgetForWidth(430)).toBeCloseTo(430 - 11.25 - 22.5 - 3.75, 6)
  })

  it('the stage-0 cluster of the 400 end state is toggle + pill + zoom + 2 gaps', () => {
    expect(clusterWidthAtStage(0, PDF_TAB_CAPS)).toBeCloseTo(66.4 + 118 + 138.5 + 2 * 3.75, 6)
  })

  it('stage 4 hides toggles/save, icons the edit toggle; stage 5 minis the zoom', () => {
    expect(clusterWidthAtStage(4, MARKDOWN_CAPS)).toBeCloseTo(50 + 90 + 110.5 + 2 * 3.75, 6)
    expect(clusterWidthAtStage(5, PDF_TAB_CAPS)).toBeCloseTo(90 + 53.5 + 3.75, 6)
  })
})

describe('computeViewerChromeLayout — the three d8 end states (plan §2.3)', () => {
  it('240 → stage 5: [‹1›][−+][⋯] (pill without total, zoom mini, everything else yielded)', () => {
    expect(resolveViewerChromeStage(240, PDF_TAB_CAPS)).toBe(5)
    expect(computeViewerChromeLayout(240, PDF_TAB_CAPS)).toEqual({
      showSource: false,
      showToggles: false,
      showPageTotal: false,
      zoomForm: 'mini',
      markerForm: 'compact',
      editToggleForm: 'icon',
      showSaveStatus: false,
      syncChipCompact: true,
    })
  })

  it('300 → stage 4: [‹1›][− 45%⌄+][⋯] (zoom compact, toggles gone, source off under W<340 even with leftover)', () => {
    expect(resolveViewerChromeStage(300, PDF_TAB_CAPS)).toBe(4)
    expect(computeViewerChromeLayout(300, PDF_TAB_CAPS)).toEqual({
      showSource: false, // W < 340 — the second source condition, despite 58px leftover
      showToggles: false,
      showPageTotal: false,
      zoomForm: 'compact',
      markerForm: 'compact',
      editToggleForm: 'icon',
      showSaveStatus: false,
      syncChipCompact: true,
    })
  })

  it('400 → stage 0: 项目… [目录][‹1/8›][− 适合宽度⌄+][⋯] (everything full, source shown)', () => {
    expect(resolveViewerChromeStage(400, PDF_TAB_CAPS)).toBe(0)
    expect(computeViewerChromeLayout(400, PDF_TAB_CAPS)).toEqual({
      showSource: true, // W ≥ 340 and leftover ≈ 32.1 ≥ 28
      showToggles: true,
      showPageTotal: true,
      zoomForm: 'full',
      markerForm: 'full',
      editToggleForm: 'full',
      showSaveStatus: true,
      syncChipCompact: false,
    })
  })

  it('default 430 + marker → stage 1: [助 3][目录][‹1/8›][− 适合宽度⌄+][⋯] (badge+number, source yields)', () => {
    // Plan §7: the marker's badge+number form already shows at the default
    // 430 width; the source text's leftover (≈20.35px) drops under the 28px
    // floor, so the row reads exactly the signed figure — no clipping.
    expect(resolveViewerChromeStage(430, MARKER_CAPS)).toBe(1)
    expect(computeViewerChromeLayout(430, MARKER_CAPS)).toEqual({
      showSource: false,
      showToggles: true,
      showPageTotal: true,
      zoomForm: 'full',
      markerForm: 'compact',
      editToggleForm: 'full',
      showSaveStatus: true,
      syncChipCompact: false,
    })
    // The marker NEVER disappears at the narrowest tier (裁决 4-A: clickable badge+number).
    expect(computeViewerChromeLayout(240, MARKER_CAPS).markerForm).toBe('compact')
    expect(resolveViewerChromeStage(240, MARKER_CAPS)).toBe(5)
    expect(clusterWidthAtStage(5, MARKER_CAPS)).toBeLessThanOrEqual(controlsBudgetForWidth(240))
  })
})

describe('budget sensitivity', () => {
  it('editToggle=false reserves no toggle width — 430 keeps stage 1; editToggle=true sinks to stage 4 (icon-only)', () => {
    // Same width, the ONLY difference is the edit toggle's 121px budget claim.
    const withoutEdit = computeViewerChromeLayout(430, MARKER_CAPS)
    expect(withoutEdit.showToggles).toBe(true)
    expect(withoutEdit.zoomForm).toBe('full')
    expect(withoutEdit.editToggleForm).toBe('full')

    const withEdit = computeViewerChromeLayout(430, MARKDOWN_CAPS)
    expect(withEdit.editToggleForm).toBe('icon')
    expect(withEdit.showToggles).toBe(false)
    expect(withEdit.zoomForm).toBe('compact')
  })

  it('syncChipCompact flips at stage 3 while the save chip is still visible (§2.3: stage ladder)', () => {
    // editChips-only caps: stage 3 is the first stage where save(40)+sync(70) fits a 170 row.
    const chipsCaps: ViewerChromeCapabilities = { marker: false, toggleCount: 0, toggleLabeled: false, pageNav: false, zoom: false, editChips: true, editToggle: false }
    expect(resolveViewerChromeStage(170, chipsCaps)).toBe(3)
    const layout = computeViewerChromeLayout(170, chipsCaps)
    expect(layout.syncChipCompact).toBe(true)
    expect(layout.showSaveStatus).toBe(true)
    // One more yield (stage 4) hides the save chip entirely.
    expect(computeViewerChromeLayout(150, chipsCaps).showSaveStatus).toBe(false)
  })

  it('a pathologically narrow pane still resolves (stage 5 floor)', () => {
    expect(resolveViewerChromeStage(0, PDF_TAB_CAPS)).toBe(5)
    expect(computeViewerChromeLayout(0, PDF_TAB_CAPS)).toEqual(computeViewerChromeLayout(100, PDF_TAB_CAPS))
  })
})
