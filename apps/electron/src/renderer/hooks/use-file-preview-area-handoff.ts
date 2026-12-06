/**
 * POO-265 — the file-preview → browser-area handoff (long-term rule:
 * presentation-triggered edge).
 *
 * Spec D3 keeps the pane priority「file preview > area」while a preview is
 * visible (RightSidebarPane). The area reclaims the right pane when it is
 * PRESENTED anew: this hook baselines the conversation's area-mirror
 * signature `(tabs.length, activeTabId, collapsed)` at the moment the preview
 * becomes visible, and any later signature change while the area is now open
 * and not collapsed hides the preview ONCE — an edge covers the area
 * appearing (closed → open), re-expanding (collapsed → expanded), a tab being
 * added, and the active tab switching. Collapse is NOT an edge (a collapsed
 * area does not want the pane), so expand → collapse stays silent while
 * collapse → expand fires exactly once.
 *
 * A preview the fallback flow itself opened is safe: while the preview is not
 * visible the baseline is dropped, so the next visible frame re-baselines at
 * the CURRENT signature instead of instantly hiding — only a later mirror
 * change yields the pane.
 *
 * Data source is AppShell's existing area mirror (the useBrowserAreaSync-fed
 * atoms; AppShell passes the same resolved facts it already derives
 * `sessionAreaOpen` from) — deliberately no new subscriptions. No dependency
 * array: the edge invariant is re-checked on every render (a no-op once the
 * edge is consumed).
 */

import { useEffect, useRef } from 'react'

/** The conversation's area-mirror signature at a moment in time. */
export interface FilePreviewAreaHandoffSignature {
  tabCount: number
  activeTabId: string | null
  collapsed: boolean
}

export function useFilePreviewAreaHandoff(input: {
  filePreviewVisible: boolean
  /**
   * The conversation's area is presented right now: open (has tabs) and not
   * collapsed (AppShell's `sessionAreaOpen`).
   */
  areaPresented: boolean
  /** The area mirror signature right now (AppShell's `sessionBrowserArea.info`). */
  areaSignature: FilePreviewAreaHandoffSignature
  onHideFilePreview?: (() => void) | undefined
}): void {
  const inputRef = useRef(input)
  inputRef.current = input
  // The baseline captured when the preview last became visible: the area
  // mirror signature at that moment. Null while the preview is hidden.
  const baselineRef = useRef<FilePreviewAreaHandoffSignature | null>(null)

  useEffect(() => {
    const { filePreviewVisible, areaPresented, areaSignature, onHideFilePreview } = inputRef.current

    if (!filePreviewVisible) {
      // Preview gone → drop the baseline. The next visible frame re-baselines,
      // so a preview the fallback itself opened is not instantly hidden.
      baselineRef.current = null
      return
    }

    const baseline = baselineRef.current
    if (!baseline) {
      // First visible frame: record the baseline, present the preview.
      baselineRef.current = areaSignature
      return
    }

    const changed =
      baseline.tabCount !== areaSignature.tabCount ||
      baseline.activeTabId !== areaSignature.activeTabId ||
      baseline.collapsed !== areaSignature.collapsed
    if (!changed) return

    // Consume the edge either way: one hide per presentation change.
    baselineRef.current = areaSignature
    if (areaPresented) onHideFilePreview?.()
  })
}
