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
 * A NEW nonce per area fires the callback exactly once — the request field
 * lingers on later broadcasts (Main replaces it only on the next reveal), so
 * the nonce is what makes a repeated click on the same reference fire
 * afresh. Only the CURRENT conversation's request is consumed; the ids and
 * the callback are read fresh per payload through refs so the subscription
 * stays stable across session switches (the use-file-fallback pattern).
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
      const areaKey = `${area.workspaceId ?? ''}\u0000${area.sessionId}`
      const consumed = consumedNoncesRef.current
      if (consumed.get(areaKey) === request.nonce) return
      consumed.set(areaKey, request.nonce)
      inputRef.current.onReveal(request)
    })
    return () => { unsubscribe?.() }
  }, [])
}
