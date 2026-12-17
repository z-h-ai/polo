/**
 * POO-304 (D8) — the renderer CSP contract. Two relaxations unlock the Office
 * renderers (U4) wherever file tabs render — the MAIN window (Excel/PPT turn
 * in-package images into `blob:` addresses; `worker-src` for the xlsx worker
 * already existed there) and the browser-area CARRIER window (same content,
 * same `BrowserAreaContent` — it needed BOTH the `blob:` image source and the
 * worker source). The guard:
 *  - the two relaxations exist verbatim;
 *  - `script-src` gains NO new source on any page;
 *  - the three narrow pages (canvas-popout / browser-toolbar /
 *    browser-empty-state) still carry NO `worker-src` (they never host file
 *    tabs).
 * Run per-file: `bun test apps/electron/src/renderer/__tests__/renderer-csp.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'

const RENDERER_DIR = join(import.meta.dir, '..')

/** The six renderer pages with a meta CSP (poloai-protocol-test.html has none and is out of contract). */
const PAGES = [
  'index.html',
  'browser-area.html',
  'playground.html',
  'canvas-popout.html',
  'browser-toolbar.html',
  'browser-empty-state.html',
]

function metaCspOf(fileName: string): string {
  const html = readFileSync(join(RENDERER_DIR, fileName), 'utf-8')
  const match = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i)
  if (!match) throw new Error(`${fileName}: no CSP meta found`)
  return match[1]!
}

function directiveOf(policy: string, name: string): string[] | null {
  for (const directive of policy.split(';')) {
    const parts = directive.trim().split(/\s+/)
    if (parts[0]?.toLowerCase() === name) return parts.slice(1)
  }
  return null
}

// Baseline script-src sources — captured at the POO-304 CSP change (D8);
// POO-414 removed the DevTools-only `http://localhost:8097` from the two pages
// that carried it (rule 04: CSP only narrows). Any NEW source must fail this
// test and get a security review.
const BASELINE_SCRIPT_SRC: Record<string, string[]> = {
  'index.html': ["'self'", "'unsafe-inline'", "'unsafe-eval'", "'wasm-unsafe-eval'"],
  'browser-area.html': ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'"],
  'playground.html': ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'"],
  'canvas-popout.html': ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'"],
  'browser-toolbar.html': ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'"],
  'browser-empty-state.html': ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'"],
}

describe('renderer CSP (POO-304 D8)', () => {
  it('all six pages carry a parseable meta CSP', () => {
    expect(readdirSync(RENDERER_DIR).filter((f) => f.endsWith('.html')).sort()).toContain('browser-area.html')
    for (const page of PAGES) {
      const policy = metaCspOf(page)
      expect(directiveOf(policy, 'default-src')).not.toBeNull()
    }
  })

  it('the MAIN window img-src allows blob: (Office in-package images)', () => {
    const imgSrc = directiveOf(metaCspOf('index.html'), 'img-src')
    expect(imgSrc).toContain('blob:')
  })

  it('the browser-area carrier allows blob: images AND the blob: worker (worker-src verbatim like main)', () => {
    const policy = metaCspOf('browser-area.html')
    expect(directiveOf(policy, 'img-src')).toContain('blob:')
    expect(directiveOf(policy, 'worker-src')).toEqual(["'self'", 'blob:'])
  })

  it('script-src gains NO new source on any page', () => {
    for (const page of PAGES) {
      expect(directiveOf(metaCspOf(page), 'script-src')).toEqual(BASELINE_SCRIPT_SRC[page])
    }
  })

  it('the three narrow pages still carry NO worker-src (they never host file tabs)', () => {
    for (const page of ['canvas-popout.html', 'browser-toolbar.html', 'browser-empty-state.html']) {
      expect(directiveOf(metaCspOf(page), 'worker-src')).toBeNull()
    }
  })
})
