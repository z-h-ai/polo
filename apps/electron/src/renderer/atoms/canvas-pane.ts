/**
 * Canvas state (POO-115 pane origin) — POO-265 U5: the canvas is an AREA TAB
 * (Spec D10), so the app / popout atoms are now READ-ONLY DERIVATIONS of the
 * browser-area mirror (atoms/browser-area.ts):
 *
 * - `canvasPaneAppAtomFamily(sessionId)` → the `kind:'canvas'` tab's `app`
 *   (Main-validated bundle identity, mirrored as `BrowserAreaTabInfo.app`);
 *   `null` when the conversation has no canvas tab.
 * - `canvasPanePopoutAtomFamily(sessionId)` → the area's `popout` field (U6
 *   fills it; always `null` until then — no popped-out surface exists while
 *   the canvas only exists as a tab).
 * - `canvasPaneWidthAtomFamily` stays a writable WIDTH MEMORY — per-conversation
 *   pane width, keyed by the U4b `${workspaceId}:${sessionId}` layout key.
 *
 * Store note: the derived atoms read `browserAreaMirrorsAtom`, which is fed
 * by the AppShell-resident `useBrowserAreaSync` subscription into the
 * <JotaiProvider> CONTEXT store — the same store GenUiCanvasBridge's
 * `store.get` resolves against, so a default-store read never diverges.
 *
 * Workspace scoping: the family is keyed by bare session id and resolves the
 * mirror with `resolveSessionArea(mirrors, sessionId, null, null)` — safe
 * because the renderer's mirror map only ever receives THIS renderer's
 * workspaces (dual-id filtered at every browserArea broadcast, U2), so any
 * area matching the session id in the map is the caller's own.
 *
 * Process-local by design: nothing here persists across restarts — the width
 * only needs to survive session switches within a running app. The old
 * writable app / popout atoms and the `canvas-pane:state-changed` sync hook
 * were removed with U5 (`use-canvas-pane-sync.ts` is gone); the
 * `canvasPane.DETACH_TO_POPUP` / `ATTACH_FROM_POPUP` channels stay registered
 * but no product renderer calls them (Plan decision I, 负载不缩).
 */

import { atom } from 'jotai'
import { atomFamily } from 'jotai/utils'
import { browserAreaMirrorsAtom, resolveSessionArea, type BrowserAreaMirror } from '@/atoms/browser-area'
import type { CanvasPaneApp } from '../../shared/types'

// The interface lives in shared/types (it is the canvasPane wire payload);
// re-exported so existing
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

/** The session's area mirror by bare session id (see the workspace note above). */
function sessionArea(mirrors: Map<string, BrowserAreaMirror>, sessionId: string): BrowserAreaMirror | null {
  return sessionId ? resolveSessionArea(mirrors, sessionId, null, null) : null
}

/** The `kind:'canvas'` tab of a session's area, if one exists. */
export function canvasTabOfArea(mirror: BrowserAreaMirror | null): { id: string; app: CanvasPaneApp; title: string } | null {
  const tab = mirror?.info.tabs.find((t) => t.kind === 'canvas' && t.app)
  return tab && tab.app ? { id: tab.id, app: tab.app, title: tab.title } : null
}

/**
 * Per-session canvas app, derived from the area mirror; null = the
 * conversation has no canvas tab.
 */
export const canvasPaneAppAtomFamily = atomFamily((sessionId: string) =>
  atom((get) => {
    const mirror = sessionArea(get(browserAreaMirrorsAtom), sessionId)
    return canvasTabOfArea(mirror)?.app ?? null
  }),
)

/**
 * Per-session popout reconciliation state, derived from the area's `popout`
 * field (U6 fills it; `null` until then). Kept under the same family name the
 * pane era used so call sites keep compiling — the shape narrowed to what the
 * mirror can express (`poppedOut` only; the pane-era `isVisible` /
 * `loadFailed` broadcasts died with the writable atoms).
 */
export const canvasPanePopoutAtomFamily = atomFamily((sessionId: string) =>
  atom((get) => {
    const mirror = sessionArea(get(browserAreaMirrorsAtom), sessionId)
    return mirror?.info.popout ? { sessionId, poppedOut: true } : null
  }),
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
