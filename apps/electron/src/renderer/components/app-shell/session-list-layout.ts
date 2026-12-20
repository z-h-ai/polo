/**
 * POO-249 PROJ-UI-09/10 — unified desktop session list layout & drag rules.
 * POO-398 规则 04/05 (Q4-A/Q5-A): the column/overlay form is derived from
 * available space (`resolveSessionListSpace`); the 「固定为列」 concept is
 * retired — a stored 'pinned' normalizes to 'auto' on read and no write
 * path produces it anymore. 复查 P3: 'pinned' is out of the type and the
 * runtime branches entirely; only the legacy migration read keeps
 * understanding it.
 *
 * Persisted layout modes:
 * - `'auto'`      : form follows space (permanent column when it fits, floating overlay otherwise)
 * - `'collapsed'` : floating overlay on ANY desktop width
 * (`'pinned'` — retired; legacy storage values migrate to 'auto' on read)
 */

export type SessionListLayoutMode = 'auto' | 'collapsed'

export const SESSION_LIST_COLLAPSE_THRESHOLD = 140
export const SESSION_LIST_MIN_WIDTH = 240
export const SESSION_LIST_MAX_WIDTH = 480
/** POO-398 规则 03 (Q3-B): left-edge hover opens after 300ms (was 80ms); close stays 200ms. */
export const SESSION_LIST_HOVER_OPEN_DELAY_MS = 300
export const SESSION_LIST_HOVER_CLOSE_DELAY_MS = 200
export const SESSION_LIST_OVERLAY_LAYER_ID = 'session-list-overlay'
/** POO-434 U3 (Q16-A): the yield-band category navigation overlay's Esc layer id. */
export const CATEGORY_NAV_OVERLAY_LAYER_ID = 'category-nav-overlay'

/**
 * Resolve initial persisted mode. POO-398 规则 05 (Q5-A): the retired 'pinned'
 * (and the legacy POO-221 D7 `sessionListPinned` boolean) normalize to 'auto'
 * — the form is space-derived from now on, nothing stays permanently pinned.
 * This legacy migration read is the ONLY place that still understands the
 * retired value (复查 P3: no runtime branch on 'pinned' remains).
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
 * the space-derived form; 'collapsed' still overlays at any width.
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
    (params.layoutMode === 'collapsed' || params.spaceForm === 'overlay')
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
 * 复审 P3: `maxWidth` (AppShell's space-derived cap, resolveLeftColumnDragMaxWidth
 * with the sidebar column as the other column) narrows the design 480 cap so
 * dragging the list wider cannot demote the S1 column mid-drag — the mirror
 * of the S1 drag's own space cap.
 */
export function resolveSessionListDrag(rawWidth: number, maxWidth: number = SESSION_LIST_MAX_WIDTH): SessionListDragStep {
  if (rawWidth < SESSION_LIST_COLLAPSE_THRESHOLD) {
    return { collapsePreview: true }
  }
  return {
    collapsePreview: false,
    width: clampSessionListWidth(Math.min(rawWidth, maxWidth)),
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
  mode: 'restore' | 'sidebar' | 'category-overlay'
  /** POO-398 规则 01/08: state-paired copy — 打开左侧栏 / 收起·打开分类导航. */
  labelKey: 'navigator.leftbar.open' | 'navigator.s1.hide' | 'navigator.s1.open'
  pressed: boolean
}

/**
 * POO-398 规则 01 (Q1-CUR) + 08 (Q8-A), POO-434 U3 (Q16-A): single PanelLeft
 * button in the navigator header — the main switch (主开关). The action is a
 * PURE matrix over the space form and the sidebar's preference × derived
 * visibility:
 * - Session list is the overlay: clicking restores it (「打开左侧栏」) — the
 *   category overlay never competes with it (Q16-A: 导航自身是浮层时开关仍是
 *   restore 模式).
 * - Yield band (navigator is a column but the derivation hosts no sidebar
 *   column): the click opens the classification navigation as a floating
 *   overlay — 「打开左侧栏」, pressed false. It writes NO preference and does
 *   NOT read one: BOTH stored sub-states (preference ON or OFF) open the
 *   overlay, and widening the window brings the column back by itself.
 * - Otherwise: toggles the classification sidebar with state-paired copy
 *   (「收起/打开分类导航」) riding the DERIVED visibility.
 */
export function resolveNavigatorToggleAction(params: {
  navigatorAsOverlay: boolean
  /**
   * Whether the SPACE DERIVATION hosts the sidebar column at all
   * (AppShell's spaceDecision.sidebarColumnVisible — preference-independent).
   * The yield band keys on THIS: the navigator is a column while the
   * derivation hosts none → the only action that can surface the
   * classification content is the transient category overlay, whatever the
   * stored preference says.
   */
  derivationHostsSidebarColumn: boolean
  /**
   * The classification sidebar's DERIVED visibility (AppShell's
   * isAssistantSidebarVisible). Only the sidebar branch reads it, for
   * state-paired label/pressed: the pressed state must not claim a column
   * that is not on screen (复查 P2-2).
   */
  sidebarColumnVisible: boolean
}): NavigatorToggleActionConfig {
  if (params.navigatorAsOverlay) {
    return {
      mode: 'restore',
      labelKey: 'navigator.leftbar.open',
      pressed: false,
    }
  }
  // Q16-A yield band: whenever the derivation cannot host the column, the
  // ask could never land — the click becomes the category navigation overlay
  // (transient — no preference write, no preference read).
  if (!params.derivationHostsSidebarColumn) {
    return {
      mode: 'category-overlay',
      labelKey: 'navigator.leftbar.open',
      pressed: false,
    }
  }
  return {
    mode: 'sidebar',
    labelKey: params.sidebarColumnVisible ? 'navigator.s1.hide' : 'navigator.s1.open',
    pressed: params.sidebarColumnVisible,
  }
}
