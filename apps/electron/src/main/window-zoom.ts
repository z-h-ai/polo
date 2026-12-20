/**
 * Shared zoom stepping for the main window contents.
 *
 * POO-326 U2: zoom moves to global shortcuts (renderer action registry on
 * Windows/Linux; the macOS native menu-bar roles stay the only responder there
 * — probe fallback, see the POO-326 plan unit U2). The main-process RPC
 * handlers `menu.ZOOM_IN` / `menu.ZOOM_OUT` / `menu.ZOOM_RESET` (registered in
 * `handlers/system.ts`) are the single zoom executor for the renderer path and
 * for menu-item clicks that route through IPC, so the step size lives in
 * exactly one module.
 *
 * macOS probe result (2026-12-11, evidence
 * `.task/acceptance/POO-326/acceptance/probe/`): the native menu-bar roles step
 * in ZOOM LEVEL space — Electron's `zoomin` / `zoomout` roles are
 * `nonNativeMacOSRole` and run `webContents.zoomLevel ±= 0.5`
 * (lib/browser/api/menu-item-roles.ts, v39.2.7); measured live as factor
 * 1.0 → 1.0954 → 1.2. The previous ±0.1 factor step diverged from that from
 * the first press (1.1 vs 1.0954), so per the plan's alignment clause ("步长
 * 不一致就把共享步进改成与原生角色一致的缩放级别步进，两条路径共用") both
 * paths now share this zoom-level step.
 *
 * POO-391 review-A: since U4, zooming routes exclusively through ui-zoom.ts
 * (the single executor applies to every main window and persists), so the
 * per-contents helpers below (`zoomContentsIn` / `zoomContentsOut` /
 * `resetContentsZoom`) have NO production callers any more — only
 * `__tests__/window-zoom.isolated.ts` exercises them. The exports stay (the
 * tests import them); do not hand them to new production code.
 */

export const ZOOM_LEVEL_STEP = 0.5
export const ZOOM_LEVEL_RESET = 0

/** Pre-existing clamp range from handlers/system.ts (factor 0.5–3.0), kept as
 * the level-space bound. The native macOS path itself is only clamped by
 * Chromium internally (0.25–5.0 factor) — the step is aligned, the range stays
 * the one this codebase already promised. */
export const ZOOM_FACTOR_MIN = 0.5
export const ZOOM_FACTOR_MAX = 3.0
export const ZOOM_LEVEL_MIN = Math.log(ZOOM_FACTOR_MIN) / Math.log(1.2)
export const ZOOM_LEVEL_MAX = Math.log(ZOOM_FACTOR_MAX) / Math.log(1.2)

interface ZoomableContents {
  getZoomLevel(): number
  setZoomLevel(level: number): void
}

export function zoomContentsIn(contents: ZoomableContents): void {
  contents.setZoomLevel(Math.min(contents.getZoomLevel() + ZOOM_LEVEL_STEP, ZOOM_LEVEL_MAX))
}

export function zoomContentsOut(contents: ZoomableContents): void {
  contents.setZoomLevel(Math.max(contents.getZoomLevel() - ZOOM_LEVEL_STEP, ZOOM_LEVEL_MIN))
}

export function resetContentsZoom(contents: ZoomableContents): void {
  contents.setZoomLevel(ZOOM_LEVEL_RESET)
}
