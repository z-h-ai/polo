export const MIN_CHAT_WIDTH = 360

/** POO-398 规则 04 (Q4-A): conversation floor while the right pane is OPEN. */
export const SMALL_DESKTOP_MIN_CHAT_WIDTH = 560

/** POO-398 规则 06 (Q6-A): the right pane never stays narrower than this while visible — it is the pane's yield floor in the space-pressure chain. */
export const RIGHT_PANE_MIN_WIDTH = 240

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
  const compact = input.shellWidth > 0 && input.shellWidth < 768
  const paneYields = input.rightPaneOpen && !compact && !unmeasured
  // Rule 06 step 1→2: the pane narrows to RIGHT_PANE_MIN_WIDTH; if the
  // conversation still cannot keep its floor beside the two columns the pane
  // folds to its header entry and the derivation measures against the folded
  // pane (the caller acts on the flag in the same commit).
  const rightPaneMustCollapse = paneYields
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
