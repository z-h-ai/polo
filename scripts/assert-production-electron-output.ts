#!/usr/bin/env bun
/**
 * POO-304 — production output guards for the Electron build/dist pipeline.
 *
 * 1. (POO_AI_CLI_ARTIFACT_OUTPUT_DIR, pre-existing) the CLI artifact output
 *    override is test-only; production electron:build/electron:dist fail
 *    closed instead of writing artifacts to a redirected directory.
 * 1b. (POO-414 R6, `--require-output`) every built renderer page (.html)
 *    carries no Google Fonts origins and no React DevTools origin, and the
 *    first-screen STATIC import closure stays within its measured budget
 *    (see the POO-414 section before `main()`).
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
 * - xlsx: EVERY chunk carrying the library-unique locator string
 *   (`XLSX is too large to preview interactively`) is checked — not just the
 *   first one (U4b 复查 随批改进 2: `.find` let a second, unpatched locator
 *   chunk bypass the gate) — and EVERY `window.open(` inside each of them
 *   must sit behind the host-callback gate — a call-ternary /
 *   else-if-typeof-window shape — i.e. the patch's `if (onOpenLink) onOpenLink
 *   (target); else if (typeof window !== "undefined") window.open(...)` in
 *   minified or source form. A raw `window.open` in a library chunk is the
 *   unpatched bypass; `window.open` in OTHER chunks (CodeMirror, ECharts) is
 *   out of scope by construction.
 *
 * SHAPE BINDING (U4b 复查 随批改进 3): the xlsx gate's
 * `XLSX_WINDOW_OPEN_HOST_GATE` is tied to the BUILD's minifier shape — the
 * esbuild call-ternary compression (`u?u(C):typeof window<"u"&&window.open(`)
 * — and the pptx template regex to esbuild's template concatenation. A
 * different compressor (terser / swc) or a template change can DRIFT the
 * shape without the patch being missing: the failures below therefore split
 * into 「补丁缺失」 (PATCH MISSING — the library/patch never reached the
 * build; see scripts/apply-dependency-patches.ts) and 「压缩器形状漂移」
 * (COMPRESSOR SHAPE DRIFT — re-derive the pattern from the REAL built chunk
 * or the patched node_modules dist).
 *
 * Content is whitespace-normalized before matching, so the SAME shapes match
 * the pre-minification `node_modules` dists (the unit-test fixtures are the
 * REAL patched library files, and the pristine shapes are produced by
 * in-memory restore transforms on them — no handwritten fixture shapes).
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { PI_AGENT_IMAGE_WASM_FILE } from './build/pi-agent-server-staging.ts'
// POO-420 A3: the expected lazy languages are derived from the canonical
// registry, so adding a locale cannot ship without its chunk.
import { LOCALE_REGISTRY } from '../packages/shared/src/i18n/registry.ts'

if (process.env.POLO_AI_CLI_ARTIFACT_OUTPUT_DIR) {
  throw new Error(
    'POLO_AI_CLI_ARTIFACT_OUTPUT_DIR is test-only; production electron:build/electron:dist fail closed.',
  )
}

/** The renderer output the renderer build writes (vite.config.ts outDir). */
export const RENDERER_DIST_DIR = 'apps/electron/dist/renderer'
/** The main-process output directory (main.cjs and the POO-318 worker chunk). */
export const MAIN_DIST_DIR = 'apps/electron/dist'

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
  // the raw interpolation must not survive anywhere. The failure messages
  // name BOTH directions (U4b 复查 随批改进 3): a missing library/patch and a
  // drifted minified shape look identical from the outside.
  const tooltipChunk = contents.find(
    (content) => PPTX_TOOLTIP_PATCHED.test(content) || PPTX_TOOLTIP_PRISTINE.test(content),
  )
  if (!tooltipChunk) {
    problems.push(
      '@aiden0z/pptx-renderer (patches/@aiden0z__pptx-renderer@1.2.4.patch): bubble tooltip template found in NO chunk — PATCH MISSING (the patch/library did not reach the build; scripts/apply-dependency-patches.ts) or COMPRESSOR SHAPE DRIFT (terser/swc/template concatenation changed the minified form): re-derive PPTX_TOOLTIP_PATCHED from the real chunk under '
        + rendererDistDir,
    )
  } else if (!PPTX_TOOLTIP_PATCHED.test(tooltipChunk)) {
    problems.push(
      '@aiden0z/pptx-renderer (patches/@aiden0z__pptx-renderer@1.2.4.patch): the tooltip formatter is the UNESCAPED pristine form (patch reverted — script executes on hover)',
    )
  }
  if (contents.some((content) => PPTX_TOOLTIP_PRISTINE.test(content))) {
    problems.push(
      '@aiden0z/pptx-renderer (patches/@aiden0z__pptx-renderer@1.2.4.patch): the RAW `${seriesName}<br/>x: ` interpolation survived (script executes on hover)',
    )
  }

  // --- xlsx: EVERY chunk carrying the library locator is checked — not just
  // the first (U4b 复查 随批改进 2: `.find` let a second, unpatched locator
  // chunk — e.g. a second in-memory copy — bypass the gate entirely).
  const libraryChunks = contents.filter((content) => content.includes(XLSX_LIBRARY_CHUNK_LOCATOR))
  if (libraryChunks.length === 0) {
    problems.push(
      '@extend-ai/react-xlsx (patches/@extend-ai__react-xlsx@0.16.0.patch): PATCH MISSING — the library chunk (located by "'
        + XLSX_LIBRARY_CHUNK_LOCATOR
        + '") is absent from the built output: the node_modules patch did not reach the build (scripts/apply-dependency-patches.ts), or the pinned library/bundling changed',
    )
  }
  for (const [index, libraryChunk] of libraryChunks.entries()) {
    const label = libraryChunks.length > 1
      ? ` (locator chunk ${index + 1}/${libraryChunks.length})`
      : ''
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
        '@extend-ai/react-xlsx (patches/@extend-ai__react-xlsx@0.16.0.patch)'
          + label
          + ': COMPRESSOR SHAPE DRIFT — no window.open exit left in this library chunk: the pinned library layout changed, or the minifier dropped/inlined the exit; re-derive the assertion from the real patch and the patched node_modules dist',
      )
    } else if (ungated > 0) {
      // The gate regex recognizing the shape ELSEWHERE in the same chunk
      // separates the two directions: patch present but some exits raw, vs
      // the gate shape missing everywhere (reverted or drifted).
      const gateRecognized = XLSX_WINDOW_OPEN_HOST_GATE.test(libraryChunk)
      problems.push(
        '@extend-ai/react-xlsx (patches/@extend-ai__react-xlsx@0.16.0.patch)'
          + label
          + ': '
          + ungated
          + ' of '
          + openCount
          + ' window.open exit(s) are NOT behind the onOpenLink host-callback gate — external hyperlinks would open unsanitized popups (FP-21). '
          + (gateRecognized
            ? 'The gate shape IS recognized elsewhere in this chunk — COMPRESSOR SHAPE DRIFT for these exits or a partially reverted patch: re-derive XLSX_WINDOW_OPEN_HOST_GATE from the real chunk under '
            : 'PATCH MISSING (the gate shape appears NOWHERE in this chunk — scripts/apply-dependency-patches.ts) or COMPRESSOR SHAPE DRIFT (terser/swc emit a different ternary/else-if form): re-derive XLSX_WINDOW_OPEN_HOST_GATE from the real chunk under ')
          + rendererDistDir,
      )
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `Office patch shape assertion FAILED in the built renderer output (${chunkFiles.length} chunks under ${rendererDistDir}): `
        + problems.join(' | ')
        + ' — judge each problem above: PATCH MISSING → scripts/apply-dependency-patches.ts; COMPRESSOR SHAPE DRIFT → re-derive the pattern from the real chunk or the patched node_modules dist.',
    )
  }
  return { chunks: chunkFiles.length }
}

/**
 * POO-318 — the worker chunk the MAIN build must emit next to main.cjs. The
 * `file:extract-document-text` handler resolves it via `__dirname` at runtime
 * and refuses to convert in-process when it is missing, so an output tree
 * without this file means every document-to-text extraction fails in the
 * packaged app. Fail closed the same way here — the three chunk states
 * (missing / empty / no entry marker), the POO-413 office-library positive
 * check (review M2: the chunk must actually CARRY markitdown-js), plus ONE
 * reverse check:
 *
 * - the chunk-side marker is the worker ENTRY's own fail-loud literal
 *   ("document-text-worker must be spawned as a worker_threads Worker"),
 *   entry-unique by construction. The previous `parentPort` marker had NO
 *   discrimination power — main.cjs itself also carries `parentPort` (the
 *   worker_threads API appears in third-party worker bootstrap code bundled
 *   into the main bundle), so a stale/overwritten chunk failed nothing: the
 *   same WEAK-MARKER failure the U4 P0 review caught for the renderer patch
 *   markers (see the file header above);
 * - the POO-413 positive check (review M2): the chunk must carry markitdown-js'
 *   converter-selection literal ({@link MARKITDOWN_JS_MARKER}) — a chunk
 *   rebuilt without the office conversion chain (or with the library moved
 *   elsewhere) would silently push every attachment conversion onto the
 *   in-thread fallback or fail it;
 * - the reverse check: main.cjs must NOT carry the entry literal — its
 *   presence means the worker entry leaked INTO the main bundle (its
 *   parentPort guard would throw at main-process startup instead of the
 *   conversion running on a worker thread). Missing main.cjs fails closed
 *   too: an unreadable main bundle cannot prove the negative.
 */
export const DOCUMENT_TEXT_WORKER_CHUNK_FILE = 'document-text-worker.cjs'

/**
 * The worker entry's fail-loud literal (the parentPort guard at the top of
 * packages/server-core/src/handlers/rpc/document-text-worker.ts) — present
 * exactly once in the built worker chunk and ZERO times in main.cjs
 * (verified against the real electron:build:main output).
 */
export const DOCUMENT_TEXT_WORKER_ENTRY_MARKER =
  'document-text-worker must be spawned as a worker_threads Worker'

/** The main-process bundle sits in the same output directory as the chunk. */
const MAIN_BUNDLE_FILE = 'main.cjs'

/**
 * POO-413 (PERF-M4) — the MAIN bundle budget. The pre-POO-413 bundle was
 * 51,479,698 bytes ("51.5 MB", decimal — the wording the card measures in);
 * the office-conversion libraries now live in the worker chunk, and the budget
 * pins the result so the weight cannot creep back. Decimal MB (36,000,000
 * bytes): a 40 MB fake file fails with room to spare (PERFM-07).
 *
 * 2026-12-31 re-measurement (POO-666 U8 unblock, baseline dev@ee52ccf2f):
 * the Feishu connector phase 2 (POO-663/664/665 — reaction feedback,
 * inbound merge/enrich, media port, worker respawn) plus the external-access
 * capability surface (POO-668) legitimately add main-process code — measured
 * 36,280,803 bytes (36,000,000 budget + 280,803 over, 0.78%; markitdown-js
 * stays out of the main bundle — office conversion still worker-only).
 * ×1.05 → 38,094,843, rounded → 38,100,000. Next perf batch re-baselines.
 */
export const MAIN_BUNDLE_MAX_BYTES = 38_100_000

/**
 * POO-413 (PERF-M4, review M2) — the office-conversion library marker.
 * markitdown-js (and its pdf-parse chain, ~17 MB) must live ONLY in the
 * document-text worker chunk. The package name `pdf-parse-tt-message-gone`
 * was reviewed as having NO discrimination power: in the built output it
 * appears ONLY inside esbuild's `// node_modules/…` path banners (20× in the
 * real worker chunk, 0× as a string literal) — a minified build strips the
 * banners, so a main.cjs carrying the whole library would still lack the
 * marker and the absence assertion would idle. The marker below is
 * markitdown-js' OWN converter-selection failure literal — code a minifier
 * cannot drop — verified against the real electron:build:main output: exactly
 * 1× in the worker chunk (the positive check lives in
 * {@link assertDocumentTextWorkerChunkInMainOutput}), 0× in main.cjs, 0× in
 * Polo's own sources (comments and test strings only, which bundling strips).
 */
export const MARKITDOWN_JS_MARKER = 'No suitable converter found'

/**
 * POO-413 (PERF-M4) — the bootstrap entry (the Electron `main` module) and
 * its budget: the entry enables the V8 compile cache and requires main.cjs
 * from its own directory, so it must bundle NONE of the main bundle — 8 KB
 * catches an accidental inlining long before it becomes a regression.
 */
export const BOOTSTRAP_ENTRY_FILE = 'entry.cjs'
export const BOOTSTRAP_ENTRY_MAX_BYTES = 8 * 1024

/** The two entry points that must name the bootstrap entry (PERFM-12). */
export const ELECTRON_PACKAGE_JSON = 'apps/electron/package.json'
export const ELECTRON_BUILDER_YML = 'apps/electron/electron-builder.yml'
export const BOOTSTRAP_ENTRY_POINT = 'dist/entry.cjs'

/**
 * POO-413 (PERF-M4) ① + ② — the main bundle fits its size budget and carries
 * NO PDF-library marker. Fail closed on a missing/empty main.cjs (an
 * unreadable bundle cannot prove the negative), on any byte over budget, and
 * on any marker occurrence.
 */
export function assertMainBundleBudgetAndMarkers(
  mainDistDir: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { bytes: number } {
  const mainBundlePath = join(mainDistDir, MAIN_BUNDLE_FILE)
  let content: string
  try {
    content = readFile(mainBundlePath)
  } catch {
    throw new Error(
      `Main bundle MISSING from the main output: ${mainBundlePath} — the size-budget and PDF-marker assertions cannot run, so the output cannot be accepted; build the electron main bundle first (POO-413).`,
    )
  }
  const bytes = statSync(mainBundlePath).size
  if (bytes === 0) {
    throw new Error(`Main bundle is EMPTY: ${mainBundlePath} — rebuild the electron main bundle (POO-413).`)
  }
  if (bytes > MAIN_BUNDLE_MAX_BYTES) {
    throw new Error(
      `Main bundle is over the size budget: ${mainBundlePath} is ${bytes} bytes, budget ${MAIN_BUNDLE_MAX_BYTES} (${Math.round(bytes / 1_000_000)} MB > 36 MB). The office-conversion libraries belong in the worker chunk — check for a reintroduced markitdown-js import and rebuild (POO-413).`,
    )
  }
  if (content.includes(MARKITDOWN_JS_MARKER)) {
    throw new Error(
      `Main bundle carries the office conversion library (markitdown-js marker "${MARKITDOWN_JS_MARKER}" found in ${mainBundlePath}) — markitdown-js and its pdf-parse chain belong ONLY in the document-text worker chunk; remove the static import and rebuild (POO-413).`,
    )
  }
  return { bytes }
}

/**
 * POO-413 (PERF-M4) ③ — the bootstrap entry exists in the main output and
 * stays within its 8 KB budget (it must never inline the main bundle).
 */
export function assertBootstrapEntryArtifact(
  mainDistDir: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { path: string; bytes: number } {
  const entryPath = join(mainDistDir, BOOTSTRAP_ENTRY_FILE)
  let content: string
  try {
    content = readFile(entryPath)
  } catch {
    throw new Error(
      `Bootstrap entry MISSING from the main output: ${entryPath} — Electron's main module IS this entry (both package.json and electron-builder.yml point at it), so a packaged app without it cannot start; build the electron main bundle first (POO-413).`,
    )
  }
  const bytes = statSync(entryPath).size
  if (bytes === 0) {
    throw new Error(`Bootstrap entry is EMPTY: ${entryPath} — rebuild the electron main bundle (POO-413).`)
  }
  if (bytes > BOOTSTRAP_ENTRY_MAX_BYTES) {
    throw new Error(
      `Bootstrap entry is over its budget: ${entryPath} is ${bytes} bytes, budget ${BOOTSTRAP_ENTRY_MAX_BYTES} (8 KB) — the entry bundles part of the main bundle, which defeats the compile-cache bootstrap; fix the entry's imports and rebuild (POO-413).`,
    )
  }
  if (!content.includes('main.cjs')) {
    throw new Error(
      `Bootstrap entry does not reference the main bundle: ${entryPath} carries no "main.cjs" — the entry's whole job is requiring the main bundle beside it; the chunk is stale or wrong (POO-413).`,
    )
  }
  return { path: entryPath, bytes }
}

/**
 * The `main:` value inside the electron-builder.yml `extraMetadata:` block
 * (the packaged app's entry point — electron-builder overlays it onto the
 * packaged package.json). Comment lines and blank lines inside the block are
 * skipped; the block ends at the first non-indented line. `null` when the
 * block or the key is absent.
 */
export function extraMetadataMainOf(builderYml: string): string | null {
  const lines = builderYml.split('\n')
  const start = lines.findIndex(line => line.trim() === 'extraMetadata:')
  if (start < 0) return null
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index]!
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (!/^\s/.test(line)) break
    const match = line.match(/^\s+main:\s*(\S+)\s*$/)
    if (match) return match[1]!
  }
  return null
}

/**
 * POO-413 (PERF-M4) ③ — BOTH entry points name the bootstrap entry:
 * `apps/electron/package.json` `main` (dev + `electron .`) and
 * `electron-builder.yml` `extraMetadata.main` (the packaged app — the second
 * one is what an installed copy actually runs, PERFM-12).
 */
export function assertBootstrapEntryPoints(
  repoRoot: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): void {
  const packageJsonPath = join(repoRoot, ELECTRON_PACKAGE_JSON)
  let packageMain: string | undefined
  try {
    packageMain = (JSON.parse(readFile(packageJsonPath)) as { main?: string }).main
  } catch {
    throw new Error(`Electron package.json is MISSING or unreadable: ${packageJsonPath} — the entry-point assertion cannot run (POO-413).`)
  }
  if (packageMain !== BOOTSTRAP_ENTRY_POINT) {
    throw new Error(
      `Electron package.json main is "${String(packageMain)}", expected "${BOOTSTRAP_ENTRY_POINT}" (${packageJsonPath}) — the dev/runtime entry must be the bootstrap, not the 51 MB main bundle (POO-413).`,
    )
  }

  const builderYmlPath = join(repoRoot, ELECTRON_BUILDER_YML)
  let ymlMain: string | null
  try {
    ymlMain = extraMetadataMainOf(readFile(builderYmlPath))
  } catch {
    throw new Error(`electron-builder.yml is MISSING or unreadable: ${builderYmlPath} — the entry-point assertion cannot run (POO-413).`)
  }
  if (ymlMain !== BOOTSTRAP_ENTRY_POINT) {
    throw new Error(
      `electron-builder.yml extraMetadata.main is ${ymlMain === null ? 'ABSENT' : `"${ymlMain}"`}, expected "${BOOTSTRAP_ENTRY_POINT}" (${builderYmlPath}) — the PACKAGED entry must be the bootstrap: electron-builder overlays it onto the packaged package.json (POO-413, PERFM-12).`,
    )
  }
}

export function assertDocumentTextWorkerChunkInMainOutput(
  mainDistDir: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { path: string; bytes: number } {
  const chunkPath = join(mainDistDir, DOCUMENT_TEXT_WORKER_CHUNK_FILE)
  let content: string
  try {
    content = readFile(chunkPath)
  } catch {
    throw new Error(
      `Document-text worker chunk MISSING from the main output: ${chunkPath} — the main build (scripts/electron-build-main.ts / build:main) must emit it; the handler refuses in-process conversion (POO-318), so packaged document extraction would always fail.`,
    )
  }
  if (content.length === 0) {
    throw new Error(
      `Document-text worker chunk is EMPTY: ${chunkPath} — rebuild the electron main bundle.`,
    )
  }
  if (!content.includes(DOCUMENT_TEXT_WORKER_ENTRY_MARKER)) {
    throw new Error(
      `Document-text worker chunk carries no entry marker ("${DOCUMENT_TEXT_WORKER_ENTRY_MARKER}"): ${chunkPath} — stale or overwritten chunk (even one that still mentions parentPort, which main.cjs also carries); rebuild the electron main bundle (POO-318).`,
    )
  }
  // POO-413 (review M2): the office conversion chain must actually be IN the
  // chunk — markitdown-js' own literal, verified once in the real chunk.
  if (!content.includes(MARKITDOWN_JS_MARKER)) {
    throw new Error(
      `Document-text worker chunk carries no office-conversion library marker ("${MARKITDOWN_JS_MARKER}", markitdown-js' own literal): ${chunkPath} — the conversion chain is missing from the chunk (stale rebuild, or the library moved); rebuild the electron main bundle (POO-413).`,
    )
  }
  const mainBundlePath = join(mainDistDir, MAIN_BUNDLE_FILE)
  let mainBundle: string
  try {
    mainBundle = readFile(mainBundlePath)
  } catch {
    throw new Error(
      `Main bundle MISSING from the main output: ${mainBundlePath} — the worker-entry leak (reverse) assertion cannot run, so the output cannot be accepted; build the electron main bundle first (POO-318).`,
    )
  }
  if (mainBundle.includes(DOCUMENT_TEXT_WORKER_ENTRY_MARKER)) {
    throw new Error(
      `The document-text worker entry leaked INTO the main bundle: ${mainBundlePath} carries the worker-entry-only marker ("${DOCUMENT_TEXT_WORKER_ENTRY_MARKER}") — the conversion entry must stay in its own chunk, not on the main-process startup path; rebuild the electron main bundle (POO-318).`,
    )
  }
  return { path: chunkPath, bytes: statSync(chunkPath).size }
}

/**
 * POO-399 — the two locations the photon image-library wasm and the patched
 * pi agent bundle must ship in: the staged resource (packaged as
 * `Contents/Resources/app/resources/pi-agent-server/`, the FIRST path the
 * runtime resolver picks) and the dist/resources copy (packaged via the
 * blanket `dist/**` file rule). Both are fail-closed below.
 */
export const PI_AGENT_STAGED_RESOURCE_DIR = 'apps/electron/resources/pi-agent-server'
export const PI_AGENT_DIST_COPY_RESOURCE_DIR = 'apps/electron/dist/resources/pi-agent-server'

/** The dependency patch the runtime markers come from (named in every failure). */
export const PI_AGENT_IMAGE_PATCH_FILE = 'patches/@mariozechner__pi-coding-agent@0.73.1.patch'

/**
 * POO-399 patch markers as they survive the bun bundle. The bundled output
 * renames identifiers with numeric suffixes, so the two code-level markers
 * are REGEXES over shapes, not names; the honest-message marker is a string
 * literal no minifier can drop.
 *
 * The fallback marker must be the WHOLE patched entry — `path.join(path
 * .dirname(fileURLToPath(import.meta.url)), WASM_FILENAME)` — not just the
 * dirname call: upstream's own `dist/core/extensions/loader.js` (inlined
 * into the same bundle) already carries one bare
 * `path.dirname(fileURLToPath(import.meta.url))`, so the bare shape matches
 * an UNPATCHED bundle and has no discrimination power. The join-with-
 * WASM_FILENAME shape exists exactly once, in the patched fallback list
 * (verified against the real staged bundle: 1 match patched, 0 unpatched).
 */
const PI_AGENT_IMAGE_FALLBACK_MARKER =
  /path\d*\.join\(\s*path\d*\.dirname\(fileURLToPath\d*\(import\.meta\.url\)\),\s*WASM_FILENAME\s*\)/
const PI_AGENT_IMAGE_PROBE_MARKER = /isImageProcessorAvailable\d*\s*\(/
const PI_AGENT_IMAGE_HONEST_MARKER =
  'the image processing component is unavailable in this installation'

/**
 * Marker problems in one bundle content — shared by the assert function and
 * the pipeline tests that check the freshly staged index.js.
 */
export function findPiAgentImageMarkerProblems(content: string): string[] {
  const missing: string[] = []
  if (!PI_AGENT_IMAGE_FALLBACK_MARKER.test(content)) {
    missing.push(`wasm fallback-list marker (${PI_AGENT_IMAGE_FALLBACK_MARKER.source})`)
  }
  if (!PI_AGENT_IMAGE_PROBE_MARKER.test(content)) {
    missing.push(`image-library availability probe marker (${PI_AGENT_IMAGE_PROBE_MARKER.source})`)
  }
  if (!content.includes(PI_AGENT_IMAGE_HONEST_MARKER)) {
    missing.push(`honest unavailable-message marker ("${PI_AGENT_IMAGE_HONEST_MARKER}")`)
  }
  return missing
}

/**
 * POO-399 — fail closed unless BOTH staged locations carry the complete
 * image runtime: `index.js` (present, non-empty, all three patch markers)
 * and a non-empty `photon_rs_bg.wasm` beside it. A location missing the wasm
 * means assistant image reads fall back to the byte-budget path in the
 * packaged app and oversized images are reported as unavailable; missing
 * markers mean the dependency patch did not reach the build. Errors name the
 * directory, the file or marker, and the patch file.
 */
export function assertPiAgentImageRuntimeInStagedOutput(
  stagedDir: string,
  distCopyDir: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { checkedDirs: string[]; bytes: number } {
  const checkedDirs: string[] = []
  const problems: string[] = []
  let bytes = 0
  for (const dir of [stagedDir, distCopyDir]) {
    checkedDirs.push(dir)
    const indexFile = join(dir, 'index.js')
    const wasmFile = join(dir, PI_AGENT_IMAGE_WASM_FILE)
    let indexContent: string
    try {
      indexContent = readFile(indexFile)
      if (indexContent.length === 0) throw new Error('empty')
    } catch {
      problems.push(
        `${dir}: index.js is MISSING or EMPTY (${indexFile}) — stage the pi agent bundle first (electron:build / prepare-platform-runtime)`,
      )
      continue
    }
    let wasmSize = 0
    try {
      wasmSize = statSync(wasmFile).size
    } catch {
      problems.push(
        `${dir}: ${PI_AGENT_IMAGE_WASM_FILE} is MISSING (${wasmFile}) — assistant image reads fall back to the byte-budget path and oversized images are reported as unavailable in the packaged app (${PI_AGENT_IMAGE_PATCH_FILE})`,
      )
      continue
    }
    if (wasmSize === 0) {
      problems.push(
        `${dir}: ${PI_AGENT_IMAGE_WASM_FILE} is EMPTY (${wasmFile}) — ${PI_AGENT_IMAGE_PATCH_FILE}`,
      )
      continue
    }
    bytes = wasmSize
    const missingMarkers = findPiAgentImageMarkerProblems(indexContent)
    if (missingMarkers.length > 0) {
      problems.push(
        `${dir}: index.js lacks the POO-399 patch markers (${missingMarkers.join('; ')}) — the dependency patch did not reach the build; run scripts/apply-dependency-patches.ts and rebuild (${PI_AGENT_IMAGE_PATCH_FILE})`,
      )
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `Pi agent image runtime assertion FAILED across ${checkedDirs.join(' | ')}: ${problems.join(' | ')}`,
    )
  }
  return { checkedDirs, bytes }
}

/**
 * POO-422 (rule 01) — the preload bundles must be ZOD-FREE.
 *
 * Root cause (POO-422 card, 2026-12-17 measurements): the preload's static
 * import graph pulled in 76 zod files (536 KB, 25.6% of the bundle) through
 * two barrels — `apps/electron/src/shared/types.ts` and the
 * `@polo-ai/server-core/transport` index — and preload top-level schema
 * construction cost ~40 ms of every cold start / window reload. The import
 * graph is now de-barreled (leaf imports only); this gate pins the result on
 * the REAL built artifacts: every `*-preload.cjs` the preload build emits
 * must carry no zod. Fixtures: `scripts/__tests__/assert-production-
 * electron-output.test.ts` feeds a synthetic zod-containing bundle and
 * expects the failure.
 *
 * MARKERS (OR-combined — any ONE occurrence trips the gate; both are
 * zod-specific, so a legitimate zod-free bundle cannot false-fail):
 *
 * - `'node_modules/zod/'` — esbuild's module banner comments
 *   (`// node_modules/zod/v4/core/…`), present in the unminified output the
 *   preload build writes (electron-build-preload.ts runs esbuild without
 *   --minify). Stripped by a minifier, hence the second marker.
 * - `'invalid_type'` — zod v4's issue-type string literal, emitted by zod
 *   core as `code: "invalid_type"` (75× in the pre-POO-422
 *   bootstrap-preload.cjs, 0× after). A string literal no minifier can drop,
 *   so the gate stays live even if the build turns on minification.
 *   Discrimination: 0× in the app's own sources (apps/electron/src,
 *   packages/shared/src, packages/server-core/src) and 0× in every other
 *   node_modules package that reaches a preload bundle (ws, electron-log,
 *   open and its tree) — verified against the real pre-change bundle.
 */
/**
 * The REQUIRED preload bundles the preload build must emit — MUST-EXIST
 * assertions in {@link assertPreloadBundlesContainNoZod}. The zod scan is NOT
 * limited to this list: every other `*-preload.cjs` found in the dist
 * directory is enumerated and scanned too, so a newly added preload entry
 * (e.g. `extra-new-preload.cjs`) cannot ship unscanned just because this
 * list was not extended.
 */
export const PRELOAD_BUNDLE_FILES: readonly string[] = [
  'app-sdk-preload.cjs',
  'bootstrap-preload.cjs',
  'browser-file-tab-preload.cjs',
  'browser-overlay-preload.cjs',
  'browser-toolbar-preload.cjs',
]

/** The cold-start preload bundle (the main window's preload — PLD-01's subject). */
export const BOOTSTRAP_PRELOAD_BUNDLE_FILE = 'bootstrap-preload.cjs'

export const ZOD_PRELOAD_MARKERS: readonly string[] = ['node_modules/zod/', 'invalid_type']

/** Zod-marker occurrences in one bundle content — shared by the assert
 * function and the unit-test fixtures. */
export function findZodMarkersInPreloadBundle(content: string): string[] {
  return ZOD_PRELOAD_MARKERS.filter((marker) => content.includes(marker))
}

/**
 * Every `*-preload.cjs` bundle file emitted in the preload output dir (flat
 * readdir with file types, same discovery style as the renderer page gate's
 * {@link collectRendererHtmlFiles}). Required bundles are
 * {@link PRELOAD_BUNDLE_FILES}; anything else this returns is a newly added
 * preload entry that must be scanned as well.
 */
export function collectPreloadBundleFiles(preloadDistDir: string): string[] {
  let entries
  try {
    entries = readdirSync(preloadDistDir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('-preload.cjs'))
    .map((entry) => entry.name)
    .sort()
}

/**
 * POO-422 (rule 01) — fail closed unless EVERY built preload bundle carries
 * no zod marker. The five required entry bundles
 * ({@link PRELOAD_BUNDLE_FILES}) are MUST-EXIST assertions — a missing or
 * empty one fails closed (a stale or skipped preload build cannot prove the
 * negative). Beyond them, every other `*-preload.cjs` enumerated in the dist
 * directory ({@link collectPreloadBundleFiles}) is scanned too, so a newly
 * added preload entry cannot ship unscanned.
 */
export function assertPreloadBundlesContainNoZod(
  preloadDistDir: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { checked: string[]; bytes: number } {
  const problems: string[] = []
  const checked: string[] = []
  let bytes = 0
  const scanBundle = (file: string): void => {
    const bundlePath = join(preloadDistDir, file)
    let content: string
    try {
      content = readFile(bundlePath)
      if (content.length === 0) throw new Error('empty')
    } catch {
      problems.push(
        `${file} is MISSING or EMPTY (${bundlePath}) — the preload build (electron:build:preload) must emit every entry; an unreadable bundle cannot prove zod is out (POO-422 rule 01)`,
      )
      return
    }
    checked.push(bundlePath)
    bytes += Buffer.byteLength(content)
    const markers = findZodMarkersInPreloadBundle(content)
    for (const marker of markers) {
      problems.push(
        `${file} carries a zod marker ("${marker}", ${content.split(marker).length - 1}×) — a static import pulled zod back into the preload startup path (POO-422 rule 01): the preload graph must import leaf modules (@polo-ai/shared/protocol/{channels,routing,types}, server-core transport/client|capabilities) instead of the @polo-ai/shared/protocol / @polo-ai/server-core/transport barrels; find the import edge and rebuild`,
      )
    }
  }
  for (const file of PRELOAD_BUNDLE_FILES) {
    scanBundle(file)
  }
  const discoveredExtraBundles = collectPreloadBundleFiles(preloadDistDir).filter(
    (file) => !PRELOAD_BUNDLE_FILES.includes(file),
  )
  for (const file of discoveredExtraBundles) {
    scanBundle(file)
  }
  if (problems.length > 0) {
    throw new Error(
      `Preload bundle zod assertion FAILED (${checked.length} bundles scanned under ${preloadDistDir} — ${PRELOAD_BUNDLE_FILES.length} required + ${discoveredExtraBundles.length} discovered extra): ${problems.join(' | ')}`,
    )
  }
  return { checked, bytes }
}

/**
 * POO-422 — the cold-start preload budget. The pre-POO-422 bundle was
 * 1,354,680 bytes (unminified esbuild, dev@837ecec2c base — 25.6% zod); with
 * the contract schemas out it measures 338,731 bytes on the POO-422 branch
 * (`electron:build:preload`, 2026-12-18). ×1.05, rounded up to whole KB, so
 * the budget pins the slimming and catches a heavy module creeping back even
 * if the zod markers above ever drift. The budget catches a REGRESSION, not
 * intentional changes: raising it requires a re-measurement and a note in the
 * perf card.
 *
 * Correction to the POO-422 commit-note wording ("drops the server.ts ws/http
 * chain from preload"): the server.ts STATIC chain left the bundle, but ws
 * itself is still in it lazily (~126 KB in a `__commonJS` wrapper, no
 * top-level call) — this budget covers lazy ws too.
 *
 * 2026-12-23 re-measurement (POO-487, baseline dev@4ac482e96): the identity
 * client adds six REQUIRED self-identity RPC wrappers to the preload startup
 * path (adminGetMyProfile / adminFetchAvatarImage / adminUpdateMyProfile /
 * adminUploadMyAvatar / adminDeleteMyAvatar /
 * adminUpdateMyEnterpriseMembershipName) plus their channel constants —
 * measured 356,570 bytes (356,352 budget + 218 over, no heavy module
 * reintroduced; zod-free gate still green). ×1.05, ceil to whole KB →
 * 374,784.
 *
 * 2026-12-31 re-measurement (POO-666 U8 unblock, baseline dev@ee52ccf2f):
 * the external-access channel family (POO-669/668/670) legitimately extends
 * the preload-visible contract (new RPC channel schemas + frozen-channel
 * table + error-code leaf, zod-free discipline respected) — measured
 * 382,443 bytes (374,784 budget + 7,659 over, no heavy module reintroduced).
 * ×1.05, ceil to whole KB → 402,432. Next perf batch re-baselines.
 */
export const BOOTSTRAP_PRELOAD_MAX_BYTES = 402_432

/**
 * Fail closed unless the bootstrap (main-window) preload bundle stays within
 * {@link BOOTSTRAP_PRELOAD_MAX_BYTES}.
 */
export function assertBootstrapPreloadWithinBudget(
  preloadDistDir: string,
  statSize: (path: string) => number = (path) => statSync(path).size,
  budget: number = BOOTSTRAP_PRELOAD_MAX_BYTES,
): { bytes: number; budget: number } {
  const bundlePath = join(preloadDistDir, BOOTSTRAP_PRELOAD_BUNDLE_FILE)
  let bytes: number
  try {
    bytes = statSize(bundlePath)
  } catch {
    throw new Error(
      `Bootstrap preload bundle MISSING: ${bundlePath} — the size budget cannot run; build the preload bundles first (electron:build:preload, POO-422).`,
    )
  }
  if (bytes > budget) {
    throw new Error(
      `Bootstrap preload bundle is over the size budget: ${bundlePath} is ${bytes} bytes, budget ${budget} (${Math.round(bytes / 1_000)} KB > ${Math.round(budget / 1_000)} KB) — a heavy module (e.g. zod, yaml, or the server-core barrel) is back on the preload startup path (POO-422); find the import edge and rebuild.`,
    )
  }
  return { bytes, budget }
}

/**
 * POO-414 R6 — first-screen gates over the BUILT renderer output.
 *
 * ① Every built renderer page must be self-contained: no Google Fonts origins
 *    (R1 self-hosts Inter / JetBrains Mono behind assets/fonts/ — main window
 *    AND the secondary entries: playground, browser toolbar / empty state /
 *    area, canvas popout) and no React DevTools origin (R2 restricts the
 *    injection to the Vite dev server, which re-adds the CSP entries via
 *    vite.devtools-csp-plugin.ts). Rule 04: the CSP only ever shrinks.
 * ② The first-screen STATIC closure stays within budget: starting from the
 *    main entry chunk in the Vite manifest, follow STATIC `imports` only
 *    (dynamicImports are async content chunks — mermaid/pdf/diffs/day-picker
 *    land there by design, R5) and sum the JS+CSS output sizes. The woff2
 *    font files sit outside the import graph (CSS-referenced) and are a
 *    constant ~407 KB; the budget below is measured WITHOUT them.
 */

/**
 * Strings no built renderer page may carry (POO-414 PERFR-01/R6): the two
 * Google Fonts origins removed by R1 and the React DevTools origin removed
 * from the artifact CSP by R2.
 */
export const FORBIDDEN_RENDERER_HTML_STRINGS: readonly string[] = [
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'localhost:8097',
]

/** Collect every built .html page under the renderer output (recursive). */
export function collectRendererHtmlFiles(rendererDistDir: string): string[] {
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
      else if (entry.isFile() && entry.name.endsWith('.html')) files.push(path)
    }
  }
  visit(rendererDistDir)
  return files.sort()
}

/**
 * Fail closed unless EVERY built renderer page (index.html, playground.html,
 * browser-*.html, canvas-popout.html, …) is free of the R1/R2 external
 * origins and devtools entries.
 */
export function assertRendererHtmlFilesAreSelfContained(
  rendererDistDir: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { files: string[] } {
  const htmlFiles = collectRendererHtmlFiles(rendererDistDir)
  if (htmlFiles.length === 0) {
    throw new Error(
      `No built renderer pages (.html) found under ${rendererDistDir} — run the renderer build first (POO-414 R6 gate).`,
    )
  }
  const problems: string[] = []
  for (const htmlFile of htmlFiles) {
    let content: string
    try {
      content = readFile(htmlFile)
    } catch {
      problems.push(`${htmlFile}: unreadable built page`)
      continue
    }
    const found = FORBIDDEN_RENDERER_HTML_STRINGS.filter((needle) => content.includes(needle))
    if (found.length > 0) {
      problems.push(
        `${htmlFile} carries forbidden external/devtools entries (${found.join(', ')}) — POO-414 R1/R2: fonts are self-hosted (renderer/fonts.css) and the DevTools wiring is dev-server-only (vite.devtools-csp-plugin.ts); no packaged page may reference these origins.`,
      )
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `Built renderer pages are not self-contained (${htmlFiles.length} pages under ${rendererDistDir}): ${problems.join(' | ')}`,
    )
  }
  return { files: htmlFiles }
}

/** The manifest the renderer build emits (vite.config.ts `manifest: true`). */
export const VITE_MANIFEST_RELATIVE_PATH = '.vite/manifest.json'

/**
 * The renderer output subdirectory the OFL font license texts are staged into
 * by apps/electron/scripts/copy-assets.ts (POO-414 R1). Vite never emits them
 * (no code references the .txt files), so without that staging step the
 * packaged fonts would ship without their required license text.
 */
export const RENDERER_FONT_LICENSES_RELATIVE_DIR = 'assets/fonts'

/** The license texts that must accompany the self-hosted Inter / JetBrains Mono woff2 files. */
export const RENDERER_FONT_LICENSE_FILES: readonly string[] = ['Inter-OFL.txt', 'JetBrainsMono-OFL.txt']

/**
 * Fail closed unless BOTH OFL font license texts are staged into the built
 * renderer output. OFL 1.1 requires the license text to accompany any font
 * distribution; the woff2 files reach dist via fonts.css, the .txt files only
 * via the explicit copy step.
 */
export function assertRendererFontLicensesAreStaged(
  rendererDistDir: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { files: string[] } {
  const files: string[] = []
  for (const licenseFile of RENDERER_FONT_LICENSE_FILES) {
    const licensePath = join(rendererDistDir, RENDERER_FONT_LICENSES_RELATIVE_DIR, licenseFile)
    let content: string
    try {
      content = readFile(licensePath)
    } catch {
      throw new Error(
        `Font license text missing from the built renderer output: ${licensePath} — the self-hosted fonts are OFL-licensed and the license text must ship with them (POO-414 R1); keep the copy step in apps/electron/scripts/copy-assets.ts.`,
      )
    }
    if (!content.includes('SIL OPEN FONT LICENSE')) {
      throw new Error(
        `${licensePath} does not look like an OFL license text (no "SIL OPEN FONT LICENSE" header) — the staged file must be the verbatim OFL text (POO-414 R1).`,
      )
    }
    files.push(licensePath)
  }
  return { files }
}

/**
 * The manifest key of the FIRST-SCREEN entry — the main window's page. Other
 * entries (playground, browser toolbar, …) are separate windows, not part of
 * the cold-start closure.
 */
export const FIRST_SCREEN_MANIFEST_ENTRY_KEY = 'index.html'

/**
 * The first-screen static closure budget (POO-414 R6 / PERFR-05, tightened by
 * POO-420).
 *
 * PERF CARD: this comment block IS the budget's perf card — every raise
 * below records measurement date, base commit, measured bytes, and reason.
 * There is no separate perf-card file in the repo (verified 2026-12-22: no
 * markdown carries the POO-414/420 measurements; the gate comments are the
 * record).
 *
 * POO-467/468 raise — 2026-12-22, base main@0c20978587 (v0.89.0 editor-line
 * merge), measured on the electron:build renderer output AFTER the fix:
 * 4,815,872 → 5,060,096. Reason: the merge carried (a) the POO-467/468
 * notification line's first-screen additions (bell + badge + data hooks)
 * and (b) the POO-449/450 universal-editor line, which together consumed
 * the old budget's remaining headroom. The notification half was LAZY-FIED
 * first (panel body + seen watcher → NotificationPanel.tsx, nudge toast →
 * dynamic import via the light hooks/useNotificationNudge.ts, registry push
 * engine → display-names-registry-push.ts, 「正在进行」 synthesis → lazy
 * panel): 4,829,127 → 4,818,657 bytes (17 files; main chunk 1,202,114).
 * The notification line's static remainder (~4.2 KB: the bell button +
 * count badge — first-screen UI by spec — plus its badge/nudge/registry
 * mount hooks and the TopBar/App wiring) is irreducible; a control
 * measurement with ALL notification mounts removed puts the closure floor
 * at 4,814,466 bytes, i.e. the pre-POO-467/468 lines (editor line, DMG line,
 * quit line, …) had already consumed 228,545 of the old budget's 229,951
 * bytes of headroom over the POO-420 A3 measurement (99.4%) — no static
 * bell can fit under the old value. Re-measured per the raise procedure,
 * ×1.05 rounded up to whole KB → 5,060,096.
 *
 * POO-420 A3 re-measured after moving the seven UI language packs out of the
 * main window's entry graph (electron:build renderer output, POO-420 branch,
 * base dev@1fcbd5dd3 = v0.77.0, 2026-12-17): 4,585,921 bytes of JS+CSS
 * (15 files). The A2 closure measured 6,717,322 bytes on the same tree, with
 * all seven locale bundles (~2.0 MB of JSON literals) inlined in the entry
 * chunk; after the registry split they load through per-language lazy chunks
 * (asserted by the locale gates below). ×1.05, rounded up to whole KB →
 * 4,815,872 (the gate value until POO-467/468).
 *
 * POO-486 U2 re-measured on this integration branch (electron:build renderer
 * output, 2026-12-22): the UNMODIFIED U0 head (d03ca5c1) already measures
 * 4,865,599 bytes (17 files) — the closure drifted past the 4,815,872 gate
 * value during the U0 landings without a re-measure note — and this card's
 * own build measures 4,832,382 bytes (17 files), BELOW that unmodified head
 * (the connector i18n additions ride the lazy market view; the read-only
 * contract additions in shared chunks net out smaller after minification).
 * The gate's doctrine (catch a REGRESSION, re-measure before raising) is
 * followed: ×1.05 of the fresh 4,832,382 measurement, rounded up to whole KB
 * → 5,074,944. The drift between the POO-420 measure and the U0 head is
 * flagged for the next perf pass.
 *
 * Earlier history: POO-420 A2 (Sentry SDK behind the lazy `sentry-lazy`
 * chunk): 6,717,322 bytes (15 files), ×1.05 rounded → 7,053,312 (the gate
 * value until the A3 move); the A1/A2 baseline WITHOUT the SDK move measured
 * 6,842,283 bytes with 108 `@sentry/*` sources across the closure chunk maps,
 * zero after the move. The A2-era note claimed only the two SDK-carrying
 * chunks changed (−124,928 bytes) and "nothing else moved" — off by 33 bytes
 * (the totals differ by 124,961): `@polo-ai/shared/diagnostics/sanitize` left
 * the closure with the SDK init and now lives behind `sentry-lazy` too
 * (POO-420 round 2 B2). Before that, measured AFTER R1–R5 landed (POO-414
 * branch, 2026-12-17): 7,612,171 bytes; after the review fix replaced the
 * last lucide-react namespace import (WorkbenchAccountMenu explicit icon
 * map): 6,804,839 bytes (15 files) → ×1.05 rounded → 7,145,472 (the gate
 * value until POO-420). Baseline before that card (v0.75.0, same
 * build+measurement on 63431bc77, 2026-12-17): 11,103,788 bytes = 10.59 MB;
 * the perf card's 10.18 MB figure is the same baseline measured 2026-12-14.
 * URL-referenced assets (the ~800 KB of Inter/JetBrains Mono/KaTeX fonts)
 * sit outside the import graph and are NOT counted. The budget catches a
 * REGRESSION (a new static import dragging a heavy module back into the
 * startup path), not intentional changes: raising it requires a
 * re-measurement and a note in the perf card.
 */
// 取两侧较大值（POO-486 实测 4,832,382；main 侧 POO-479/480 后更高），×1.05 兜底
export const FIRST_SCREEN_STATIC_CLOSURE_BUDGET_BYTES = 5_074_944

interface ViteManifestNode {
  file?: string
  css?: string[]
  assets?: string[]
  imports?: string[]
  dynamicImports?: string[]
}

/**
 * Resolve the first-screen static closure to output files: from the main
 * entry's manifest node, follow STATIC `imports` transitively (dynamicImports
 * deliberately NOT followed — R5 puts heavy content there on purpose) and
 * collect every JS chunk plus its CSS outputs. URL-referenced assets
 * (node.assets — the woff2/KaTeX fonts, ~800 KB) are NOT part of the import
 * graph and are excluded (see the budget constant's comment).
 */
export function collectFirstScreenStaticClosureFiles(
  rendererDistDir: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): string[] {
  const manifestPath = join(rendererDistDir, VITE_MANIFEST_RELATIVE_PATH)
  let manifest: Record<string, ViteManifestNode>
  try {
    manifest = JSON.parse(readFile(manifestPath)) as Record<string, ViteManifestNode>
  } catch {
    throw new Error(
      `Vite manifest MISSING or unreadable: ${manifestPath} — the renderer build must emit it (vite.config.ts manifest: true); run the renderer build first (POO-414 R6 gate).`,
    )
  }
  const entry = manifest[FIRST_SCREEN_MANIFEST_ENTRY_KEY]
  if (!entry?.file) {
    throw new Error(
      `Vite manifest has no "${FIRST_SCREEN_MANIFEST_ENTRY_KEY}" entry (or it carries no output file): ${manifestPath} — the first-screen closure cannot be computed; check the rollup input list (POO-414 R6 gate).`,
    )
  }
  const files = new Set<string>()
  const visited = new Set<string>()
  const visit = (key: string): void => {
    if (visited.has(key)) return
    visited.add(key)
    const node = manifest[key]
    if (!node?.file) {
      throw new Error(
        `Vite manifest references unknown key "${key}" from the first-screen closure: ${manifestPath} — corrupted or hand-edited manifest (POO-414 R6 gate).`,
      )
    }
    files.add(node.file)
    for (const css of node.css ?? []) files.add(css)
    for (const imported of node.imports ?? []) visit(imported)
  }
  visit(FIRST_SCREEN_MANIFEST_ENTRY_KEY)
  return [...files].map((file) => join(rendererDistDir, file))
}

/**
 * Fail closed unless the first-screen static closure (JS+CSS, main entry,
 * static imports only) is within {@link FIRST_SCREEN_STATIC_CLOSURE_BUDGET_BYTES}.
 */
export function assertFirstScreenStaticClosureWithinBudget(
  rendererDistDir: string,
  statSize: (path: string) => number = (path) => statSync(path).size,
  budget: number = FIRST_SCREEN_STATIC_CLOSURE_BUDGET_BYTES,
): { bytes: number; budget: number; files: number } {
  const files = collectFirstScreenStaticClosureFiles(rendererDistDir)
  const bytes = files.reduce((sum, file) => sum + statSize(file), 0)
  if (bytes > budget) {
    throw new Error(
      `First-screen static closure ${bytes} bytes exceeds the budget ${budget} bytes (${files.length} files) — a static import dragged a heavy module back into the startup path (POO-414 R5/R6): move it behind a lazy boundary or re-measure and raise the budget with a note in the perf card.`,
    )
  }
  return { bytes, budget, files: files.length }
}

/**
 * POO-420 A2 — the marker that must appear in NO first-screen closure source
 * map's `sources` array: the `@sentry/*` packages moved behind the lazy
 * `sentry-lazy` chunk, so any `node_modules/@sentry/` source in a closure
 * chunk's map means a static import dragged the SDK back into the startup
 * path (POO-420 round 2 B3: matched against the PARSED `sources` array, not
 * the raw map text — a comment mentioning the marker, or `sourcesContent`
 * quoting our own sources that mention it, must not trip the gate).
 */
export const SENTRY_SOURCE_MARKER = 'node_modules/@sentry/'

/**
 * The `sources` array of one chunk's source map, parsed (POO-420 round 2 B3).
 * `null` means the map cannot prove anything: unreadable, not JSON, or
 * without a `sources` array — the gates fail closed on that.
 */
function parseSourceMapSources(mapPath: string, readFile: (path: string) => string): string[] | null {
  let map: string
  try {
    map = readFile(mapPath)
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(map)
  } catch {
    return null
  }
  const sources = (parsed as { sources?: unknown } | null)?.sources
  return Array.isArray(sources) ? sources.filter((source): source is string => typeof source === 'string') : null
}

/** Whether one parsed map carries a marker in its `sources` array. */
function mapSourcesContainMarker(sources: string[] | null, marker: string): boolean {
  return sources?.some((source) => source.includes(marker)) ?? false
}

/**
 * POO-420 A2 (rule 11) — every JS chunk of the first-screen STATIC closure
 * must have a source map, and none of them may carry `@sentry/*` sources.
 * Fail closed on a missing map (an unreadable map cannot prove the negative).
 */
export function assertFirstScreenClosureSourceMapsContainNoSentry(
  rendererDistDir: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { checked: string[] } {
  const closureFiles = collectFirstScreenStaticClosureFiles(rendererDistDir)
  const jsFiles = closureFiles.filter((file) => file.endsWith('.js'))
  if (jsFiles.length === 0) {
    throw new Error(
      `First-screen closure carries no JS chunks under ${rendererDistDir} — the source-map assertion cannot run (POO-420 A2 gate).`,
    )
  }
  const checked: string[] = []
  const problems: string[] = []
  for (const jsFile of jsFiles) {
    const mapPath = `${jsFile}.map`
    const sources = parseSourceMapSources(mapPath, readFile)
    if (sources === null) {
      problems.push(
        `${mapPath}: sourcemap MISSING, UNPARSEABLE, or without a sources array for a first-screen closure chunk (build.sourcemap: true must stay on) — an unreadable map cannot prove that the SDK stayed out of the closure (POO-420 A2).`,
      )
      continue
    }
    checked.push(mapPath)
    if (mapSourcesContainMarker(sources, SENTRY_SOURCE_MARKER)) {
      problems.push(
        `${mapPath}: the first-screen closure's source map carries "@sentry/" sources ("${SENTRY_SOURCE_MARKER}" found) — a static import dragged the renderer Sentry SDK back into the startup path (POO-420 A2): it belongs behind lib/sentry-lazy.ts (dynamic import); find the static import and rebuild.`,
      )
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `First-screen closure source maps FAILED (${jsFiles.length} JS chunk(s) under ${rendererDistDir}): ${problems.join(' | ')}`,
    )
  }
  return { checked }
}

/**
 * POO-420 A3 (rule 16) — markers that must appear in NO first-screen closure
 * source map's `sources` array. The seven UI languages' message bundles moved
 * out of the main window's entry graph (`registry.ts` now carries per-language
 * dynamic-import loaders), and `messages-static` / `translate-static` are
 * reachable only from the main process / server-core / CLI / secondary
 * renderer entries.
 *
 * POO-420 round 2 C1 — this map scan is a SECONDARY, best-effort gate, and it
 * is blind to the locale JSON itself: every shipped language pack is far over
 * Vite's 10 kB JSON threshold, so the bundler emits it as a `JSON.parse(…)`
 * virtual module with an EMPTY map `mappings`, and the JSON module appears in
 * NO chunk map's `sources`/`sourcesContent`. The gate that really pins the
 * rule is {@link assertLocaleLazyChunksOutsideFirstScreenClosure} (the Vite
 * manifest must name one lazy chunk per registered language, outside the
 * closure). What THIS gate can still see are the TypeScript modules a static
 * import would drag in — a `messages-static` / `translate-static` source in a
 * closure chunk's map — plus the (hypothetical, sub-threshold) `i18n/locales/`
 * module paths. Matched against the PARSED `sources` array, not the raw map
 * text (round 2 B3).
 */
export const LOCALE_SOURCE_MARKER = 'i18n/locales/'

/** The static message modules the closure must never reach (round 2 C1). */
export const LOCALE_STATIC_MODULE_MARKERS: readonly string[] = [
  'i18n/messages-static',
  'i18n/translate-static',
]

/**
 * POO-420 A3 (rule 16) — every JS chunk of the first-screen STATIC closure
 * must have a source map, and none of them may carry locale-pack sources.
 * Secondary gate (see the marker comment above): the manifest-based lazy
 * chunk assertion is the primary defense. Fail closed on a missing map (an
 * unreadable map cannot prove the negative).
 */
export function assertFirstScreenClosureSourceMapsContainNoLocales(
  rendererDistDir: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { checked: string[] } {
  const closureFiles = collectFirstScreenStaticClosureFiles(rendererDistDir)
  const jsFiles = closureFiles.filter((file) => file.endsWith('.js'))
  if (jsFiles.length === 0) {
    throw new Error(
      `First-screen closure carries no JS chunks under ${rendererDistDir} — the source-map assertion cannot run (POO-420 A3 gate).`,
    )
  }
  const checked: string[] = []
  const problems: string[] = []
  for (const jsFile of jsFiles) {
    const mapPath = `${jsFile}.map`
    const sources = parseSourceMapSources(mapPath, readFile)
    if (sources === null) {
      problems.push(
        `${mapPath}: sourcemap MISSING, UNPARSEABLE, or without a sources array for a first-screen closure chunk (build.sourcemap: true must stay on) — an unreadable map cannot prove that the language packs stayed out of the closure (POO-420 A3).`,
      )
      continue
    }
    checked.push(mapPath)
    const marker = [LOCALE_SOURCE_MARKER, ...LOCALE_STATIC_MODULE_MARKERS].find((needle) =>
      mapSourcesContainMarker(sources, needle),
    )
    if (marker !== undefined) {
      problems.push(
        `${mapPath}: the first-screen closure's source map carries a UI language pack ("${marker}" found) — a static import dragged locale data back into the startup path (POO-420 A3): registry.ts must only expose the per-language load() dynamic imports, and only main-process/server-core/CLI/secondary-renderer code may reach messages-static / translate-static; find the static import and rebuild.`,
      )
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `First-screen closure source maps FAILED (${jsFiles.length} JS chunk(s) under ${rendererDistDir}): ${problems.join(' | ')}`,
    )
  }
  return { checked }
}

/**
 * POO-420 A3 (rule 16) — every registered language must have a LAZY chunk
 * outside the first-screen closure. Located through the Vite manifest (the
 * authoritative record of what the bundler emitted per module): each
 * `i18n/locales/<code>.json` must appear as a manifest entry whose output
 * file exists and is NOT part of the first-screen static closure.
 *
 * POO-420 round 2 C1: this is the PRIMARY locale gate — the one that really
 * catches a regression. The source-map scan
 * ({@link assertFirstScreenClosureSourceMapsContainNoLocales}) is blind to
 * the locale JSON itself (over Vite's 10 kB JSON threshold the pack becomes a
 * `JSON.parse(…)` virtual module with empty map `mappings`, appearing in no
 * chunk map's `sources`), so a language chunk folded back INTO the closure
 * would only show up HERE: the manifest entry's output file would be part of
 * the closure. A language chunk missing entirely means a switch to that
 * language shows English strings; a chunk folded INTO the closure means the
 * pack is back on the startup path. This gate pins the positive for all
 * `LOCALE_REGISTRY` codes, so adding a language cannot silently ship without
 * its chunk.
 */
export function assertLocaleLazyChunksOutsideFirstScreenClosure(
  rendererDistDir: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { found: Record<string, string> } {
  const manifestPath = join(rendererDistDir, VITE_MANIFEST_RELATIVE_PATH)
  let manifest: Record<string, ViteManifestNode>
  try {
    manifest = JSON.parse(readFile(manifestPath)) as Record<string, ViteManifestNode>
  } catch {
    throw new Error(
      `Vite manifest MISSING or unreadable: ${manifestPath} — the locale lazy-chunk assertion cannot run (vite.config.ts manifest: true); run the renderer build first (POO-420 A3 gate).`,
    )
  }
  const closureFiles = new Set(collectFirstScreenStaticClosureFiles(rendererDistDir))
  const found: Record<string, string> = {}
  const problems: string[] = []
  for (const code of Object.keys(LOCALE_REGISTRY)) {
    const manifestKey = Object.keys(manifest).find((key) => key.endsWith(`${LOCALE_SOURCE_MARKER}${code}.json`))
    const file = manifestKey ? manifest[manifestKey]?.file : undefined
    if (!file) {
      problems.push(
        `no lazy renderer chunk for "${code}" ("${LOCALE_SOURCE_MARKER}${code}.json" is not a Vite manifest entry) — a switch to "${code}" would show English: registry.ts must keep the dynamic import for every LOCALE_REGISTRY language; rebuild the renderer (POO-420 A3).`,
      )
      continue
    }
    if (closureFiles.has(join(rendererDistDir, file))) {
      problems.push(
        `the "${code}" locale chunk (${file}) is part of the FIRST-SCREEN CLOSURE — a static import dragged the language pack back into the startup path (POO-420 A3): only main-process/server-core/CLI/secondary-renderer code may reach messages-static / translate-static; find the static import and rebuild.`,
      )
      continue
    }
    try {
      if (readFile(join(rendererDistDir, file)).length === 0) throw new Error('empty')
    } catch {
      problems.push(
        `the "${code}" locale chunk is MISSING or EMPTY from the build output (${join(rendererDistDir, file)} — manifest key "${manifestKey}") — stale or hand-edited output; rebuild the renderer (POO-420 A3).`,
      )
      continue
    }
    found[code] = file
  }
  if (problems.length > 0) {
    throw new Error(
      `Locale lazy chunk assertion FAILED (${Object.keys(LOCALE_REGISTRY).length} languages expected outside the first-screen closure under ${rendererDistDir}): ${problems.join(' | ')}`,
    )
  }
  return { found }
}

/** POO-420 A1 — the id of the immediate first-frame placeholder in index.html. */
export const FIRST_FRAME_PLACEHOLDER_ID = '_boot_splash'

/**
 * POO-420 A1 (rule 11) — the BUILT index.html must carry the first-frame
 * placeholder (the old `#_loader` spinner started at opacity:0 and faded in
 * 0.3s late, so the real first frame waited for React), and the placeholder's
 * own style must paint immediately: no `opacity:0`, no `visibility:hidden`,
 * no `display:none`, no `animation-delay`, and no `animation` shorthand
 * (which can smuggle a delay: `animation: fade 0.4s 0.3s forwards`).
 *
 * POO-420 round 2 B3: the rules are checked across EVERY style source the
 * page carries — every inline `<style>` block mentioning the placeholder
 * (the old code took only the FIRST such block) and every linked stylesheet
 * (the built `index-*.css`), not just the inline block. Patterns are
 * case-insensitive.
 */
export function assertFirstFramePlaceholderInBuiltIndexHtml(
  rendererDistDir: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { placeholderId: string } {
  const htmlPath = join(rendererDistDir, 'index.html')
  let html: string
  try {
    html = readFile(htmlPath)
  } catch {
    throw new Error(
      `Built index.html is MISSING under ${rendererDistDir} — the placeholder assertion cannot run; build the renderer first (POO-420 A1 gate).`,
    )
  }
  const placeholderId = FIRST_FRAME_PLACEHOLDER_ID
  if (!html.includes(`id="${placeholderId}"`)) {
    throw new Error(
      `Built index.html carries no first-frame placeholder (no id="${placeholderId}" in ${htmlPath}) — the cold-start first frame would wait for the React splash again; keep the placeholder markup in apps/electron/src/renderer/index.html (POO-420 A1).`,
    )
  }
  // Every CSS fragment that styles the placeholder: per-rule bodies from the
  // inline blocks (each rule separately, so an unrelated rule sharing a block
  // cannot trip the check) plus per-rule bodies from every linked stylesheet.
  const placeholderRulePattern = new RegExp(`#${placeholderId}[^{}]*\\{[^}]*\\}`, 'g')
  const inlineBlocks = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((match) => match[1]!)
  const fragments: string[] = inlineBlocks.flatMap((block) => block.match(placeholderRulePattern) ?? [])
  const stylesheetHrefs = [...html.matchAll(/<link[^>]*rel="stylesheet"[^>]*>/g)]
    .map((match) => match[0]?.match(/href="([^"]*)"/)?.[1])
    .filter((href): href is string => typeof href === 'string' && !/^(https?:)?\/\//.test(href) && !href.startsWith('data:'))
  for (const href of stylesheetHrefs) {
    const cssPath = join(rendererDistDir, decodeURIComponent(href.replace(/^\.\//, '')))
    let css: string
    try {
      css = readFile(cssPath)
    } catch {
      throw new Error(
        `Built index.html links a stylesheet that cannot be read (${cssPath}) — the placeholder's paint rules cannot be checked there (POO-420 A1 gate).`,
      )
    }
    fragments.push(...(css.match(placeholderRulePattern) ?? []))
  }
  if (fragments.length === 0) {
    throw new Error(
      `Built index.html has the placeholder markup but no inline <style> block or linked stylesheet carries a "#${placeholderId}" rule — the placeholder cannot paint immediately (POO-420 A1).`,
    )
  }
  const problems: string[] = []
  const expectProblem = (pattern: RegExp, label: string): void => {
    if (fragments.some((fragment) => pattern.test(fragment))) problems.push(label)
  }
  expectProblem(/opacity:\s*0(?:[;\s}]|$)/i, 'opacity:0 (the placeholder must be visible on first paint)')
  expectProblem(/visibility:\s*hidden/i, 'visibility:hidden (the placeholder must be visible on first paint)')
  expectProblem(/display:\s*none/i, 'display:none (the placeholder must be visible on first paint)')
  expectProblem(/animation-delay/i, 'animation-delay (no delayed appearance)')
  expectProblem(/animation\s*:/i, 'animation shorthand (a shorthand can smuggle a delay, e.g. "animation: fade 0.4s 0.3s forwards")')
  if (problems.length > 0) {
    throw new Error(
      `First-frame placeholder style is delayed or hidden instead of immediate: ${problems.join('; ')} — in ${htmlPath} (POO-420 A1): the placeholder must paint with the document, like SplashScreen's rest state.`,
    )
  }
  return { placeholderId }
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
  const htmlPages = assertRendererHtmlFilesAreSelfContained(rendererDistDir)
  console.log(
    `[assert-production-electron-output] ${htmlPages.files.length} built renderer page(s) self-contained: no Google Fonts origins, no localhost:8097.`,
  )
  // POO-420 A1: the built index.html carries the immediate first-frame
  // placeholder (no opacity:0, no animation-delay).
  const placeholder = assertFirstFramePlaceholderInBuiltIndexHtml(rendererDistDir)
  console.log(
    `[assert-production-electron-output] First-frame placeholder "#${placeholder.placeholderId}" present in the built index.html and paints immediately: no opacity:0, no animation-delay (POO-420 A1).`,
  )
  const fontLicenses = assertRendererFontLicensesAreStaged(rendererDistDir)
  console.log(
    `[assert-production-electron-output] OFL font license texts staged: ${fontLicenses.files.map((f) => f.split('/').pop()).join(', ')}.`,
  )
  const closure = assertFirstScreenStaticClosureWithinBudget(rendererDistDir)
  console.log(
    `[assert-production-electron-output] First-screen static closure ${closure.bytes} bytes ≤ budget ${closure.budget} bytes (${closure.files} files).`,
  )
  // POO-420 A2: no @sentry/* source in the closure's source maps — the SDK
  // stayed behind the lazy sentry-lazy chunk.
  const closureMaps = assertFirstScreenClosureSourceMapsContainNoSentry(rendererDistDir)
  console.log(
    `[assert-production-electron-output] ${closureMaps.checked.length} first-screen closure source map(s) carry no @sentry sources (POO-420 A2).`,
  )
  // POO-420 A3: no locale pack in the closure's source maps, and one lazy
  // chunk per registered language outside the closure.
  const closureLocaleMaps = assertFirstScreenClosureSourceMapsContainNoLocales(rendererDistDir)
  console.log(
    `[assert-production-electron-output] ${closureLocaleMaps.checked.length} first-screen closure source map(s) carry no i18n/locales sources (POO-420 A3).`,
  )
  const localeChunks = assertLocaleLazyChunksOutsideFirstScreenClosure(rendererDistDir)
  console.log(
    `[assert-production-electron-output] ${Object.keys(localeChunks.found).length} locale lazy chunk(s) present outside the first-screen closure: ${Object.entries(localeChunks.found).map(([code, chunk]) => `${code}→${chunk.split('/').pop()}`).join(', ')} (POO-420 A3).`,
  )
  const mainDistDir = join(import.meta.dir, '..', MAIN_DIST_DIR)
  const workerChunk = assertDocumentTextWorkerChunkInMainOutput(mainDistDir)
  console.log(
    `[assert-production-electron-output] Document-text worker chunk present: ${workerChunk.path} (${workerChunk.bytes} bytes).`,
  )
  // POO-422 (rule 01): every built preload bundle is zod-free, and the
  // cold-start bootstrap preload stays within its measured budget.
  const preloadZod = assertPreloadBundlesContainNoZod(mainDistDir)
  console.log(
    `[assert-production-electron-output] ${preloadZod.checked.length} preload bundle(s) zod-free, ${preloadZod.bytes} bytes total (POO-422 rule 01).`,
  )
  const preloadBudget = assertBootstrapPreloadWithinBudget(mainDistDir)
  console.log(
    `[assert-production-electron-output] Bootstrap preload ${preloadBudget.bytes} bytes ≤ budget ${preloadBudget.budget} (POO-422).`,
  )
  // POO-413 (PERF-M4): the main bundle budget + PDF-marker absence, the
  // bootstrap entry artifact, and both entry points.
  const mainBundle = assertMainBundleBudgetAndMarkers(mainDistDir)
  console.log(
    `[assert-production-electron-output] Main bundle ${mainBundle.bytes} bytes (budget ${MAIN_BUNDLE_MAX_BYTES}); office-library markers absent.`,
  )
  const bootstrapEntry = assertBootstrapEntryArtifact(mainDistDir)
  console.log(
    `[assert-production-electron-output] Bootstrap entry ${bootstrapEntry.path} ${bootstrapEntry.bytes} bytes (budget ${BOOTSTRAP_ENTRY_MAX_BYTES}).`,
  )
  assertBootstrapEntryPoints(join(import.meta.dir, '..'))
  console.log(
    `[assert-production-electron-output] Bootstrap entry points (package.json main + electron-builder.yml extraMetadata.main) → ${BOOTSTRAP_ENTRY_POINT}.`,
  )
  const imageRuntime = assertPiAgentImageRuntimeInStagedOutput(
    join(import.meta.dir, '..', PI_AGENT_STAGED_RESOURCE_DIR),
    join(import.meta.dir, '..', PI_AGENT_DIST_COPY_RESOURCE_DIR),
  )
  console.log(
    `[assert-production-electron-output] Pi agent image runtime present in ${imageRuntime.checkedDirs.length} location(s); photon wasm ${imageRuntime.bytes} bytes.`,
  )
  return 0
}

if (import.meta.main) {
  process.exitCode = main()
}
