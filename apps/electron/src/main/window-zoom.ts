/**
 * Shared zoom stepping for the main window contents.
 *
 * POO-326 U2: zoom moves to global shortcuts (renderer action registry on
 * Windows/Linux; the macOS native menu-bar roles stay the only responder there
 * — probe fallback, see the POO-326 plan unit U2). The main-process RPC
 * handlers `menu.ZOOM_IN` / `menu.ZOOM_OUT` / `menu.ZOOM_RESET` (registered in
 * `handlers/system.ts`) are the single zoom executor for the renderer path and
 * for menu-item clicks that route through IPC, so the step size lives in
 * exactly one module. If the macOS probe shows the native `zoomIn` /
 * `zoomOut` roles step differently, this is the one place to align.
 */

export const ZOOM_FACTOR_STEP = 0.1
export const ZOOM_FACTOR_MIN = 0.5
export const ZOOM_FACTOR_MAX = 3.0
export const ZOOM_FACTOR_RESET = 1.0

interface ZoomableContents {
  getZoomFactor(): number
  setZoomFactor(factor: number): void
}

export function zoomContentsIn(contents: ZoomableContents): void {
  contents.setZoomFactor(Math.min(contents.getZoomFactor() + ZOOM_FACTOR_STEP, ZOOM_FACTOR_MAX))
}

export function zoomContentsOut(contents: ZoomableContents): void {
  contents.setZoomFactor(Math.max(contents.getZoomFactor() - ZOOM_FACTOR_STEP, ZOOM_FACTOR_MIN))
}

export function resetContentsZoom(contents: ZoomableContents): void {
  contents.setZoomFactor(ZOOM_FACTOR_RESET)
}
