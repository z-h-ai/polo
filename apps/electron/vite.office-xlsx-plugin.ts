/**
 * POO-304 (D8) — Vite wiring for `@extend-ai/react-xlsx`'s worker.
 *
 * react-xlsx finds its parsing worker with
 * `new Worker(new URL("./xlsx-worker.js", import.meta.url), { type: "module" })`
 * and offers no option to move it. An IIFE/plain bundle loses the
 * `import.meta.url` context (and the library's own `dist/xlsx-worker.js` is
 * not self-contained — it imports its dependencies by bare specifier), so
 * this plugin reproduces the verified office-spike wiring
 * (`~/reports/2026-12-08-poo304-chat-file-preview/office-spike/`, REPORT Q2):
 *
 * 1. `load` — rewrite the worker URL expression in the library's
 *    `dist/index.js` to `globalThis.__officeXlsxWorkerUrl`, which the runtime
 *    (packages/ui OfficeXlsxContent) points at a Blob URL of the bundled
 *    worker. A missing expression FAILS THE BUILD (the pinned 0.16.0 layout
 *    changed → stop instead of shipping a viewer that cannot parse).
 * 2. `generateBundle` — bundle the library's `dist/xlsx-worker.js` with
 *    esbuild into ONE self-contained ES module and emit it as
 *    `assets/xlsx-worker.js` next to the other renderer assets
 *    (electron-builder already collects `dist/**`).
 * 3. `configureServer` — in dev, serve the SAME bundled output for
 *    `assets/xlsx-worker.js` (the runtime fetches a page-relative URL in both
 *    modes: `file://` in production, the dev server in development).
 *
 * The wasm needs no plugin work: the runtime imports it with Vite's `?url`
 * (`@extend-ai/react-xlsx/duke_sheets_wasm_bg.wasm?url`) so the SINGLE
 * Vite-emitted asset is the only copy (no hand copy — D8 rejected the +4.3 MB
 * duplicate).
 */

import { build as esbuild } from 'esbuild'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Plugin } from 'vite'

/** The exact expression react-xlsx@0.16.0 uses to find its worker. */
const WORKER_URL_NEEDLE = 'new URL("./xlsx-worker.js", import.meta.url)'
/** What the runtime provides instead (Blob URL created from the bundled worker). */
const WORKER_URL_REPLACEMENT = 'globalThis.__officeXlsxWorkerUrl'
/** Where the self-contained worker lands, relative to the renderer output root. */
export const OFFICE_XLSX_WORKER_ASSET = 'assets/xlsx-worker.js'
/** The library's main ESM entry — the only file whose load we rewrite. */
const XLSX_INDEX_PATTERN = /[\\/]@extend-ai[\\/]react-xlsx[\\/]dist[\\/]index\.js$/

/**
 * Bare-import leftovers in the bundled worker (exported for the unit test):
 * a dynamic `import(…)` anywhere in the line (`await import()`, `()=>import()`
 * — U4b 复查 随批改进 4: the old pattern anchored on statement start / a
 * leading `;` and missed those), a side-effect `import "…"` (U4 review P3-17
 * — the old pattern only knew the `from` form), `import … from "…"` and
 * `export … from "…"` (an export re-exporting a bare module) — all resolve
 * against the blob: URL and would fail at Worker construction.
 */
export const BARE_IMPORT_PATTERN =
  /\bimport\s*(?:\(|["'])|\bimport\b[^;]*?\bfrom\s*["']|\bexport\b[^;]*?\bfrom\s*["']/g

interface ResolvedPaths {
  /** The library's main entry (…/@extend-ai/react-xlsx/dist/index.js). */
  indexJs: string
  /** The library's raw worker entry (…/dist/xlsx-worker.js). */
  workerJs: string
}

function resolveLibraryPaths(root: string): ResolvedPaths {
  const require = createRequire(join(root, 'package.json'))
  const indexJs = require.resolve('@extend-ai/react-xlsx')
  return { indexJs, workerJs: join(dirname(indexJs), 'xlsx-worker.js') }
}

/** Bundled self-contained worker source, computed once per process. */
function bundleWorkerSource(resolved: ResolvedPaths): Promise<string> {
  return esbuild({
    entryPoints: [resolved.workerJs],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
    metafile: true,
  }).then((result) => {
    const code = result.outputFiles[0]?.text ?? ''
    // The page creates a module Worker from a Blob URL — the bundle must not
    // keep a single bare import (it would resolve against blob: and fail).
    const leftovers = [...code.matchAll(BARE_IMPORT_PATTERN)].map((match) => match[0].slice(0, 80))
    if (leftovers.length) {
      throw new Error(
        `[office-xlsx] worker bundle is not self-contained: ${JSON.stringify(leftovers)}`,
      )
    }
    return code
  })
}

export function officeXlsxWorkerPlugin(): Plugin {
  let resolved: ResolvedPaths | null = null
  let workerSource: Promise<string> | null = null
  // Whether the load hook ACTUALLY rewrote the library entry — asserted in
  // generateBundle (U4 review P3-17: a renamed entry used to skip silently).
  let rewroteWorkerUrl = false
  const paths = (root: string): ResolvedPaths => (resolved ??= resolveLibraryPaths(root))
  const workerCode = (): Promise<string> => (workerSource ??= bundleWorkerSource(resolved!))

  return {
    name: 'polo-office-xlsx-worker',
    enforce: 'pre',
    configResolved(config) {
      paths(config.root)
    },
    load(id) {
      if (!resolved || !XLSX_INDEX_PATTERN.test(id)) return null
      const source = readFileSync(id, 'utf8')
      if (!source.includes(WORKER_URL_NEEDLE)) {
        throw new Error(
          `[office-xlsx] worker URL expression not found in ${id} — @extend-ai/react-xlsx@0.16.0 layout changed; update vite.office-xlsx-plugin.ts`,
        )
      }
      rewroteWorkerUrl = true
      return source.split(WORKER_URL_NEEDLE).join(WORKER_URL_REPLACEMENT)
    },
    async generateBundle() {
      if (!resolved) return
      if (!rewroteWorkerUrl) {
        throw new Error(
          `[office-xlsx] the worker URL expression was never rewritten — ${resolved.indexJs} did not go through the plugin's load hook (module layout / entry changed?); update XLSX_INDEX_PATTERN in vite.office-xlsx-plugin.ts`,
        )
      }
      this.emitFile({
        type: 'asset',
        fileName: OFFICE_XLSX_WORKER_ASSET,
        source: await workerCode(),
      })
    },
    configureServer(server) {
      if (!resolved) return
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? '').split('?')[0]
        if (!url.endsWith(`/${OFFICE_XLSX_WORKER_ASSET}`)) return next()
        void workerCode().then(
          (code) => {
            res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
            res.setHeader('Cache-Control', 'no-store')
            res.end(code)
          },
          (error) => {
            res.statusCode = 500
            res.end(`[office-xlsx] worker bundle failed: ${error instanceof Error ? error.message : String(error)}`)
          },
        )
      })
    },
  }
}
