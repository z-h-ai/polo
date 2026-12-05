/**
 * POO-265 U6 — Spec D7 (decision H): the narrow layout carries the
 * conversation's browser area in its standalone window.
 *
 * - NARROW (<768px shell, the same container-width signal that unmounts the
 *   pane): the current conversation's area AUTO pops out if it has tabs and
 *   is not already carried — Main reveals the carrier with `showInactive()`
 *   ONLY, so the main window keeps focus (BROWSER-08). Switching conversations
 *   the AUTO carrier FOLLOWS: the previous session's auto carrier returns to
 *   the pane, the new session's area pops out (companion default 3).
 * - WIDE again: every AUTO carrier of the current conversation returns to the
 *   pane. MANUAL carriers (the 「弹出」 button / the chip) are never touched —
 *   only Main's explicit return paths move them.
 */

import { useEffect, useRef } from 'react'
import { useAtomValue } from 'jotai'
import { browserAreaMirrorsAtom, resolveSessionArea } from '@/atoms/browser-area'
import type { BrowserAreaSyncControls } from './use-browser-area-sync'

export interface UseBrowserAreaNarrowLayoutOptions {
  /** The shell CONTAINER width signal (AppShell's isAutoCompact), not the window frame. */
  isAutoCompact: boolean
  currentSessionId: string | null
  activeWorkspaceId: string | null
  remoteWorkspaceId: string | null
  /** The area action surface (AppShell's / the host page's `useBrowserAreaSync`). */
  sync: Pick<BrowserAreaSyncControls, 'popOut' | 'returnToSidebar'>
}

export function useBrowserAreaNarrowLayout({
  isAutoCompact,
  currentSessionId,
  activeWorkspaceId,
  remoteWorkspaceId,
  sync,
}: UseBrowserAreaNarrowLayoutOptions): void {
  const mirrors = useAtomValue(browserAreaMirrorsAtom)
  // Refs keep the effect off stale closures without re-subscribing.
  const syncRef = useRef(sync)
  syncRef.current = sync
  const contextRef = useRef({ currentSessionId, activeWorkspaceId, remoteWorkspaceId })
  contextRef.current = { currentSessionId, activeWorkspaceId, remoteWorkspaceId }
  // The PREVIOUS session id as of the last effect run — the switch-follow
  // reads it. Updated at the END of the effect (a render-time update would
  // already show the NEW session by the time the effect fires).
  const prevSidRef = useRef<string | null>(null)

  useEffect(() => {
    const sid = currentSessionId
    const prevSid = prevSidRef.current
    prevSidRef.current = sid
    if (!sid) return
    const { activeWorkspaceId: l, remoteWorkspaceId: r } = contextRef.current
    const mirror = resolveSessionArea(mirrors, sid, l, r)
    const popout = mirror?.info.popout ?? null
    const hasTabs = Boolean(mirror && mirror.info.tabs.length > 0)

    if (isAutoCompact) {
      // Switch-follow: the PREVIOUS conversation's AUTO carrier yields (the
      // mirror map keeps every area, so it is still readable after the switch).
      if (prevSid && prevSid !== sid) {
        const prevPopout = resolveSessionArea(mirrors, prevSid, l, r)?.info.popout ?? null
        if (prevPopout && !prevPopout.manual) void syncRef.current.returnToSidebar(prevSid)
      }
      // AUTO pop-out for the current conversation (manual: false — Main must
      // never steal focus on this path).
      if (hasTabs && !popout) void syncRef.current.popOut(sid, false)
    } else if (popout && !popout.manual) {
      // Wide again: only the AUTO carrier returns (Spec D7; manual stays).
      void syncRef.current.returnToSidebar(sid)
    }
  }, [isAutoCompact, currentSessionId, mirrors, activeWorkspaceId, remoteWorkspaceId])
}
