/**
 * POO-414 (R2) — dev-only CSP entry for the React DevTools standalone script.
 *
 * The renderer CSP in `src/renderer/index.html` no longer lists
 * `http://localhost:8097`: the built artifact must not reference it (R6 gate
 * asserts the built index.html is free of it), and the inline DevTools guard
 * only injects the script when the Vite dev server serves the page.
 *
 * Development still needs the connection to be allowed, so this plugin —
 * `apply: 'serve'`, i.e. it NEVER runs during `vite build` — re-adds
 * `http://localhost:8097` to the `script-src` directive of every served HTML
 * page that has a CSP meta. Idempotent: pages whose source already carries
 * the entry (playground.html and the browser windows keep their own) are left
 * untouched so the directive is never duplicated.
 */

import type { Plugin } from 'vite'

/** The directive content re-added to `script-src` on the dev server only. */
export const DEVTOOLS_CSP_ENTRY = 'http://localhost:8097'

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

export function devtoolsCspPlugin(): Plugin {
  return {
    name: 'polo-devtools-csp',
    apply: 'serve',
    transformIndexHtml: {
      // Order does not matter here; `html` is the default transform position.
      order: 'html',
      handler: addDevToolsCspEntry,
    },
  }
}
