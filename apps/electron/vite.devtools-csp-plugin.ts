/**
 * POO-414 (R2) — dev-only React DevTools wiring.
 *
 * The built artifact must not reference the DevTools origin in ANY form
 * (POO-414 R6 asserts every built renderer page is free of it), so no source
 * page carries a CSP entry or the old injection guard — that guard used to
 * key on `location.protocol === 'file:'` and injected the script on EVERY
 * packaged launch, and even a corrected guard would keep the origin string in
 * the artifact. Instead, this plugin — `apply: 'serve'`, i.e. it NEVER runs
 * during `vite build` — does the whole wiring on the dev server:
 *
 * 1. re-adds the DevTools origin to the `script-src` directive of every
 *    served page's CSP meta, and to `connect-src` when the page's connect-src
 *    has no loopback coverage (playground.html narrowed its CSP to explicit
 *    hosts and needs the ws:// origin back; pages with `localhost:*`
 *    wildcards are left untouched). Idempotent throughout;
 * 2. injects the DevTools script tag (same effect as the old guard, which
 *    only ever fired on dev-server pages anyway).
 */

import type { Plugin } from 'vite'

/** The directive content re-added to `script-src` on the dev server only. */
export const DEVTOOLS_CSP_ENTRY = 'http://localhost:8097'

/** The connect-src contents re-added when a page has no loopback coverage. */
export const DEVTOOLS_CONNECT_SRC_ENTRIES = 'http://localhost:8097 ws://localhost:8097'

/** The standalone React DevTools script the dev-server pages load. */
export const DEVTOOLS_SCRIPT_URL = 'http://localhost:8097'

/**
 * Add the DevTools CSP entries to the FIRST CSP meta tag found: the origin
 * into `script-src`, and — only for pages whose `connect-src` covers neither
 * the origin nor a `localhost:*` wildcard — the script + websocket origins
 * into `connect-src` (playground parity). Idempotent; returns the input
 * unchanged when there is no CSP meta (or nothing to add).
 */
export function addDevToolsCspEntry(html: string): string {
  const metaPattern = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)">/
  const match = metaPattern.exec(html)
  if (!match) return html
  let policy = match[1]

  const scriptSrcPattern = /script-src\s([^;]*)/
  const scriptSrc = scriptSrcPattern.exec(policy)
  if (scriptSrc && !scriptSrc[1].includes(DEVTOOLS_CSP_ENTRY)) {
    policy = policy.replace(
      scriptSrcPattern,
      `script-src ${scriptSrc[1].trimEnd()} ${DEVTOOLS_CSP_ENTRY}`,
    )
  }

  const connectSrcPattern = /connect-src\s([^;]*)/
  const connectSrc = connectSrcPattern.exec(policy)
  if (
    connectSrc
    && !connectSrc[1].includes('localhost:8097')
    && !connectSrc[1].includes('localhost:*')
  ) {
    policy = policy.replace(
      connectSrcPattern,
      `connect-src ${connectSrc[1].trimEnd()} ${DEVTOOLS_CONNECT_SRC_ENTRIES}`,
    )
  }

  if (policy === match[1]) return html
  return html.replace(match[0], `<meta http-equiv="Content-Security-Policy" content="${policy}">`)
}

/**
 * The dev-server pages the React DevTools wiring applies to (POO-414 review
 * fix): exactly the two pages the pre-card injection guard covered — the main
 * window and the playground. The secondary renderer pages (browser area /
 * toolbar / empty state, canvas popout, protocol test) never carried the
 * injection, so the dev server must not add it to them either.
 */
export const DEVTOOLS_HTML_PAGE_PATHS: readonly string[] = ['/index.html', '/playground.html']

/**
 * The full dev-server HTML transform: CSP entry plus the injected script tag.
 * `pagePath` (the transform context's URL path, e.g. `/playground.html`)
 * scopes the wiring to the pages in {@link DEVTOOLS_HTML_PAGE_PATHS}; omitted
 * (or matching a scoped page) means the transform applies.
 */
export function transformDevToolsHtml(html: string, pagePath?: string): {
  html: string
  tags: { tag: string; attrs: { src: string }; injectTo: 'body-prepend' }[]
} {
  if (pagePath !== undefined && !DEVTOOLS_HTML_PAGE_PATHS.includes(pagePath)) {
    return { html, tags: [] }
  }
  return {
    html: addDevToolsCspEntry(html),
    tags: [
      {
        tag: 'script',
        attrs: { src: DEVTOOLS_SCRIPT_URL },
        injectTo: 'body-prepend',
      },
    ],
  }
}

export function devtoolsCspPlugin(): Plugin {
  return {
    name: 'polo-devtools-csp',
    apply: 'serve',
    // Default transform position (no explicit `order`): this is pure text
    // rewriting of the served HTML, nothing needs to run before/after other
    // plugins' transforms.
    transformIndexHtml: {
      handler(html, ctx) {
        return transformDevToolsHtml(html, ctx.path)
      },
    },
  }
}
