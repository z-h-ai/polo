import { PANEL_GAP } from './panel-constants'

export const MIN_CHAT_WIDTH = 360

/** POO-398 规则 04 (Q4-A): conversation floor while the right pane is OPEN — only the yield-chain TRIGGER (复查 P2-3), never the pane cap's global reservation. */
export const SMALL_DESKTOP_MIN_CHAT_WIDTH = 560

/** POO-398 规则 06 (Q6-A): the right pane never stays narrower than this while visible — it is the pane's yield floor in the space-pressure chain. */
export const RIGHT_PANE_MIN_WIDTH = 240

/** POO-398 规则 10 (Q10-CUR): the compact band floor — this derivation never acts below it (compact owns the layout upstream via isAutoCompact). */
export const COMPACT_SHELL_WIDTH = 768

/** POO-398 复查 P1-1: a fold episode clears only after the window widens this much past the fold-time width — boundary jitter must not re-arm the fold. */
export const RIGHT_PANE_YIELD_EXIT_HYSTERESIS_PX = 24

export type SessionListSpaceForm = 'column' | 'overlay'

export interface SessionListSpaceDecision {
  /** Session list placement (rule 04): permanent column vs floating overlay. */
  form: SessionListSpaceForm
  /**
   * Rule 06 yield chain: whether the classification sidebar column keeps its
   * place. When space runs out this flips to false (分类导航收起) BEFORE the
   * list demotes to an overlay — purely derived, so widening the window
   * brings the column back without writing any preference.
   */
  sidebarColumnVisible: boolean
  /**
   * Rule 06: even the right pane narrowed to its 240px floor cannot keep the
   * conversation floor — the pane must fold to its header entry. The caller
   * collapses it (and toasts); the derivation already measures the form
   * against the folded pane so the left columns never flash away.
   */
  rightPaneMustCollapse: boolean
}

export interface SessionListSpaceInput {
  /** Measured shell width; ≤0 (unmeasured) always keeps the columns. */
  shellWidth: number
  /** Whether the right pane is open (browser area or file preview). */
  rightPaneOpen: boolean
  /**
   * Width the classification sidebar column occupies INCLUDING its trailing
   * gap, 0 when the sidebar is hidden (user preference / focused mode).
   */
  sidebarColumnPx: number
  /** Session-list column width INCLUDING its trailing gap (its desired column width). */
  sessionListColumnPx: number
  /** Horizontal chrome consumed left of the conversation column (edge insets + gaps). */
  chromePx: number
  /**
   * POO-398 复查 P1-3: whether the open right pane can actually fold to its
   * header entry. Only a browser AREA can (the fold IS the area's collapsed
   * flag); a pure file-preview slot cannot — it must never arm the fold+toast
   * step, the chain continues with the left columns instead. Defaults to
   * true (the pane is foldable) so callers that cannot tell keep the rule-06
   * fold behavior.
   */
  rightPaneFoldable?: boolean
}

/**
 * POO-398 规则 04/06 (Q4-A/Q6-A): derive the left region's form from
 * available space. Replaces the SMALL_DESKTOP_THRESHOLD one-size-fits-all:
 * a permanent column needs room for the conversation floor after the LEFT
 * columns, with the right pane narrowed to its floor when open.
 *
 * Yield chain (most recent intent wins, rule 06): the right pane narrows to
 * RIGHT_PANE_MIN_WIDTH first (caller wires that through minChatWidth); if
 * even the yielded pane cannot keep the floor the pane folds entirely
 * (rightPaneMustCollapse — caller collapses it and toasts, the left columns
 * stay), then the classification sidebar column yields
 * (sidebarColumnVisible false), then the list demotes to an overlay:
 * 右栏收窄→右栏折叠→分类导航收起→列表转浮层.
 *
 * Compact (<768) and the unmeasured first paint never demote (rule 10 —
 * compact stays as-is; the columns render until the width is known).
 */
export function resolveSessionListSpace(input: SessionListSpaceInput): SessionListSpaceDecision {
  const bothColumns = input.sidebarColumnPx + input.sessionListColumnPx + input.chromePx
  const listOnly = input.sessionListColumnPx + input.chromePx
  const unmeasured = !(input.shellWidth > 0)
  // Compact is decided upstream (isAutoCompact) — this derivation never acts
  // inside the compact band (rule 10).
  const compact = input.shellWidth > 0 && input.shellWidth < COMPACT_SHELL_WIDTH
  const paneYields = input.rightPaneOpen && !compact && !unmeasured
  // Rule 06 step 1→2: the pane narrows to RIGHT_PANE_MIN_WIDTH; if the
  // conversation still cannot keep its floor beside the two columns the pane
  // folds to its header entry and the derivation measures against the folded
  // pane (the caller acts on the flag in the same commit). 复查 P1-3: only a
  // foldable pane (a browser AREA) arms the fold — a pure file-preview slot
  // cannot fold, so the chain keeps measuring against the narrowed pane and
  // yields the left columns instead.
  const rightPaneMustCollapse = paneYields
    && input.rightPaneFoldable !== false
    && input.shellWidth - RIGHT_PANE_MIN_WIDTH - bothColumns < SMALL_DESKTOP_MIN_CHAT_WIDTH
  const paneFloor = paneYields && !rightPaneMustCollapse ? RIGHT_PANE_MIN_WIDTH : 0
  const chatFloor = paneYields && !rightPaneMustCollapse ? SMALL_DESKTOP_MIN_CHAT_WIDTH : MIN_CHAT_WIDTH
  const budget = input.shellWidth - paneFloor

  if (unmeasured || compact) {
    return { form: 'column', sidebarColumnVisible: true, rightPaneMustCollapse: false }
  }

  // Step 3: both columns keep the floor → column with the sidebar.
  if (budget - bothColumns >= chatFloor) {
    return { form: 'column', sidebarColumnVisible: true, rightPaneMustCollapse }
  }
  // Step 4: the sidebar column yields; the list alone keeps the floor.
  if (budget - listOnly >= chatFloor) {
    return { form: 'column', sidebarColumnVisible: false, rightPaneMustCollapse }
  }
  // Step 5: the list demotes to a floating overlay (列表转浮层 — the chain's
  // last demotion before the focused-mode total hide, which stays manual).
  return { form: 'overlay', sidebarColumnVisible: false, rightPaneMustCollapse }
}

/**
 * POO-398 复查 P1-1: the fold-INDEPENDENT width pressure predicate — would a
 * pane OPEN at its RIGHT_PANE_MIN_WIDTH floor fail the conversation's yield
 * floor beside these columns? Unlike `rightPaneMustCollapse` it does not read
 * the pane's current (possibly already folded) state, so the yield episode in
 * AppShell can hold its flag while the width sits inside the band and clear
 * it only when the window widens back out (+ the hysteresis constant above).
 * `preferredLeftColumnsPx` is measured with the user's PREFERENCE columns
 * (the same inputs the fold decision saw) — not with the post-yield layout.
 */
export function isRightPanePressureBand(params: {
  shellWidth: number
  preferredLeftColumnsPx: number
}): boolean {
  return params.shellWidth > 0
    && params.shellWidth - RIGHT_PANE_MIN_WIDTH - params.preferredLeftColumnsPx < SMALL_DESKTOP_MIN_CHAT_WIDTH
}

/**
 * POO-398 复查 P2-3 (Q4-A 口径拆分): the conversation floor the OPEN pane must
 * leave room for via its max-width clamp. Roomy widths (the space can hold
 * chat 560 + pane 240 beside the left columns) reserve only the GLOBAL
 * MIN_CHAT_WIDTH — the pane may grow until the conversation keeps 360 (the
 * wide-screen behavior). Under pressure the reservation widens to
 * leftColumns + 560, which pins the pane against its 240 floor (「收窄」);
 * the derivation's fold step handles the still-insufficient band. Closed
 * pane: the global floor (the clamp is inert at width 0 anyway).
 */
export function resolveRightPaneMinChatWidth(params: {
  shellWidth: number
  leftColumnsPx: number
  rightPaneOpen: boolean
}): number {
  if (!params.rightPaneOpen) return MIN_CHAT_WIDTH
  const roomy = params.shellWidth - params.leftColumnsPx - SMALL_DESKTOP_MIN_CHAT_WIDTH >= RIGHT_PANE_MIN_WIDTH
  return params.leftColumnsPx + (roomy ? MIN_CHAT_WIDTH : SMALL_DESKTOP_MIN_CHAT_WIDTH)
}

/**
 * POO-398 复查 P2-1: the widest session-list column width (its own width,
 * EXCLUDING the trailing gap) that still leaves the conversation its global
 * MIN_CHAT_WIDTH floor beside the sidebar column and the pane's yield floor.
 * Restore clamps the remembered width to this before landing the column so
 * an oversized stored width cannot squeeze the chat below the floor.
 */
export function resolveSessionListRestoreMaxWidth(params: {
  shellWidth: number
  rightPaneOpen: boolean
  /** Sidebar column INCLUDING its trailing gap (0 when hidden). */
  sidebarColumnPx: number
  /** Horizontal chrome left of the conversation column (edge insets + gaps). */
  chromePx: number
}): number {
  const paneFloorPx = params.rightPaneOpen ? RIGHT_PANE_MIN_WIDTH : 0
  // The result is the raw list width (excluding its trailing gap — the list
  // column is width + PANEL_GAP), hence the extra PANEL_GAP.
  const fitWidth = params.shellWidth - paneFloorPx - params.sidebarColumnPx - params.chromePx - MIN_CHAT_WIDTH - PANEL_GAP
  return Math.max(fitWidth, RIGHT_PANE_MIN_WIDTH)
}

/**
 * POO-398 复查 P2-2: the widest the S1 (classification sidebar) live drag may
 * set WITHOUT demoting the space form — dragging past it would push the
 * session-list column or the chat floor out and make a column vanish
 * mid-drag. `designMaxWidth` is AppShell's fixed design cap; unmeasured
 * widths keep it unchanged (compact never shows the drag handle's column
 * form, and the derivation is inert there).
 */
export function resolveSidebarDragMaxWidth(params: {
  shellWidth: number
  /** Session-list column INCLUDING its trailing gap. */
  sessionListColumnPx: number
  /** Horizontal chrome left of the conversation column (edge insets + gaps). */
  chromePx: number
  rightPaneOpen: boolean
  designMaxWidth: number
}): number {
  if (!(params.shellWidth > 0)) return params.designMaxWidth
  const paneFloorPx = params.rightPaneOpen ? RIGHT_PANE_MIN_WIDTH : 0
  const chatFloor = params.rightPaneOpen ? SMALL_DESKTOP_MIN_CHAT_WIDTH : MIN_CHAT_WIDTH
  // The result is the raw sidebar WIDTH (excluding its trailing gap — the
  // sidebar column is width + PANEL_GAP), hence the extra PANEL_GAP.
  return Math.min(
    params.designMaxWidth,
    params.shellWidth - paneFloorPx - params.sessionListColumnPx - params.chromePx - chatFloor - PANEL_GAP,
  )
}
