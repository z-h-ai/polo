/**
 * POO-249 PROJ-UI-09/10 — unified desktop session list layout & drag rules.
 * POO-398 规则 04/05 (Q4-A/Q5-A): the column/overlay form is derived from
 * available space (`resolveSessionListSpace`); the 「固定为列」 concept is
 * retired — a stored 'pinned' normalizes to 'auto' on read and no write
 * path produces it anymore.
 *
 * Persisted layout modes:
 * - `'auto'`      : form follows space (permanent column when it fits, floating overlay otherwise)
 * - `'collapsed'` : floating overlay on ANY desktop width
 * - `'pinned'`    : retired — read-normalized to 'auto' (legacy storage only)
 */

export type SessionListLayoutMode = 'auto' | 'collapsed' | 'pinned'

export const SESSION_LIST_COLLAPSE_THRESHOLD = 140
export const SESSION_LIST_MIN_WIDTH = 240
export const SESSION_LIST_MAX_WIDTH = 480
/** POO-398 规则 03 (Q3-B): left-edge hover opens after 300ms (was 80ms); close stays 200ms. */
export const SESSION_LIST_HOVER_OPEN_DELAY_MS = 300
export const SESSION_LIST_HOVER_CLOSE_DELAY_MS = 200
export const SESSION_LIST_OVERLAY_LAYER_ID = 'session-list-overlay'

export function isSessionListLayoutMode(value: unknown): value is SessionListLayoutMode {
  return value === 'auto' || value === 'collapsed' || value === 'pinned'
}

/**
 * Resolve initial persisted mode. POO-398 规则 05 (Q5-A): the retired 'pinned'
 * (and the legacy POO-221 D7 `sessionListPinned` boolean) normalize to 'auto'
 * — the form is space-derived from now on, nothing stays permanently pinned.
 */
export function readInitialSessionListLayoutMode(
  savedMode: unknown,
): SessionListLayoutMode {
  if (savedMode === 'collapsed') return 'collapsed'
  return 'auto'
}

/**
 * Whether the desktop session list should behave as a collapsible floating
 * overlay (hidden by default, summonable by left-edge hover or header button).
 * POO-398 规则 04: the overlay no longer keys on a width band — it follows
 * the space-derived form; 'collapsed' still overlays at any width and the
 * retired 'pinned' (read-normalized away) keeps behaving as a column.
 */
export function isSessionListOverlayActive(params: {
  isAutoCompact: boolean
  isSidebarAndNavigatorHidden: boolean
  layoutMode: SessionListLayoutMode
  /** Space-derived form from `resolveSessionListSpace` (consulted for 'auto'). */
  spaceForm: 'column' | 'overlay'
}): boolean {
  return (
    !params.isAutoCompact &&
    !params.isSidebarAndNavigatorHidden &&
    (params.layoutMode === 'collapsed' ||
      (params.layoutMode !== 'pinned' && params.spaceForm === 'overlay'))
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
  /** POO-398 规则 01/08: state-paired copy — 打开左侧栏 / 收起·打开分类导航. */
  labelKey: 'navigator.leftbar.open' | 'navigator.s1.hide' | 'navigator.s1.open'
  pressed: boolean
}

/**
 * POO-398 规则 01 (Q1-CUR) + 08 (Q8-A): single PanelLeft button in the
 * navigator header — the main switch (主开关).
 * - In overlay mode: clicking opens the left sidebar as a column
 *   (「打开左侧栏」 — no more 固定为列 copy).
 * - In column mode: clicking toggles the classification sidebar with
 *   state-paired copy (「收起/打开分类导航」).
 */
export function resolveNavigatorToggleAction(params: {
  navigatorAsOverlay: boolean
  effectiveSidebarVisible: boolean
}): NavigatorToggleActionConfig {
  if (params.navigatorAsOverlay) {
    return {
      mode: 'restore',
      labelKey: 'navigator.leftbar.open',
      pressed: false,
    }
  }
  return {
    mode: 'sidebar',
    labelKey: params.effectiveSidebarVisible ? 'navigator.s1.hide' : 'navigator.s1.open',
    pressed: params.effectiveSidebarVisible,
  }
}
