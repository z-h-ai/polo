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
 * The canvas app itself is mirrored through `BrowserAreaTabInfo.app`
 * (Main-validated bundle identity); the derived canvas-pane atoms read it —
 * this component no longer writes any atom. A popped-out canvas (U6) keeps
 * focusing through the legacy `canvasPane.focus`.
 */

import { useCallback, useEffect } from 'react'
import { useStore } from 'jotai'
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
} from '@polo-ai/ui/chat/GenUiAppCard'
import { browserAreaCanvasTabId } from '@polo-ai/shared/protocol'
import { canvasPaneAppAtomFamily, canvasPanePopoutAtomFamily } from '@/atoms/canvas-pane'

export function GenUiCanvasBridge({ onPresented }: { onPresented?: () => void } = {}) {
  // The ambient jotai store, NOT getDefaultStore(): the derived canvas atoms
  // resolve against the <JotaiProvider> context store, same as every reader
  // under AppShell — a default-store read would land in a different store.
  const store = useStore()
  const handleFocus = useCallback((request: GenUiAppCanvasFocusRequest) => {
    if (!request.sessionId || !request.appId) return
    const existing = store.get(canvasPaneAppAtomFamily(request.sessionId))
    if (!existing || existing.appId !== request.appId) return
    // U6: a popped-out canvas keeps its window focus; otherwise the canvas
    // TAB is the surface — switch to it (the area's open orchestration
    // already expanded the pane when it was created).
    if (store.get(canvasPanePopoutAtomFamily(request.sessionId))) {
      void window.electronAPI?.canvasPane?.focus(request.sessionId)
      return
    }
    void window.electronAPI?.browserArea?.activateTab({ sessionId: request.sessionId, tabId: browserAreaCanvasTabId(request.sessionId) })
    onPresented?.()
  }, [store, onPresented])

  const handleOpen = useCallback((request: GenUiAppCanvasOpenRequest) => {
    if (!request.sessionId || !request.appId || !request.indexPath) return
    // Main creates or switches the canvas tab and mirrors the app back; the
    // broadcast drives the derived atoms, so no local atom write here.
    void window.electronAPI?.browserArea?.openCanvasTab({
      sessionId: request.sessionId,
      app: { appId: request.appId, title: request.title, indexPath: request.indexPath, version: request.version },
    })
    // Card reconciliation (placeholder strip vs inline webview) still keys on
    // the state broadcast — an optimistic announce keeps cards in sync even
    // before the area broadcast round-trips.
    dispatchGenUiAppCanvasState({ sessionId: request.sessionId, appId: request.appId })
  }, [])

  const handleClose = useCallback((request: GenUiAppCanvasCloseRequest) => {
    if (!request.sessionId || !request.appId) return
    // Only the app actually hosted by the tab may close it — a stale card
    // for a different app cannot clobber the tab (same guard as the pane
    // era). Main asks for confirmation while the AI is using the canvas.
    const current = store.get(canvasPaneAppAtomFamily(request.sessionId))
    if (!current || current.appId !== request.appId) return
    void window.electronAPI?.browserArea?.closeTab({ sessionId: request.sessionId, tabId: browserAreaCanvasTabId(request.sessionId) })
  }, [store])

  const handleQuery = useCallback((query: GenUiAppCanvasQuery) => {
    if (!query.sessionId) return
    const current = store.get(canvasPaneAppAtomFamily(query.sessionId))
    dispatchGenUiAppCanvasState({ sessionId: query.sessionId, appId: current?.appId ?? null })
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
