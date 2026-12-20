/**
 * POO-391 U4 — the single UI-zoom executor for the main process.
 *
 * Everything that changes the interface size goes through this module:
 * the renderer's 「界面大小」 four presets (`uiZoom:set`), the ⌘ + / ⌘ − /
 * ⌘0 paths (menu.ZOOM_* RPC handlers on Windows/Linux, explicit macOS menu
 * items) and the first-load application of the persisted level. One exit
 * point means validate → apply to every MAIN window → persist → broadcast
 * `uiZoom:changed` always happen together, so all windows stay in sync and
 * the level survives a restart.
 *
 * Why the presets are fractional zoom levels: the four scales are
 * 90% / 100% / 125% / 150% (派发方裁决 2), and `zoomLevel = log(scale)/log(1.2)`
 * is the exact Chromium level for a scale factor — kept at 3 decimals so it
 * round-trips through config.json cleanly. Display percent goes back through
 * `1.2^level`, rounded, so ⌘+-stepped custom levels read as 「当前 110%」.
 *
 * The step size and clamp range stay with `window-zoom.ts` (POO-326): ±0.5
 * zoom level, factor 0.5–3.0.
 */

import { getUiZoomLevel, setUiZoomLevel } from '@polo-ai/shared/config/storage'
import { ZOOM_LEVEL_MAX, ZOOM_LEVEL_MIN, ZOOM_LEVEL_RESET, ZOOM_LEVEL_STEP } from './window-zoom'

/** The 「界面大小」 presets, as scale factors (小/标准/大/特大). */
export const UI_ZOOM_SCALES = [0.9, 1, 1.25, 1.5] as const

/** Chromium zoom level for a scale factor, rounded to 3 decimals. */
export function zoomLevelForScale(scale: number): number {
  return roundTo3Decimals(Math.log(scale) / Math.log(1.2))
}

/** Display percentage for a zoom level: `round(1.2^level × 100)`. */
export function scalePercentForLevel(level: number): number {
  return Math.round(Math.pow(1.2, level) * 100)
}

function roundTo3Decimals(value: number): number {
  return Math.round(value * 1000) / 1000
}

interface ZoomableContents {
  getZoomLevel(): number
  setZoomLevel(level: number): void
  /** Real WebContents carries it; test doubles may omit it. */
  isDestroyed?(): boolean
}

interface ZoomableWindow {
  isDestroyed(): boolean
  webContents: ZoomableContents
}

/**
 * The seams ui-zoom needs from its host. Wired once by the RPC handler
 * registration (handlers/system.ts) — the same wiring order as the menu and
 * notification sinks. Tests inject doubles instead.
 */
interface UiZoomBridge {
  /** Broadcast the new level to all renderer windows (`uiZoom:changed`). */
  broadcast: (level: number) => void
  /** Every live managed MAIN window (aux windows excluded — they never zoom). */
  getMainWindows: () => ZoomableWindow[]
}

let bridge: UiZoomBridge | null = null

export function setUiZoomBridge(wiring: UiZoomBridge | null): void {
  bridge = wiring
}

/**
 * Validate a zoom level coming from outside: it must be a finite number and
 * is clamped into the same factor 0.5–3.0 range every other zoom path
 * already promises. Non-finite input is REJECTED (the caller surfaces the
 * error); out-of-range input is clamped. In-range results keep 3 decimals;
 * the exact (irrational) bounds stay unrounded so a clamp can never land
 * outside the range it promises.
 */
export function normalizeZoomLevel(level: number): number {
  if (typeof level !== 'number' || !Number.isFinite(level)) {
    throw new Error(`uiZoom: invalid zoom level ${String(level)}`)
  }
  const rounded = roundTo3Decimals(level)
  if (rounded > ZOOM_LEVEL_MAX) return ZOOM_LEVEL_MAX
  if (rounded < ZOOM_LEVEL_MIN) return ZOOM_LEVEL_MIN
  return rounded
}

function applyToMainWindows(level: number): void {
  for (const win of bridge?.getMainWindows() ?? []) {
    if (win.isDestroyed() || win.webContents.isDestroyed?.()) continue
    win.webContents.setZoomLevel(level)
  }
}

function persistAndBroadcast(level: number): void {
  setUiZoomLevel(level)
  bridge?.broadcast(level)
}

/**
 * Apply a validated level to every main window, persist it and broadcast.
 * Returns the applied level (equal to the input for finite in-range values).
 */
export function setZoomLevel(level: number): number {
  const normalized = normalizeZoomLevel(level)
  applyToMainWindows(normalized)
  persistAndBroadcast(normalized)
  return normalized
}

/** One ±0.5 zoom-level step (the shared POO-326 step), then persist. */
export function stepZoom(direction: 'in' | 'out'): number {
  const current = readCurrentLevel()
  const stepped = direction === 'in' ? current + ZOOM_LEVEL_STEP : current - ZOOM_LEVEL_STEP
  return setZoomLevel(stepped)
}

/** Back to 标准 (100%, zoom level 0). */
export function resetZoom(): number {
  return setZoomLevel(ZOOM_LEVEL_RESET)
}

function readCurrentLevel(): number {
  const windows = bridge?.getMainWindows() ?? []
  const live = windows.find(win => !win.isDestroyed() && !win.webContents.isDestroyed?.())
  const level = live?.webContents.getZoomLevel()
  // A main window always exists by the time a zoom command can arrive; if it
  // somehow doesn't, level 0 (100%) is the same default the renderers use.
  return typeof level === 'number' && Number.isFinite(level) ? level : 0
}

/**
 * First-load hook, called from WindowManager.createWindow on
 * `did-finish-load` of every MAIN window's webContents.
 *
 * - Config has a value → apply it (restores the user's size on every launch
 *   and every new window; Chromium's per-origin zoom for `file://` is not
 *   relied on).
 * - Config was NEVER written (`null`) → adopt the window's CURRENT zoom
 *   level as the initial value: a pre-POO-391 user who already lives at a
 *   different size keeps it instead of being reset to 100% by the upgrade.
 */
export function applyPersistedZoomOnLoad(contents: ZoomableContents): void {
  const persisted = getUiZoomLevel()
  if (persisted !== null) {
    // Read path: clamp garbage instead of throwing — a broken config value
    // must never block window load.
    if (Number.isFinite(persisted)) {
      contents.setZoomLevel(normalizeZoomLevel(persisted))
    }
    return
  }
  // First-run adoption. persistAndBroadcast (not just setUiZoomLevel) so the
  // level also reaches any renderer already mounted.
  const actual = contents.getZoomLevel()
  if (!Number.isFinite(actual)) return
  const normalized = normalizeZoomLevel(actual)
  setUiZoomLevel(normalized)
  bridge?.broadcast(normalized)
}

/** The four preset levels, for callers that need the wire values. */
export const UI_ZOOM_PRESET_LEVELS = UI_ZOOM_SCALES.map(scale => zoomLevelForScale(scale))
