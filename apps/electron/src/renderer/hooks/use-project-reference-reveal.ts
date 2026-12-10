/**
 * POO-304 (D11) — the MAIN WINDOW's resident consumer of one-shot reveal
 * requests (「在文件页中显示」 / 「在事实页打开」).
 *
 * Main stamps `BrowserAreaInfo.revealRequest { kind, id, nonce }` onto the
 * area broadcast whenever an openFile carries `reveal: true` (a tab-menu
 * jump, or the U3 preview entries). The sidebar pane and the popout window
 * both drive that SAME openFile path — there is no second channel: this hook
 * is where the request turns back into a main-window jump.
 *
 * POO-304 U2 (review P1-2): Main REMOVES the request from the area right
 * after its broadcast (and syncs its dedup snapshot), so a later ordinary
 * broadcast never carries a stale request back into a freshly mounted
 * ChatPage. The per-nonce memory below therefore only guards the
 * same-session replay window (an RPC result plus its broadcast, or a
 * pre-fix Main) — it is a backstop, not the primary consumption guard.
 *
 * Only the CURRENT conversation AND THIS WINDOW's workspace consume: the ids
 * and the callback are read fresh per payload through refs so the
 * subscription stays stable across session switches (the use-file-fallback
 * pattern, including its dual workspace-id matching — two workspaces reusing
 * one session id must not jump each other's windows).
 */

import { useEffect, useRef } from 'react'
import type { BrowserAreaInfo } from '../../shared/types'

export interface ProjectReferenceRevealRequest {
  kind: 'asset' | 'entry'
  id: string
  nonce: number
}

export function useProjectReferenceReveal(input: {
  /** The selected conversation — only its area's requests are consumed. */
  sessionId: string | null | undefined
  /** This window's workspace pair (either may match the broadcast's ids). */
  workspaceId?: string | null | undefined
  remoteWorkspaceId?: string | null | undefined
  /** Receives each NEW reveal request (asset → files page, entry → facts page). */
  onReveal: (request: ProjectReferenceRevealRequest) => void
}): void {
  const inputRef = useRef(input)
  inputRef.current = input
  // Last consumed nonce per compound area key (workspace + session) — the
  // guard that keeps a lingering request from re-firing on every broadcast.
  const consumedNoncesRef = useRef(new Map<string, number>())

  useEffect(() => {
    const api = window.electronAPI?.browserArea
    if (!api?.onStateChanged) return
    const unsubscribe = api.onStateChanged((area: BrowserAreaInfo) => {
      const request = area.revealRequest
      if (!request) return
      if (area.sessionId !== inputRef.current.sessionId) return
      // The same workspace matching resolveSessionArea / use-file-fallback
      // use (either id may be the local id or the remote mirror, on either
      // side). Without a known workspace pair the session id alone decides.
      const { workspaceId: activeWorkspaceId, remoteWorkspaceId } = inputRef.current
      if (activeWorkspaceId || remoteWorkspaceId) {
        const matchesActive = !!activeWorkspaceId && (area.workspaceId === activeWorkspaceId || area.remoteWorkspaceId === activeWorkspaceId)
        const matchesRemote = !!remoteWorkspaceId && (area.workspaceId === remoteWorkspaceId || area.remoteWorkspaceId === remoteWorkspaceId)
        if (!matchesActive && !matchesRemote) return
      }
      const areaKey = `${area.workspaceId ?? ''}\u0000${area.sessionId}`
      const consumed = consumedNoncesRef.current
      if (consumed.get(areaKey) === request.nonce) return
      consumed.set(areaKey, request.nonce)
      inputRef.current.onReveal(request)
    })
    return () => { unsubscribe?.() }
  }, [])
}
