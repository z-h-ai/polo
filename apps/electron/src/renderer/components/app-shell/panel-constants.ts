import { isMac } from '@/lib/platform'

/** Gap between any adjacent panels (sidebar ↔ navigator ↔ content ↔ right sidebar) */
export const PANEL_GAP = 6

/** Padding from window edges to outermost panels (right, bottom, left when sidebar hidden) */
export const PANEL_EDGE_INSET = 6

/** Corner radius for panel edges touching the window boundary (macOS native corners → larger)
 *  POO-452 B2 (D3): 12/16 为 15px 根字号刻度的取整（2xl=15 取整到 16、xl=11.25
 *  取整到 12）；非 mac 平台改后为 8 与 12 的反差——贴窗边角仍压窗原生 8px 角，
 *  mac 要保住「边角大于内角」的层次。isMac 分支与内联数字写法保留（7 处调用点不改）。 */
export const RADIUS_EDGE = isMac ? 16 : 8

/** Corner radius for interior corners between panels */
export const RADIUS_INNER = 12

/** Minimum width for any content panel */
export const PANEL_MIN_WIDTH = 440

/** Extra vertical space reserved in panel stack for box-shadows. */
export const PANEL_STACK_VERTICAL_OVERFLOW = 8

/**
 * Floor gap between the panel band and the container's padding-box edge
 * (root: marginBottom -N / paddingBottom N; floating session-list overlay:
 * bottom N — FX4 N7 keeps the overlay's floor ON the band's, not 6px lower).
 */
export const PANEL_STACK_BOTTOM_GAP = 6

/**
 * Shared resize sash geometry.
 *
 * Keep all seams (sidebar, navigator/content, panel/panel) aligned by deriving
 * offsets from these constants instead of hardcoded pixel literals.
 */
export const PANEL_SASH_HIT_WIDTH = 8
export const PANEL_SASH_LINE_WIDTH = 2

/**
 * When the sash is inserted between two flex items, flex gap would apply twice
 * (item↔sash and sash↔item). Pull it back by half the gap on both sides so
 * the visible distance remains exactly PANEL_GAP.
 */
export const PANEL_SASH_FLEX_MARGIN = -(PANEL_GAP / 2)

/** Half-width helper for centering sash containers on seam coordinates. */
export const PANEL_SASH_HALF_HIT_WIDTH = PANEL_SASH_HIT_WIDTH / 2
