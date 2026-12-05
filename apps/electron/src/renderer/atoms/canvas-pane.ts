/**
 * Right-side canvas pane state (POO-115): which GenUI app, if any, a chat
 * session has expanded out of its inline card, plus the pane width the user
 * last dragged for that session.
 *
 * Process-local by design: the pane is a session-scoped workspace affordance
 * (same ephemeral `genui-app-<sessionId>` partition as the inline card), so
 * there is nothing to persist across restarts — the width only needs to
 * survive session switches within a running app.
 */

import { atom } from 'jotai'
import { atomFamily } from 'jotai/utils'
import type { CanvasPaneApp, CanvasPanePopoutState } from '../../shared/types'

// POO-135 验收修复: the interface moved to shared/types (it is now the
// canvasPane.detachToPopup wire payload); re-exported so existing
// `import type { CanvasPaneApp } from '@/atoms/canvas-pane'` call sites
// keep working unchanged.
export type { CanvasPaneApp } from '../../shared/types'

export const CANVAS_PANE_MIN_RATIO = 0.25
export const CANVAS_PANE_MAX_RATIO = 0.7
export const CANVAS_PANE_DEFAULT_RATIO = 0.45

/** Clamp a drag/keyboard width ratio into the pane's allowed band. */
export function clampCanvasPaneRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return CANVAS_PANE_DEFAULT_RATIO
  return Math.min(CANVAS_PANE_MAX_RATIO, Math.max(CANVAS_PANE_MIN_RATIO, ratio))
}

/**
 * Width ratio implied by a pointer x during a sash drag. The pane sits at the
 * right end of the shell row, so the ratio shrinks as the pointer moves right.
 * `rectRight - inset` is the row's right content-box edge and `innerWidth` is
 * the row's content-box width — both are the caller's *measured* values, so
 * the mapping stays exact if the row's styling ever changes.
 */
export function canvasPaneRatioFromPointer(
  rectRight: number,
  inset: number,
  innerWidth: number,
  clientX: number,
): number {
  if (!(innerWidth > 0)) return CANVAS_PANE_DEFAULT_RATIO
  return clampCanvasPaneRatio((rectRight - inset - clientX) / innerWidth)
}

/**
 * Per-session pane content; null = closed. One app at a time per session:
 * opening another app overwrites this, and the replaced card restores itself
 * from the state broadcast.
 */
export const canvasPaneAppAtomFamily = atomFamily((_sessionId: string) =>
  atom<CanvasPaneApp | null>(null),
)

/**
 * POO-135 验收修复 (SB-CANVAS-OUT): per-session popout reconciliation flags,
 * written ONLY by the canvas-pane:state-changed subscription (Main is the
 * authority on where the canvas lives). While `poppedOut` is true the sidebar
 * hosts a placeholder instead of the card — one live canvas surface per
 * session, popup XOR sidebar.
 */
export const canvasPanePopoutAtomFamily = atomFamily((_sessionId: string) =>
  atom<CanvasPanePopoutState | null>(null),
)

/** Per-session pane width ratio, remembered across open/close within the run. */
export const canvasPaneWidthAtomFamily = atomFamily((_sessionId: string) =>
  atom(CANVAS_PANE_DEFAULT_RATIO),
)

/**
 * Fallback width-atom key when no conversation context exists. The same
 * literal as `SIDEBAR_ONLY_WIDTH_KEY` in RightSidebarPane (which receives the
 * key as its `layoutKey` prop and falls back to it identically).
 */
export const RIGHT_PANE_SIDEBAR_ONLY_WIDTH_KEY = 'sidebar-browser-only'

/**
 * POO-265 U4b r1 M2: the ONE width-memory key of the unified right pane —
 * Spec D1「本地工作区 id + 会话 id」. Every reader AND writer of
 * `canvasPaneWidthAtomFamily` for the right pane derives the key HERE:
 * AppShell reads `rightPaneRatio` (navigation auto-hide math) with it and
 * passes it to RightSidebarPane as the `layoutKey` prop the sash writes
 * through. Splitting the derivations (pane wrote `ws:sid`, AppShell read the
 * bare session id) made the auto-hide compute on a stale default while the
 * pane remembered the dragged width.
 */
export function rightPaneLayoutKey(
  workspaceId: string | null | undefined,
  sessionId: string | null | undefined,
): string {
  if (!sessionId) return RIGHT_PANE_SIDEBAR_ONLY_WIDTH_KEY
  return `${workspaceId ?? ''}:${sessionId}`
}
