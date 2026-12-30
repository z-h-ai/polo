/**
 * POO-265 U4a — the browser AREA renderer sync + action surface.
 *
 * Single subscription point for the area broadcasts (U2: STATE_CHANGED /
 * REMOVED / FLASH_TAB; U3a: CONTROL_CHANGED) plus the assistant tab's control
 * state riding the existing browserPane state stream (U1b; U3b r1 M4: the
 * `agentControlMode` field marks "holding this round", older snapshots
 * degrade to the `agentControlActive` flag). Everything lands in
 * `atoms/browser-area.ts` and is consumed through the pure selectors there.
 * The area's ACTIVE TAB is always `BrowserAreaInfo.activeTabId` from the U2
 * broadcast — the browserPane stream is consulted ONLY for the control state
 * (`activeInArea` on BrowserInstanceInfo is a single-workspace reference
 * field and never a render truth, U1b r2).
 *
 * Actions: every `browserArea.*` request plus the session's
 * `sessions:browserControl` RPC (U3a) behind `takeOver` / `handBack` /
 * `stop`. On a webui renderer (`window.electronAPI?.browserArea` missing)
 * every action is a no-op that resolves `null` — nothing throws.
 */

import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useSetAtom, useStore } from 'jotai'
import type { AgentBrowserControlMode } from '@polo-ai/shared/agent/browser-tools'
import {
  RPC_CHANNELS,
  type BrowserAreaInfo,
  type BrowserAreaZoomNudgePayload,
  type BrowserInstanceInfo,
  type ElectronAPI,
} from '../../shared/types'
import {
  areaKey,
  browserAreaControlActiveAtom,
  browserAreaControlModeAtom,
  browserAreaControlSupportedAtom,
  browserAreaFocusAtom,
  browserAreaMirrorsAtom,
  beginBrowserAreaTabDragAtom,
  clearBrowserAreaFlashAtom,
  endBrowserAreaTabDragAtom,
  flashBrowserAreaTabAtom,
  previewBrowserAreaTabDragAtom,
  removeBrowserAreaAtom,
  resolveSessionArea,
  updateBrowserAreaAtom,
} from '@/atoms/browser-area'

/**
 * U3b r1 M4: while the assistant holds a tab THIS ROUND its pane snapshot
 * carries `agentControlMode`. Until the U3b fix lands in the shared type this
 * reads it through a local intersection — once the field joins the formal
 * `BrowserInstanceInfo` the intersection is redundant but harmless.
 */
type PaneSnapshotWithControlMode = BrowserInstanceInfo & { agentControlMode?: AgentBrowserControlMode }

/** The renderer-side entry for the `sessions:browserControl` RPC (U3a). Absent (older build / webui) → control actions are no-ops resolving `null`. */
function getBrowserControlFn(): ElectronAPI['setBrowserControl'] | undefined {
  const electronApi = typeof window !== 'undefined' ? window.electronAPI : undefined
  return electronApi?.setBrowserControl
}

/** How long a FLASH_TAB mark stays lit (Spec D8 attention ping). */
export const BROWSER_AREA_FLASH_MS = 1500

export interface UseBrowserAreaSyncOptions {
  currentSessionId: string | null
  activeWorkspaceId: string | null
  remoteWorkspaceId: string | null
  /**
   * POO-265 U7: area-shortcut nudges from Main (decision J). Pass these on
   * ONE hook instance per renderer — a second instance would double-fire.
   */
  onFindRequested?: (sessionId: string) => void
  onFocusAddressRequested?: (sessionId: string) => void
  /**
   * POO-585 (plan §2.4): a zoom nudge (⌘+/−/0) Main re-routed off
   * `bpm.setTabZoom` because the area's active tab is a built-in-viewer file
   * tab. Same dual-id filter + one-instance discipline as the find nudge; the
   * carrier resolves the target against the ACTIVE tab and forwards to its
   * viewer chrome registry (`useAreaViewViewerZoom`).
   */
  onZoomRequested?: (payload: BrowserAreaZoomNudgePayload) => void
}

export interface BrowserAreaSyncControls {
  openUrl(sessionId: string, url: string, activation?: 'active' | 'background'): Promise<BrowserAreaInfo | null>
  /** The 「＋」: a fresh empty web tab. */
  openNewTab(sessionId: string): Promise<BrowserAreaInfo | null>
  activateTab(sessionId: string, tabId: string): Promise<BrowserAreaInfo | null>
  /** Assistant tabs confirm in Main; a cancel resolves with the unchanged mirror. */
  closeTab(sessionId: string, tabId: string): Promise<BrowserAreaInfo | null>
  /** ⌘⇧T: reopen the most recently closed tab (a REOPEN — no page state). */
  restoreClosedTab(sessionId: string): Promise<BrowserAreaInfo | null>
  moveTab(sessionId: string, tabId: string, toIndex: number): Promise<BrowserAreaInfo | null>
  setCollapsed(sessionId: string, collapsed: boolean): Promise<BrowserAreaInfo | null>
  /**
   * U6: move the whole area into its standalone window. `manual: true` = user
   * action (the carrier may focus); `false` = narrow-layout AUTO pop-out
   * (the carrier must never steal focus, Spec D7).
   */
  popOut(sessionId: string, manual: boolean): Promise<BrowserAreaInfo | null>
  /** U6: return the area from its standalone window (carrier close shares this path in Main). */
  returnToSidebar(sessionId: string): Promise<BrowserAreaInfo | null>
  /** U6: focus the area's standalone window (Spec D5 narrow 「在独立窗口中 · 显示」). */
  focusPopout(sessionId: string): Promise<BrowserAreaInfo | null>
  setActiveSession(sessionId: string): Promise<void>
  setAreaFocus(sessionId: string, focused: boolean): Promise<void>
  setControlSupported(sessionId: string, supported: boolean): Promise<void>
  /** `sessions:browserControl` with `'taken_over'`. Resolves the applied mode, or `null` when unavailable. */
  takeOver(sessionId: string): Promise<AgentBrowserControlMode | null>
  /** `sessions:browserControl` with `'none'` (R2-A hand-back). */
  handBack(sessionId: string): Promise<AgentBrowserControlMode | null>
  /** `sessions:browserControl` with `'stopped'`. */
  stop(sessionId: string): Promise<AgentBrowserControlMode | null>
}

/** Double-id filter for `{ to: 'all' }` broadcasts — same rule as `filterInstancesForWorkspace`. */
function areaTargetsContext(
  workspaceId: string | null | undefined,
  activeWorkspaceId: string | null,
  remoteWorkspaceId: string | null,
): boolean {
  if (!activeWorkspaceId && !remoteWorkspaceId) return true
  return !!workspaceId && (workspaceId === activeWorkspaceId || workspaceId === remoteWorkspaceId)
}

export function useBrowserAreaSync({
  currentSessionId,
  activeWorkspaceId,
  remoteWorkspaceId,
  onFindRequested,
  onFocusAddressRequested,
  onZoomRequested,
}: UseBrowserAreaSyncOptions): BrowserAreaSyncControls {
  const store = useStore()
  // The ambient jotai store (the <JotaiProvider> context store) — NOT
  // getDefaultStore(); production readers resolve against the provider store
  // (POO-135 r3 discipline). Refs keep subscription callbacks off stale closures.
  const storeRef = useRef(store)
  storeRef.current = store
  const contextRef = useRef({ currentSessionId, activeWorkspaceId, remoteWorkspaceId })
  contextRef.current = { currentSessionId, activeWorkspaceId, remoteWorkspaceId }
  const onFindRequestedRef = useRef(onFindRequested)
  onFindRequestedRef.current = onFindRequested
  const onFocusAddressRequestedRef = useRef(onFocusAddressRequested)
  onFocusAddressRequestedRef.current = onFocusAddressRequested
  const onZoomRequestedRef = useRef(onZoomRequested)
  onZoomRequestedRef.current = onZoomRequested

  const updateArea = useSetAtom(updateBrowserAreaAtom)
  const removeArea = useSetAtom(removeBrowserAreaAtom)
  const flashTab = useSetAtom(flashBrowserAreaTabAtom)
  const clearFlash = useSetAtom(clearBrowserAreaFlashAtom)
  const setControlMode = useSetAtom(browserAreaControlModeAtom)
  const setControlActive = useSetAtom(browserAreaControlActiveAtom)
  const beginDrag = useSetAtom(beginBrowserAreaTabDragAtom)
  const previewDrag = useSetAtom(previewBrowserAreaTabDragAtom)
  const endDrag = useSetAtom(endBrowserAreaTabDragAtom)

  // Flash timers, keyed by workspace + session + tab (two areas can flash the
  // same tab id in different workspaces). The record keeps the area key so
  // unmount can also drop the marks themselves from the mirror (U4a r1 m6).
  const flashTimersRef = useRef(new Map<string, { timeout: ReturnType<typeof setTimeout>; areaKey: string; tabId: string }>())
  useEffect(() => {
    const timers = flashTimersRef.current
    return () => {
      for (const record of timers.values()) {
        clearTimeout(record.timeout)
        // The marks live in the module-level mirror — a hook that flashed and
        // went away must not leave them lit forever.
        storeRef.current.set(clearBrowserAreaFlashAtom, { key: record.areaKey, tabId: record.tabId })
      }
      timers.clear()
    }
  }, [])

  /**
   * Whether THIS renderer can host the take-over / stop UI (decision L): the
   * area API exists AND the `setBrowserControl` entry is reachable AND the
   * server exposes the `sessions:browserControl` RPC. An old server answers
   * `isChannelAvailable` false (a build without the entry fails the first
   * check) → the badge menu grays out and `SET_CONTROL_SUPPORTED false` is
   * reported.
   */
  const controlSupported = useCallback((): boolean => {
    const electronApi = typeof window !== 'undefined' ? window.electronAPI : undefined
    if (!electronApi?.browserArea?.setControlSupported) return false
    if (!getBrowserControlFn()) return false
    try {
      return !!electronApi.isChannelAvailable?.(RPC_CHANNELS.sessions.BROWSER_CONTROL)
    } catch {
      return false
    }
  }, [])

  // Initial mirror + broadcast subscriptions. A missing `browserArea` (webui)
  // installs nothing and the actions below degrade to no-ops.
  useEffect(() => {
    const api = window.electronAPI?.browserArea
    if (!api) return

    // The support report fires on mount, before list() resolves — when a
    // mirror for the CURRENT session first appears (seed or broadcast),
    // record what this renderer reported so the badge menu reflects it.
    const markSupportedIfCurrent = (info: BrowserAreaInfo) => {
      const { currentSessionId: sid } = contextRef.current
      if (!sid || info.sessionId !== sid) return
      storeRef.current.set(browserAreaControlSupportedAtom, {
        key: areaKey(info.workspaceId, info.sessionId),
        supported: controlSupported(),
      })
    }

    let disposed = false
    void api.list().then((areas) => {
      if (disposed) return
      const { activeWorkspaceId: l, remoteWorkspaceId: r } = contextRef.current
      for (const info of areas) {
        if (areaTargetsContext(info.workspaceId, l, r)) {
          updateArea(info)
          markSupportedIfCurrent(info)
        }
      }
    }).catch(() => {})

    const offState = api.onStateChanged((info) => {
      const { activeWorkspaceId: l, remoteWorkspaceId: r } = contextRef.current
      if (!areaTargetsContext(info.workspaceId, l, r)) return
      updateArea(info)
      markSupportedIfCurrent(info)
    })

    const offRemoved = api.onRemoved((payload) => {
      const { activeWorkspaceId: l, remoteWorkspaceId: r } = contextRef.current
      if (!areaTargetsContext(payload.workspaceId, l, r)) return
      removeArea(payload)
    })

    const offFlash = api.onFlashTab((payload) => {
      const { activeWorkspaceId: l, remoteWorkspaceId: r } = contextRef.current
      if (!areaTargetsContext(payload.workspaceId, l, r)) return
      flashTab(payload)
      // Spec D8: the mark is an attention ping — expire it on a timer.
      const areaKeyOfFlash = areaKey(payload.workspaceId, payload.sessionId)
      const timerKey = `${payload.workspaceId ?? ''}\u0000${payload.sessionId}\u0000${payload.tabId}`
      const timers = flashTimersRef.current
      clearTimeout(timers.get(timerKey)?.timeout)
      timers.set(timerKey, {
        timeout: setTimeout(() => {
          timers.delete(timerKey)
          clearFlash({ key: areaKeyOfFlash, tabId: payload.tabId })
        }, BROWSER_AREA_FLASH_MS),
        areaKey: areaKeyOfFlash,
        tabId: payload.tabId,
      })
    })

    // U3a: the session's browser-control mode. The payload's workspace id is
    // the HOSTING server's id (local `L` or remote `R`) — matching either
    // context id is the same contract as the browserPane stream.
    const offControl = api.onControlChanged((payload) => {
      const { activeWorkspaceId: l, remoteWorkspaceId: r } = contextRef.current
      if (!areaTargetsContext(payload.workspaceId, l, r)) return
      setControlMode(payload)
    })

    // POO-265 U7 (decision J): an area shortcut (⌘F / ⌘L) fired on one of the
    // area's webContents — the host that renders THIS area reacts. The
    // callbacks stay off stale closures through the option refs below.
    const offFind = api.onFindRequested?.((payload) => {
      const { activeWorkspaceId: l, remoteWorkspaceId: r, currentSessionId: sid } = contextRef.current
      if (!areaTargetsContext(payload.workspaceId, l, r)) return
      if (payload.sessionId === sid) onFindRequestedRef.current?.(payload.sessionId)
    }) ?? (() => {})
    const offFocusAddress = api.onFocusAddressRequested?.((payload) => {
      const { activeWorkspaceId: l, remoteWorkspaceId: r, currentSessionId: sid } = contextRef.current
      if (!areaTargetsContext(payload.workspaceId, l, r)) return
      if (payload.sessionId === sid) onFocusAddressRequestedRef.current?.(payload.sessionId)
    }) ?? (() => {})
    // POO-585 (plan §2.4): the zoom nudge carries the same dual-id envelope as
    // the find nudge — one subscription per renderer, session-filtered here,
    // target resolution left to the carrier's registry callback.
    const offZoomRequested = api.onZoomRequested?.((payload) => {
      const { activeWorkspaceId: l, remoteWorkspaceId: r, currentSessionId: sid } = contextRef.current
      if (!areaTargetsContext(payload.workspaceId, l, r)) return
      if (payload.sessionId === sid) onZoomRequestedRef.current?.(payload)
    }) ?? (() => {})

    // U1b: the assistant tab's control state rides the browserPane stream.
    // Area tabs carry `role: 'agent'`; the area's ACTIVE TAB never comes from
    // this stream (U1b r2: `activeInArea` is single-workspace only — the U2
    // `BrowserAreaInfo.activeTabId` rules).
    //
    // U3b r1 M4 holding contract: the pane snapshot carries `agentControlMode`
    // ONLY while the assistant holds the tab this round — its presence is the
    // holding truth (`active: true`) and its value is the mode. Old snapshots
    // without the field degrade to the desktop `agentControlActive` flag; the
    // mode then keeps coming from the CONTROL_CHANGED broadcast (untouched).
    const paneApi = window.electronAPI?.browserPane
    const offPaneState = paneApi?.onStateChanged?.((raw: BrowserInstanceInfo) => {
      const info = raw as PaneSnapshotWithControlMode
      if (info.role !== 'agent') return
      const sessionId = info.boundSessionId ?? info.ownerSessionId
      if (!sessionId) return
      const { activeWorkspaceId: l, remoteWorkspaceId: r } = contextRef.current
      if (!areaTargetsContext(info.workspaceId, l, r)) return
      if (info.agentControlMode !== undefined) {
        setControlActive({ workspaceId: info.workspaceId, sessionId, active: true })
        // The mode payload carries the hosting server's id (non-null by
        // contract); a workspace-less legacy snapshot cannot disambiguate
        // same-id sessions, so its mode stays with the broadcast.
        if (info.workspaceId != null) {
          setControlMode({ workspaceId: info.workspaceId, sessionId, mode: info.agentControlMode })
        }
      } else {
        setControlActive({ workspaceId: info.workspaceId, sessionId, active: info.agentControlActive })
      }
    }) ?? (() => {})

    return () => {
      disposed = true
      offState()
      offRemoved()
      offFlash()
      offControl()
      offFind()
      offFocusAddress()
      offZoomRequested()
      offPaneState()
    }
  }, [updateArea, removeArea, flashTab, clearFlash, setControlMode, setControlActive, controlSupported])

  // Decision L: report take-over UI support for the CURRENT conversation so
  // Main (isControlSupported) can gray U3b-side affordances for old servers.
  useEffect(() => {
    if (!currentSessionId) return
    const api = window.electronAPI?.browserArea
    if (!api?.setControlSupported) return
    const supported = controlSupported()
    void api.setControlSupported({ sessionId: currentSessionId, supported }).catch(() => {})
    const { activeWorkspaceId: l, remoteWorkspaceId: r } = contextRef.current
    const mirror = resolveSessionArea(storeRef.current.get(browserAreaMirrorsAtom), currentSessionId, l, r)
    if (mirror) {
      storeRef.current.set(browserAreaControlSupportedAtom, { key: areaKey(mirror.info.workspaceId, mirror.info.sessionId), supported })
    }
  }, [currentSessionId, activeWorkspaceId, remoteWorkspaceId, controlSupported])

  // --- actions (stable references; no-op without the area API) -------------

  const callArea = useCallback(async <T,>(fn: (api: NonNullable<typeof window.electronAPI>['browserArea']) => Promise<T>): Promise<T | null> => {
    const api = window.electronAPI?.browserArea
    if (!api) return null
    try {
      return await fn(api)
    } catch {
      // Coded bridge errors (ownership, unknown tab) are Main's truth; the
      // mirror is corrected by the next broadcast. Callers decide on UX.
      return null
    }
  }, [])

  const openUrl = useCallback((sessionId: string, url: string, activation?: 'active' | 'background') =>
    callArea((api) => api.openUrl({ sessionId, url, ...(activation && { activation }) })), [callArea])

  const openNewTab = useCallback((sessionId: string) =>
    callArea((api) => api.openNewTab({ sessionId })), [callArea])

  const activateTab = useCallback((sessionId: string, tabId: string) =>
    callArea((api) => api.activateTab({ sessionId, tabId })), [callArea])

  const closeTab = useCallback((sessionId: string, tabId: string) =>
    callArea((api) => api.closeTab({ sessionId, tabId })), [callArea])

  const restoreClosedTab = useCallback((sessionId: string) =>
    callArea((api) => api.restoreClosedTab({ sessionId })), [callArea])

  const moveTab = useCallback((sessionId: string, tabId: string, toIndex: number) =>
    callArea((api) => api.moveTab({ sessionId, tabId, toIndex })), [callArea])

  const setCollapsed = useCallback((sessionId: string, collapsed: boolean) =>
    callArea((api) => api.setCollapsed({ sessionId, collapsed })), [callArea])

  // POO-265 U6: the independent-window carrier.
  const popOut = useCallback((sessionId: string, manual: boolean) =>
    callArea((api) => api.popOut({ sessionId, manual })), [callArea])
  const returnToSidebar = useCallback((sessionId: string) =>
    callArea((api) => api.returnToSidebar({ sessionId })), [callArea])
  const focusPopout = useCallback((sessionId: string) =>
    callArea((api) => api.focusPopout({ sessionId })), [callArea])

  const setActiveSession = useCallback(async (sessionId: string) => {
    await callArea((api) => api.setActiveSession({ sessionId }))
  }, [callArea])

  const setAreaFocus = useCallback(async (sessionId: string, focused: boolean) => {
    await callArea((api) => api.setAreaFocus({ sessionId, focused }))
    const { activeWorkspaceId: l, remoteWorkspaceId: r } = contextRef.current
    const mirror = resolveSessionArea(storeRef.current.get(browserAreaMirrorsAtom), sessionId, l, r)
    if (mirror) {
      storeRef.current.set(browserAreaFocusAtom, { key: areaKey(mirror.info.workspaceId, mirror.info.sessionId), focused })
    }
  }, [callArea])

  const setControlSupported = useCallback(async (sessionId: string, supported: boolean) => {
    await callArea((api) => api.setControlSupported({ sessionId, supported }))
    const { activeWorkspaceId: l, remoteWorkspaceId: r } = contextRef.current
    const mirror = resolveSessionArea(storeRef.current.get(browserAreaMirrorsAtom), sessionId, l, r)
    if (mirror) {
      storeRef.current.set(browserAreaControlSupportedAtom, { key: areaKey(mirror.info.workspaceId, mirror.info.sessionId), supported })
    }
  }, [callArea])

  const browserControlMode = useCallback(async (sessionId: string, mode: AgentBrowserControlMode): Promise<AgentBrowserControlMode | null> => {
    const setBrowserControl = getBrowserControlFn()
    if (!setBrowserControl) return null
    try {
      const result = await setBrowserControl(sessionId, mode)
      return result?.mode ?? null
    } catch {
      return null
    }
  }, [])

  const takeOver = useCallback((sessionId: string) => browserControlMode(sessionId, 'taken_over'), [browserControlMode])
  const handBack = useCallback((sessionId: string) => browserControlMode(sessionId, 'none'), [browserControlMode])
  const stop = useCallback((sessionId: string) => browserControlMode(sessionId, 'stopped'), [browserControlMode])

  // U4b r1 M1: the controls object must be referentially STABLE across renders
  // of the caller. AppShell carries two load-bearing identity assumptions: the
  // `setActiveSession` effect keys on `browserArea` (an unstable identity
  // re-fired the IPC on EVERY shell render of the same session) and the
  // AppShellContext value memo lists `browserArea` as a dependency (an
  // unstable identity rebuilt the context — re-rendering every
  // `useAppShellContext()` consumer — each render). Every action above is a
  // `useCallback` over stable inputs (they take the session id as a parameter
  // and read context through refs), so this memo never invalidates within a
  // mount; a render is not a genuine input of the returned object.
  return useMemo(() => ({
    openUrl,
    openNewTab,
    activateTab,
    closeTab,
    restoreClosedTab,
    moveTab,
    setCollapsed,
    popOut,
    returnToSidebar,
    focusPopout,
    setActiveSession,
    setAreaFocus,
    setControlSupported,
    takeOver,
    handBack,
    stop,
  }), [openUrl, openNewTab, activateTab, closeTab, restoreClosedTab, moveTab, setCollapsed, setActiveSession, setAreaFocus, setControlSupported, takeOver, handBack, stop])
}
