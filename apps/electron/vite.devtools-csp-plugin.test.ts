/**
 * POO-414 (R2) — the devtools CSP Vite plugin:
 *
 * - adds `http://localhost:8097` to `script-src` of a served page's CSP meta;
 * - is idempotent (a page whose source already carries the entry — like
 *   playground.html — must not end up with a duplicated directive);
 * - leaves pages without a CSP meta and every other directive untouched;
 * - the REAL renderer index.html keeps NO localhost:8097 in its CSP and NO
 *   `file:` branch in the DevTools guard (that branch used to inject the
 *   script on every packaged launch — the R6 gate pins the built artifact).
 *
 * Run per-file: `bun test apps/electron/vite.devtools-csp-plugin.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DEVTOOLS_CSP_ENTRY, addDevToolsCspEntry, devtoolsCspPlugin } from './vite.devtools-csp-plugin'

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

  it('exposes a serve-only plugin wired to the html transform', () => {
    const plugin = devtoolsCspPlugin()
    expect(plugin.name).toBe('polo-devtools-csp')
    expect(plugin.apply).toBe('serve')
    const transform = plugin.transformIndexHtml as { order: string; handler: (html: string) => string }
    expect(transform.order).toBe('html')
    expect(transform.handler(CSP_WITHOUT_DEVTOOLS)).toContain(DEVTOOLS_CSP_ENTRY)
  })

  it('the REAL renderer index.html has no localhost:8097 in its CSP and no file: injection', () => {
    const source = readFileSync(`${REPO_ROOT}/apps/electron/src/renderer/index.html`, 'utf8')
    const csp = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)">/.exec(source)?.[1] ?? ''
    expect(csp).not.toContain('localhost:8097')
    expect(csp).not.toContain('fonts.googleapis.com')
    expect(csp).not.toContain('fonts.gstatic.com')
    // The guard must not treat file: (the packaged protocol) as a dev page.
    expect(source).not.toContain("location.protocol === 'file:'")
    // The guard keys on the Vite dev server: http(s) + loopback hostname.
    expect(source).toContain("location.hostname === 'localhost'")
    expect(source).toContain("location.hostname === '127.0.0.1'")
  })
})
