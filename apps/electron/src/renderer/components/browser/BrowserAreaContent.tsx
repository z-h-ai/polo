/**
 * POO-265 U4a — the browser area's content slot.
 *
 * Dispatches on the ACTIVE tab kind (truth: U2's `BrowserAreaInfo.activeTabId`
 * / `tabs` — never the browserPane stream's `activeInArea`, which is a
 * single-workspace reference field, U1b r2):
 * - web: the native embed slot. The ResizeObserver measures the slot and
 *   reports bounds through `browserPane.embed` / `setEmbedBounds` (single-tab
 *   embedding; multi-tab occlusion hand-off landed in U4b). A webui renderer
 *   (no `browserPane`) renders the empty slot and reports nothing.
 * - file-html: `FileTabContent` (U8b: the rendered-document embed slot with
 *   the same bounds contract as the web slot, or the built-in viewer; the
 *   「⋯」 menu lives in the nav row — U4a review m12, exactly one).
 * - canvas: the canvas carrier slot (canvas content passed in since U5).
 *
 * Spec D8 layer 2 (U4a r1 M3 semantics): the emphasis ring + `cursor:
 * not-allowed` apply ONLY while the assistant is operating AND the active tab
 * is the assistant's own tab — pass `agentControl` (the mirror object; the
 * component checks `agentControlOperating` + the tab role itself), or the
 * legacy boolean `agentControlActive` (= operating on this tab). A user's
 * web / file / canvas tab is never ringed. The capsule and the click-blocking
 * mask are NATIVE overlays owned by U3b — this DOM deliberately does not
 * duplicate them.
 */

import { forwardRef, useCallback, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { FileTabContent } from './FileTabContent'
import { agentControlOperating, type BrowserAreaAgentControl } from '@/atoms/browser-area'
import { cn } from '@/lib/utils'
import type { BrowserEmbedBounds } from '../../../shared/types'
import type { BrowserAreaTabInfo } from '../../../shared/types'

export type BrowserAreaContentHost = 'sidebar' | 'popout'

export interface BrowserAreaContentProps {
  /** The ACTIVE tab; `null` renders the empty slot. */
  tab: BrowserAreaTabInfo | null
  /** The conversation the area belongs to (embedding is keyed by tab id, kept for host context). */
  sessionId: string
  /**
   * POO-304 (U3): the LOCAL workspace id, passed through to the reference tab
   * contents (project file / fact entry) for the pc* channels. The sidebar
   * passes the area mirror's id; the popout carrier passes its `?workspaceId=`
   * param.
   */
  workspaceId?: string | null
  /**
   * Spec D8 layer 2: the assistant control state — the ring + not-allowed
   * cursor render while `agentControlOperating(agentControl)` is true AND the
   * active tab is the assistant tab. Takes precedence over the legacy boolean.
   */
  agentControl?: BrowserAreaAgentControl | null
  /**
   * Legacy boolean spelling (= operating ON THIS TAB; callers pre-check the
   * role). Kept for backward compatibility — prefer `agentControl`.
   */
  agentControlActive?: boolean
  /** Which host renders the content — the sidebar pane or the U6 standalone window. */
  host?: BrowserAreaContentHost
  /** U5 fills the canvas carrier here (rendered for `kind === 'canvas'`). */
  canvasContent?: React.ReactNode
}

interface EmbedBoundsLike {
  x: number
  y: number
  width: number
  height: number
}

/** Convert a DOMRect into main-window content coordinates (page offset). */
function rectToBounds(rect: DOMRect): EmbedBoundsLike {
  return {
    x: Math.round(rect.x + window.scrollX),
    y: Math.round(rect.y + window.scrollY),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  }
}

export const BrowserAreaContent = forwardRef<HTMLDivElement, BrowserAreaContentProps>(
  function BrowserAreaContent({
    tab,
    sessionId,
    workspaceId,
    agentControl,
    agentControlActive = false,
    host = 'sidebar',
    canvasContent,
  }, ref) {
    const { t } = useTranslation()
    const slotRef = useRef<HTMLDivElement | null>(null)
    const webTabId = tab && tab.kind === 'web' ? tab.id : null
    const boundsReportingRef = useRef(false)

    // U4a r1 M3: the operating visual only ever lands on the assistant's own
    // tab. The object form wins when both spellings arrive.
    const agentLocked = useMemo(
      () => (tab?.role === 'agent') && (agentControl ? agentControlOperating(agentControl) : agentControlActive),
      [tab?.role, agentControl, agentControlActive],
    )

    // Embed + bounds reporting for the single active web tab.
    useEffect(() => {
      const slot = slotRef.current
      const api = window.electronAPI?.browserPane
      if (!webTabId || !api?.embed || !slot) return

      let lastBounds: string | null = null
      const report = () => {
        const bounds = rectToBounds(slot.getBoundingClientRect())
        const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`
        // U4b: skip PARTIAL zero-sizes too. Main parks an area tab on ANY
        // bounds report with a non-positive side (decision A — the container
        // is gone or unmeasured) and a parked tab never re-attaches from a
        // late report; during the pane's open animation the slot legitimately
        // measures width-0/height-full, which must not park the tab (same
        // guard as the legacy embedded container).
        if (key === lastBounds || bounds.width < 1 || bounds.height < 1) return
        lastBounds = key
        void api.setEmbedBounds?.(webTabId, bounds as BrowserEmbedBounds).catch(() => {})
      }

      let disposed = false
      boundsReportingRef.current = true
      // First a bounds report, then the embed — embed(id, bounds) attaches at
      // the right rectangle without a visible jump.
      const initial = rectToBounds(slot.getBoundingClientRect())
      lastBounds = `${initial.x},${initial.y},${initial.width},${initial.height}`
      void (async () => {
        try {
          await api.embed(webTabId, initial as BrowserEmbedBounds)
          if (disposed) return
          report()
        } catch {
          // Main refuses when the tab cannot host (webui / destroyed) — the
          // slot stays a plain div.
        }
      })()

      let observer: ResizeObserver | undefined
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(report)
        observer.observe(slot)
      } else {
        window.addEventListener('resize', report)
      }

      return () => {
        disposed = true
        boundsReportingRef.current = false
        observer?.disconnect()
        window.removeEventListener('resize', report)
        // Hand the slot back when the active web tab changes or unmounts.
        void api.unembed?.(webTabId).catch(() => {})
      }
    }, [webTabId])

    const setSlotRef = useCallback((el: HTMLDivElement | null) => {
      slotRef.current = el
      if (typeof ref === 'function') ref(el)
      else if (ref) (ref as { current: HTMLDivElement | null }).current = el
    }, [ref])

    if (!tab) {
      return (
        <div
          ref={setSlotRef}
          data-testid="browser-area-content-empty"
          className="flex flex-1 items-center justify-center bg-background"
        >
          <span className="text-[13px] text-muted-foreground/60">{t('browserArea.content.empty')}</span>
        </div>
      )
    }

    if (tab.kind === 'file-html') {
      return (
        <FileTabContent tab={tab} host={host} sessionId={sessionId} workspaceId={workspaceId} />
      )
    }

    if (tab.kind === 'canvas') {
      return (
        <div
          ref={setSlotRef}
          data-testid="browser-area-content-canvas"
          // POO-198 probe target, same contract as the web slot: the canvas
          // carrier (CanvasPopupManager's BrowserView) composites over this
          // slot, and useNativePaneOcclusion must see it to yield. The slot
          // content (CanvasPaneCard → NativeCanvasSurface) carries the same
          // marker and drives the actual `canvasPane.embed` bounds reporting
          // with the identical partial-zero-size guard.
          data-native-surface="true"
          className={cn(
            'relative flex-1 bg-background',
            agentLocked && 'ring-1 ring-inset ring-primary/60 cursor-not-allowed',
          )}
        >
          {canvasContent}
        </div>
      )
    }

    // web: the native embed slot (a plain div in webui — no electronAPI).
    // `data-native-surface` marks the DOM placeholder a native view composites
    // over — useNativePaneOcclusion probes exactly these rects (POO-198; the
    // U4b wiring, same contract as the legacy embedded container).
    return (
      <div
        ref={setSlotRef}
        data-testid="browser-area-content-web"
        data-embed-tab-id={webTabId ?? undefined}
        data-native-surface="true"
        aria-disabled={agentLocked || undefined}
        className={cn(
          'relative flex-1 bg-background',
          agentLocked && 'ring-1 ring-inset ring-primary/60 cursor-not-allowed',
        )}
      />
    )
  },
)
