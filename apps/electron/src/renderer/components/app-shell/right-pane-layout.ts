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
  // conversation still cannot keep its floor beside the left columns the pane
  // folds to its header entry and the derivation measures against the folded
  // pane (the caller acts on the flag in the same commit). 复查 P1-3: only a
  // foldable pane (a browser AREA) arms the fold — a pure file-preview slot
  // cannot fold, so the chain keeps measuring against the narrowed pane and
  // yields the left columns instead.
  // 终审 P1: the fold verdict must measure the pane against the list's REAL
  // occupancy — a stored collapsed preference means the list occupies no
  // column (the caller feeds 0).
  // 终审 P2-B (Q6-A 链序对齐): the chain is 右栏收窄→折叠+toast→S1 收→列表浮层 —
  // the fold comes BEFORE the list floats. So the verdict measures the list at
  // its input occupancy (a real column keeps its column through the fold:
  // 折叠+toast+列表保持, LSB-03 literal), and the list-at-0 measure fires only
  // when the list cannot keep its column even AFTER the fold (折叠后仍不足 →
  // 列表浮层). The output form when the pane folds is the post-fold form (the
  // surviving columns never flash away); when it stays open it is the
  // pane-yielding form (the layout the user sees).
  if (unmeasured || compact) {
    return { form: 'column', sidebarColumnVisible: true, rightPaneMustCollapse: false }
  }

  // Pass F: the post-fold form (pane gone, global 360 floor) — decides
  // whether the list keeps its column through the fold or floats.
  let formFolded: SessionListSpaceForm
  let sidebarFolded: boolean
  if (input.shellWidth - bothColumns >= MIN_CHAT_WIDTH) {
    formFolded = 'column'
    sidebarFolded = true
  } else if (input.shellWidth - listOnly >= MIN_CHAT_WIDTH) {
    formFolded = 'column'
    sidebarFolded = false
  } else {
    formFolded = 'overlay'
    sidebarFolded = false
  }

  // Pass 2: the fold verdict with the list's post-chain occupancy.
  const listPxAfterChain = formFolded === 'overlay' ? 0 : input.sessionListColumnPx
  const rightPaneMustCollapse = paneYields
    && input.rightPaneFoldable !== false
    && input.shellWidth - RIGHT_PANE_MIN_WIDTH
      - (input.sidebarColumnPx + listPxAfterChain + input.chromePx)
      < SMALL_DESKTOP_MIN_CHAT_WIDTH

  if (!rightPaneMustCollapse) {
    // The pane stays open — the form is the pane-YIELDING layout (pane at its
    // 240 floor, 560 chat band). 终审 P2-A: a floating list takes the S1
    // column with it per the user's PREFERENCE (it fits beside the pane floor
    // once the list is out of the layout — S1+list+pane no longer lose BOTH
    // columns); column forms keep the chain-derived S1 yield (step 4: S1 收
    // precedes 列表浮层).
    const paneFloorForm = paneYields ? RIGHT_PANE_MIN_WIDTH : 0
    const chatFloorForm = paneYields ? SMALL_DESKTOP_MIN_CHAT_WIDTH : MIN_CHAT_WIDTH
    const budgetForm = input.shellWidth - paneFloorForm
    let openForm: SessionListSpaceForm
    let openSidebarVisible: boolean
    if (budgetForm - bothColumns >= chatFloorForm) {
      // Step 3: both columns keep the floor → column with the sidebar.
      openForm = 'column'
      openSidebarVisible = true
    } else if (budgetForm - listOnly >= chatFloorForm) {
      // Step 4: the sidebar column yields; the list alone keeps the floor.
      openForm = 'column'
      openSidebarVisible = false
    } else {
      // Step 5: the list demotes to a floating overlay (列表转浮层 — the
      // chain's last demotion before the focused-mode total hide, which stays
      // manual).
      openForm = 'overlay'
      openSidebarVisible = false
    }
    return {
      form: openForm,
      sidebarColumnVisible: openForm === 'overlay' ? input.sidebarColumnPx > 0 : openSidebarVisible,
      rightPaneMustCollapse: false,
    }
  }

  // The pane folds — the output form is the post-fold form computed above.
  return { form: formFolded, sidebarColumnVisible: sidebarFolded, rightPaneMustCollapse: true }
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
 * POO-398 复查 P2-2 + 复审 P3: the widest a LEFT column's live drag may set
 * WITHOUT demoting the space form — dragging past it would push the OTHER
 * left column or the chat floor out and make a column vanish mid-drag.
 * Shared by both left sashes: the S1 (classification sidebar) drag passes the
 * session-list column as `otherColumnPx`, the session-list drag passes the
 * sidebar column. `designMaxWidth` is the caller's fixed design cap (S1 320,
 * list SESSION_LIST_MAX_WIDTH); unmeasured widths keep it unchanged (compact
 * never shows the column form, and the derivation is inert there).
 */
export function resolveLeftColumnDragMaxWidth(params: {
  shellWidth: number
  /** The OTHER left column INCLUDING its trailing gap (0 when not a column). */
  otherColumnPx: number
  /** Horizontal chrome left of the conversation column (edge insets + gaps). */
  chromePx: number
  rightPaneOpen: boolean
  designMaxWidth: number
}): number {
  if (!(params.shellWidth > 0)) return params.designMaxWidth
  const paneFloorPx = params.rightPaneOpen ? RIGHT_PANE_MIN_WIDTH : 0
  const chatFloor = params.rightPaneOpen ? SMALL_DESKTOP_MIN_CHAT_WIDTH : MIN_CHAT_WIDTH
  // The result is the raw column WIDTH (excluding its trailing gap — a column
  // is width + PANEL_GAP), hence the extra PANEL_GAP.
  return Math.min(
    params.designMaxWidth,
    params.shellWidth - paneFloorPx - params.otherColumnPx - params.chromePx - chatFloor - PANEL_GAP,
  )
}

/**
 * POO-398 复审 P2-N1: the right-pane yield EPISODE state machine, one call per
 * render. The width key alone (复查 P1-1) muted every later pressure event at
 * the same width after one fold; the episode now also RESETS on a NEW
 * pressure event:
 * - a session switch or a left-column preference/derivation change
 *   (`surfaceKey` differs from the episode's key), or
 * - the hard 360 floor about to break beside the pane's 240 floor
 *   (`hardFloorBreaking` — the pane cannot coexist with the columns at all).
 * The width key + hysteresis keeps guarding the SAME surface under the SAME
 * columns: a manual re-expand inside the episode is not fought (unless the
 * hard floor breaks), the toast fires at most once per episode, and only
 * after the fold actually lands (caller gates on the resolved area flag).
 * 终审 P2: the surface key carries NO live column widths — a sash drag or an
 * overlay-edge drag changing `sidebarWidth`/`sessionListWidth` mid-gesture
 * would flip the key every mousemove and fire fold IPC + toast repeatedly.
 * Column-width pressure is covered by the width key, the pressure band and
 * the hard-floor rule instead; only the session and the S1 on/off preference
 * (a real intent change, not a drag) re-arm.
 */
export interface RightPaneYieldEpisodeState {
  armed: boolean
  /** Width recorded when the current episode folded (hysteresis anchor). */
  episodeWidth: number
  /** Identity of the surface the episode armed for (session + S1 preference). */
  episodeKey: string
  /** Fold+toast this commit (pane open, foldable, mustCollapse, not in flight). */
  fold: boolean
}

export function resolveRightPaneYieldEpisode(params: {
  compact: boolean
  armed: boolean
  episodeWidth: number
  episodeKey: string
  /** Current surface identity: session id + S1 preference (NO live widths). */
  surfaceKey: string
  shellWidth: number
  /** Fold-independent width pressure band (isRightPanePressureBand). */
  pressureBand: boolean
  /** Hard MIN_CHAT_WIDTH floor about to break beside the pane's 240 floor. */
  hardFloorBreaking: boolean
  mustCollapse: boolean
  hasSession: boolean
  areaCollapsed: boolean
  /** 终审 P2: a setCollapsed IPC is still unresolved — never re-fire. */
  foldPending: boolean
}): RightPaneYieldEpisodeState {
  // Compact owns the layout upstream (rule 10) — no episode survives there.
  if (params.compact) {
    return { armed: false, episodeWidth: 0, episodeKey: params.surfaceKey, fold: false }
  }
  const episodeChanged = params.surfaceKey !== params.episodeKey
  const widthEpisodeExhausted = !params.pressureBand
    && params.shellWidth - params.episodeWidth >= RIGHT_PANE_YIELD_EXIT_HYSTERESIS_PX
  // Any of the three NEW-event conditions re-arms the judge: width exit
  // (+ hysteresis), surface change, hard floor breaking.
  const armed = params.armed
    && !widthEpisodeExhausted
    && !episodeChanged
    && !params.hardFloorBreaking
  // The key syncs every call, so a surface change re-arms exactly once.
  const episodeKey = params.surfaceKey
  // 终审 P2 in-flight guard: while the previous fold IPC is unresolved the
  // state machine holds (armed stays as-is) — dev StrictMode double-invocation
  // and fast re-renders can never stack a second fold.
  const fold = !armed && !params.foldPending && params.mustCollapse && params.hasSession && !params.areaCollapsed
  return {
    armed: fold || armed,
    episodeWidth: fold ? params.shellWidth : params.episodeWidth,
    episodeKey,
    fold,
  }
}
