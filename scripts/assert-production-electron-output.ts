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
 */
export const MAIN_BUNDLE_MAX_BYTES = 36_000_000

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
  const mainDistDir = join(import.meta.dir, '..', MAIN_DIST_DIR)
  const workerChunk = assertDocumentTextWorkerChunkInMainOutput(mainDistDir)
  console.log(
    `[assert-production-electron-output] Document-text worker chunk present: ${workerChunk.path} (${workerChunk.bytes} bytes).`,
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
