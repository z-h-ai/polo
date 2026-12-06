/**
 * POO-265 U8 r2 (review B-M3) — the App-side FILE_FALLBACK subscription.
 *
 * Mounts the shared `createFileFallbackHandler` (lib/file-fallback) on
 * `browserArea.onFileFallback` in the always-mounted layer (App.tsx) and in
 * the E2E harness host page — ONE implementation for both. The handler
 * filters to the current conversation (the ids are read fresh per payload
 * through the ref, so the subscription stays stable across session
 * switches); the caller keeps full ownership of the sandbox viewer.
 */

import { useEffect, useRef } from 'react'
import { createFileFallbackHandler } from '../lib/file-fallback'

export function useFileFallback(input: {
  sessionId: string | null | undefined
  activeWorkspaceId: string | null | undefined
  remoteWorkspaceId: string | null | undefined
  /** The NON-routed sandbox-viewer opener (useLinkInterceptor.handleOpenFile). */
  openInSandboxViewer: (path: string) => void
  t: (key: string, options?: Record<string, unknown>) => string
}): void {
  const inputRef = useRef(input)
  inputRef.current = input

  useEffect(() => {
    const api = window.electronAPI?.browserArea
    if (!api?.onFileFallback) return
    const handler = createFileFallbackHandler({
      getSessionId: () => inputRef.current.sessionId,
      getWorkspaceIds: () => ({
        activeWorkspaceId: inputRef.current.activeWorkspaceId,
        remoteWorkspaceId: inputRef.current.remoteWorkspaceId,
      }),
      openInSandboxViewer: (path) => inputRef.current.openInSandboxViewer(path),
      t: (key, options) => inputRef.current.t(key, options),
    })
    return api.onFileFallback(handler)
  }, [])
}
