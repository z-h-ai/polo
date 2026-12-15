/**
 * POO-304 (D2) — the conversation-reference opener.
 *
 * One implementation receives the D1 classification result (plus the link
 * title). Production scope (复查 P2-4): this opener serves the two NEW
 * reference kinds and the unified `file` branch — assistant-markdown
 * `polo-file://` links and file targets routed here by their hosts:
 *
 * - `file`          → the createChatFileLinkOpener semantics (lib/chat-link-routing):
 *                     desktop + selected session → `browserArea.openFile({sessionId, path,
 *                     relativeToSession})`; otherwise the caller's legacy sandbox
 *                     viewer (`onPreview`).
 * - `url`           → the createChatLinkOpener semantics: desktop + session →
 *                     `browserArea.openUrl`; no session → external; no area
 *                     surface (webui) → the legacy callback.
 * - `external`      → the existing external open (deep links included).
 * - `project-file` /
 *   `fact-entry`    → `browserArea.openFile({sessionId, ref, title})` — the ref
 *                     carries the REFERENCED version as both `version` and
 *                     `refVersion`, plus the session's project scope ids when
 *                     the host provides `getProjectScope` (P0 review: without
 *                     them the tab's pc* calls cannot scope and it would show
 *                     「noProject」 with zero requests — FP-06).
 * - `none`          → a no-op: never an error, never an open.
 *
 * NOT routed here (复查 P2-4): URL clicks and assistant-bubble citation
 * SOURCES keep their legacy channels (`ChatPage.handleOpenUrl`,
 * `App.handleOpenFileRouted`, `createCitationSourceOpener`) — the hosts pass
 * those callbacks directly.
 *
 * Failure copy NEVER carries `error.message` (POO-304 D1): toasts are
 * localized through `t`, details go to the console.
 */

import { toast } from 'sonner'
import type { BrowserAreaOpenFileRequest } from '@polo-ai/shared/protocol'
import type { MarkdownLinkTarget } from '@polo-ai/shared/utils/markdown-link-target'
import { routeChatLink, routeChatFileLink } from './chat-link-routing'

/** What one open did (assertion-friendly, mirrors chat-link-routing outcomes). */
export type ChatReferenceOutcome =
  | { status: 'opened-file'; path: string }
  /** The caller's legacy sandbox viewer path ran (file fallbacks broadcast separately). */
  | { status: 'preview'; path: string }
  | { status: 'opened-url'; url: string }
  /** A localized failure hint was surfaced; nothing was opened. */
  | { status: 'hinted' }
  /** `none` targets: nothing to do, nothing shown. */
  | { status: 'noop' }

export interface CreateChatReferenceOpenerOptions {
  /** Fresh read of the selected conversation on every invocation. */
  getSessionId: () => string | null
  /** i18n for the failure toasts (`link.blocked.generic` etc.). */
  t: (key: string, options?: Record<string, unknown>) => string
  /**
   * The caller's NON-area preview path for file 'preview' outcomes (U2 r1 F1
   * semantics: NOT run for a Main-side fallback — Main broadcasts
   * FILE_FALLBACK and its resident consumer handles it exactly once).
   */
  onPreview?: (path: string) => void
  /**
   * The webui fallback callback for url 'legacy' outcomes. The harness host
   * omits it — a 'legacy' route then resolves as a no-op.
   */
  openLegacy?: (url: string) => Promise<unknown>
  /**
   * The SELECTED conversation's project scope, read fresh per invocation (the
   * same ref discipline as `getSessionId`). P0 review fix: the project-file /
   * fact-entry ref carries these ids so the reference tab's pc* calls can
   * scope — a host that cannot know them (or a session without a project
   * binding) yields nulls and the ref rides WITHOUT the scope fields, the tab
   * then explains itself with the noProject face (unchanged behavior).
   */
  getProjectScope?: () => { productSpaceId: string | null; projectId: string | null }
  /**
   * Test seam overriding the electron bridges. Defaults read
   * `window.electronAPI` lazily per call.
   */
  bridges?: {
    area: ReferenceAreaApi | null
    openExternal: (url: string) => Promise<unknown>
  }
}

/** The slice of `window.electronAPI.browserArea` this opener touches. */
interface ReferenceAreaApi {
  openFile(input: BrowserAreaOpenFileRequest): Promise<unknown>
  openUrl(input: { sessionId: string; url: string }): Promise<unknown>
}

function defaultAreaApi(): ReferenceAreaApi | null {
  return (window as {
    electronAPI?: { browserArea?: ReferenceAreaApi }
  }).electronAPI?.browserArea ?? null
}

function defaultOpenExternal(url: string): Promise<unknown> {
  return window.electronAPI.openUrl(url)
}

/**
 * POO-304 U2 (review P2 robustness): the openFile wire guard takes the ref
 * version as a POSITIVE INTEGER or null. The markdown link stores `?v=` as a
 * string — coerce a clean digit spelling to the integer, everything else
 * (missing / non-numeric) means "unknown" (null).
 */
function coerceRefVersion(version: string | null): number | null {
  if (version === null) return null
  const parsed = Number(version)
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null
}

/**
 * Build the `(target, title?) => Promise<ChatReferenceOutcome>` callback that
 * hosts hand to the Markdown anchor callbacks (`onFileClick` is pre-POO-304
 * and keeps its own interceptor; this opener serves the new classification).
 */
export function createChatReferenceOpener(
  options: CreateChatReferenceOpenerOptions
): (target: MarkdownLinkTarget, title?: string) => Promise<ChatReferenceOutcome> {
  return async (target: MarkdownLinkTarget, title?: string) => {
    const areaApi = options.bridges
      ? options.bridges.area
      : defaultAreaApi()
    const openExternal = options.bridges
      ? options.bridges.openExternal
      : defaultOpenExternal
    const sessionId = options.getSessionId()

    switch (target.kind) {
      case 'none':
        return { status: 'noop' }

      case 'file': {
        const route = routeChatFileLink({
          path: target.path,
          hasBrowserArea: Boolean(areaApi?.openFile),
          sessionId,
        })
        if (route.kind !== 'area-file') {
          options.onPreview?.(target.path)
          return { status: 'preview', path: target.path }
        }
        try {
          // D2: `relativeToSession` rides along so Main resolves step-③④
          // relative targets against the session directory itself.
          // POO-366: the UNDECODED href spelling rides as `rawPath` so Main
          // can retry it when the decoded path is missing on disk (a name
          // that really contains `%XX` text).
          const result = await areaApi!.openFile({
            sessionId: route.sessionId,
            path: route.path,
            relativeToSession: target.relativeToSession,
            ...(target.raw ? { rawPath: target.raw } : {}),
          }) as { status?: string }
          if (result?.status === 'opened') return { status: 'opened-file', path: target.path }
          // A Main-side fallback — Main also broadcast FILE_FALLBACK and its
          // consumer (lib/file-fallback) handles it once; do NOT double-open
          // the sandbox viewer here.
          return { status: 'preview', path: target.path }
        } catch (error) {
          // A coded bridge failure created nothing AND fired no broadcast —
          // the sandbox viewer handles it here.
          console.error('File open rejected by the browser area:', error)
          options.onPreview?.(target.path)
          return { status: 'preview', path: target.path }
        }
      }

      case 'url': {
        const route = routeChatLink({ url: target.url, hasBrowserArea: Boolean(areaApi), sessionId })
        switch (route.kind) {
          case 'area': {
            try {
              await areaApi!.openUrl({ sessionId: route.sessionId, url: route.url })
              return { status: 'opened-url', url: route.url }
            } catch (error) {
              // Coded bridge errors — Main created nothing; one localized
              // line instead of a dead click (details in the console).
              console.error('URL open rejected by the browser area:', error)
              toast.error(options.t('browserArea.openUrl.failed'), {
                description: options.t('link.blocked.generic'),
              })
              return { status: 'hinted' }
            }
          }
          case 'external':
            await openExternal(route.url)
            return { status: 'opened-url', url: route.url }
          case 'legacy':
            await options.openLegacy?.(route.url)
            return { status: 'opened-url', url: route.url }
        }
        return { status: 'noop' }
      }

      case 'external':
        await openExternal(target.url)
        return { status: 'opened-url', url: target.url }

      case 'project-file':
      case 'fact-entry': {
        const refType = target.kind
        const id = refType === 'project-file' ? target.assetId : target.entryId
        if (!areaApi?.openFile || !sessionId) {
          // No area surface or no selected conversation — there is no
          // reference preview path yet (U3), so hint instead of failing
          // silently.
          toast.error(options.t('link.blocked.generic'))
          return { status: 'hinted' }
        }
        try {
          // D4 (U2 landed): Main accepts the ref request and opens the
          // reference tab — no cast needed, the wire type carries `ref`.
          // POO-304 U2 (review P2 robustness): the wire guard takes a
          // POSITIVE INTEGER or null — the link's `?v=` query string is
          // coerced here, and a non-numeric spelling means "unknown".
          // P0 review fix (Plan D2 signature): the coerced value IS the
          // REFERENCED version — it rides both `version` (the tab's creation
          // chip) and `refVersion` (the Q3-A notice's comparison base, null
          // on the link path before this fix), and the host's project scope
          // ids ride along so the tab's fetch can scope (FP-06).
          const refVersion = coerceRefVersion(target.version)
          const scope = options.getProjectScope?.() ?? null
          const result = await areaApi.openFile({
            sessionId,
            ref: {
              type: refType,
              id,
              version: refVersion,
              refVersion,
              ...(scope?.productSpaceId && scope?.projectId
                ? { productSpaceId: scope.productSpaceId, projectId: scope.projectId }
                : {}),
            },
            title,
          }) as { status?: string }
          if (result?.status === 'opened') return { status: 'opened-file', path: title ?? id }
          return { status: 'preview', path: title ?? id }
        } catch (error) {
          console.error(`Failed to open ${refType} reference in the browser area:`, error)
          toast.error(options.t('link.blocked.generic'))
          return { status: 'hinted' }
        }
      }
    }
  }
}
