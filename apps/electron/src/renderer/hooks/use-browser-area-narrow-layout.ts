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
 *
 * POO-265 U6 r1 (review M2): the AUTO pop-out fires ONLY on an EDGE — the
 * layout just went narrow, the conversation just gained its first tab while
 * narrow (0 → >0), or the conversation just switched. A carrier that simply
 * VANISHED while narrow is the USER closing it (red traffic light, 「放回主窗口」,
 * the carrier's 「收起」): the area COLLAPSES instead of re-popping out —
 * tabs stay alive, the entry shows the chip, and no window rebuild loop can
 * start. A collapsed area is never auto-popped; the entry click pops it out
 * MANUALLY (AppShell wiring, `popOut(sid, true)`).
 *
 * F7 (final review): the vanish rule must NOT fire for a carrier THIS hook
 * itself returned. The switch-follow yield and the wide-again return are
 * async RPCs — their `popout=null` broadcast can land after the user already
 * switched back (quick A→B→A while narrow), and reading that stale vanishing
 * as a user close collapsed an area nobody closed. Every session this hook
 * asks `returnToSidebar` for is recorded; its subsequent carrier-vanish is
 * consumed as self-triggered and leaves the area expanded.
 *
 * final-fix2: the attribution is bound to the CARRIER INSTANCE — the windowId
 * the session's popout carried at return time. An effect that later observes a
 * DIFFERENT windowId for the session voids the record (BROWSER-08: the
 * wide-again return of W1, then the re-narrow AUTO carrier W2 — the user
 * closing W2 is a user close and must still collapse the area).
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
  sync: Pick<BrowserAreaSyncControls, 'popOut' | 'returnToSidebar' | 'setCollapsed'>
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
  // r1 (review M2) edge bookkeeping for the CURRENT session as of the last
  // effect run: the layout signal, whether the area had tabs, and whether a
  // carrier existed. `prevCompactRef === null` = first run (pre-mount).
  const prevCompactRef = useRef<boolean | null>(null)
  const prevHadTabsRef = useRef(false)
  const prevHadCarrierRef = useRef(false)
  // F7: carrier returns requested BY THIS HOOK (the switch-follow yield of
  // the previous session, the wide-again return), keyed by session and bound
  // to the CARRIER INSTANCE they were issued for — the session's popout
  // windowId at return time ('' when the popout was already gone). A record is
  // consumed once, at the vanishing-carrier check below; an effect observing
  // a DIFFERENT windowId for the session voids it first (final-fix2).
  const selfReturnedSessionsRef = useRef<Map<string, string>>(new Map())

  useEffect(() => {
    const sid = currentSessionId
    const prevSid = prevSidRef.current
    prevSidRef.current = sid
    if (!sid) {
      prevCompactRef.current = isAutoCompact
      prevHadTabsRef.current = false
      prevHadCarrierRef.current = false
      return
    }
    const { activeWorkspaceId: l, remoteWorkspaceId: r } = contextRef.current
    const mirror = resolveSessionArea(mirrors, sid, l, r)
    const popout = mirror?.info.popout ?? null
    const hasTabs = Boolean(mirror && mirror.info.tabs.length > 0)
    const collapsed = Boolean(mirror?.info.collapsed)

    // final-fix2: a self-return record is void once a DIFFERENT carrier
    // instance shows up for the session (BROWSER-08: the wide-again return of
    // W1, then the re-narrow AUTO pop-out of W2) — the new carrier's later
    // vanish is the USER closing it, so the stale record must not eat it.
    const selfReturnedWindowId = selfReturnedSessionsRef.current.get(sid)
    if (selfReturnedWindowId !== undefined && popout != null && String(popout.windowId) !== selfReturnedWindowId) {
      selfReturnedSessionsRef.current.delete(sid)
    }

    if (isAutoCompact) {
      // Switch-follow: the PREVIOUS conversation's AUTO carrier yields (the
      // mirror map keeps every area, so it is still readable after the
      // switch) and the NEW conversation's area pops out (companion default
      // 3) — a session change is its own edge, subject to the same
      // !collapsed rule.
      if (prevSid && prevSid !== sid) {
        const prevPopout = resolveSessionArea(mirrors, prevSid, l, r)?.info.popout ?? null
        if (prevPopout && !prevPopout.manual) {
          void syncRef.current.returnToSidebar(prevSid)
          // F7: the resulting `popout=null` broadcast may arrive after the
          // user switched back — its vanish is OURS, not a user close.
          // final-fix2: bound to the carrier instance being returned.
          selfReturnedSessionsRef.current.set(prevSid, prevPopout ? String(prevPopout.windowId) : '')
        }
        if (hasTabs && !popout && !collapsed) void syncRef.current.popOut(sid, false)
      } else if (prevHadCarrierRef.current && !popout && mirror) {
        // The CURRENT conversation's carrier vanished while narrow — the user
        // closed it (red traffic light), hit 「放回主窗口」 or the carrier's
        // 「收起」. COLLAPSE the area (tabs kept, entry chip) instead of
        // re-popping it out; a dropped mirror (deleted area) is ignored.
        // F7: unless the vanish is this hook's own return (switch-follow /
        // wide-again) — leave the area expanded then.
        if (!selfReturnedSessionsRef.current.delete(sid)) {
          void syncRef.current.setCollapsed(sid, true)
        }
      } else if (hasTabs && !popout && !collapsed && (prevCompactRef.current === false || (prevHadTabsRef.current === false && hasTabs))) {
        // The only two AUTO pop-out edges (review M2): the layout just WENT
        // narrow (a first run while narrow counts — same presentation as the
        // pre-r1 mount behavior), or the conversation gained its first tab
        // while narrow (0 → >0). manual: false — Main must never steal focus.
        void syncRef.current.popOut(sid, false)
      }
    } else if (popout && !popout.manual) {
      // Wide again: only the AUTO carrier returns (Spec D7; manual stays).
      void syncRef.current.returnToSidebar(sid)
      // F7: same attribution — the broadcast's later vanish is ours.
      // final-fix2: bound to the carrier instance being returned.
      selfReturnedSessionsRef.current.set(sid, popout ? String(popout.windowId) : '')
    }

    prevCompactRef.current = isAutoCompact
    prevHadTabsRef.current = hasTabs
    prevHadCarrierRef.current = popout != null
  }, [isAutoCompact, currentSessionId, mirrors, activeWorkspaceId, remoteWorkspaceId])
}
