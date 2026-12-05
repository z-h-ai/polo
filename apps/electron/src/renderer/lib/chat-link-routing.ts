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
          // created nothing; surface why instead of a dead click.
          const message = error instanceof Error ? error.message : options.t('chat.unknownError')
          console.error('Failed to open URL in the browser area:', error)
          toast.error(options.t('browserArea.openUrl.failed'), { description: message })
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
