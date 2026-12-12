/**
 * Canvas state (POO-115 pane origin) — POO-265 U5 made the app an AREA TAB,
 * POO-341 made it ONE TAB PER APP: the app / popout atoms are READ-ONLY
 * DERIVATIONS of the browser-area mirror (atoms/browser-area.ts):
 *
 * - `canvasTabOfArea(mirror)` → the area's ACTIVE tab when that tab is an
 *   app tab (`kind:'canvas'`), else `null`.
 * - `canvasTabsOfArea(mirror)` → EVERY app tab of the area (a conversation
 *   may host several apps side by side).
 * - `canvasPaneAppAtomFamily(sessionId)` → the ACTIVE app tab's `app`
 *   (Main-validated bundle identity, mirrored as `BrowserAreaTabInfo.app`);
 *   `null` when the conversation's active tab is not an app tab.
 * - `canvasPanePopoutAtomFamily(sessionId)` → the area's `popout` field (U6
 *   fills it; always `null` until then — no popped-out surface exists while
 *   the area only exists as tabs).
 * - `canvasPaneWidthAtomFamily` stays a writable WIDTH MEMORY —
 *   per-conversation pane width, keyed by the U4b
 *   `${workspaceId}:${sessionId}` layout key. POO-341 (behavior 4): the
 *   INITIAL value is restored from localStorage under the same key, so the
 *   width survives restarts; writers persist it (RightSidebarPane sash).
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
 * The old writable app / popout atoms and the `canvas-pane:state-changed`
 * sync hook were removed with U5 (`use-canvas-pane-sync.ts` is gone); the
 * `canvasPane.DETACH_TO_POPUP` / `ATTACH_FROM_POPUP` channels stay registered
 * but no product renderer calls them (Plan decision I, 负载不缩).
 */

import { atom } from 'jotai'
import { atomFamily } from 'jotai/utils'
import { browserAreaMirrorsAtom, resolveSessionArea, type BrowserAreaMirror } from '@/atoms/browser-area'
import { KEYS, get as getStoredNumber } from '@/lib/local-storage'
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

/**
 * The area's ACTIVE tab when it is an app tab (POO-341: one tab PER app — a
 * conversation may host several; this reports the one on screen), else null.
 */
export function canvasTabOfArea(mirror: BrowserAreaMirror | null): { id: string; app: CanvasPaneApp; title: string } | null {
  const activeId = mirror?.info.activeTabId
  if (!mirror || !activeId) return null
  const tab = mirror.info.tabs.find((t) => t.id === activeId)
  return tab && tab.kind === 'canvas' && tab.app ? { id: tab.id, app: tab.app, title: tab.title } : null
}

/** EVERY app tab of the area (POO-341), in mirror order. */
export function canvasTabsOfArea(mirror: BrowserAreaMirror | null): Array<{ id: string; app: CanvasPaneApp; title: string }> {
  if (!mirror) return []
  return mirror.info.tabs
    .filter((t) => t.kind === 'canvas' && t.app)
    .map((tab) => ({ id: tab.id, app: tab.app!, title: tab.title }))
}

/**
 * Per-session ACTIVE canvas app, derived from the area mirror; null = the
 * conversation's active tab is not an app tab.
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

/**
 * POO-341 (behavior 4): the per-conversation width survives restarts. The
 * atom's INITIAL value is the ratio persisted under THIS conversation's
 * layout key (the family param — `rightPaneLayoutKey`'s
 * `${workspaceId}:${sessionId}`); RightSidebarPane's sash / keyboard resize
 * debounce-writes it back. An absent or unusable stored ratio falls back to
 * the default (clamped on read — the band contract wins over stale data).
 */
export function canvasPaneStoredWidthRatio(layoutKey: string): number {
  const stored = getStoredNumber(KEYS.rightPaneLayout, CANVAS_PANE_DEFAULT_RATIO, layoutKey)
  return clampCanvasPaneRatio(stored)
}

/** Per-session pane width ratio, remembered across open/close AND restarts. */
export const canvasPaneWidthAtomFamily = atomFamily((layoutKey: string) =>
  atom(canvasPaneStoredWidthRatio(layoutKey)),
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
