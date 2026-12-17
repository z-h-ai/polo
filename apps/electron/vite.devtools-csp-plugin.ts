/**
 * POO-414 (R2) — dev-only React DevTools wiring.
 *
 * The built artifact must not reference the DevTools origin in ANY form
 * (POO-414 R6 asserts the built index.html is free of it), so the source
 * index.html carries neither a CSP entry nor the old injection guard — that
 * guard used to key on `location.protocol === 'file:'` and injected the
 * script on EVERY packaged launch, and even a corrected guard would keep the
 * origin string in the artifact. Instead, this plugin — `apply: 'serve'`, i.e.
 * it NEVER runs during `vite build` — does the whole wiring on the dev
 * server:
 *
 * 1. re-adds `http://localhost:8097` to the `script-src` directive of every
 *    served page's CSP meta (idempotent — pages whose source already carries
 *    the entry, like playground.html, are left untouched);
 * 2. injects the DevTools script tag (same effect as the old guard, which
 *    only ever fired on dev-server pages anyway).
 */

import type { Plugin } from 'vite'

/** The directive content re-added to `script-src` on the dev server only. */
export const DEVTOOLS_CSP_ENTRY = 'http://localhost:8097'

/** The standalone React DevTools script the dev-server pages load. */
export const DEVTOOLS_SCRIPT_URL = 'http://localhost:8097'

/**
 * Insert the DevTools origin at the end of the `script-src` directive of the
 * FIRST CSP meta tag found, unless it is already there. Returns the input
 * unchanged when there is no CSP meta (or nothing to add).
 */
export function addDevToolsCspEntry(html: string): string {
  const metaPattern = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)">/
  const match = metaPattern.exec(html)
  if (!match) return html
  const policy = match[1]
  const scriptSrcPattern = /script-src\s([^;]*)/
  const scriptSrc = scriptSrcPattern.exec(policy)
  if (!scriptSrc) return html
  if (scriptSrc[1].includes(DEVTOOLS_CSP_ENTRY)) return html
  const updatedPolicy = policy.replace(
    scriptSrcPattern,
    `script-src ${scriptSrc[1].trimEnd()} ${DEVTOOLS_CSP_ENTRY}`,
  )
  return html.replace(match[0], `<meta http-equiv="Content-Security-Policy" content="${updatedPolicy}">`)
}

/**
 * The full dev-server HTML transform: CSP entry plus the injected script tag.
 */
export function transformDevToolsHtml(html: string): {
  html: string
  tags: { tag: string; attrs: { src: string }; injectTo: 'body-prepend' }[]
} {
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
    transformIndexHtml: {
      // Order does not matter here; `html` is the default transform position.
      order: 'html',
      handler: transformDevToolsHtml,
    },
  }
}
