#!/usr/bin/env bun
/**
 * POO-304 — production output guards for the Electron build/dist pipeline.
 *
 * 1. (POO_AI_CLI_ARTIFACT_OUTPUT_DIR, pre-existing) the CLI artifact output
 *    override is test-only; production electron:build/electron:dist fail
 *    closed instead of writing artifacts to a redirected directory.
 * 2. (POO-304 D8, `--require-output`) the BUILT renderer chunks carry the two
 *    Office patch SHAPES (Plan: 「产物断言进发布脚本」). The libraries are
 *    patched in `node_modules` by `scripts/apply-dependency-patches.ts`
 *    (postinstall) and guarded there by a unit test — this is the LAST gate:
 *    the chunks actually being packaged must contain the escaping /
 *    host-callback code, otherwise a hostile document could run script
 *    (FP-21). Fail closed: run AFTER the renderer build
 *    (`electron:build` tail / `electron:dist`), never before it.
 *
 * U4 review (P0): the previous string markers had NO discrimination power —
 * the pptx escape-map literal also occurs verbatim in zrender's own escape
 * map (an UNPATCHED tooltip still PASSED), and the xlsx `onOpenLink`
 * property name is also emitted by Polo's own code (PASSED even with the
 * library branch reverted AND the property stripped from the chunk). The
 * assertions below are STRUCTURAL and tied to the library chunks:
 *
 * - pptx: the chunk carrying the bubble tooltip template must carry the
 *   PATCHED form — every dynamic field routed through the escape call
 *   (`.seriesName)}<br/>x: `) — and the PRISTINE form (`.seriesName}<br/>x: `,
 *   the raw interpolation) must appear NOWHERE;
 * - xlsx: the library chunk is located by a library-unique string
 *   (`XLSX is too large to preview interactively`), and EVERY `window.open(`
 *   inside it must sit behind the host-callback gate — a call-ternary /
 *   else-if-typeof-window shape — i.e. the patch's `if (onOpenLink) onOpenLink
 *   (target); else if (typeof window !== "undefined") window.open(...)` in
 *   minified or source form. A raw `window.open` in the library chunk is the
 *   unpatched bypass; `window.open` in OTHER chunks (CodeMirror, ECharts) is
 *   out of scope by construction.
 *
 * Content is whitespace-normalized before matching, so the SAME shapes match
 * the pre-minification `node_modules` dists (the unit-test fixtures are the
 * REAL patched library files, and the pristine shapes are produced by
 * in-memory restore transforms on them — no handwritten fixture shapes).
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

if (process.env.POLO_AI_CLI_ARTIFACT_OUTPUT_DIR) {
  throw new Error(
    'POLO_AI_CLI_ARTIFACT_OUTPUT_DIR is test-only; production electron:build/electron:dist fail closed.',
  )
}

/** The renderer output the renderer build writes (vite.config.ts outDir). */
export const RENDERER_DIST_DIR = 'apps/electron/dist/renderer'

/**
 * The pptx bubble formatter as the PATCH writes it: every dynamic field is
 * routed through the escape call, so the template reads
 * `${text(k.seriesName)}<br/>x: …` (minified: `${C(I.seriesName)}<br/>x: `).
 */
const PPTX_TOOLTIP_PATCHED = /\.seriesName\s*\)\s*\}\s*<br\/>x: /
/** The PRISTINE formatter interpolates the raw field: `${k.seriesName}<br/>x: `. */
const PPTX_TOOLTIP_PRISTINE = /\.seriesName\s*\}\s*<br\/>x: /

/**
 * The library-unique string that locates the react-xlsx chunk (present once
 * in the library dist and in the built chunk, nowhere else in the app).
 */
const XLSX_LIBRARY_CHUNK_LOCATOR = 'XLSX is too large to preview interactively'

/**
 * The patch's host-callback gate directly before a `window.open(` — the
 * ternary's fallback branch (`u?u(C):typeof window<"u"&&window.open(`) or the
 * source's `else if (typeof window !== "undefined") window.open(`. A window
 * open in the library chunk WITHOUT this shape is the unpatched bypass.
 */
const XLSX_WINDOW_OPEN_HOST_GATE =
  /(?:\?[\w$]+\s*\(\s*[\w$]+\s*\)\s*:\s*|else if \(\s*)typeof window[^;\n]{0,30}[;&)]+\s*window\.open\(/

/** Collapse runs of whitespace so source-form and minified-form shapes match
 * the same patterns (unit fixtures are the unminified library dists). */
function normalize(content: string): string {
  return content.replace(/\s+/g, ' ')
}

/** Every built JS chunk under the renderer output (assets/**, sourcemaps excluded). */
export function collectRendererChunkFiles(rendererDistDir: string): string[] {
  const files: string[] = []
  const visit = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(path)
    }
  }
  visit(rendererDistDir)
  return files.sort()
}

/**
 * Assert the two Office patch shapes in the built renderer chunks. Throws
 * (fail closed) when no chunks exist, a library chunk cannot be located, or
 * a patch shape is missing / reverted.
 */
export function assertOfficePatchShapesInRendererOutput(
  rendererDistDir: string,
  chunkFiles: string[] = collectRendererChunkFiles(rendererDistDir),
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { chunks: number } {
  if (chunkFiles.length === 0) {
    throw new Error(
      `Office patch shape assertion found no renderer chunks under ${rendererDistDir} — run the renderer build first.`,
    )
  }
  const contents = chunkFiles.map((file) => normalize(readFile(file)))

  // ALL problems from BOTH patches are collected into one fail-closed error —
  // a chunk tree with both patches broken names both, not just the first.
  const problems: string[] = []

  // --- pptx: the bubble tooltip chunk must carry the ESCAPED template, and
  // the raw interpolation must not survive anywhere.
  const tooltipChunk = contents.find(
    (content) => PPTX_TOOLTIP_PATCHED.test(content) || PPTX_TOOLTIP_PRISTINE.test(content),
  )
  if (!tooltipChunk) {
    problems.push(
      '@aiden0z/pptx-renderer (patches/@aiden0z__pptx-renderer@1.2.4.patch): bubble tooltip template chunk not found in the built output',
    )
  } else if (!PPTX_TOOLTIP_PATCHED.test(tooltipChunk)) {
    problems.push(
      '@aiden0z/pptx-renderer (patches/@aiden0z__pptx-renderer@1.2.4.patch): the tooltip formatter is the UNESCAPED pristine form (patch reverted)',
    )
  }
  if (contents.some((content) => PPTX_TOOLTIP_PRISTINE.test(content))) {
    problems.push(
      '@aiden0z/pptx-renderer (patches/@aiden0z__pptx-renderer@1.2.4.patch): the RAW `${seriesName}<br/>x: ` interpolation survived (script executes on hover)',
    )
  }

  // --- xlsx: locate the LIBRARY chunk and require every window.open behind
  // the host-callback gate.
  const libraryChunk = contents.find((content) => content.includes(XLSX_LIBRARY_CHUNK_LOCATOR))
  if (!libraryChunk) {
    problems.push(
      '@extend-ai/react-xlsx (patches/@extend-ai__react-xlsx@0.16.0.patch): the library chunk (located by "'
        + XLSX_LIBRARY_CHUNK_LOCATOR
        + '") is missing from the built output — the pinned library or the bundling changed',
    )
  } else {
    const openCount = libraryChunk.match(/window\.open\(/g)?.length ?? 0
    let ungated = 0
    let searchFrom = 0
    while (true) {
      const at = libraryChunk.indexOf('window.open(', searchFrom)
      if (at < 0) break
      const context = libraryChunk.slice(Math.max(0, at - 200), at + 'window.open('.length)
      if (!XLSX_WINDOW_OPEN_HOST_GATE.test(context)) ungated += 1
      searchFrom = at + 'window.open('.length
    }
    if (openCount === 0) {
      problems.push(
        '@extend-ai/react-xlsx (patches/@extend-ai__react-xlsx@0.16.0.patch): no window.open exit left in the library chunk — the pinned library layout changed; re-derive the assertion from the real patch',
      )
    } else if (ungated > 0) {
      problems.push(
        '@extend-ai/react-xlsx (patches/@extend-ai__react-xlsx@0.16.0.patch): '
          + ungated
          + ' of '
          + openCount
          + ' window.open exit(s) in the library chunk are NOT behind the onOpenLink host-callback gate — external hyperlinks would open unsanitized popups (FP-21)',
      )
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `Office patch shape assertion FAILED in the built renderer output (${chunkFiles.length} chunks under ${rendererDistDir}): `
        + problems.join(' | ')
        + ' — the node_modules patches did not reach the build (see scripts/apply-dependency-patches.ts).',
    )
  }
  return { chunks: chunkFiles.length }
}

function main(): number {
  const requireOutput = process.argv.includes('--require-output')
  if (!requireOutput) {
    // Default (pre-build) invocation: only the env guard above runs — the
    // renderer output about to be REPLACED carries no verdict.
    return 0
  }
  const rendererDistDir = join(import.meta.dir, '..', RENDERER_DIST_DIR)
  const { chunks } = assertOfficePatchShapesInRendererOutput(rendererDistDir)
  console.log(
    `[assert-production-electron-output] Office patch shapes present in ${chunks} renderer chunk(s).`,
  )
  return 0
}

if (import.meta.main) {
  process.exitCode = main()
}
