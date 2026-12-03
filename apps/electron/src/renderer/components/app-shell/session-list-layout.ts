/**
 * POO-249 PROJ-UI-09/10 — unified desktop session list layout & drag rules.
 *
 * Replaces the small-desktop-only `sessionListPinned` boolean with a 3-state
 * layout mode that works across all desktop widths:
 * - `'auto'`      : permanent column on large desktop (≥1280px), floating overlay on small desktop (768–1279px)
 * - `'collapsed'` : floating overlay on ANY desktop width
 * - `'pinned'`    : permanent column on ANY desktop width
 */

export type SessionListLayoutMode = 'auto' | 'collapsed' | 'pinned'

export const SESSION_LIST_COLLAPSE_THRESHOLD = 140
export const SESSION_LIST_MIN_WIDTH = 240
export const SESSION_LIST_MAX_WIDTH = 480
export const SESSION_LIST_OVERLAY_DRAG_RESTORE_DELTA = 40
export const SESSION_LIST_HOVER_OPEN_DELAY_MS = 80
export const SESSION_LIST_HOVER_CLOSE_DELAY_MS = 200
export const SESSION_LIST_OVERLAY_LAYER_ID = 'session-list-overlay'

export function isSessionListLayoutMode(value: unknown): value is SessionListLayoutMode {
  return value === 'auto' || value === 'collapsed' || value === 'pinned'
}

/**
 * Resolve initial persisted mode with one-way fallback from the legacy
 * POO-221 D7 `sessionListPinned` boolean.
 */
export function readInitialSessionListLayoutMode(
  savedMode: unknown,
  legacyPinned: unknown,
): SessionListLayoutMode {
  if (isSessionListLayoutMode(savedMode)) return savedMode
  if (legacyPinned === true) return 'pinned'
  return 'auto'
}

/**
 * Whether the desktop session list should behave as a collapsible floating
 * overlay (hidden by default, summonable by left-edge hover or header button).
 */
export function isSessionListOverlayActive(params: {
  isAutoCompact: boolean
  isSidebarAndNavigatorHidden: boolean
  layoutMode: SessionListLayoutMode
  isSmallDesktop: boolean
}): boolean {
  return (
    !params.isAutoCompact &&
    !params.isSidebarAndNavigatorHidden &&
    (params.layoutMode === 'collapsed' || (params.layoutMode === 'auto' && params.isSmallDesktop))
  )
}

export function clampSessionListWidth(width: number): number {
  return Math.min(Math.max(width, SESSION_LIST_MIN_WIDTH), SESSION_LIST_MAX_WIDTH)
}

export type SessionListDragStep =
  | { collapsePreview: true }
  | { collapsePreview: false; width: number }

/**
 * Evaluate a single `mousemove` step while dragging the session list sash.
 * Crossing below `SESSION_LIST_COLLAPSE_THRESHOLD` enters collapse preview
 * without overwriting the stored column width below `SESSION_LIST_MIN_WIDTH`.
 */
export function resolveSessionListDrag(rawWidth: number): SessionListDragStep {
  if (rawWidth < SESSION_LIST_COLLAPSE_THRESHOLD) {
    return { collapsePreview: true }
  }
  return {
    collapsePreview: false,
    width: clampSessionListWidth(rawWidth),
  }
}

export type SessionListDragEndOutcome =
  | { action: 'collapse'; restoredWidth: number }
  | { action: 'persist'; width: number }

/**
 * Resolve `mouseup` at the end of a session list sash drag:
 * - releasing in collapse preview restores the pre-drag width (so future
 *   restore opens at the user's prior normal width) and collapses the column;
 * - releasing normally persists the clamped latest width.
 */
export function resolveSessionListDragEnd(params: {
  collapsePreview: boolean
  startWidth: number
  latestWidth: number
}): SessionListDragEndOutcome {
  if (params.collapsePreview) {
    return {
      action: 'collapse',
      restoredWidth: clampSessionListWidth(params.startWidth),
    }
  }
  return {
    action: 'persist',
    width: clampSessionListWidth(params.latestWidth),
  }
}

export interface NavigatorToggleActionConfig {
  mode: 'restore' | 'sidebar'
  labelKey: 'navigator.pinColumn' | 'menu.toggleSidebar'
  pressed: boolean
}

/**
 * M1-A: single PanelLeft button in the navigator header.
 * - In overlay mode: clicking restores (pins) the permanent session list column.
 * - In pinned mode: clicking toggles the left classification sidebar column.
 */
export function resolveNavigatorToggleAction(params: {
  navigatorAsOverlay: boolean
  effectiveSidebarVisible: boolean
}): NavigatorToggleActionConfig {
  if (params.navigatorAsOverlay) {
    return {
      mode: 'restore',
      labelKey: 'navigator.pinColumn',
      pressed: false,
    }
  }
  return {
    mode: 'sidebar',
    labelKey: 'menu.toggleSidebar',
    pressed: params.effectiveSidebarVisible,
  }
}
