/**
 * GenUiCanvasBridge - Electron-side keeper for the canvas AS AN AREA TAB
 * (POO-115 pane origin; POO-265 U5 rewires it onto the browser area).
 *
 * packages/ui's GenUiAppCard dispatches `craft:*-genui-canvas` CustomEvents
 * (it lives below this tree but cannot import renderer state without a
 * package cycle — same decoupling as the pin/publish bridges). This bridge:
 *
 * - open / focus: `browserArea.openCanvasTab` (open) or `activateTab`
 *   (focus) — Main creates-or-switches the conversation's `kind:'canvas'`
 *   tab and runs the open orchestration (expand + activate for the current
   * conversation; mirror-only otherwise). ONE canvas app per conversation is
 *   Main's rule now: a newer app replaces the older bundle on the same tab.
 * - close: `browserArea.closeTab(sessionId, canvas tab id)` (Plan decision
 *   I) — Main owns the 「AI 正在使用的画布标签页」 close confirmation.
 * - query: freshly mounted cards replay the current state from the AREA
 *   mirror (the derived atom in atoms/canvas-pane.ts) without changing it.
 *
 * - reconcile (U5 r1, review M2): the AREA mirror is the truth for the
 *   cards' placeholder ↔ inline reconciliation. This bridge subscribes to
 *   `browserAreaMirrorsAtom` and broadcasts `craft:genui-canvas-state`
 *   whenever a session's canvas app changes in the mirror — including the
 *   flip back to `null` when the tab closes (tab strip ✕ / ⌘W / area
 *   removal / session teardown). The open path announces only AFTER the RPC
 *   succeeds (the old unconditional optimistic announce stranded the card on
 *   the placeholder strip whenever Main refused the open); a failed open
 *   rolls the card back to the mirror truth and toasts.
 *
 * The canvas app itself is mirrored through `BrowserAreaTabInfo.app`
 * (Main-validated bundle identity); the derived canvas-pane atoms read it —
 * this component no longer writes any atom. A popped-out canvas (U6) keeps
 * focusing through the legacy `canvasPane.focus`.
 */

import { useCallback, useEffect, useRef } from 'react'
import { useStore } from 'jotai'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import {
  GENUI_APP_CANVAS_CLOSE_EVENT,
  GENUI_APP_CANVAS_FOCUS_EVENT,
  GENUI_APP_CANVAS_OPEN_EVENT,
  GENUI_APP_CANVAS_QUERY_EVENT,
  dispatchGenUiAppCanvasState,
  type GenUiAppCanvasCloseRequest,
  type GenUiAppCanvasFocusRequest,
  type GenUiAppCanvasOpenRequest,
  type GenUiAppCanvasQuery,
  type GenUiAppCanvasState,
} from '@polo-ai/ui/chat/GenUiAppCard'
import { browserAreaCanvasTabId } from '@polo-ai/shared/protocol'
import { browserAreaMirrorsAtom, resolveSessionArea } from '@/atoms/browser-area'
import { canvasPaneAppAtomFamily, canvasPanePopoutAtomFamily, canvasTabOfArea } from '@/atoms/canvas-pane'

export function GenUiCanvasBridge({ onPresented }: { onPresented?: () => void } = {}) {
  const { t } = useTranslation()
  // The ambient jotai store, NOT getDefaultStore(): the derived canvas atoms
  // resolve against the <JotaiProvider> context store, same as every reader
  // under AppShell — a default-store read would land in a different store.
  const store = useStore()
  const handleFocus = useCallback((request: GenUiAppCanvasFocusRequest) => {
    if (!request.sessionId || !request.appId) return
    const existing = store.get(canvasPaneAppAtomFamily(request.sessionId))
    if (!existing || existing.appId !== request.appId) return
    // U6: a popped-out canvas keeps its window focus; otherwise the canvas
    // TAB is the surface.
    if (store.get(canvasPanePopoutAtomFamily(request.sessionId))) {
      void window.electronAPI?.canvasPane?.focus(request.sessionId).catch(() => {})
      return
    }
    // U5 r1 (review M3): 「在画布中显示」 must SHOW the canvas. A COLLAPSED
    // area stays 0-width after `activateTab` (activation never touches
    // `collapsed`, Spec D4 — tabs stay alive while collapsed), so expand
    // first — the same thing the open orchestration
    // (`expandAndActivateForCurrentSession`) and the baseline
    // `presentSidebar` did. Main re-broadcasts the area, so the mirror agrees.
    if (resolveSessionArea(store.get(browserAreaMirrorsAtom), request.sessionId, null, null)?.info.collapsed) {
      void window.electronAPI?.browserArea?.setCollapsed({ sessionId: request.sessionId, collapsed: false }).catch(() => {})
    }
    void window.electronAPI?.browserArea?.activateTab({ sessionId: request.sessionId, tabId: browserAreaCanvasTabId(request.sessionId) }).catch(() => {})
    onPresented?.()
  }, [store, onPresented])

  const handleOpen = useCallback((request: GenUiAppCanvasOpenRequest) => {
    if (!request.sessionId || !request.appId || !request.indexPath) return
    // Main creates or switches the canvas tab and mirrors the app back; the
    // broadcast drives the derived atoms, so no local atom write here.
    // U5 r1 (review M2): the card reconciliation announce fires only AFTER
    // the RPC succeeds — announcing optimistically stranded the card on the
    // placeholder strip whenever Main refused the open (identity gate, AI
    // confirmation races). A failure flips the card back to the mirror
    // truth and toasts, so the inline webview entry never disappears.
    window.electronAPI?.browserArea?.openCanvasTab({
      sessionId: request.sessionId,
      app: { appId: request.appId, title: request.title, indexPath: request.indexPath, version: request.version },
    })
      .then(() => {
        dispatchGenUiAppCanvasState({ sessionId: request.sessionId, appId: request.appId })
      })
      .catch(() => {
        // Roll back to the authoritative mirror state (null when nothing is
        // hosted; an already-hosted app keeps ITS cards on the placeholder).
        const current = store.get(canvasPaneAppAtomFamily(request.sessionId))
        dispatchGenUiAppCanvasState({ sessionId: request.sessionId, appId: current?.appId ?? null })
        toast.error(t('genui.app.openCanvasFailed'))
      })
  }, [store, t])

  const handleClose = useCallback((request: GenUiAppCanvasCloseRequest) => {
    if (!request.sessionId || !request.appId) return
    // Only the app actually hosted by the tab may close it — a stale card
    // for a different app cannot clobber the tab (same guard as the pane
    // era). Main asks for confirmation while the AI is using the canvas.
    const current = store.get(canvasPaneAppAtomFamily(request.sessionId))
    if (!current || current.appId !== request.appId) return
    void window.electronAPI?.browserArea?.closeTab({ sessionId: request.sessionId, tabId: browserAreaCanvasTabId(request.sessionId) }).catch(() => {})
  }, [store])

  const handleQuery = useCallback((query: GenUiAppCanvasQuery) => {
    if (!query.sessionId) return
    const current = store.get(canvasPaneAppAtomFamily(query.sessionId))
    dispatchGenUiAppCanvasState({ sessionId: query.sessionId, appId: current?.appId ?? null })
  }, [store])

  // U5 r1 (review M2): mirror → cards reconciliation. The renderer's mirror
  // map only ever holds THIS renderer's workspaces (U2 dual-id filter), so a
  // bare session-id key is unambiguous here. Diffing against the previous
  // snapshot keeps the broadcast to actual changes — including the session's
  // app disappearing (tab closed / area removed → `appId: null`).
  const lastCanvasAppsRef = useRef(new Map<string, string>())
  useEffect(() => {
    const sync = () => {
      const current = new Map<string, string>()
      for (const mirror of store.get(browserAreaMirrorsAtom).values()) {
        const canvas = canvasTabOfArea(mirror)
        if (canvas) current.set(mirror.info.sessionId, canvas.app.appId)
      }
      const previous = lastCanvasAppsRef.current
      for (const [sessionId, appId] of current) {
        if (previous.get(sessionId) !== appId) dispatchGenUiAppCanvasState({ sessionId, appId } satisfies GenUiAppCanvasState)
      }
      for (const [sessionId, appId] of previous) {
        if (!current.has(sessionId)) dispatchGenUiAppCanvasState({ sessionId, appId: null })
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
      listen<GenUiAppCanvasCloseRequest>(GENUI_APP_CANVAS_CLOSE_EVENT, handleClose),
      listen<GenUiAppCanvasQuery>(GENUI_APP_CANVAS_QUERY_EVENT, handleQuery),
    ]
    return () => unlisten.forEach((fn) => fn())
  }, [handleClose, handleOpen, handleQuery, handleFocus])

  return null
}
