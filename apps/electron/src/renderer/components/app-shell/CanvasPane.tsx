/**
 * CanvasPane - the canvas card carriers for GenUI apps (POO-115; POO-265 U5).
 *
 * Since the canvas became an AREA TAB (Spec D10), this file is down to its
 * two carrier pieces — the standalone pane shell (motion width, sash, drag
 * mask) is gone with the 「画布 | 浏览器」 switch strip; the right sidebar
 * hosts the card inside `BrowserAreaContent`'s canvas slot and all pane
 * chrome (tabs, address bar, ⋯ menu) is the area's own:
 *
 * - `CanvasPaneCard` (default): the NATIVE surface — a bounds-reporting div;
 *   Main's CanvasPopupManager mounts its persistent BrowserView carrier over
 *   it (`canvasPane.embed`, same bounds contract as the web tabs). Used by
 *   the right sidebar's canvas slot.
 * - `CanvasPaneCard nativeGuest`: the guest `<webview>` card itself — the
 *   only host of the webview, loaded by the carrier page (canvas-popout.tsx,
 *   canvas-popup-manager.ts). Headerless since U5: the carrier page carries
 *   no header; the tab strip / ⋯ menu own every action (Plan decision I).
 *
 * The webview is the same carrier contract as the inline card — same
 * ephemeral `genui-app-<sessionId>` partition, same bundle file, same
 * UiCardRegistry registration via the shared useGenUiGuestWebview hook — so
 * Main's gate treats it identically.
 */

import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAtomValue } from 'jotai'
import { useTranslation } from 'react-i18next'
import {
  GENUI_APP_CANVAS_FOCUS_EVENT,
  GENUI_SESSION_ID_PATTERN,
  buildGenUiAppSrc,
  createMountNonce,
  getGenUiAppPartition,
  useGenUiGuestWebview,
  type GenUiAppCanvasFocusRequest,
} from '@polo-ai/ui/chat/GenUiAppCard'
import { cn } from '@/lib/utils'
import { type CanvasPaneApp } from '@/atoms/canvas-pane'
import { rightPaneSuspendedAtom } from '@/atoms/right-pane-suspension'

/** One focus-flash highlight, long enough to be caught by an aiming eye. */
const FOCUS_FLASH_MS = 900

/**
 * POO-135: the canvas card WITHOUT a pane shell. POO-265 U5: `nativeGuest`
 * selects the guest-webview card (the popout carrier page); the default is
 * the native surface (bounds reporting for Main's carrier BrowserView) that
 * the right sidebar's canvas slot renders. The pane-era `onPopOut` /
 * `headerActions` props are gone — the canvas has no header buttons of its
 * own anymore (Spec D10); every action lives in the area chrome.
 */
export function CanvasPaneCard({ nativeGuest = false, ...props }: { sessionId: string; app: CanvasPaneApp; nativeGuest?: boolean }) {
  return nativeGuest ? <CanvasGuestCard {...props} /> : <NativeCanvasSurface sessionId={props.sessionId} app={props.app} />
}

/** The carrier renderer and its guest stay alive in Main across surface changes. */
function NativeCanvasSurface({ sessionId, app }: { sessionId: string; app: CanvasPaneApp }) {
  const ref = useRef<HTMLDivElement>(null)
  const { t } = useTranslation()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // POO-196 R3 (D8) → POO-368 U2 multi-source: ANY suspension source (members
  // drawer, hidden surface, project overlay) hides the native view through
  // the existing canvasPane IPC — the instance (and its URL/state) stays
  // alive in Main and the SAME embed is re-issued (no reload) on resume. In
  // the sidebar the content slot ALSO unmounts on suspension (the pane's
  // `{!suspended}` path), whose cleanup runs canvasPane.unembed — the same
  // not-destroyed lifecycle; the hide/resume pair below covers a host that
  // keeps the card mounted through a suspension.
  const suspended = useAtomValue(rightPaneSuspendedAtom)
  const syncRef = useRef<(() => void) | null>(null)
  const lastBoundsRef = useRef('')
  const wasSuspendedRef = useRef<boolean | null>(null)
  useEffect(() => {
    const node = ref.current
    if (!node) return
    let disposed = false, pending = false, blocked = false
    const sync = () => {
      if (disposed || pending || blocked) return
      if (wasSuspendedRef.current === true) return
      const rect = node.getBoundingClientRect()
      // ANY side smaller than 1px is skipped (U4b's pane-open-animation
      // guard, identical to the web slot): during the pane's 0%→width
      // animation the slot legitimately measures width-0/height-full, and
      // an embed with a non-positive side is refused Main-side — a skipped
      // report never mounts the carrier.
      if (rect.width < 1 || rect.height < 1) return
      const bounds = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      const key = JSON.stringify(bounds)
      if (key === lastBoundsRef.current) return
      lastBoundsRef.current = key
      pending = true
      void window.electronAPI.canvasPane.embed(sessionId, app, bounds).then(() => {
        pending = false
        if (!disposed) sync() // Coalesce animation resize events while the request was pending.
      }).catch(() => {
        pending = false
        blocked = true // A failed target waits for the user's explicit Retry attempt.
        if (!disposed) setFailed(true)
      })
    }
    syncRef.current = sync
    const observer = new ResizeObserver(sync)
    observer.observe(node)
    window.addEventListener('resize', sync)
    sync()
    return () => {
      disposed = true
      syncRef.current = null
      observer.disconnect()
      window.removeEventListener('resize', sync)
      // Switching away (tab switch, collapse) UNMOUNTS the carrier view but
      // never destroys it — the guest keeps its state and the same view
      // re-attaches when the canvas tab activates again (U5). POO-341 r1
      // (review Minor-12): the cleanup names THIS component's appId — the
      // session-wide spelling would yield every mounted carrier of the
      // session, so a late cleanup could pull a sibling app's freshly
      // embedded view off the pane.
      void window.electronAPI.canvasPane.unembed(sessionId, app.appId).catch(() => {})
    }
  }, [sessionId, app.appId, app.indexPath, attempt])
  useEffect(() => {
    const was = wasSuspendedRef.current
    wasSuspendedRef.current = suspended
    if (was === null) return // mount: the embed effect above just synced
    if (suspended) {
      // Hide WITHOUT destroying: instanceId, URL and canvas state survive in
      // Main; load count never increases.
      void window.electronAPI?.canvasPane?.hide(sessionId).catch(() => {})
    } else {
      // Resume: clear the bounds memo so the SAME embed is re-issued even
      // though the rect is unchanged.
      lastBoundsRef.current = ''
      syncRef.current?.()
    }
  }, [sessionId, suspended])
  // The pane-era `canvasPanePopoutAtomFamily(...).loadFailed` broadcast is
  // gone with the writable atoms — the embed rejection above is the failure
  // signal now (Main rejects the in-flight embed when the carrier load fails
  // and destroys the entry, so the retry re-creates it).
  return <div ref={ref} data-testid="native-canvas-surface" data-native-surface="true" className="h-full w-full min-h-0">{failed && <div role="alert" className="p-4 text-xs text-muted-foreground"><p>{t('genui.app.loadError')}</p><button type="button" onClick={() => { setFailed(false); setAttempt(n => n + 1) }} className="mt-2 rounded border px-2 py-1">{t('common.retry')}</button></div>}</div>
}

function CanvasGuestCard({ sessionId, app }: {
  sessionId: string
  app: CanvasPaneApp
}) {
  const { t } = useTranslation()
  const webviewRef = React.useRef<HTMLElement | null>(null)
  const [focusing, setFocusing] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  // Per-mount card id (POO-103), same scheme as the inline card — the pane's
  // guest is its own UiCardRegistry entry, not a shadow of the card's.
  const cardId = useMemo(() => `${app.appId}-canvas-${attempt}-${createMountNonce()}`, [app.appId, attempt])
  const partition = useMemo(() => getGenUiAppPartition(sessionId), [sessionId])
  const registration = useMemo(
    () => (GENUI_SESSION_ID_PATTERN.test(sessionId) ? { sessionId, cardId } : null),
    [cardId, sessionId],
  )
  const src = useMemo(() => {
    const base = buildGenUiAppSrc(app.indexPath, '')
    if (!registration) return base
    const params = new URLSearchParams({ poloCard: cardId, poloSession: sessionId })
    return `${base}?${params.toString()}`
  }, [app.indexPath, cardId, registration, sessionId])

  useGenUiGuestWebview({
    webviewRef,
    src,
    partition,
    registration,
    onLoadFailed: useCallback(() => setLoadFailed(true), []),
  })

  // Placeholder → "show in canvas": flash the focus ring for this very app.
  const focusTimerRef = useRef<number | null>(null)
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<GenUiAppCanvasFocusRequest>).detail
      if (!detail || detail.sessionId !== sessionId || detail.appId !== app.appId) return
      setFocusing(true)
      if (focusTimerRef.current != null) window.clearTimeout(focusTimerRef.current)
      focusTimerRef.current = window.setTimeout(() => setFocusing(false), FOCUS_FLASH_MS)
    }
    window.addEventListener(GENUI_APP_CANVAS_FOCUS_EVENT, listener)
    return () => {
      window.removeEventListener(GENUI_APP_CANVAS_FOCUS_EVENT, listener)
      if (focusTimerRef.current != null) window.clearTimeout(focusTimerRef.current)
    }
  }, [app.appId, sessionId])

  // Headerless since U5 (Plan decision I): the carrier page has no header —
  // the guest webview fills the whole surface.
  return (
    <div
      className={cn(
        'h-full w-full min-w-0 flex flex-col overflow-hidden bg-background transition-shadow',
        focusing ? 'ring-2 ring-inset ring-accent/60' : '',
      )}
    >
      {loadFailed ? (
        <div role="alert" className="flex-1 flex flex-col gap-2 items-center justify-center text-[14px] text-muted-foreground/70">
          {t('genui.app.loadError')}
          <button type="button" className="rounded border px-2 py-1" onClick={() => { setLoadFailed(false); setAttempt(value => value + 1) }}>{t('common.retry')}</button>
        </div>
      ) : (
        <webview
          ref={webviewRef as React.RefObject<HTMLElement>}
          src={src}
          partition={partition}
          webpreferences="contextIsolation=yes,nodeIntegration=no,sandbox=yes"
          className="w-full flex-1 min-h-0 bg-white"
        />
      )}
    </div>
  )
}
