/**
 * POO-391 review-A: the single scale ↔ zoomLevel conversion for the
 * 「界面大小」 presets, shared by the renderer (AppearanceSettingsPage) and
 * the main process (ui-zoom.ts). One copy instead of the two that used to
 * drift apart — the settings page can only highlight the active preset if
 * both sides compare EQUAL (3-decimal) values.
 *
 * Why fractional zoom levels: `zoomLevel = log(scale)/log(1.2)` is the exact
 * Chromium level for a scale factor — kept at 3 decimals so it round-trips
 * through config.json cleanly. Display percent goes back through
 * `1.2^level`, rounded, so ⌘+-stepped custom levels read as 「当前 110%」.
 * (The ± step and clamp range stay with `window-zoom.ts`, POO-326.)
 */

/** The 「界面大小」 presets, as scale factors (小/标准/大/特大). */
export const UI_ZOOM_SCALES = [0.9, 1, 1.25, 1.5] as const

/** Chromium zoom level for a scale factor, rounded to 3 decimals. */
export function zoomLevelForScale(scale: number): number {
  return Math.round((Math.log(scale) / Math.log(1.2)) * 1000) / 1000
}

/** Display percentage for a zoom level: `round(1.2^level × 100)`. */
export function scalePercentForLevel(level: number): number {
  return Math.round(Math.pow(1.2, level) * 100)
}

/** The four preset levels, for callers that need the wire values. */
export const UI_ZOOM_PRESET_LEVELS: readonly number[] = UI_ZOOM_SCALES.map(scale => zoomLevelForScale(scale))
