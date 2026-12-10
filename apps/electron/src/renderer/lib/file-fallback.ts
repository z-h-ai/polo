/**
 * POO-265 U8 r2 (review B-M3) — the FILE_FALLBACK broadcast consumer, shared
 * by App's always-mounted layer and the E2E harness host page.
 *
 * Main announces a sandbox-viewer fallback (`browserArea.onFileFallback`,
 * fired for chat-link opens AND in-page trusted clicks — the latter have no
 * RPC return value at all). Without a consumer the user gets zero feedback
 * for a rejected click target inside a file tab. The rules (U8 r2 judgement
 * 4, revised by POO-304 D2):
 * - only the CURRENT conversation's payloads are acted on (session + window
 *   workspace match, the same matching `resolveSessionArea` uses);
 * - `sensitive` → toast ONLY — the file is never re-opened anywhere;
 * - `outside-scope` / `invalid-path` → a LOCALIZED toast only (POO-304 D2:
 *   files outside the preview scope no longer open the sandbox viewer — no
 *   tab, no overlay, one explanatory line; FP-18);
 * - `missing` → the NON-routed sandbox viewer, which IS the error surface
 *   (POO-304 D3 already turned the LOCAL missing case into a 「找不到文件」
 *   tab in Main — this broadcast reason now only arrives for remote /
 *   unresolvable sessions).
 *
 * The viewer opener MUST be the non-routed `useLinkInterceptor.handleOpenFile`:
 * `AppShellContext.onOpenFile` / `PlatformContext.onOpenFile` route to
 * `browserArea.openFile`, which would loop (openFile → fallback → broadcast →
 * openFile).
 */

import { toast } from 'sonner'
import type { BrowserAreaFileFallbackPayload } from '../../shared/types'

export interface CreateFileFallbackHandlerOptions {
  /** Fresh read of the selected conversation on every payload. */
  getSessionId: () => string | null | undefined
  /** Fresh read of the window's workspace ids on every payload. */
  getWorkspaceIds: () => {
    activeWorkspaceId: string | null | undefined
    remoteWorkspaceId: string | null | undefined
  }
  /**
   * The NON-routed sandbox-viewer opener (`useLinkInterceptor.handleOpenFile`).
   */
  openInSandboxViewer: (path: string) => void
  /** i18n for the toasts. */
  t: (key: string, options?: Record<string, unknown>) => string
}

export type FileFallbackHandler = (payload: BrowserAreaFileFallbackPayload) => void

/** Pure-ish decision + side effects via the injected callbacks — unit-testable. */
export function createFileFallbackHandler(options: CreateFileFallbackHandlerOptions): FileFallbackHandler {
  return (payload) => {
    // Only the CURRENT conversation's fallbacks are ours to act on — every
    // renderer window receives the broadcast, other conversations/windows
    // must stay silent (their own host acts on the matching payload).
    if (payload.sessionId !== options.getSessionId()) return
    const { activeWorkspaceId, remoteWorkspaceId } = options.getWorkspaceIds()
    if (activeWorkspaceId || remoteWorkspaceId) {
      // Same workspace matching as resolveSessionArea (either id may be the
      // local workspace id or the remote one, on either side).
      const matchesActive = !!activeWorkspaceId && (payload.workspaceId === activeWorkspaceId || payload.remoteWorkspaceId === activeWorkspaceId)
      const matchesRemote = !!remoteWorkspaceId && (payload.workspaceId === remoteWorkspaceId || payload.remoteWorkspaceId === remoteWorkspaceId)
      if (!matchesActive && !matchesRemote) return
    }

    switch (payload.reason) {
      case 'sensitive':
        // The security wall — explain, but never re-open the file anywhere.
        toast.error(options.t('browserArea.fileFallback.sensitive'))
        return
      case 'outside-scope':
        // POO-304 (D2 / FP-18): outside the preview scope opens NOTHING — one
        // localized line instead of the sandbox viewer.
        toast.info(options.t('browserArea.fileFallback.outsideScope'))
        return
      case 'invalid-path':
        // POO-304 (D2): an unrecognizable path opens NOTHING — one localized
        // line (the raw input may be arbitrary bytes, never shown as-is).
        toast.error(options.t('browserArea.fileFallback.invalidPath'))
        return
      case 'missing':
        // The sandbox viewer carries its own error face — no extra toast.
        options.openInSandboxViewer(payload.path)
        return
    }
  }
}
