/**
 * POO-414 (R2) — the devtools Vite plugin:
 *
 * - adds `http://localhost:8097` to `script-src` of a served page's CSP meta
 *   AND injects the DevTools script tag (dev server only, `apply: 'serve'`);
 * - is idempotent (a page whose source already carries the entry — like
 *   playground.html — must not end up with a duplicated directive);
 * - leaves pages without a CSP meta and every other directive untouched;
 * - the REAL renderer index.html carries NO devtools origin in any form and
 *   NO injection guard (the old `file:`-conditioned guard injected the script
 *   on every packaged launch — the R6 gate pins the built artifact).
 *
 * Run per-file: `bun test apps/electron/vite.devtools-csp-plugin.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEVTOOLS_CSP_ENTRY,
  DEVTOOLS_CONNECT_SRC_ENTRIES,
  DEVTOOLS_SCRIPT_URL,
  addDevToolsCspEntry,
  devtoolsCspPlugin,
  transformDevToolsHtml,
} from './vite.devtools-csp-plugin'

/** The repo root — this test lives at apps/electron/, two levels down. */
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

const CSP_WITHOUT_DEVTOOLS = `<html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self';">
</head><body></body></html>`

const CSP_WITH_DEVTOOLS = `<html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline' http://localhost:8097; style-src 'self';">
</head><body></body></html>`

describe('vite.devtools-csp-plugin', () => {
  it('adds the DevTools origin to script-src of a CSP meta that lacks it', () => {
    const out = addDevToolsCspEntry(CSP_WITHOUT_DEVTOOLS)
    expect(out).toContain(`script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' ${DEVTOOLS_CSP_ENTRY}`)
    // Every other directive survives verbatim.
    expect(out).toContain("default-src 'self'")
    expect(out).toContain("style-src 'self'")
  })

  it('is idempotent when the entry is already present', () => {
    const out = addDevToolsCspEntry(CSP_WITH_DEVTOOLS)
    expect(out).toBe(CSP_WITH_DEVTOOLS)
    expect(out.match(/localhost:8097/g)).toHaveLength(1)
  })

  it('leaves HTML without a CSP meta unchanged', () => {
    const html = '<html><head><title>x</title></head></html>'
    expect(addDevToolsCspEntry(html)).toBe(html)
  })

  it('restores the connect-src DevTools origins for narrow-CSP pages (playground parity)', () => {
    const narrow = `<html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline'; connect-src 'self' https: ws://localhost:5173; style-src 'self';">
</head><body></body></html>`
    const out = addDevToolsCspEntry(narrow)
    expect(out).toContain(DEVTOOLS_CSP_ENTRY)
    expect(out).toContain(`connect-src 'self' https: ws://localhost:5173 ${DEVTOOLS_CONNECT_SRC_ENTRIES}`)
    // Idempotent: a second pass adds nothing.
    expect(addDevToolsCspEntry(out)).toBe(out)
  })

  it('does not touch connect-src when a localhost wildcard already covers the loopback', () => {
    const wildcard = `<html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; connect-src 'self' http://localhost:* ws://localhost:*; style-src 'self';">
</head><body></body></html>`
    const out = addDevToolsCspEntry(wildcard)
    expect(out).toContain(`script-src 'self' ${DEVTOOLS_CSP_ENTRY}`)
    expect(out).toBe(wildcard.replace("script-src 'self';", `script-src 'self' ${DEVTOOLS_CSP_ENTRY};`))
  })

  it('the full dev transform adds BOTH the CSP entry and the script tag', () => {
    const result = transformDevToolsHtml(CSP_WITHOUT_DEVTOOLS, '/index.html')
    expect(result.html).toContain(DEVTOOLS_CSP_ENTRY)
    expect(result.tags).toEqual([
      { tag: 'script', attrs: { src: DEVTOOLS_SCRIPT_URL }, injectTo: 'body-prepend' },
    ])
  })

  it('the transform covers exactly the two pages the old injection guard had (index + playground)', () => {
    for (const pagePath of ['/index.html', '/playground.html']) {
      const result = transformDevToolsHtml(CSP_WITHOUT_DEVTOOLS, pagePath)
      expect(result.html).toContain(DEVTOOLS_CSP_ENTRY)
      expect(result.tags).toHaveLength(1)
    }
  })

  it('secondary dev-server pages are NOT transformed (no CSP entry, no script tag)', () => {
    for (const pagePath of ['/browser-area.html', '/browser-toolbar.html', '/browser-empty-state.html', '/canvas-popout.html']) {
      const result = transformDevToolsHtml(CSP_WITHOUT_DEVTOOLS, pagePath)
      expect(result.html).toBe(CSP_WITHOUT_DEVTOOLS)
      expect(result.html).not.toContain('8097')
      expect(result.tags).toHaveLength(0)
    }
  })

  it('exposes a serve-only plugin whose transformIndexHtml handler scopes by page path', () => {
    const plugin = devtoolsCspPlugin()
    expect(plugin.name).toBe('polo-devtools-csp')
    expect(plugin.apply).toBe('serve')
    // The transform is an object form carrying the shared handler (no explicit
    // `order` — Vite's type only allows 'pre' | 'post' | null, and the default
    // position is what this text rewriting wants). The handler reads the
    // transform context's page path.
    const transform = plugin.transformIndexHtml as {
      handler: (html: string, ctx: { path: string }) => ReturnType<typeof transformDevToolsHtml>
    }
    expect(transform.handler(CSP_WITHOUT_DEVTOOLS, { path: '/index.html' }).html).toContain(DEVTOOLS_CSP_ENTRY)
    expect(transform.handler(CSP_WITHOUT_DEVTOOLS, { path: '/index.html' }).tags).toHaveLength(1)
    // A secondary page passes through untouched.
    expect(transform.handler(CSP_WITHOUT_DEVTOOLS, { path: '/browser-area.html' }).tags).toHaveLength(0)
    expect(transform.handler(CSP_WITHOUT_DEVTOOLS, { path: '/browser-area.html' }).html).not.toContain('8097')
  })

  it('the REAL renderer index.html has no devtools origin in any form and no injection guard', () => {
    const source = readFileSync(`${REPO_ROOT}/apps/electron/src/renderer/index.html`, 'utf8')
    expect(source).not.toContain('8097')
    expect(source).not.toContain('fonts.googleapis.com')
    expect(source).not.toContain('fonts.gstatic.com')
    // No injection guard at all: the dev server plugin owns the wiring, so
    // the packaged file:// page never even carries the origin string.
    expect(source).not.toContain('location.protocol')
  })

  it('every REAL renderer .html page is free of the forbidden origins (POO-414 R1/R2/R6)', () => {
    const rendererDir = `${REPO_ROOT}/apps/electron/src/renderer`
    const pages = readdirSync(rendererDir).filter((name) => name.endsWith('.html'))
    expect(pages.length).toBeGreaterThanOrEqual(7)
    for (const page of pages) {
      const source = readFileSync(join(rendererDir, page), 'utf8')
      expect(source).not.toContain('8097')
      expect(source).not.toContain('fonts.googleapis.com')
      expect(source).not.toContain('fonts.gstatic.com')
    }
  })
})
