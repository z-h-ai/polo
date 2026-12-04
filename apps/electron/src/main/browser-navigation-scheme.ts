/**
 * POO-267: single allowlist rule for browser-pane navigation entry points.
 *
 * The API entry (`BrowserPaneManager.navigate` — address bar, toolbar IPC,
 * assistant tool, capability dispatch) applies `resolveBrowserNavigationUrl`
 * before any `loadURL`; the page-side generic guard (`webview-security`
 * will-navigate) reuses `isPageNavigationProtocolAllowed`, so the two layers
 * cannot drift apart.
 *
 * Must not import `browser-pane-manager` — this module is imported by it.
 */

import { BROWSER_NAVIGATE_BLOCKED_TAG } from '../shared/browser-navigation'

/** Deep-link scheme prefix (env-overridable), moved verbatim from browser-pane-manager. */
export const POLO_AI_DEEPLINK_SCHEME_PREFIX = `${process.env.POLO_AI_DEEPLINK_SCHEME || 'poloai'}://`

/** Protocols a page-initiated main-frame navigation may use (the generic guard's set). */
export const PAGE_NAVIGATION_PROTOCOLS = ['http:', 'https:'] as const

export function isPageNavigationProtocolAllowed(protocol: string): boolean {
  return (PAGE_NAVIGATION_PROTOCOLS as readonly string[]).includes(protocol)
}

export type BrowserNavigationResolution =
  | { ok: true; url: string }
  | { ok: false; protocol: string }

/** `about:` in any case is handled by the pane itself (blank page, doc viewer). */
const ABOUT_PREFIX_RE = /^about:/i

/** Host heuristic, moved verbatim from the old navigate() — plain text stays a search. */
const LOOKS_LIKE_HOST_RE = /^(localhost|\d{1,3}(?:\.\d{1,3}){3}|[\w-]+(?:\.[\w-]+)+)(?::\d+)?(?:\/|$)/i

/**
 * Any scheme — with or without `//`. The old check required `://`, which let
 * single-slash forms like `file:/etc/hosts` slip through as "no scheme" and
 * get mangled into a https/search URL.
 */
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

const DEEPLINK_SCHEME_NAME = POLO_AI_DEEPLINK_SCHEME_PREFIX.replace(/:\/\/$/, '')

/**
 * Normalizes an address-bar / assistant URL and applies the API-entry
 * protocol allowlist. Only http(s), `about:` and this app's deep links may
 * reach `loadURL`; host-like input keeps its legacy `https://` prefix and
 * everything else keeps the legacy DuckDuckGo search fallback.
 */
export function resolveBrowserNavigationUrl(rawUrl: string): BrowserNavigationResolution {
  const trimmed = rawUrl.trim()
  // Chromium strips tabs and newlines when parsing URLs — judge the same
  // shape of string, otherwise `fi\tle:///…` would bypass the allowlist.
  const compact = trimmed.replace(/[\t\n\r]/g, '')

  if (ABOUT_PREFIX_RE.test(trimmed)) return { ok: true, url: trimmed }

  // Deep links keep their existing end-to-end handling (never loadURL'd as-is
  // by navigate, but passed through unchanged here to preserve behavior).
  if (compact.toLowerCase().startsWith(POLO_AI_DEEPLINK_SCHEME_PREFIX.toLowerCase())) {
    return { ok: true, url: trimmed }
  }

  if (LOOKS_LIKE_HOST_RE.test(compact)) return { ok: true, url: `https://${compact}` }

  const schemeMatch = SCHEME_RE.exec(compact)
  if (schemeMatch) {
    const protocol = schemeMatch[0]?.toLowerCase() ?? ''
    if (isPageNavigationProtocolAllowed(protocol)) return { ok: true, url: compact }
    return { ok: false, protocol }
  }

  // No protocol and not host-like — legacy behavior: web search.
  return { ok: true, url: `https://duckduckgo.com/?q=${encodeURIComponent(compact)}` }
}

/**
 * Thrown by `navigate()` before any `loadURL` when the protocol is not
 * allowed. The message intentionally carries only the protocol name — the
 * raw address may contain local paths.
 */
export class BrowserNavigationBlockedError extends Error {
  readonly code = 'BROWSER_NAVIGATE_BLOCKED'
  constructor(readonly protocol: string) {
    super(
      `${BROWSER_NAVIGATE_BLOCKED_TAG} The browser pane cannot navigate to "${protocol}" URLs. ` +
      `Allowed: http:, https:, about: and ${DEEPLINK_SCHEME_NAME}:// deep links. ` +
      'Nothing was loaded and the page is unchanged; use an http(s) URL instead.',
    )
    this.name = 'BrowserNavigationBlockedError'
  }
}
