/**
 * POO-265 U4b (Spec D3) — the conversation-link routing decision, extracted
 * in the r1 fix round (M5) so App.tsx and the E2E harness host page share ONE
 * implementation instead of hand-copied branches:
 *
 * - non-http(s) URLs open externally, unchanged (the blocked-URL classifier
 *   in App's outer handler still explains why);
 * - desktop (`window.electronAPI?.browserArea` exists) + selected
 *   conversation → `browserArea.openUrl` (a USER tab of that conversation's
 *   area; dedup and auto-expand are Main's orchestration). A coded bridge
 *   failure surfaces the `browserArea.openUrl.failed` toast — Main created
 *   nothing, so nothing else happens;
 * - desktop with NO selected conversation → external open (r1 m3: the legacy
 *   in-app instance presenter was deleted with the old sidebar chain, so the
 *   old「fall back to the legacy link」branch had no presenter to reach);
 * - no area surface (webui) → the legacy open-browser-link callback stays
 *   (the webui fallback until the legacy instance chain retires).
 *
 * POO-265 U8b (Spec D9): conversation FILE links have their own branch of
 * the same shared module — `routeChatFileLink` / `createChatFileLinkOpener`.
 * Desktop (browserArea + selected conversation) → `browserArea.openFile`
 * (a file tab; a Main-side fallback = out-of-scope / sensitive / missing /
 * remote returns `status:'fallback'` AND Main broadcasts FILE_FALLBACK, whose
 * resident consumer (lib/file-fallback) handles the fallback ONCE — the RPC
 * result must NOT also run `onPreview`, or the sandbox viewer opens twice and
 * a `sensitive` file re-opens right after its toast refused it); webui / no
 * selected conversation → the legacy preview path unchanged (`FilePreviewPane`
 * overlay — the Spec D14 webui fallback).
 */

import { toast } from 'sonner'

/** Where a conversation link goes. */
export type ChatLinkRoute =
  | { kind: 'area'; url: string; sessionId: string }
  | { kind: 'external'; url: string }
  | { kind: 'legacy'; url: string }

export interface ChatLinkRoutingInput {
  url: string
  /** `window.electronAPI?.browserArea` exists — a desktop renderer with the area surface. */
  hasBrowserArea: boolean
  /** The selected conversation id, if any. */
  sessionId: string | null | undefined
}

/** Pure decision — no environment reads, no side effects. */
export function routeChatLink({ url, hasBrowserArea, sessionId }: ChatLinkRoutingInput): ChatLinkRoute {
  if (!/^https?:\/\//i.test(url)) return { kind: 'external', url }
  if (!hasBrowserArea) return { kind: 'legacy', url }
  if (!sessionId) return { kind: 'external', url }
  return { kind: 'area', url, sessionId }
}

export interface CreateChatLinkOpenerOptions {
  /** Fresh read of the selected conversation on every invocation. */
  getSessionId: () => string | null
  /** i18n for the failure toast (`browserArea.openUrl.failed` / `chat.unknownError`). */
  t: (key: string, options?: Record<string, unknown>) => string
  /**
   * The webui fallback callback (App builds it with useOpenBrowserLink). The
   * harness host has no legacy surface and omits it — a 'legacy' route then
   * resolves as a no-op.
   */
  openLegacy?: (url: string) => Promise<unknown>
  /**
   * Test seam overriding the electron bridges. Defaults read
   * `window.electronAPI` lazily per call.
   */
  bridges?: {
    area: { openUrl(input: { sessionId: string; url: string }): Promise<unknown> } | null
    openExternal: (url: string) => Promise<unknown>
  }
}

/**
 * Build the `(url) => Promise<void>` chat-link callback App hands to
 * useLinkInterceptor and the harness host binds to its fixture links.
 * Failure semantics match the pre-extraction App.tsx implementation: an area
 * failure is surfaced as the `browserArea.openUrl.failed` toast and NOT
 * retried elsewhere; external/legacy failures THROW so the caller's outer
 * handler (App's generic `toast.failedToOpenLink` with the URL-blocked
 * guidance) keeps owning them.
 */
export function createChatLinkOpener(options: CreateChatLinkOpenerOptions): (url: string) => Promise<void> {
  return async (url: string) => {
    const areaApi = options.bridges
      ? options.bridges.area
      : window.electronAPI?.browserArea ?? null
    const openExternal = options.bridges
      ? options.bridges.openExternal
      : (externalUrl: string) => {
          // Same entry App used pre-extraction; non-http(s) URLs open as-is.
          return window.electronAPI.openUrl(externalUrl)
        }
    const openLegacy = options.openLegacy ?? (() => Promise.resolve())
    const route = routeChatLink({ url, hasBrowserArea: Boolean(areaApi), sessionId: options.getSessionId() })
    switch (route.kind) {
      case 'area': {
        try {
          await areaApi!.openUrl({ sessionId: route.sessionId, url: route.url })
        } catch (error) {
          // Coded bridge errors (ownership, non-http(s) scheme) — Main
          // created nothing; surface a localized line instead of a dead
          // click (POO-304 D1: error.message never reaches the interface).
          console.error('URL open rejected by the browser area:', error)
          toast.error(options.t('browserArea.openUrl.failed'), { description: options.t('link.blocked.generic') })
        }
        return
      }
      case 'external':
        await openExternal(route.url)
        return
      case 'legacy':
        await openLegacy(route.url)
        return
    }
  }
}

// ---------------------------------------------------------------------------
// POO-265 U8b (Spec D9) — conversation FILE links. The same module owns the
// decision so App.tsx and the E2E harness host page share one file split:
// desktop + selected conversation → `browserArea.openFile` (a file tab in
// the conversation's area; same path already open → Main switches); anything
// else — webui, no selected conversation, or a coded bridge failure —
// reports 'preview' and the caller keeps the legacy sandbox viewer
// (`useLinkInterceptor`'s classification + overlay). No toast here: the
// fallback IS the graceful path (Main announces it via FILE_FALLBACK for the
// in-page trusted-click callers that have no RPC return value).
//
// Final review F1: a Main-side fallback (`status:'fallback'`) is the ONE
// case where Main ALSO broadcasts FILE_FALLBACK, whose resident consumer
// (lib/file-fallback) is the single handler — sensitive → toast only;
// outside-scope / missing / invalid-path → the non-routed sandbox viewer.
// Running `onPreview` here too would open the viewer twice and let a
// `sensitive` file reach the very viewer its toast just refused, so a
// fallback outcome returns 'preview' WITHOUT calling `onPreview`.
// ---------------------------------------------------------------------------

/** Where a conversation file link goes. */
export type ChatFileLinkRoute =
  | { kind: 'area-file'; path: string; sessionId: string }
  | { kind: 'preview'; path: string }

export interface ChatFileLinkRoutingInput {
  /** Absolute file path as offered in the conversation. */
  path: string
  /** `window.electronAPI?.browserArea` exists — a desktop renderer with the area surface. */
  hasBrowserArea: boolean
  /** The selected conversation id, if any. */
  sessionId: string | null | undefined
}

/** Pure decision — no environment reads, no side effects. */
export function routeChatFileLink({ path, hasBrowserArea, sessionId }: ChatFileLinkRoutingInput): ChatFileLinkRoute {
  if (!hasBrowserArea) return { kind: 'preview', path }
  if (!sessionId) return { kind: 'preview', path }
  return { kind: 'area-file', path, sessionId }
}

/**
 * POO-366: what a file-link CLICK carries besides the path — `rawPath` is the
 * UNDECODED href spelling (classifier steps ③④) Main may retry when the
 * decoded path is missing on disk; `relativeToSession` routes step-④ targets
 * against the session directory. Both optional; older callers omit them.
 */
export interface ChatFileLinkClickOptions {
  relativeToSession?: boolean
  rawPath?: string
}

/** What the file-link opener did: `opened` = a file tab shows the file, `preview` = the caller's legacy path. */
export type ChatFileLinkOpenOutcome = 'opened' | 'preview'

export interface CreateChatFileLinkOpenerOptions {
  /** Fresh read of the selected conversation on every invocation. */
  getSessionId: () => string | null
    /**
   * The caller's NON-area preview path for a 'preview' outcome (U8 r2: App
   * hands `useLinkInterceptor.handleOpenFile` — the sandbox viewer — so the
   *「opened ends the flow, preview keeps the legacy viewer」combination is
   * shared instead of hand-copied at every call site). Omit to only get the
   * outcome back. F1: NOT run for a Main-side fallback (`status:'fallback'`)
   * — Main broadcasts FILE_FALLBACK for those and its resident consumer
   * (lib/file-fallback) must handle the fallback once; `onPreview` here
   * would open the viewer twice (and open a `sensitive` file).
   */
  onPreview?: (path: string) => void
  /**
   * Test seam overriding the electron bridge. Defaults read
   * `window.electronAPI` lazily per call.
   */
  bridges?: {
    area: { openFile(input: { sessionId: string; path: string; relativeToSession?: boolean; rawPath?: string }): Promise<unknown> } | null
  }
}

/**
 * Build the `(path, click?) => Promise<ChatFileLinkOpenOutcome>` conversation
 * file-link callback. With `onPreview` the caller's preview path runs for
 * every 'preview' outcome (webui / no selected conversation / a coded bridge
 * failure), keeping them on the sandbox viewer. F1: a Main-side fallback
 * (`status:'fallback'`) is NOT one of them — Main broadcasts FILE_FALLBACK
 * for it and the resident consumer (lib/file-fallback) handles the fallback
 * exactly once, so this opener reports 'preview' without running
 * `onPreview`. POO-366: the click's `relativeToSession` / `rawPath` ride the
 * openFile request (both optional — backward compatible with callers that
 * pass only the path).
 */
export function createChatFileLinkOpener(options: CreateChatFileLinkOpenerOptions): (path: string, click?: ChatFileLinkClickOptions) => Promise<ChatFileLinkOpenOutcome> {
  return async (path: string, click?: ChatFileLinkClickOptions) => {
    const areaApi = options.bridges
      ? options.bridges.area
      : window.electronAPI?.browserArea ?? null
    const route = routeChatFileLink({ path, hasBrowserArea: Boolean(areaApi?.openFile), sessionId: options.getSessionId() })
    if (route.kind !== 'area-file') {
      options.onPreview?.(path)
      return 'preview'
    }
    try {
      const result = await areaApi!.openFile({
        sessionId: route.sessionId,
        path: route.path,
        ...(click?.relativeToSession ? { relativeToSession: true } : {}),
        ...(click?.rawPath ? { rawPath: click.rawPath } : {}),
      }) as { status?: string }
      if (result?.status === 'opened') return 'opened'
      // F1: a Main-side fallback — Main also broadcast FILE_FALLBACK and its
      // consumer (lib/file-fallback) handles it once; do NOT double-open the
      // sandbox viewer here (and never re-open a `sensitive` file).
      return 'preview'
    } catch (error) {
      // A coded bridge failure created nothing AND fired no broadcast — the
      // sandbox viewer handles it here, exactly like the pre-area webui path.
      console.error('File open rejected by the browser area:', error)
      options.onPreview?.(path)
      return 'preview'
    }
  }
}
