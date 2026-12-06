/**
 * POO-265 U4a — browser AREA atoms.
 *
 * Renderer mirror of Main's BrowserAreaManager truth (U2). One entry per
 * conversation area, keyed by the COMPOUND `(local workspace id, session id)`
 * so a same-id session in another workspace is a different area — exactly the
 * main-process keying. All selectors are pure functions over the mirror map
 * so they unit-test without React or a store.
 *
 * Beyond the U2 `BrowserAreaInfo` payload the mirror keeps renderer-local UI
 * state that Main does not know about:
 * - `agentControl` — the session's assistant browser-control state, merged
 *   from two sources: `mode` from the `browserArea.CONTROL_CHANGED`
 *   broadcast (U3a; the hosting server's authority) and `active` from the
 *   assistant tab's `agentControlActive` flag on the `browserPane` state
 *   stream (U1b; the desktop overlay state). `supported` is what this
 *   renderer reported via `SET_CONTROL_SUPPORTED` (decision L: an old server
 *   without the `browserControl` RPC stays grayed out).
 * - `areaFocus` — whether the area root reports focus (U7 shortcuts read it
 *   in Main via SET_AREA_FOCUS; mirrored here for UI state).
 * - `localTabOrder` / `draggingTabId` — optimistic drag ordering. While a
 *   drag is live (`draggingTabId != null`) incoming broadcasts replace the
 *   info but never snap the visible order back; once the drag commits, the
 *   next broadcast clears the local order and the mirror rules again.
 * - `flashingTabIds` — attention marks from `FLASH_TAB` (Spec D8: flash a
 *   non-active assistant tab instead of stealing the switch). The sync hook
 *   clears each mark on a timer; a broadcast that no longer contains the tab
 *   also drops the mark.
 */

import { atom } from 'jotai'
import type { AgentBrowserControlMode } from '@polo-ai/shared/agent/browser-tools'
import type {
  BrowserAreaControlChangedPayload,
  BrowserAreaFlashTabPayload,
  BrowserAreaInfo,
  BrowserAreaRemovedPayload,
  BrowserAreaTabInfo,
} from '../../shared/types'

export type BrowserAreaAgentControlMode = AgentBrowserControlMode

/** Assistant browser-control state of one session (see module docs). */
export interface BrowserAreaAgentControl {
  /**
   * Whether the assistant holds the tab THIS ROUND. Two sources merge here
   * (the sync hook derives it): the U3b `agentControlMode` field on the
   * assistant tab's pane snapshot (present only while holding), or — when the
   * field is missing (old snapshots) — the desktop `agentControlActive` flag.
   */
  active: boolean
  /** Server truth from `browserArea.CONTROL_CHANGED` (U3a); also mirrors the pane snapshot's `agentControlMode`. */
  mode: AgentBrowserControlMode
  /** What this renderer reported via `SET_CONTROL_SUPPORTED` (decision L). */
  supported: boolean
}

/** One area's renderer mirror + renderer-local UI state. */
export interface BrowserAreaMirror {
  info: BrowserAreaInfo
  agentControl: BrowserAreaAgentControl
  areaFocus: boolean
  /** Optimistic tab id order while a drag is settling; `null` = mirror order. */
  localTabOrder: string[] | null
  /** Tab id currently dragged; non-null shields the visible order from broadcasts. */
  draggingTabId: string | null
  /** Tab flash marks (Spec D8); cleared by timer in the sync hook. */
  flashingTabIds: string[]
}

export function makeAgentControl(): BrowserAreaAgentControl {
  return { active: false, mode: 'none', supported: false }
}

/**
 * Compound area key, collision-proof by construction: a length prefix pins
 * the workspace part, so ids containing the separator character can never
 * make `('a\u001fb', 'c')` equal `('a', 'b\u001fc')`.
 */
export function areaKey(workspaceId: string | null, sessionId: string): string {
  return `${workspaceId === null ? -1 : workspaceId.length}\u001f${workspaceId ?? ''}\u001f${sessionId}`
}

type MirrorMap = Map<string, BrowserAreaMirror>

// ---------------------------------------------------------------------------
// Pure transforms (each returns a NEW map; the write atoms just swap it in)
// ---------------------------------------------------------------------------

/** Immutably set (or create via `patch`) one mirror entry. */
function withMirror(mirrors: MirrorMap, key: string, patch: (prev: BrowserAreaMirror | undefined) => BrowserAreaMirror): MirrorMap {
  const next = new Map(mirrors)
  next.set(key, patch(mirrors.get(key)))
  return next
}

/** Immutably patch one EXISTING mirror entry (no-op when absent). */
function patchExisting(mirrors: MirrorMap, key: string, patch: (prev: BrowserAreaMirror) => BrowserAreaMirror): MirrorMap {
  const prev = mirrors.get(key)
  if (!prev) return mirrors
  return withMirror(mirrors, key, () => patch(prev))
}

/**
 * Merge a `STATE_CHANGED` broadcast into the mirror map.
 *
 * Order rules: while a drag is live the local order survives (no snap-back);
 * otherwise any local order is dropped — a broadcast while not dragging means
 * Main's mirror caught up (the optimistic `moveTab` landed).
 */
export function upsertAreaInfo(mirrors: MirrorMap, info: BrowserAreaInfo): MirrorMap {
  return withMirror(mirrors, areaKey(info.workspaceId, info.sessionId), (prev) => {
    const dragging = prev?.draggingTabId ?? null
    const localTabOrder = dragging ? (prev?.localTabOrder ?? null) : null
    const liveIds = new Set(info.tabs.map((tab) => tab.id))
    return {
      info,
      agentControl: prev?.agentControl ?? makeAgentControl(),
      areaFocus: prev?.areaFocus ?? false,
      localTabOrder,
      draggingTabId: dragging,
      flashingTabIds: (prev?.flashingTabIds ?? []).filter((id) => liveIds.has(id)),
    }
  })
}

export function removeArea(mirrors: MirrorMap, payload: BrowserAreaRemovedPayload): MirrorMap {
  const next = new Map(mirrors)
  next.delete(areaKey(payload.workspaceId, payload.sessionId))
  return next
}

export function flashAreaTab(mirrors: MirrorMap, payload: BrowserAreaFlashTabPayload): MirrorMap {
  const key = areaKey(payload.workspaceId, payload.sessionId)
  const prev = mirrors.get(key)
  if (!prev || prev.flashingTabIds.includes(payload.tabId)) return mirrors
  return patchExisting(mirrors, key, (m) => ({ ...m, flashingTabIds: [...m.flashingTabIds, payload.tabId] }))
}

export function clearAreaFlash(mirrors: MirrorMap, key: string, tabId: string): MirrorMap {
  const prev = mirrors.get(key)
  if (!prev || !prev.flashingTabIds.includes(tabId)) return mirrors
  return patchExisting(mirrors, key, (m) => ({ ...m, flashingTabIds: m.flashingTabIds.filter((id) => id !== tabId) }))
}

/** Server-side mode change (`CONTROL_CHANGED`, U3a). Leaves `active` alone. */
export function setAgentControlMode(mirrors: MirrorMap, key: string, mode: AgentBrowserControlMode): MirrorMap {
  const prev = mirrors.get(key)
  if (!prev || prev.agentControl.mode === mode) return mirrors
  return patchExisting(mirrors, key, (m) => ({ ...m, agentControl: { ...m.agentControl, mode } }))
}

/** Desktop overlay state change (assistant tab's `agentControlActive`). */
export function setAgentControlActive(mirrors: MirrorMap, key: string, active: boolean): MirrorMap {
  const prev = mirrors.get(key)
  if (!prev || prev.agentControl.active === active) return mirrors
  return patchExisting(mirrors, key, (m) => ({ ...m, agentControl: { ...m.agentControl, active } }))
}

export function setAreaControlSupported(mirrors: MirrorMap, key: string, supported: boolean): MirrorMap {
  const prev = mirrors.get(key)
  if (!prev || prev.agentControl.supported === supported) return mirrors
  return patchExisting(mirrors, key, (m) => ({ ...m, agentControl: { ...m.agentControl, supported } }))
}

export function setAreaFocus(mirrors: MirrorMap, key: string, focused: boolean): MirrorMap {
  const prev = mirrors.get(key)
  if (!prev || prev.areaFocus === focused) return mirrors
  return patchExisting(mirrors, key, (m) => ({ ...m, areaFocus: focused }))
}

// --- drag ordering ------------------------------------------------------------

export function beginTabDrag(mirrors: MirrorMap, key: string, tabId: string): MirrorMap {
  const prev = mirrors.get(key)
  if (!prev) return mirrors
  return patchExisting(mirrors, key, (m) => ({
    ...m,
    draggingTabId: tabId,
    localTabOrder: m.localTabOrder ?? m.info.tabs.map((tab) => tab.id),
  }))
}

export function previewTabDragOrder(mirrors: MirrorMap, key: string, order: string[]): MirrorMap {
  const prev = mirrors.get(key)
  if (!prev?.draggingTabId) return mirrors
  return patchExisting(mirrors, key, (m) => ({ ...m, localTabOrder: order }))
}

/**
 * End a drag. `commit` = the drop landed (`moveTab` is about to fly): keep
 * the local order until the confirming broadcast arrives, so the row never
 * flashes back. `commit = null` (cancelled / failed / no-op): drop the local
 * order immediately.
 */
export function endTabDrag(mirrors: MirrorMap, key: string, commit: { tabId: string; toIndex: number } | null): MirrorMap {
  const prev = mirrors.get(key)
  if (!prev) return mirrors
  return patchExisting(mirrors, key, (m) => ({
    ...m,
    draggingTabId: null,
    localTabOrder: commit ? m.localTabOrder : null,
  }))
}

// ---------------------------------------------------------------------------
// Pure selectors
// ---------------------------------------------------------------------------

/**
 * Visible tab list: the optimistic local order while a drag is settling
 * (ids missing from the order append in mirror order), otherwise the mirror.
 */
export function displayTabs(mirror: BrowserAreaMirror | null | undefined): BrowserAreaTabInfo[] {
  if (!mirror) return []
  const order = mirror.localTabOrder
  if (!order) return mirror.info.tabs
  const byId = new Map(mirror.info.tabs.map((tab) => [tab.id, tab]))
  const ordered: BrowserAreaTabInfo[] = []
  for (const id of order) {
    const tab = byId.get(id)
    if (tab) ordered.push(tab)
  }
  for (const tab of mirror.info.tabs) {
    if (!order.includes(tab.id)) ordered.push(tab)
  }
  return ordered
}

export function activeTabOf(mirror: BrowserAreaMirror | null | undefined): BrowserAreaTabInfo | null {
  if (!mirror) return null
  const id = mirror.info.activeTabId
  if (!id) return null
  return displayTabs(mirror).find((tab) => tab.id === id) ?? null
}

/**
 * "The assistant is operating THIS ROUND" (Spec D8 visuals): rotation, badge
 * highlight, entry active look, content-slot ring, nav-row graying — all read
 * THIS predicate. The server's mode is only ever a USER command ('none' until
 * a take-over / stop lands), so operating = the desktop overlay flag lit while
 * no takeover command is in force. `mode !== 'none'` means the round's control
 * ended (stopped / taken over) and must switch every "operating" visual off
 * even while the flag is still lit (U4a r1 M4: `{active: true, mode:
 * 'stopped'}` is NOT operating).
 */
export function agentControlOperating(control: BrowserAreaAgentControl | undefined | null): boolean {
  if (!control) return false
  return control.active && control.mode === 'none'
}

/**
 * "The assistant holds the tab this round" (badge + menu visibility):
 * operating, or the user has taken the page over (menu shows 「交还」). A
 * stopped round and an idle session show NO badge (Spec D8 「停止……徽标消失」;
 * U4a r1 M4 — the old `active || mode !== 'none'` made stopped look engaged).
 */
export function agentControlEngaged(control: BrowserAreaAgentControl | undefined | null): boolean {
  if (!control) return false
  return agentControlOperating(control) || control.mode === 'taken_over'
}

/**
 * Resolve the mirror for a session under the renderer's double workspace id
 * (same contract as `filterInstancesForWorkspace`): with context ids present
 * one of the entry's TWO workspace ids (`workspaceId` = local `L`,
 * `remoteWorkspaceId` = remote `R`) must equal one of them — a same-id
 * session in ANOTHER workspace never resolves (multi-main-window isolation,
 * U2). With no context ids at all, a session-id match is accepted (safe
 * default).
 */
export function resolveSessionArea(
  mirrors: MirrorMap,
  sessionId: string,
  activeWorkspaceId: string | null | undefined,
  remoteWorkspaceId: string | null | undefined,
): BrowserAreaMirror | null {
  if (!activeWorkspaceId && !remoteWorkspaceId) {
    for (const mirror of mirrors.values()) {
      if (mirror.info.sessionId === sessionId) return mirror
    }
    return null
  }
  for (const mirror of mirrors.values()) {
    if (mirror.info.sessionId !== sessionId) continue
    const { workspaceId, remoteWorkspaceId: entryRemoteId } = mirror.info
    const matchesActive = !!activeWorkspaceId && (workspaceId === activeWorkspaceId || entryRemoteId === activeWorkspaceId)
    const matchesRemote = !!remoteWorkspaceId && (workspaceId === remoteWorkspaceId || entryRemoteId === remoteWorkspaceId)
    if (matchesActive || matchesRemote) return mirror
  }
  return null
}

// ---------------------------------------------------------------------------
// Atoms
// ---------------------------------------------------------------------------

/** The mirror map, keyed by `areaKey(workspaceId, sessionId)`. */
export const browserAreaMirrorsAtom = atom<MirrorMap>(new Map())

/**
 * Control modes that arrived (CONTROL_CHANGED) before their area's first
 * STATE_CHANGED broadcast. Applied — and consumed — by the upsert writer
 * below, so a control push racing the initial `list()` is never lost.
 */
const pendingAreaControlModesAtom = atom<Map<string, AgentBrowserControlMode>>(new Map())

/** STATE_CHANGED broadcast → mirror (merges any pending control mode). */
export const updateBrowserAreaAtom = atom(
  null,
  (get, set, info: BrowserAreaInfo) => {
    const pending = get(pendingAreaControlModesAtom)
    const pendingMode = pending.get(info.sessionId)
    let mirrors = upsertAreaInfo(get(browserAreaMirrorsAtom), info)
    if (pendingMode) {
      mirrors = setAgentControlMode(mirrors, areaKey(info.workspaceId, info.sessionId), pendingMode)
      const nextPending = new Map(pending)
      nextPending.delete(info.sessionId)
      set(pendingAreaControlModesAtom, nextPending)
    }
    set(browserAreaMirrorsAtom, mirrors)
  },
)

/** REMOVED broadcast → drop the area. */
export const removeBrowserAreaAtom = atom(
  null,
  (get, set, payload: BrowserAreaRemovedPayload) => {
    set(browserAreaMirrorsAtom, removeArea(get(browserAreaMirrorsAtom), payload))
  },
)

/** FLASH_TAB broadcast → mark. Ignored when the area has no mirror yet. */
export const flashBrowserAreaTabAtom = atom(
  null,
  (get, set, payload: BrowserAreaFlashTabPayload) => {
    set(browserAreaMirrorsAtom, flashAreaTab(get(browserAreaMirrorsAtom), payload))
  },
)

/** Timer callback from the sync hook: one flash mark expires. */
export const clearBrowserAreaFlashAtom = atom(
  null,
  (get, set, payload: { key: string; tabId: string }) => {
    set(browserAreaMirrorsAtom, clearAreaFlash(get(browserAreaMirrorsAtom), payload.key, payload.tabId))
  },
)

/**
 * CONTROL_CHANGED broadcast → the matching area's mode. The payload's
 * workspace id is the HOSTING server's id (local `L` or remote `R`), so the
 * match accepts either the entry's `workspaceId` or `remoteWorkspaceId`.
 * No match yet (initial `list()` still in flight) → parked in the pending
 * map and merged by the next upsert.
 */
export const browserAreaControlModeAtom = atom(
  null,
  (get, set, payload: BrowserAreaControlChangedPayload) => {
    const mirrors = get(browserAreaMirrorsAtom)
    let target: string | null = null
    for (const [key, mirror] of mirrors) {
      if (mirror.info.sessionId !== payload.sessionId) continue
      if (mirror.info.workspaceId === payload.workspaceId || mirror.info.remoteWorkspaceId === payload.workspaceId) {
        target = key
        break
      }
    }
    if (target) {
      set(browserAreaMirrorsAtom, setAgentControlMode(mirrors, target, payload.mode))
      return
    }
    const pending = new Map(get(pendingAreaControlModesAtom))
    pending.set(payload.sessionId, payload.mode)
    set(pendingAreaControlModesAtom, pending)
  },
)

/**
 * Assistant tab's pane snapshot (browserPane state stream) → the matching
 * area's `active` / `mode`. Same workspace-id resolution as the mode writer:
 * the pane stream's workspace id is the HOSTING server's id, so the match
 * accepts either the entry's `workspaceId` or `remoteWorkspaceId` (U4a r1 m4:
 * a remote-hosted session's flag used to miss the mirror).
 */
export const browserAreaControlActiveAtom = atom(
  null,
  (get, set, payload: { workspaceId: string | null | undefined; sessionId: string; active: boolean }) => {
    const mirrors = get(browserAreaMirrorsAtom)
    for (const [key, mirror] of mirrors) {
      if (mirror.info.sessionId !== payload.sessionId) continue
      if (!payload.workspaceId || mirror.info.workspaceId === payload.workspaceId || mirror.info.remoteWorkspaceId === payload.workspaceId) {
        set(browserAreaMirrorsAtom, setAgentControlActive(mirrors, key, payload.active))
        return
      }
    }
  },
)

/** The renderer reported SET_CONTROL_SUPPORTED for a session. */
export const browserAreaControlSupportedAtom = atom(
  null,
  (get, set, payload: { key: string; supported: boolean }) => {
    set(browserAreaMirrorsAtom, setAreaControlSupported(get(browserAreaMirrorsAtom), payload.key, payload.supported))
  },
)

/** SET_AREA_FOCUS mirror (the request itself flies through the sync hook). */
export const browserAreaFocusAtom = atom(
  null,
  (get, set, payload: { key: string; focused: boolean }) => {
    set(browserAreaMirrorsAtom, setAreaFocus(get(browserAreaMirrorsAtom), payload.key, payload.focused))
  },
)

// --- drag ordering atoms (driven by BrowserAreaTabStrip) -----------------------

export const beginBrowserAreaTabDragAtom = atom(
  null,
  (get, set, payload: { key: string; tabId: string }) => {
    set(browserAreaMirrorsAtom, beginTabDrag(get(browserAreaMirrorsAtom), payload.key, payload.tabId))
  },
)

export const previewBrowserAreaTabDragAtom = atom(
  null,
  (get, set, payload: { key: string; order: string[] }) => {
    set(browserAreaMirrorsAtom, previewTabDragOrder(get(browserAreaMirrorsAtom), payload.key, payload.order))
  },
)

export const endBrowserAreaTabDragAtom = atom(
  null,
  (get, set, payload: { key: string; commit: { tabId: string; toIndex: number } | null }) => {
    set(browserAreaMirrorsAtom, endTabDrag(get(browserAreaMirrorsAtom), payload.key, payload.commit))
  },
)
