/**
 * GenUiCanvasBridge - Electron-side keeper for GenUI apps as RIGHT-PANE TABS
 * (POO-115 pane origin; POO-265 U5 rewired it onto the browser area; POO-341
 * made it ONE TAB PER APP).
 *
 * packages/ui's GenUiAppCard dispatches `craft:*-genui-canvas` CustomEvents
 * (it lives below this tree but cannot import renderer state without a
 * package cycle — same decoupling as the save/publish bridges). This bridge:
 *
 * - open / focus: `browserArea.openCanvasTab` (open) or `activateTab`
 *   (focus) — Main creates-or-switches THAT APP's `kind:'canvas'` tab and
 *   runs the open orchestration (expand + activate for the current
 *   conversation; mirror-only otherwise). A conversation may host SEVERAL
 *   apps side by side (POO-341 Q3-A): opening a second app adds a second
 *   tab, and opening an app that already has a tab only switches to it.
 *   Closing an app tab has NO card-dispatched path since U9 (the old
 *   `craft:close-genui-canvas` listener had no product dispatcher after the
 *   U7 merge — tab strip ✕ / ⌘W / session teardown go through
 *   `browserArea.closeTab` in Main directly, which owns the 「AI 正在使用」
 *   close confirmation); the reconcile block below is what flips the cards
 *   back when an app tab closes through any of those routes.
 * - query: freshly mounted cards replay the current state from the AREA
 *   mirror — one replay PER app that has a tab — without changing it.
 *
 * - reconcile (U5 r1, review M2): the AREA mirror is the truth for the
 *   cards' placeholder ↔ inline reconciliation. This bridge subscribes to
 *   `browserAreaMirrorsAtom` and broadcasts `craft:genui-canvas-state` for
 *   every app whose "has a tab" fact changed — `open: true` when a tab is
 *   added, `open: false` when it closes (tab strip ✕ / ⌘W / area removal /
 *   session teardown). The open path announces only AFTER the RPC succeeds
 *   (the old unconditional optimistic announce stranded the card on the
 *   placeholder strip whenever Main refused the open); a failed open rolls
 *   the card back to the mirror truth and toasts.
 *
 * The app bundle itself is mirrored through `BrowserAreaTabInfo.app`
 * (Main-validated identity); the derived canvas-pane atoms read it — this
 * component no longer writes any atom. A popped-out area (U6) keeps focusing
 * through the legacy `canvasPane.focus`, now addressed per app.
 */

import { useCallback, useEffect, useRef } from 'react'
import { useStore } from 'jotai'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import {
  GENUI_APP_CANVAS_FOCUS_EVENT,
  GENUI_APP_CANVAS_OPEN_EVENT,
  GENUI_APP_CANVAS_QUERY_EVENT,
  dispatchGenUiAppCanvasState,
  type GenUiAppCanvasFocusRequest,
  type GenUiAppCanvasOpenRequest,
  type GenUiAppCanvasQuery,
  type GenUiAppCanvasState,
} from '@polo-ai/ui/chat/GenUiAppCard'
import { browserAreaMirrorsAtom, resolveSessionArea } from '@/atoms/browser-area'
import { canvasPanePopoutAtomFamily, canvasTabsOfArea } from '@/atoms/canvas-pane'

export function GenUiCanvasBridge({ onPresented }: { onPresented?: () => void } = {}) {
  const { t } = useTranslation()
  // The ambient jotai store, NOT getDefaultStore(): the derived canvas atoms
  // resolve against the <JotaiProvider> context store, same as every reader
  // under AppShell — a default-store read would land in a different store.
  const store = useStore()
  const handleFocus = useCallback((request: GenUiAppCanvasFocusRequest) => {
    if (!request.sessionId || !request.appId) return
    // POO-341: locate THIS app's tab by (sessionId, appId) in the mirror —
    // the active tab may be a different app's tab or a web tab; switching
    // must not depend on what is on screen right now.
    const mirror = resolveSessionArea(store.get(browserAreaMirrorsAtom), request.sessionId, null, null)
    const tab = canvasTabsOfArea(mirror).find((candidate) => candidate.app.appId === request.appId)
    if (!tab) return
    // U6: a popped-out app keeps its window focus; otherwise the app TAB is
    // the surface.
    if (store.get(canvasPanePopoutAtomFamily(request.sessionId))) {
      void window.electronAPI?.canvasPane?.focus(request.sessionId, request.appId).catch(() => {})
      return
    }
    // U5 r1 (review M3): 「在右侧显示」 must SHOW the app. A COLLAPSED
    // area stays 0-width after `activateTab` (activation never touches
    // `collapsed`, Spec D4 — tabs stay alive while collapsed), so expand
    // first — the same thing the open orchestration
    // (`expandAndActivateForCurrentSession`) and the baseline
    // `presentSidebar` did. Main re-broadcasts the area, so the mirror agrees.
    if (mirror?.info.collapsed) {
      void window.electronAPI?.browserArea?.setCollapsed({ sessionId: request.sessionId, collapsed: false }).catch(() => {})
    }
    void window.electronAPI?.browserArea?.activateTab({ sessionId: request.sessionId, tabId: tab.id }).catch(() => {})
    onPresented?.()
  }, [store, onPresented])

  const handleOpen = useCallback((request: GenUiAppCanvasOpenRequest) => {
    if (!request.sessionId || !request.appId || !request.indexPath) return
    // Main creates or switches THAT APP's tab and mirrors the app back; the
    // broadcast drives the derived atoms, so no local atom write here.
    // U5 r1 (review M2): the card reconciliation announce fires only AFTER
    // the RPC succeeds — announcing optimistically stranded the card on the
    // placeholder strip whenever Main refused the open (identity gate, AI
    // confirmation races). A failure flips the card back to the mirror
    // truth (this app may already have had a tab — then it stays open) and
    // toasts, so the inline webview entry never disappears.
    window.electronAPI?.browserArea?.openCanvasTab({
      sessionId: request.sessionId,
      app: { appId: request.appId, title: request.title, indexPath: request.indexPath, version: request.version },
    })
      .then(() => {
        dispatchGenUiAppCanvasState({ sessionId: request.sessionId, appId: request.appId, open: true })
      })
      .catch(() => {
        // Roll back to the authoritative mirror state for THIS app: an app
        // whose tab already existed keeps its cards on the placeholder, an
        // app without one returns to the inline webview.
        const mirror = resolveSessionArea(store.get(browserAreaMirrorsAtom), request.sessionId, null, null)
        const stillHosted = canvasTabsOfArea(mirror).some((candidate) => candidate.app.appId === request.appId)
        dispatchGenUiAppCanvasState({ sessionId: request.sessionId, appId: request.appId, open: stillHosted })
        toast.error(t('genui.app.openCanvasFailed'))
      })
  }, [store, t])

  const handleQuery = useCallback((query: GenUiAppCanvasQuery) => {
    if (!query.sessionId) return
    // POO-341: one replay PER app that has a tab — every mounted card
    // reconciles against its own app. Apps without a tab get no replay:
    // their cards keep the inline webview (the mount-time default).
    const mirror = resolveSessionArea(store.get(browserAreaMirrorsAtom), query.sessionId, null, null)
    for (const tab of canvasTabsOfArea(mirror)) {
      dispatchGenUiAppCanvasState({ sessionId: query.sessionId, appId: tab.app.appId, open: true })
    }
  }, [store])

  // U5 r1 (review M2) / POO-341: mirror → cards reconciliation. The
  // renderer's mirror map only ever holds THIS renderer's workspaces (U2
  // dual-id filter), so a bare session-id key is unambiguous here. Diffing
  // the SET OF APPS THAT HAVE A TAB against the previous snapshot keeps the
  // broadcast to actual changes — one `open: true` per added app and one
  // `open: false` per removed app (tab closed / area removed / session
  // teardown), so a conversation's other app cards are never touched.
  const lastCanvasAppsRef = useRef(new Map<string, Set<string>>())
  useEffect(() => {
    const sync = () => {
      const current = new Map<string, Set<string>>()
      for (const mirror of store.get(browserAreaMirrorsAtom).values()) {
        const appIds = current.get(mirror.info.sessionId) ?? new Set<string>()
        for (const tab of canvasTabsOfArea(mirror)) appIds.add(tab.app.appId)
        if (appIds.size > 0) current.set(mirror.info.sessionId, appIds)
      }
      const previous = lastCanvasAppsRef.current
      for (const [sessionId, appIds] of current) {
        const before = previous.get(sessionId) ?? new Set<string>()
        for (const appId of appIds) {
          if (!before.has(appId)) dispatchGenUiAppCanvasState({ sessionId, appId, open: true })
        }
        for (const appId of before) {
          if (!appIds.has(appId)) dispatchGenUiAppCanvasState({ sessionId, appId, open: false })
        }
      }
      for (const [sessionId, appIds] of previous) {
        if (current.has(sessionId)) continue
        for (const appId of appIds) dispatchGenUiAppCanvasState({ sessionId, appId, open: false })
      }
      lastCanvasAppsRef.current = current
    }
    sync()
    return store.sub(browserAreaMirrorsAtom, sync)
  }, [store])

  useEffect(() => {
    const listen = <T,>(type: string, handler: (detail: T) => void) => {
      const listener = (event: Event) => {
        const detail = (event as CustomEvent<T>).detail
        if (!detail || typeof detail !== 'object') return
        handler(detail)
      }
      window.addEventListener(type, listener)
      return () => window.removeEventListener(type, listener)
    }
    const unlisten = [
      listen<GenUiAppCanvasFocusRequest>(GENUI_APP_CANVAS_FOCUS_EVENT, handleFocus),
      listen<GenUiAppCanvasOpenRequest>(GENUI_APP_CANVAS_OPEN_EVENT, handleOpen),
      listen<GenUiAppCanvasQuery>(GENUI_APP_CANVAS_QUERY_EVENT, handleQuery),
    ]
    return () => unlisten.forEach((fn) => fn())
  }, [handleOpen, handleQuery, handleFocus])

  return null
}
