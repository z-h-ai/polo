/**
 * POO-304 (D8) — unit coverage for the production-output Office patch SHAPE
 * assertion (the third leak-guard: 「产物断言进发布脚本」).
 *
 * U4 review (P0): the previous string markers had no discrimination power,
 * and the "pristine turns red" case was a HANDWRITTEN shape that omitted
 * zrender's own escape map — a fake red. These tests use NO handwritten
 * shapes: the positive fixtures are the REAL patched library dists from
 * `node_modules` (their presence is guarded by
 * `apply-dependency-patches.test.ts`), and the pristine shapes are produced
 * by in-memory RESTORE TRANSFORMS on that real content — exactly what
 * reverting the patch does. The last case runs the assertion on the REAL
 * built dist when it exists (the full-build verification rides the
 * `electron:build` tail via `--require-output`; the U5 harness owns the
 * end-to-end cadence).
 *
 * Run per-file: `bun test scripts/__tests__/assert-production-electron-output.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertBootstrapEntryArtifact,
  assertBootstrapEntryPoints,
  assertBootstrapPreloadWithinBudget,
  assertDocumentTextWorkerChunkInMainOutput,
  assertFirstFramePlaceholderInBuiltIndexHtml,
  assertFirstScreenClosureSourceMapsContainNoLocales,
  assertFirstScreenClosureSourceMapsContainNoSentry,
  assertFirstScreenStaticClosureWithinBudget,
  assertLocaleLazyChunksOutsideFirstScreenClosure,
  assertMainBundleBudgetAndMarkers,
  assertOfficePatchShapesInRendererOutput,
  assertPiAgentImageRuntimeInStagedOutput,
  assertPreloadBundlesContainNoZod,
  assertRendererFontLicensesAreStaged,
  assertRendererHtmlFilesAreSelfContained,
  BOOTSTRAP_ENTRY_MAX_BYTES,
  BOOTSTRAP_ENTRY_POINT,
  BOOTSTRAP_PRELOAD_MAX_BYTES,
  collectFirstScreenStaticClosureFiles,
  collectRendererChunkFiles,
  DOCUMENT_TEXT_WORKER_ENTRY_MARKER,
  extraMetadataMainOf,
  findPiAgentImageMarkerProblems,
  findZodMarkersInPreloadBundle,
  FIRST_SCREEN_STATIC_CLOSURE_BUDGET_BYTES,
  FORBIDDEN_RENDERER_HTML_STRINGS,
  LOCALE_SOURCE_MARKER,
  LOCALE_STATIC_MODULE_MARKERS,
  MAIN_BUNDLE_MAX_BYTES,
  MARKITDOWN_JS_MARKER,
  PI_AGENT_IMAGE_PATCH_FILE,
  PRELOAD_BUNDLE_FILES,
  ZOD_PRELOAD_MARKERS,
  RENDERER_FONT_LICENSE_FILES,
  RENDERER_FONT_LICENSES_RELATIVE_DIR,
  SENTRY_SOURCE_MARKER,
} from '../assert-production-electron-output'
import { LOCALE_REGISTRY } from '../../packages/shared/src/i18n/registry'

const REPO_ROOT = join(import.meta.dir, '..', '..')
const XLSX_LIB_PATH = join(REPO_ROOT, 'node_modules', '@extend-ai', 'react-xlsx', 'dist', 'index.js')
const PPTX_LIB_PATH = join(
  REPO_ROOT,
  'node_modules',
  '@aiden0z',
  'pptx-renderer',
  'dist',
  'aiden0z-pptx-renderer.browser.es.js',
)
const RENDERER_DIST = join(REPO_ROOT, 'apps/electron/dist/renderer')
const MAIN_DIST = join(REPO_ROOT, 'apps/electron/dist')

/**
 * Restore transform — pptx: strip the patch's escape calls from the bubble
 * template, i.e. turn `${text(k.seriesName)}<br/>x: ${text(k.value[0])}, …`
 * back into the pristine raw interpolation `${k.seriesName}<br/>x:
 * ${k.value[0]}, …`. Identifier-agnostic (minifier renames tolerated).
 */
function restorePptx(content: string): string {
  return content.replace(
    /(\w+)\(([\w$]+)\.seriesName\)\}(<br\/>x: )\$\{\1\(([\w$]+)\.value\[0\]\)\}(, y: )\$\{\1\(([\w$]+)\.value\[1\]\)\}(, size: )\$\{\1\(([\w$]+)\.value\[2\]\)\}/g,
    '$2.seriesName}$3${$4.value[0]}$5${$6.value[1]}$7${$8.value[2]}',
  )
}

/**
 * Restore transform — xlsx: remove the patch's host-callback gate, i.e. turn
 * `if (onOpenLink) onOpenLink(t); else if (typeof window !== "undefined")
 * window.open(t, …)` (source form) / `u?u(C):typeof window<"u"&&window.open
 * (C, …)` (minified form) back into the pristine unconditional guard.
 */
function restoreXlsx(content: string): string {
  return content
    .replace(
      /(\w+)\s*\?\s*\1\s*\((\w+)\)\s*:\s*typeof window[^;]{0,25}&&\s*window\.open\(\2/g,
      'typeof window !== "undefined" && window.open($2',
    )
    .replace(
      /if \((\w+)\) \1\((\w+)\);\s*else if \(typeof window !== "undefined"\) window\.open\(\2/g,
      'if ($2 && typeof window !== "undefined") window.open($2',
    )
}

describe('assert-production-electron-output (structural shapes)', () => {
  it('collects only built .js chunks, recursively, sorted', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo304-assert-'))
    try {
      mkdirSync(join(root, 'assets', 'nested'), { recursive: true })
      writeFileSync(join(root, 'index.html'), '')
      writeFileSync(join(root, 'assets', 'xlsxView-1.js'), '')
      writeFileSync(join(root, 'assets', 'app-2.js.map'), '')
      writeFileSync(join(root, 'assets', 'nested', 'pptxView-3.js'), '')
      expect(collectRendererChunkFiles(root)).toEqual([
        join(root, 'assets', 'nested', 'pptxView-3.js'),
        join(root, 'assets', 'xlsxView-1.js'),
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('collects nothing for a missing output directory', () => {
    expect(collectRendererChunkFiles('/nonexistent/poo304/renderer')).toEqual([])
  })

  it('the REAL patched library dists pass as chunk contents (postinstall markers verified elsewhere)', () => {
    const chunks = [XLSX_LIB_PATH, PPTX_LIB_PATH]
    expect(
      assertOfficePatchShapesInRendererOutput('/dist/renderer', chunks, (path) => readFileSync(path, 'utf8')),
    ).toEqual({ chunks: 2 })
  })

  it('RESTORING the pptx patch on the real dist turns the assertion red', () => {
    const original = readFileSync(PPTX_LIB_PATH, 'utf8')
    const restored = restorePptx(original)
    // The transform must have bitten — otherwise this case proves nothing.
    expect(restored).not.toBe(original)
    expect(() =>
      assertOfficePatchShapesInRendererOutput(
        '/dist/renderer',
        [XLSX_LIB_PATH, PPTX_LIB_PATH],
        (path) => (path === PPTX_LIB_PATH ? restored : readFileSync(path, 'utf8')),
      ),
    ).toThrow(/@aiden0z\/pptx-renderer/)
  })

  it('RESTORING the xlsx patch on the real dist turns the assertion red', () => {
    const original = readFileSync(XLSX_LIB_PATH, 'utf8')
    const restored = restoreXlsx(original)
    expect(restored).not.toBe(original)
    expect(() =>
      assertOfficePatchShapesInRendererOutput(
        '/dist/renderer',
        [XLSX_LIB_PATH, PPTX_LIB_PATH],
        (path) => (path === XLSX_LIB_PATH ? restored : readFileSync(path, 'utf8')),
      ),
    ).toThrow(/@extend-ai\/react-xlsx/)
  })

  it('U4b 随批改进 2: a SECOND locator chunk carrying the pristine shape no longer bypasses the xlsx gate (双 chunk 绕过)', () => {
    // A build where the library got code-split / duplicated into TWO locator
    // chunks: the first patched, the second carrying the raw window.open.
    // The old `.find` checked only the FIRST locator chunk → PASSED; every
    // locator chunk must now be gated.
    const patched = readFileSync(XLSX_LIB_PATH, 'utf8')
    const restored = restoreXlsx(patched)
    expect(restored).not.toBe(patched)
    expect(() =>
      assertOfficePatchShapesInRendererOutput(
        '/dist/renderer',
        [PPTX_LIB_PATH, 'xlsx-chunk-a', 'xlsx-chunk-b'],
        (path) =>
          path === 'xlsx-chunk-a'
            ? patched
            : path === 'xlsx-chunk-b'
              ? restored
              : readFileSync(path, 'utf8'),
      ),
    ).toThrow(/locator chunk 2\/2/)
    // …and no @aiden0z problem is manufactured by the xlsx failure.
    expect(() =>
      assertOfficePatchShapesInRendererOutput(
        '/dist/renderer',
        [PPTX_LIB_PATH, 'xlsx-chunk-a', 'xlsx-chunk-b'],
        (path) =>
          path === 'xlsx-chunk-a'
            ? patched
            : path === 'xlsx-chunk-b'
              ? restored
              : readFileSync(path, 'utf8'),
      ),
    ).not.toThrow(/@aiden0z\/pptx-renderer/)
  })

  it('both patches restored — the error names BOTH patches', () => {
    const restoredXlsx = restoreXlsx(readFileSync(XLSX_LIB_PATH, 'utf8'))
    const restoredPptx = restorePptx(readFileSync(PPTX_LIB_PATH, 'utf8'))
    expect(() =>
      assertOfficePatchShapesInRendererOutput('/dist/renderer', [XLSX_LIB_PATH, PPTX_LIB_PATH], (path) =>
        path === XLSX_LIB_PATH ? restoredXlsx : restoredPptx,
      ),
    ).toThrow(/@aiden0z\/pptx-renderer/)
    expect(() =>
      assertOfficePatchShapesInRendererOutput('/dist/renderer', [XLSX_LIB_PATH, PPTX_LIB_PATH], (path) =>
        path === XLSX_LIB_PATH ? restoredXlsx : restoredPptx,
      ),
    ).toThrow(/@extend-ai\/react-xlsx/)
  })

  it('fails closed when the xlsx library chunk cannot be located or no chunks exist', () => {
    // Neither the library locator nor any tooltip template: both patches named.
    expect(() =>
      assertOfficePatchShapesInRendererOutput('/dist/renderer', ['whatever'], () => 'plain chunk'),
    ).toThrow(/@extend-ai\/react-xlsx/)
    expect(() =>
      assertOfficePatchShapesInRendererOutput('/dist/renderer', [], () => ''),
    ).toThrow(/no renderer chunks/)
  })

  const distExists = existsSync(RENDERER_DIST)

  it.skipIf(!distExists)(
    'the REAL built dist passes; restore-transformed REAL chunks fail',
    // 用例预算 20s（POO-590/592 同款）：真实 dist 全量 chunk 逐文件断言在
    // 门禁并行负载下超默认 5s（8292ms 假红）——纯预算放宽、断言不变。
    () => {
      const chunkFiles = collectRendererChunkFiles(RENDERER_DIST)
      expect(chunkFiles.length).toBeGreaterThan(0)
      // The production gate itself, on the actual output.
      expect(
        assertOfficePatchShapesInRendererOutput(RENDERER_DIST, chunkFiles, (path) => readFileSync(path, 'utf8')),
      ).toEqual({ chunks: chunkFiles.length })

      // Now revert BOTH patches IN MEMORY on the real chunks — the gate must go red.
      const originals = chunkFiles.map((file) => readFileSync(file, 'utf8'))
      const transformed = originals.map((content) => restorePptx(restoreXlsx(content)))
      // Both restores must have BITTEN somewhere in the real output —
      // otherwise this case proves nothing (the shapes drifted).
      const changedChunks = transformed.filter((content, index) => content !== originals[index]).length
      expect(changedChunks).toBeGreaterThanOrEqual(2)
      expect(() =>
        assertOfficePatchShapesInRendererOutput(
          RENDERER_DIST,
          chunkFiles,
          (path) => transformed[chunkFiles.indexOf(path)] ?? '',
        ),
      ).toThrow(/Office patch shape assertion FAILED/)
    },
    20_000,
  )
})

describe('assert-production-electron-output (POO-318 document-text worker chunk)', () => {
  it('fails closed when the chunk is missing from the main output', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo318-assert-'))
    try {
      expect(() => assertDocumentTextWorkerChunkInMainOutput(root)).toThrow(
        /Document-text worker chunk MISSING.*poo318/,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('fails closed on an empty chunk and on a chunk without the entry marker', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo318-assert-'))
    try {
      const chunkPath = join(root, 'document-text-worker.cjs')
      writeFileSync(chunkPath, '')
      expect(() => assertDocumentTextWorkerChunkInMainOutput(root)).toThrow(/chunk is EMPTY/)
      // A stale chunk that still mentions `parentPort` must STAY red: main.cjs
      // carries `parentPort` too (the weak old marker had no discrimination
      // power — the same failure class as the U4 P0 renderer markers).
      writeFileSync(chunkPath, 'const p=require("worker_threads").parentPort;p.on("message",()=>{})')
      expect(() => assertDocumentTextWorkerChunkInMainOutput(root)).toThrow(
        new RegExp(DOCUMENT_TEXT_WORKER_ENTRY_MARKER),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('passes on a chunk carrying the entry-unique AND office-library markers beside a clean main.cjs', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo318-assert-'))
    try {
      const chunkPath = join(root, 'document-text-worker.cjs')
      // The minified REAL chunk keeps the entry's fail-loud literal (a string
      // no minifier can drop), the `.parentPort` property access, AND
      // markitdown-js' own conversion literal (POO-413 review M2).
      writeFileSync(
        chunkPath,
        `if(!require("worker_threads").parentPort)throw new Error("${DOCUMENT_TEXT_WORKER_ENTRY_MARKER} (parentPort missing)");var c=function(){return"${MARKITDOWN_JS_MARKER}"}`,
      )
      writeFileSync(join(root, 'main.cjs'), '/* the main bundle never mentions the worker entry */')
      const result = assertDocumentTextWorkerChunkInMainOutput(root)
      expect(result.path).toBe(chunkPath)
      expect(result.bytes).toBeGreaterThan(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('a chunk whose office-conversion library literal is gone fails (POO-413 review M2: stale rebuild without markitdown-js)', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo413-marker-'))
    try {
      const chunkPath = join(root, 'document-text-worker.cjs')
      // Entry marker present, office library NOT — the positive check must
      // catch it (the negative direction of the M2 marker swap).
      writeFileSync(chunkPath, `throw new Error("${DOCUMENT_TEXT_WORKER_ENTRY_MARKER}")`)
      writeFileSync(join(root, 'main.cjs'), 'clean main bundle')
      expect(() => assertDocumentTextWorkerChunkInMainOutput(root)).toThrow(
        /no office-conversion library marker/,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('the worker entry leaking INTO main.cjs turns the assertion red (reverse direction)', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo318-assert-'))
    try {
      const chunkPath = join(root, 'document-text-worker.cjs')
      writeFileSync(
        chunkPath,
        `throw new Error("${DOCUMENT_TEXT_WORKER_ENTRY_MARKER}");var c=function(){return"${MARKITDOWN_JS_MARKER}"}`,
      )
      // Someone imported the worker entry into the main bundle: its parentPort
      // guard (and the marker literal) shipped inside main.cjs.
      writeFileSync(
        join(root, 'main.cjs'),
        `console.log("bootstrap"); if(!parentPort)throw new Error("${DOCUMENT_TEXT_WORKER_ENTRY_MARKER} (parentPort missing)")`,
      )
      expect(() => assertDocumentTextWorkerChunkInMainOutput(root)).toThrow(/leaked INTO the main bundle/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('a missing main.cjs fails closed — the reverse assertion cannot be skipped', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo318-assert-'))
    try {
      writeFileSync(
        join(root, 'document-text-worker.cjs'),
        `throw new Error("${DOCUMENT_TEXT_WORKER_ENTRY_MARKER}");var c=function(){return"${MARKITDOWN_JS_MARKER}"}`,
      )
      expect(() => assertDocumentTextWorkerChunkInMainOutput(root)).toThrow(/Main bundle MISSING/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  const mainDistExists = existsSync(MAIN_DIST)
  const chunkExists = existsSync(join(MAIN_DIST, 'document-text-worker.cjs'))

  it.skipIf(!mainDistExists || !chunkExists)(
    'the REAL built main output passes the worker-chunk assertion',
    () => {
      const result = assertDocumentTextWorkerChunkInMainOutput(MAIN_DIST)
      expect(result.bytes).toBeGreaterThan(0)
    },
  )
})

/**
 * POO-399 — the pi agent image-runtime gate (staged resource + dist copy).
 * Same convention as the Office shapes above: NO handwritten bundle shapes —
 * the positive fixture composes the REAL patched pi-coding-agent dist files
 * (their patched state is guarded by `apply-dependency-patches.test.ts`),
 * and the negative variants are in-memory restore transforms that undo
 * exactly one patch contribution (marker gone, every other byte untouched).
 */
describe('assert-production-electron-output (POO-399 pi agent image runtime)', () => {
  const PI_DIST = join(REPO_ROOT, 'node_modules', '@mariozechner', 'pi-coding-agent', 'dist')
  const piDistExists = existsSync(PI_DIST)

  // The staged bundle inlines photon.js + image-resize.js + read.js AND the
  // rest of the library — notably `core/extensions/loader.js`, whose own
  // `path.dirname(fileURLToPath(import.meta.url))` is the look-alike that
  // made the old bare-dirname fallback marker match an UNPATCHED bundle
  // (review P2). Composing the real files keeps that ambiguity in the
  // fixture, exactly as the bundle carries it.
  const realBundle = () =>
    [
      readFileSync(join(PI_DIST, 'utils', 'photon.js'), 'utf8'),
      readFileSync(join(PI_DIST, 'utils', 'image-resize.js'), 'utf8'),
      readFileSync(join(PI_DIST, 'core', 'tools', 'read.js'), 'utf8'),
      readFileSync(join(PI_DIST, 'core', 'extensions', 'loader.js'), 'utf8'),
    ].join('\n')

  /** Restore transform — remove the photon.js fallback-list entry (patch one). */
  function withoutFallbackMarker(content: string): string {
    return content.replace(
      'path.join(path.dirname(fileURLToPath(import.meta.url)), WASM_FILENAME),\n',
      '',
    )
  }

  /** Restore transform — remove the probe export/call/import names (patch two + three). */
  function withoutProbeMarker(content: string): string {
    return content
      .replace(
        'export async function isImageProcessorAvailable() { return (await loadPhoton()) !== null; }',
        'export async function imageProcessorProbeRemoved() { return false; }',
      )
      .replace(
        'const processorAvailable = await isImageProcessorAvailable();',
        'const processorAvailable = false;',
      )
      .replace(
        'import { formatDimensionNote, isImageProcessorAvailable, resizeImage }',
        'import { formatDimensionNote, resizeImage }',
      )
  }

  /** Restore transform — revert the honest message to the original wording (patch three). */
  function withoutHonestMarker(content: string): string {
    return content.replace(
      '[Image omitted: the image processing component is unavailable in this installation, so the image could not be resized to fit the inline image size limit.]',
      '[Image omitted: could not be resized below the inline image size limit.]',
    )
  }

  /** Temp layout with `index.js` + `photon_rs_bg.wasm` in one location. */
  function makeLocation(
    root: string,
    name: string,
    content: string,
    wasm: Buffer | null,
  ): string {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'index.js'), content)
    if (wasm !== null) writeFileSync(join(dir, 'photon_rs_bg.wasm'), wasm)
    return dir
  }

  it.skipIf(!piDistExists)(
    'the REAL patched dists carry all three markers (fixture precondition)',
    () => {
      const content = realBundle()
      expect(findPiAgentImageMarkerProblems(content)).toEqual([])
      expect(existsSync(join(REPO_ROOT, PI_AGENT_IMAGE_PATCH_FILE))).toBe(true)
    },
  )

  it.skipIf(!piDistExists)(
    'NEGATIVE: loader.js bare-dirname look-alike with the patch entry reverted still reports the missing fallback marker',
    () => {
      // Review P2 regression: the old bare `path\d*\.dirname(fileURLToPath
      // \d*\(import\.meta\.url\)\)` marker already matched upstream's
      // extensions/loader.js in an UNPATCHED bundle (1 occurrence), so a
      // reverted patch passed the gate. After reverting exactly the patched
      // fallback entry, the look-alike must NOT satisfy the marker.
      const original = realBundle()
      const restored = withoutFallbackMarker(original)
      // Precondition: the look-alike IS still present (loader.js), only the
      // patched join entry is gone.
      expect(restored).toContain('path.dirname(fileURLToPath(import.meta.url))')
      expect(restored).not.toContain(
        'path.join(path.dirname(fileURLToPath(import.meta.url)), WASM_FILENAME)',
      )
      expect(findPiAgentImageMarkerProblems(restored)).toEqual([
        expect.stringMatching(/wasm fallback-list marker/),
      ])
    },
  )

  it.skipIf(!piDistExists)(
    'passes when both locations carry the real bundle and a non-empty wasm',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'poo399-assert-'))
      try {
        const content = realBundle()
        const staged = makeLocation(root, 'staged', content, Buffer.from('wasm-bytes'))
        const distCopy = makeLocation(root, 'dist-copy', content, Buffer.from('wasm-bytes'))
        const result = assertPiAgentImageRuntimeInStagedOutput(staged, distCopy)
        expect(result.checkedDirs).toEqual([staged, distCopy])
        expect(result.bytes).toBe('wasm-bytes'.length)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(!piDistExists)(
    'fails closed when the staged wasm is MISSING, naming the file and the patch',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'poo399-assert-'))
      try {
        const content = realBundle()
        const staged = makeLocation(root, 'staged', content, null)
        const distCopy = makeLocation(root, 'dist-copy', content, Buffer.from('wasm-bytes'))
        expect(() => assertPiAgentImageRuntimeInStagedOutput(staged, distCopy)).toThrow(
          /photon_rs_bg\.wasm is MISSING/,
        )
        expect(() => assertPiAgentImageRuntimeInStagedOutput(staged, distCopy)).toThrow(
          new RegExp(PI_AGENT_IMAGE_PATCH_FILE.replaceAll('.', '\\.')),
        )
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(!piDistExists)('fails closed on an EMPTY staged wasm', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo399-assert-'))
    try {
      const content = realBundle()
      const staged = makeLocation(root, 'staged', content, Buffer.alloc(0))
      const distCopy = makeLocation(root, 'dist-copy', content, Buffer.from('wasm-bytes'))
      expect(() => assertPiAgentImageRuntimeInStagedOutput(staged, distCopy)).toThrow(
        /photon_rs_bg\.wasm is EMPTY/,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.skipIf(!piDistExists)(
    'each missing marker turns the gate red and the other two stay satisfied',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'poo399-assert-'))
      try {
        const wasm = Buffer.from('wasm-bytes')
        const variants: Array<[string, (content: string) => string, RegExp]> = [
          ['no-fallback', withoutFallbackMarker, /wasm fallback-list marker/],
          ['no-probe', withoutProbeMarker, /availability probe marker/],
          ['no-honest', withoutHonestMarker, /honest unavailable-message marker/],
        ]
        for (const [name, transform, expectedProblem] of variants) {
          const original = realBundle()
          const restored = transform(original)
          // The transform must have bitten AND removed exactly its marker —
          // the other two markers must remain (isolation proof).
          expect(restored).not.toBe(original)
          expect(findPiAgentImageMarkerProblems(restored)).toEqual([expect.stringMatching(expectedProblem)])
          const staged = makeLocation(root, name, restored, wasm)
          const distCopy = makeLocation(root, `${name}-dist`, realBundle(), wasm)
          expect(() => assertPiAgentImageRuntimeInStagedOutput(staged, distCopy)).toThrow(
            expectedProblem,
          )
          // The failing directory is named in the error.
          expect(() => assertPiAgentImageRuntimeInStagedOutput(staged, distCopy)).toThrow(
            new RegExp(name.replaceAll('-', '\\-')),
          )
          rmSync(staged, { recursive: true, force: true })
          rmSync(distCopy, { recursive: true, force: true })
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(!piDistExists)(
    'a missing dist-copy index.js fails closed while the staged location stays green',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'poo399-assert-'))
      try {
        const content = realBundle()
        const staged = makeLocation(root, 'staged', content, Buffer.from('wasm-bytes'))
        const distCopy = makeLocation(root, 'dist-copy', content, Buffer.from('wasm-bytes'))
        rmSync(join(distCopy, 'index.js'))
        expect(() => assertPiAgentImageRuntimeInStagedOutput(staged, distCopy)).toThrow(
          /index\.js is MISSING or EMPTY/,
        )
        expect(() => assertPiAgentImageRuntimeInStagedOutput(staged, distCopy)).toThrow(
          new RegExp(distCopy.replaceAll('/', '\\/')),
        )
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )
})

/**
 * POO-413 (PERF-M4, review M2) — the main bundle budget (①), the
 * office-library marker absence (②: markitdown-js' own literal, which
 * survives minification — the old package-name marker lived only in esbuild
 * banner comments and would idle on a minified build), and the bootstrap
 * entry (③: artifact budget + BOTH entry points). One positive and one
 * negative per assertion, on temp fixtures; the real built output is
 * exercised when present (the full-build gate rides the electron:build tail
 * via `--require-output`).
 */
describe('assert-production-electron-output (POO-413 main bundle budget + office-library marker)', () => {
  it('① positive: a main.cjs under the budget without the marker passes, bytes returned', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo413-budget-ok-'))
    try {
      writeFileSync(join(root, 'main.cjs'), 'console.log("the office libraries live in the worker chunk now")')
      const result = assertMainBundleBudgetAndMarkers(root)
      expect(result.bytes).toBe('console.log("the office libraries live in the worker chunk now")'.length)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('① negative: a 40 MB fake main.cjs fails with the budget named (PERFM-07)', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo413-budget-big-'))
    try {
      // 40 MB — above the 36 MB budget under either MB reading.
      writeFileSync(join(root, 'main.cjs'), Buffer.alloc(40 * 1024 * 1024 + 123, 'x'))
      expect(() => assertMainBundleBudgetAndMarkers(root)).toThrow(
        new RegExp(`over the size budget.*${String(MAIN_BUNDLE_MAX_BYTES)}`.replaceAll('(', '\\(').replaceAll(')', '\\)')),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('② positive: main.cjs content WITHOUT the office-library marker passes', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo413-marker-ok-'))
    try {
      writeFileSync(join(root, 'main.cjs'), 'const conversion = "on the worker thread"')
      expect(() => assertMainBundleBudgetAndMarkers(root)).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('② negative: a main.cjs carrying the markitdown-js literal fails (the library bundled back)', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo413-marker-bad-'))
    try {
      // A minified bundle: the OLD package-name banner comment would be
      // stripped here, but the library's own code literal cannot be.
      writeFileSync(join(root, 'main.cjs'), `var u=function(){return"${MARKITDOWN_JS_MARKER}"}`)
      expect(() => assertMainBundleBudgetAndMarkers(root)).toThrow(
        new RegExp(`office conversion library.*"${MARKITDOWN_JS_MARKER}"`),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('fails closed when main.cjs is missing or empty (the negative cannot be skipped)', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo413-budget-missing-'))
    try {
      expect(() => assertMainBundleBudgetAndMarkers(root)).toThrow(/Main bundle MISSING/)
      writeFileSync(join(root, 'main.cjs'), '')
      expect(() => assertMainBundleBudgetAndMarkers(root)).toThrow(/Main bundle is EMPTY/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  const realMainExists = existsSync(join(REPO_ROOT, 'apps/electron/dist/main.cjs'))

  it.skipIf(!realMainExists)(
    'the REAL built main.cjs passes the budget and marker assertions',
    () => {
      const result = assertMainBundleBudgetAndMarkers(join(REPO_ROOT, 'apps/electron/dist'))
      expect(result.bytes).toBeLessThanOrEqual(MAIN_BUNDLE_MAX_BYTES)
      expect(result.bytes).toBeGreaterThan(0)
    },
  )
})

describe('assert-production-electron-output (POO-413 bootstrap entry artifact + entry points)', () => {
  it('③ positive: a small entry.cjs beside the output and BOTH entry points pass', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo413-entry-ok-'))
    const repo = mkdtempSync(join(tmpdir(), 'poo413-entry-ok-repo-'))
    try {
      const entrySource = 'require(require("path").join(__dirname,"main.cjs"))'
      writeFileSync(join(root, 'entry.cjs'), entrySource)
      const entry = assertBootstrapEntryArtifact(root)
      expect(entry.bytes).toBe(entrySource.length)
      expect(entry.path).toBe(join(root, 'entry.cjs'))

      mkdirSync(join(repo, 'apps', 'electron'), { recursive: true })
      writeFileSync(
        join(repo, 'apps/electron/package.json'),
        `${JSON.stringify({ name: '@polo-ai/electron', main: BOOTSTRAP_ENTRY_POINT }, null, 2)}\n`,
      )
      writeFileSync(
        join(repo, 'apps/electron/electron-builder.yml'),
        'appId: com.poloai.app\nextraMetadata:\n  # a comment the parser must skip\n  main: dist/entry.cjs\nmac:\n  category: public.app-category.productivity\n',
      )
      expect(() => assertBootstrapEntryPoints(repo)).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('③ negative: a MISSING entry.cjs fails closed', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo413-entry-missing-'))
    try {
      expect(() => assertBootstrapEntryArtifact(root)).toThrow(/Bootstrap entry MISSING/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('③ negative: an entry over the 8 KB budget fails (the main bundle must not be inlined)', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo413-entry-big-'))
    try {
      writeFileSync(join(root, 'entry.cjs'), Buffer.alloc(BOOTSTRAP_ENTRY_MAX_BYTES + 1, 'x'))
      expect(() => assertBootstrapEntryArtifact(root)).toThrow(/over its budget/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('③ negative: an entry that no longer references main.cjs fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo413-entry-stale-'))
    try {
      writeFileSync(join(root, 'entry.cjs'), 'console.log("wrong chunk")')
      expect(() => assertBootstrapEntryArtifact(root)).toThrow(/does not reference the main bundle/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('③ negative: a package.json main pointing at the old main bundle fails', () => {
    const repo = mkdtempSync(join(tmpdir(), 'poo413-entry-pkg-'))
    try {
      mkdirSync(join(repo, 'apps', 'electron'), { recursive: true })
      writeFileSync(
        join(repo, 'apps/electron/package.json'),
        `${JSON.stringify({ name: '@polo-ai/electron', main: 'dist/main.cjs' }, null, 2)}\n`,
      )
      writeFileSync(join(repo, 'apps/electron/electron-builder.yml'), 'extraMetadata:\n  main: dist/entry.cjs\n')
      expect(() => assertBootstrapEntryPoints(repo)).toThrow(
        /package\.json main is "dist\/main\.cjs", expected "dist\/entry\.cjs"/,
      )
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('③ negative: an electron-builder.yml extraMetadata.main pointing elsewhere fails', () => {
    const repo = mkdtempSync(join(tmpdir(), 'poo413-entry-yml-'))
    try {
      mkdirSync(join(repo, 'apps', 'electron'), { recursive: true })
      writeFileSync(
        join(repo, 'apps/electron/package.json'),
        `${JSON.stringify({ name: '@polo-ai/electron', main: BOOTSTRAP_ENTRY_POINT }, null, 2)}\n`,
      )
      writeFileSync(join(repo, 'apps/electron/electron-builder.yml'), 'extraMetadata:\n  main: dist/main.cjs\n')
      expect(() => assertBootstrapEntryPoints(repo)).toThrow(/extraMetadata\.main is "dist\/main\.cjs"/)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('extraMetadataMainOf parses the block, skips comments, stops at the next key', () => {
    expect(extraMetadataMainOf('extraMetadata:\n  # note\n  main: dist/entry.cjs\nmac:\n  icon: x.icns\n')).toBe('dist/entry.cjs')
    expect(extraMetadataMainOf('other:\n  key: v\n')).toBeNull()
    expect(extraMetadataMainOf('extraMetadata:\n  files:\n    - dist/**/*\n')).toBeNull()
  })

  const realRepoFilesExist =
    existsSync(join(REPO_ROOT, 'apps/electron/package.json')) &&
    existsSync(join(REPO_ROOT, 'apps/electron/electron-builder.yml'))
  const realEntryExists = existsSync(join(REPO_ROOT, 'apps/electron/dist/entry.cjs'))

  it.skipIf(!realRepoFilesExist || !realEntryExists)(
    'the REAL repo entry points and REAL built entry pass',
    () => {
      expect(() => assertBootstrapEntryPoints(REPO_ROOT)).not.toThrow()
      const entry = assertBootstrapEntryArtifact(join(REPO_ROOT, 'apps/electron/dist'))
      expect(entry.bytes).toBeLessThanOrEqual(BOOTSTRAP_ENTRY_MAX_BYTES)
    },
  )
})

/**
 * POO-422 (rule 01) — the preload bundles must be ZOD-FREE, and the
 * cold-start bootstrap preload stays within its measured budget. The
 * synthetic zod-containing fixture is the card's required failing case
 * (PLD-02); the clean fixture proves the gate does not false-fire.
 */
describe('assert-production-electron-output (POO-422 preload zod-free + budget)', () => {
  /** Write a clean (zod-free) fake bundle set shaped like the real dist. */
  function writeCleanPreloadDist(dir: string): void {
    for (const file of PRELOAD_BUNDLE_FILES) {
      writeFileSync(join(dir, file), `/* minimal cjs stub for ${file} */\nmodule.exports = {}`)
    }
  }

  it('positive: five clean preload bundles pass, all checked, byte total returned', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo422-zod-ok-'))
    try {
      writeCleanPreloadDist(root)
      // A newly added (unlisted) clean preload entry is discovered by the
      // readdir scan and checked too; a non-preload .cjs (main.cjs) is not.
      writeFileSync(join(root, 'extra-new-preload.cjs'), '/* clean extra entry */\nmodule.exports = {}')
      writeFileSync(join(root, 'main.cjs'), '/* not a preload bundle */')
      const result = assertPreloadBundlesContainNoZod(root)
      expect(result.checked).toHaveLength(PRELOAD_BUNDLE_FILES.length + 1)
      expect(result.checked.some((path) => path.endsWith('extra-new-preload.cjs'))).toBe(true)
      expect(result.bytes).toBeGreaterThan(0)
      expect(() => assertBootstrapPreloadWithinBudget(root, () => 338_731)).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('negative: a synthetic bootstrap bundle carrying the zod issue-type literal fails, naming the marker', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo422-zod-literal-'))
    try {
      writeCleanPreloadDist(root)
      // The synthetic zod-containing fixture: the minification-surviving
      // marker (zod core emits `code: "invalid_type"` string literals).
      writeFileSync(
        join(root, 'bootstrap-preload.cjs'),
        'var issue=function(input){payload.issues.push({code:"invalid_type",input})}',
      )
      expect(() => assertPreloadBundlesContainNoZod(root)).toThrow(/invalid_type/)
      expect(() => assertPreloadBundlesContainNoZod(root)).toThrow(/bootstrap-preload\.cjs/)
      expect(() => assertPreloadBundlesContainNoZod(root)).toThrow(/POO-422 rule 01/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('negative: a bundle carrying the esbuild zod path banner fails (unminified leak shape)', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo422-zod-banner-'))
    try {
      writeCleanPreloadDist(root)
      writeFileSync(
        join(root, 'app-sdk-preload.cjs'),
        '// node_modules/zod/v4/core/core.js\nvar zodCore = {}',
      )
      expect(() => assertPreloadBundlesContainNoZod(root)).toThrow(/node_modules\/zod\//)
      expect(() => assertPreloadBundlesContainNoZod(root)).toThrow(/app-sdk-preload\.cjs/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('negative: a marker in ANY preload bundle trips the gate (not just bootstrap)', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo422-zod-secondary-'))
    try {
      writeCleanPreloadDist(root)
      writeFileSync(join(root, 'browser-toolbar-preload.cjs'), 'var x="invalid_type"')
      expect(() => assertPreloadBundlesContainNoZod(root)).toThrow(/browser-toolbar-preload\.cjs/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('negative: a newly added (unlisted) preload bundle carrying zod fails the gate too', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo422-zod-extra-'))
    try {
      writeCleanPreloadDist(root)
      // The review case: `extra-new-preload.cjs` appears in dist without
      // PRELOAD_BUNDLE_FILES being extended — the readdir discovery must
      // scan it, not just the hardcoded required list.
      writeFileSync(
        join(root, 'extra-new-preload.cjs'),
        '// node_modules/zod/v4/core/schema.js\nvar issue={code:"invalid_type"}',
      )
      expect(() => assertPreloadBundlesContainNoZod(root)).toThrow(/extra-new-preload\.cjs/)
      expect(() => assertPreloadBundlesContainNoZod(root)).toThrow(/node_modules\/zod\//)
      expect(() => assertPreloadBundlesContainNoZod(root)).toThrow(/invalid_type/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('fails closed when a preload bundle is missing or empty (a stale build cannot prove the negative)', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo422-zod-missing-'))
    try {
      writeCleanPreloadDist(root)
      rmSync(join(root, 'bootstrap-preload.cjs'))
      expect(() => assertPreloadBundlesContainNoZod(root)).toThrow(/MISSING or EMPTY/)
      expect(() => assertPreloadBundlesContainNoZod(root)).toThrow(/bootstrap-preload\.cjs/)
      writeFileSync(join(root, 'bootstrap-preload.cjs'), '')
      expect(() => assertPreloadBundlesContainNoZod(root)).toThrow(/MISSING or EMPTY/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('budget negative: a bootstrap preload over the measured budget fails (PLD-02 over-budget fake artifact)', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo422-budget-big-'))
    try {
      writeCleanPreloadDist(root)
      expect(() => assertBootstrapPreloadWithinBudget(root, () => BOOTSTRAP_PRELOAD_MAX_BYTES + 1)).toThrow(
        new RegExp(`over the size budget.*${String(BOOTSTRAP_PRELOAD_MAX_BYTES)}`.replaceAll('(', '\\(').replaceAll(')', '\\)')),
      )
      expect(() => assertBootstrapPreloadWithinBudget(root, () => BOOTSTRAP_PRELOAD_MAX_BYTES + 1)).toThrow(
        /POO-422/,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('budget fails closed when the bootstrap bundle is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo422-budget-missing-'))
    try {
      expect(() => assertBootstrapPreloadWithinBudget(root)).toThrow(/Bootstrap preload bundle MISSING/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('the marker set and budget constants are sane (no placeholder / no weak marker)', () => {
    expect(ZOD_PRELOAD_MARKERS).toContain('invalid_type')
    expect(ZOD_PRELOAD_MARKERS).toContain('node_modules/zod/')
    for (const marker of ZOD_PRELOAD_MARKERS) expect(marker.length).toBeGreaterThan(3)
    expect(Number.isFinite(BOOTSTRAP_PRELOAD_MAX_BYTES)).toBe(true)
    // The measured slim bundle is ~339 KB; the budget must sit near it, not
    // at the pre-POO-422 1.35 MB (which would let the fat bundle back in).
    expect(BOOTSTRAP_PRELOAD_MAX_BYTES).toBeGreaterThan(300_000)
    expect(BOOTSTRAP_PRELOAD_MAX_BYTES).toBeLessThan(600_000)
  })

  const realPreloadDist = join(REPO_ROOT, 'apps/electron/dist')
  const allBundlesExist = PRELOAD_BUNDLE_FILES.every((file) => existsSync(join(realPreloadDist, file)))

  it.skipIf(!allBundlesExist)(
    'the REAL built preload output passes both gates',
    () => {
      const result = assertPreloadBundlesContainNoZod(realPreloadDist)
      expect(result.checked).toHaveLength(PRELOAD_BUNDLE_FILES.length)
      const budget = assertBootstrapPreloadWithinBudget(realPreloadDist)
      expect(budget.bytes).toBeLessThanOrEqual(BOOTSTRAP_PRELOAD_MAX_BYTES)
    },
  )
})

/**
 * POO-414 R6 — the first-screen gates over the built renderer output:
 * ① index.html carries no Google Fonts origins and no localhost:8097;
 * ② the first-screen static import closure stays within the measured budget.
 * Positive and negative per gate; fixtures are synthetic renderer dist dirs.
 */
describe('assert-production-electron-output (POO-414 R6 first-screen gates)', () => {
  const CLEAN_INDEX_HTML = `<!doctype html><html><head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline'; font-src 'self' data:;">
    <link rel="stylesheet" href="./assets/index-entry.css"></head>
    <body><div id="root"></div><script type="module" src="./assets/index-entry.js"></script></body></html>`

  function writeRendererDist(dir: string, indexHtml: string): string {
    mkdirSync(join(dir, 'assets'), { recursive: true })
    mkdirSync(join(dir, '.vite'), { recursive: true })
    writeFileSync(join(dir, 'index.html'), indexHtml)
    return dir
  }

  it('self-contained built pages pass the external/devtools gate', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo414-index-'))
    try {
      writeRendererDist(root, CLEAN_INDEX_HTML)
      writeFileSync(join(root, 'playground.html'), '<html><head><title>p</title></head></html>')
      const result = assertRendererHtmlFilesAreSelfContained(root)
      expect(result.files).toHaveLength(2)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('each forbidden external/devtools string in a built page fails the gate, naming the string', () => {
    for (const needle of FORBIDDEN_RENDERER_HTML_STRINGS) {
      const root = mkdtempSync(join(tmpdir(), 'poo414-index-'))
      try {
        writeRendererDist(root, CLEAN_INDEX_HTML.replace('</head>', `${needle}</head>`))
        expect(() => assertRendererHtmlFilesAreSelfContained(root)).toThrow(needle)
        expect(() => assertRendererHtmlFilesAreSelfContained(root)).toThrow(/POO-414 R1\/R2/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  })

  it('a SECONDARY entry carrying an external origin fails the gate even when index.html is clean', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo414-index-'))
    try {
      writeRendererDist(root, CLEAN_INDEX_HTML)
      writeFileSync(
        join(root, 'playground.html'),
        '<html><head><link href="https://fonts.googleapis.com/css2?family=Inter&display=swap" rel="stylesheet"></head></html>',
      )
      expect(() => assertRendererHtmlFilesAreSelfContained(root)).toThrow(/fonts\.googleapis\.com/)
      expect(() => assertRendererHtmlFilesAreSelfContained(root)).toThrow(/playground\.html/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('a built renderer output without any .html page fails closed', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo414-index-'))
    try {
      mkdirSync(join(root, 'assets'), { recursive: true })
      expect(() => assertRendererHtmlFilesAreSelfContained(root)).toThrow(/No built renderer pages/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  /** Synthetic manifest: entry + one static chunk (+css) + one dynamic chunk. */
  function writeClosureFixture(dir: string): void {
    writeRendererDist(dir, CLEAN_INDEX_HTML)
    writeFileSync(join(dir, '.vite', 'manifest.json'), JSON.stringify({
      'index.html': {
        file: 'assets/index-entry.js',
        css: ['assets/index-entry.css'],
        imports: ['_vendor.js'],
        dynamicImports: ['_chart.js'],
      },
      '_vendor.js': { file: 'assets/vendor-abc.js', imports: [] },
      '_chart.js': { file: 'assets/chart-def.js', imports: [] },
    }))
    for (const [name, bytes] of [
      ['assets/index-entry.js', 10],
      ['assets/index-entry.css', 20],
      ['assets/vendor-abc.js', 30],
      ['assets/chart-def.js', 40],
    ] as const) {
      writeFileSync(join(dir, name), Buffer.alloc(bytes, 1))
    }
  }

  it('the static closure follows static imports and css, and EXCLUDES dynamic imports', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo414-closure-'))
    try {
      writeClosureFixture(root)
      const files = collectFirstScreenStaticClosureFiles(root).map((f) => f.replaceAll(root + '/', ''))
      expect(files.sort()).toEqual(['assets/index-entry.css', 'assets/index-entry.js', 'assets/vendor-abc.js'])
      const result = assertFirstScreenStaticClosureWithinBudget(root, undefined, 60)
      expect(result.bytes).toBe(60)
      expect(result.files).toBe(3)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('a closure over the budget fails closed', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo414-closure-'))
    try {
      writeClosureFixture(root)
      expect(() => assertFirstScreenStaticClosureWithinBudget(root, undefined, 59)).toThrow(
        /exceeds the budget 59 bytes/,
      )
      expect(() => assertFirstScreenStaticClosureWithinBudget(root, undefined, 59)).toThrow(
        /POO-414 R5\/R6/,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('a missing manifest and a missing/unknown manifest entry fail closed', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo414-closure-'))
    try {
      writeRendererDist(root, CLEAN_INDEX_HTML)
      expect(() => collectFirstScreenStaticClosureFiles(root)).toThrow(/manifest MISSING or unreadable/)

      writeFileSync(join(root, '.vite', 'manifest.json'), JSON.stringify({ 'other.html': { file: 'assets/x.js' } }))
      expect(() => collectFirstScreenStaticClosureFiles(root)).toThrow(/no "index\.html" entry/)

      writeFileSync(join(root, '.vite', 'manifest.json'), JSON.stringify({
        'index.html': { file: 'assets/index-entry.js', imports: ['_ghost.js'] },
      }))
      expect(() => collectFirstScreenStaticClosureFiles(root)).toThrow(/unknown key "_ghost\.js"/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('the shipped budget constant is a finite number above a plausible floor', () => {
    // Guards against leaving the placeholder at Infinity (the gate would
    // never fire) or setting it below the fonts-era measured floor.
    expect(Number.isFinite(FIRST_SCREEN_STATIC_CLOSURE_BUDGET_BYTES)).toBe(true)
    expect(FIRST_SCREEN_STATIC_CLOSURE_BUDGET_BYTES).toBeGreaterThan(1_000_000)
    expect(FIRST_SCREEN_STATIC_CLOSURE_BUDGET_BYTES).toBeLessThan(20_000_000)
  })

  it('the REAL built renderer output passes both gates when a build exists', () => {
    const rendererDist = join(REPO_ROOT, 'apps/electron/dist/renderer')
    if (!existsSync(join(rendererDist, 'index.html')) || !existsSync(join(rendererDist, '.vite', 'manifest.json'))) {
      console.log('[poo414] no built renderer output — run electron:build for the real-output check')
      return
    }
    expect(() => assertRendererHtmlFilesAreSelfContained(rendererDist)).not.toThrow()
    expect(() => assertRendererFontLicensesAreStaged(rendererDist)).not.toThrow()
    const result = assertFirstScreenStaticClosureWithinBudget(rendererDist)
    expect(result.bytes).toBeGreaterThan(0)
    expect(result.bytes).toBeLessThanOrEqual(FIRST_SCREEN_STATIC_CLOSURE_BUDGET_BYTES)
    // POO-420 (round 2 C6): the real-output spot-check covers the A2/A3
    // closure gates and the locale lazy-chunk gate too — the gates the
    // `--require-output` run asserts, exercised on the same tree.
    expect(() => assertFirstScreenClosureSourceMapsContainNoSentry(rendererDist)).not.toThrow()
    expect(() => assertFirstScreenClosureSourceMapsContainNoLocales(rendererDist)).not.toThrow()
    expect(() => assertLocaleLazyChunksOutsideFirstScreenClosure(rendererDist)).not.toThrow()
  })

  it('staged OFL font license texts pass the license gate', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo414-font-license-'))
    try {
      const licenseDir = join(root, RENDERER_FONT_LICENSES_RELATIVE_DIR)
      mkdirSync(licenseDir, { recursive: true })
      for (const licenseFile of RENDERER_FONT_LICENSE_FILES) {
        writeFileSync(
          join(licenseDir, licenseFile),
          'Copyright 2026 The Inter/JetBrains Mono Project Authors\nSIL OPEN FONT LICENSE Version 1.1\n',
        )
      }
      const result = assertRendererFontLicensesAreStaged(root)
      expect(result.files).toHaveLength(RENDERER_FONT_LICENSE_FILES.length)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('a missing OFL font license text in the built output fails the gate closed', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo414-font-license-'))
    try {
      expect(() => assertRendererFontLicensesAreStaged(root)).toThrow(/Font license text missing/)
      expect(() => assertRendererFontLicensesAreStaged(root)).toThrow(/POO-414 R1/)
      expect(() => assertRendererFontLicensesAreStaged(root)).toThrow(/copy-assets/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('a staged file that is not the OFL text fails the gate', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo414-font-license-'))
    try {
      const licenseDir = join(root, RENDERER_FONT_LICENSES_RELATIVE_DIR)
      mkdirSync(licenseDir, { recursive: true })
      writeFileSync(join(licenseDir, RENDERER_FONT_LICENSE_FILES[0]!), 'placeholder')
      expect(() => assertRendererFontLicensesAreStaged(root)).toThrow(/SIL OPEN FONT LICENSE/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

/**
 * POO-420 — the two new first-screen gates: ① every closure chunk's source
 * map carries no `@sentry/` source (the SDK moved behind the lazy
 * sentry-lazy chunk — a static import would put it back), ② the built
 * index.html carries the immediate first-frame placeholder (no opacity:0,
 * no animation-delay). Fixtures are synthetic renderer dist dirs, in the
 * shape of the POO-414 closure fixture above.
 */
describe('assert-production-electron-output (POO-420 closure source maps + first-frame placeholder)', () => {
  /** Same minimal page shape as the POO-414 describe's CLEAN_INDEX_HTML. */
  const CLEAN_PAGE = `<!doctype html><html><head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline'; font-src 'self' data:;">
    <link rel="stylesheet" href="./assets/index-entry.css"></head>
    <body><div id="root"></div><script type="module" src="./assets/index-entry.js"></script></body></html>`

  function writeDistSkeleton(dir: string, indexHtml: string): void {
    mkdirSync(join(dir, 'assets'), { recursive: true })
    mkdirSync(join(dir, '.vite'), { recursive: true })
    writeFileSync(join(dir, 'index.html'), indexHtml)
  }

  const PLACEHOLDER_STYLE = `<style>
      #_boot_splash { position:fixed; inset:0; z-index:var(--z-splash); display:flex; align-items:center; justify-content:center; background:var(--background); }
      #_boot_splash_symbol { transform:scale(1.5); }
      #_boot_splash_symbol svg { height:2rem; width:2rem; color:var(--accent); }
    </style>`
  const PLACEHOLDER_MARKUP = `<div id="_boot_splash" aria-hidden="true"><div id="_boot_splash_symbol"><svg viewBox="0 0 100 100" fill="none"><path d="M 22 85 V 10 H 44 A 19 19 0 0 1 44 48 H 34" stroke="currentColor"/></svg></div></div>`

  function writeBuiltIndex(dir: string, indexHtml: string): void {
    writeDistSkeleton(dir, indexHtml)
    writeFileSync(join(dir, '.vite', 'manifest.json'), JSON.stringify({
      'index.html': { file: 'assets/index-entry.js', imports: [] },
    }))
    writeFileSync(join(dir, 'assets', 'index-entry.js'), 'entry')
    // The built page links `./assets/index-entry.css` (the compiled index.css)
    // — the placeholder gate reads it, so the fixture carries one (round 2 B3).
    writeFileSync(join(dir, 'assets', 'index-entry.css'), ':root { color-scheme: dark; }')
  }

  /** Closure fixture like the POO-414 one, plus a source map per static chunk. */
  function writeClosureWithMaps(dir: string, vendorMapContent: string): void {
    writeDistSkeleton(dir, CLEAN_PAGE)
    writeFileSync(join(dir, '.vite', 'manifest.json'), JSON.stringify({
      'index.html': { file: 'assets/index-entry.js', imports: ['_vendor.js'] },
      '_vendor.js': { file: 'assets/vendor-abc.js', imports: [] },
    }))
    writeFileSync(join(dir, 'assets', 'index-entry.js'), 'entry')
    writeFileSync(join(dir, 'assets', 'index-entry.js.map'), '{"sources":["../src/renderer/main.tsx"]}')
    writeFileSync(join(dir, 'assets', 'vendor-abc.js'), 'vendor')
    writeFileSync(join(dir, 'assets', 'vendor-abc.js.map'), vendorMapContent)
  }

  describe('closure source maps carry no @sentry sources (A2)', () => {
    it('positive: closure maps of Polo sources only pass, and every chunk map was checked', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-maps-ok-'))
      try {
        writeClosureWithMaps(root, '{"sources":["../../packages/shared/src/index.ts"]}')
        const result = assertFirstScreenClosureSourceMapsContainNoSentry(root)
        expect(result.checked).toHaveLength(2) // index-entry + vendor, both .map files
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('negative: a closure chunk map carrying a node_modules/@sentry source fails, naming the map', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-maps-sentry-'))
      try {
        writeClosureWithMaps(root, '{"sources":["../../../node_modules/@sentry/react/build/esm/index.js"]}')
        expect(() => assertFirstScreenClosureSourceMapsContainNoSentry(root)).toThrow(
          new RegExp(SENTRY_SOURCE_MARKER.replaceAll('/', '\\/')),
        )
        expect(() => assertFirstScreenClosureSourceMapsContainNoSentry(root)).toThrow(/POO-420 A2/)
        expect(() => assertFirstScreenClosureSourceMapsContainNoSentry(root)).toThrow(/vendor-abc\.js\.map/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('negative: a closure chunk without a source map fails closed', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-maps-missing-'))
      try {
        writeClosureWithMaps(root, '{"sources":[]}')
        rmSync(join(root, 'assets', 'vendor-abc.js.map'))
        expect(() => assertFirstScreenClosureSourceMapsContainNoSentry(root)).toThrow(/sourcemap MISSING/)
        expect(() => assertFirstScreenClosureSourceMapsContainNoSentry(root)).toThrow(/vendor-abc\.js\.map/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('negative: an unparseable or sources-less map fails closed (round 2 B3)', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-maps-broken-'))
      try {
        writeClosureWithMaps(root, 'not json at all')
        expect(() => assertFirstScreenClosureSourceMapsContainNoSentry(root)).toThrow(/UNPARSEABLE/)
        writeClosureWithMaps(root, '{"version":3}') // a map without a sources array
        expect(() => assertFirstScreenClosureSourceMapsContainNoSentry(root)).toThrow(/sources array/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    // Round 2 B3: the gate parses the `sources` ARRAY — an inlined
    // `sourcesContent` that merely QUOTES Polo source mentioning the marker
    // (a comment in our own code) must not trip it, and neither may the
    // marker appear anywhere else in the raw map text.
    it('does not false-positive on a sourcesContent-only marker mention (round 2 B3)', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-maps-contentonly-'))
      try {
        writeClosureWithMaps(
          root,
          `{"sources":["app.ts"],"sourcesContent":["// never import node_modules/@sentry/ statically"]}`,
        )
        expect(() => assertFirstScreenClosureSourceMapsContainNoSentry(root)).not.toThrow()
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  })

  describe('built index.html carries the immediate placeholder (A1)', () => {
    const IMMEDIATE_INDEX_HTML = `<!doctype html><html><head><title>Polo AI</title></head>
      <body><div id="root">${PLACEHOLDER_STYLE}${PLACEHOLDER_MARKUP}</div>
      <script type="module" src="./assets/index-entry.js"></script></body></html>`

    it('positive: the immediate placeholder passes', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-splash-ok-'))
      try {
        writeBuiltIndex(root, IMMEDIATE_INDEX_HTML)
        expect(assertFirstFramePlaceholderInBuiltIndexHtml(root)).toEqual({ placeholderId: '_boot_splash' })
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('negative: a built page without the placeholder fails closed', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-splash-absent-'))
      try {
        writeBuiltIndex(root, '<!doctype html><html><body><div id="root"></div></body></html>')
        expect(() => assertFirstFramePlaceholderInBuiltIndexHtml(root)).toThrow(/no first-frame placeholder/)
        expect(() => assertFirstFramePlaceholderInBuiltIndexHtml(root)).toThrow(/POO-420 A1/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('negative: delayed placeholder styles fail — opacity:0, animation-delay, and a delay smuggled through the animation shorthand', () => {
      const delayedStyles = [
        'opacity:0;',
        'animation-delay:0.3s;',
        'animation: _fade 0.4s 0.3s forwards;',
      ]
      for (const styleRule of delayedStyles) {
        const root = mkdtempSync(join(tmpdir(), 'poo420-splash-delayed-'))
        try {
          const html = IMMEDIATE_INDEX_HTML.replace(PLACEHOLDER_STYLE, `<style>#_boot_splash { position:fixed; inset:0; ${styleRule} }</style>`)
          writeBuiltIndex(root, html)
          expect(() => assertFirstFramePlaceholderInBuiltIndexHtml(root)).toThrow(/paint with the document/)
          expect(() => assertFirstFramePlaceholderInBuiltIndexHtml(root)).toThrow(/POO-420 A1/)
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      }
    })

    it('negative: placeholder markup without its style block fails (it could not paint)', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-splash-styleless-'))
      try {
        writeBuiltIndex(root, IMMEDIATE_INDEX_HTML.replace(PLACEHOLDER_STYLE, ''))
        expect(() => assertFirstFramePlaceholderInBuiltIndexHtml(root)).toThrow(/no inline <style>/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    // Round 2 B3: the hidden/delayed rules are checked in EVERY style source
    // — the second inline block too, and the linked built stylesheet — and
    // case-insensitively.
    it('negative: hidden placeholder rules fail in every style source — the second block and the linked CSS', () => {
      const hiddenRules = [
        '#_boot_splash { VISIBILITY: hidden; }',
        '#_boot_splash { DISPLAY: NONE; }',
        '#_boot_splash { Opacity:0 }',
      ]
      const withStylesheetLink = `${IMMEDIATE_INDEX_HTML}<link rel="stylesheet" href="./assets/index-entry.css">`
      for (const rule of hiddenRules) {
        // A SECOND inline block mentioning the placeholder (the first-block
        // scan would have missed it).
        const root = mkdtempSync(join(tmpdir(), 'poo420-splash-second-block-'))
        try {
          const html = `${IMMEDIATE_INDEX_HTML}<style>${rule}</style>`
          writeBuiltIndex(root, html)
          expect(() => assertFirstFramePlaceholderInBuiltIndexHtml(root)).toThrow(/visible on first paint|delayed/)
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
        // The linked built stylesheet.
        const cssRoot = mkdtempSync(join(tmpdir(), 'poo420-splash-linked-css-'))
        try {
          writeBuiltIndex(cssRoot, withStylesheetLink)
          writeFileSync(join(cssRoot, 'assets', 'index-entry.css'), `${rule}\n:root { color-scheme: dark; }`)
          expect(() => assertFirstFramePlaceholderInBuiltIndexHtml(cssRoot)).toThrow(/visible on first paint|delayed/)
        } finally {
          rmSync(cssRoot, { recursive: true, force: true })
        }
      }
    })

    it('negative: a linked stylesheet that cannot be read fails closed (its rules cannot be checked)', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-splash-css-missing-'))
      try {
        writeBuiltIndex(root, `${IMMEDIATE_INDEX_HTML}<link rel="stylesheet" href="./assets/index-entry.css">`)
        rmSync(join(root, 'assets', 'index-entry.css'))
        expect(() => assertFirstFramePlaceholderInBuiltIndexHtml(root)).toThrow(/stylesheet that cannot be read/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('negative: a missing built index.html fails closed', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-splash-nodist-'))
      try {
        expect(() => assertFirstFramePlaceholderInBuiltIndexHtml(root)).toThrow(/index\.html is MISSING/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  })

  /**
   * POO-420 A3 (rule 16): the seven UI language packs left the first-screen
   * static closure — closure source maps carry no `i18n/locales/` source, and
   * every registered language keeps a LAZY chunk outside the closure. The
   * expected codes are derived from LOCALE_REGISTRY, the same source the gate
   * itself uses. The lazy chunks are located through the Vite manifest (the
   * real build emits the JSON chunks with EMPTY map `sources`, so the maps
   * cannot identify them); the manifest keys below mirror the real build's
   * relative module paths.
   */
  const LOCALE_CODES = Object.keys(LOCALE_REGISTRY)
  const LOCALE_SOURCE_SUFFIX = (code: string): string => `${LOCALE_SOURCE_MARKER}${code}.json`

  /**
   * Closure fixture plus a manifest entry + on-disk chunk per language code.
   * `localeChunkFile(code)` can redirect a language's manifest entry at an
   * arbitrary output file (e.g. a closure chunk) to fake a folded-in pack.
   */
  function writeClosureAndLocaleChunks(
    dir: string,
    opts: { vendorMapContent?: string; localeCodes?: string[]; localeChunkFile?: (code: string) => string } = {},
  ): void {
    writeDistSkeleton(dir, CLEAN_PAGE)
    const localeEntries: Record<string, { file: string }> = {}
    for (const code of opts.localeCodes ?? []) {
      const file = opts.localeChunkFile ? opts.localeChunkFile(code) : `assets/locale-${code}.js`
      localeEntries[`../../packages/shared/src/${LOCALE_SOURCE_SUFFIX(code)}`] = { file }
      writeFileSync(join(dir, file), `chunk for ${code}`)
    }
    writeFileSync(join(dir, '.vite', 'manifest.json'), JSON.stringify({
      'index.html': { file: 'assets/index-entry.js', imports: ['_vendor.js'] },
      '_vendor.js': { file: 'assets/vendor-abc.js', imports: [] },
      ...localeEntries,
    }))
    writeFileSync(join(dir, 'assets', 'index-entry.js'), 'entry')
    writeFileSync(join(dir, 'assets', 'index-entry.js.map'), '{"sources":["../src/renderer/main.tsx"]}')
    writeFileSync(join(dir, 'assets', 'vendor-abc.js'), 'vendor')
    writeFileSync(join(dir, 'assets', 'vendor-abc.js.map'), opts.vendorMapContent ?? '{"sources":["../../packages/shared/src/index.ts"]}')
  }

  describe('closure source maps carry no locale packs (A3)', () => {
    it('positive: closure maps of Polo sources only pass, and every chunk map was checked', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-locale-maps-ok-'))
      try {
        writeClosureAndLocaleChunks(root, { localeCodes: LOCALE_CODES })
        const result = assertFirstScreenClosureSourceMapsContainNoLocales(root)
        expect(result.checked).toHaveLength(2) // index-entry + vendor, both .map files
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    // Round 2 C1: the shipped locale JSONs are far over Vite's 10 kB JSON
    // threshold, so a real build emits them as JSON.parse(…) virtual modules
    // that appear in NO chunk map's sources — a `i18n/locales/*.json` source
    // in a map is not a shape a real build produces. The realistic leak shape
    // this gate can see is the STATIC message module a closure module would
    // drag in (`messages-static` / `translate-static`), so that is the
    // negative fixture.
    it('negative: a closure chunk map carrying a static locale-message module fails, naming the map', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-locale-maps-leak-'))
      try {
        writeClosureAndLocaleChunks(root, {
          vendorMapContent: `{"sources":["../../packages/shared/src/${LOCALE_STATIC_MODULE_MARKERS[0]}.ts"]}`,
        })
        expect(() => assertFirstScreenClosureSourceMapsContainNoLocales(root)).toThrow(/POO-420 A3/)
        expect(() => assertFirstScreenClosureSourceMapsContainNoLocales(root)).toThrow(new RegExp(LOCALE_STATIC_MODULE_MARKERS[0]!.replaceAll('/', '\\/')))
        expect(() => assertFirstScreenClosureSourceMapsContainNoLocales(root)).toThrow(/vendor-abc\.js\.map/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('negative: an unparseable or sources-less map fails closed (round 2 B3)', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-locale-maps-broken-'))
      try {
        writeClosureAndLocaleChunks(root, { vendorMapContent: 'not json at all' })
        expect(() => assertFirstScreenClosureSourceMapsContainNoLocales(root)).toThrow(/UNPARSEABLE/)
        writeClosureAndLocaleChunks(root, { vendorMapContent: '{"version":3}' })
        expect(() => assertFirstScreenClosureSourceMapsContainNoLocales(root)).toThrow(/sources array/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('does not false-positive on a sourcesContent-only locale marker mention (round 2 C6)', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-locale-maps-contentonly-'))
      try {
        writeClosureAndLocaleChunks(root, {
          vendorMapContent: `{"sources":["app.ts"],"sourcesContent":["// the gate watches i18n/locales/ paths"]}`,
        })
        expect(() => assertFirstScreenClosureSourceMapsContainNoLocales(root)).not.toThrow()
        // The JSON-path marker stays live for source PATHS (sub-threshold
        // locale modules) even though the shipped packs are over the JSON
        // threshold — round 2 C1.
        writeClosureAndLocaleChunks(root, {
          vendorMapContent: `{"sources":["../../packages/shared/src/${LOCALE_SOURCE_SUFFIX('zh-Hans')}"]}`,
        })
        expect(() => assertFirstScreenClosureSourceMapsContainNoLocales(root)).toThrow(/POO-420 A3/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('negative: a closure chunk without a source map fails closed', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-locale-maps-missing-'))
      try {
        writeClosureAndLocaleChunks(root)
        rmSync(join(root, 'assets', 'vendor-abc.js.map'))
        expect(() => assertFirstScreenClosureSourceMapsContainNoLocales(root)).toThrow(/sourcemap MISSING/)
        expect(() => assertFirstScreenClosureSourceMapsContainNoLocales(root)).toThrow(/POO-420 A3/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  })

  describe('every language keeps a lazy chunk outside the closure (A3)', () => {
    it('positive: one lazy chunk per registered language passes and reports where each was found', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-locale-chunks-ok-'))
      try {
        writeClosureAndLocaleChunks(root, { localeCodes: LOCALE_CODES })
        const result = assertLocaleLazyChunksOutsideFirstScreenClosure(root)
        expect(Object.keys(result.found).sort()).toEqual([...LOCALE_CODES].sort())
        for (const code of LOCALE_CODES) {
          expect(result.found[code]).toBe(`assets/locale-${code}.js`)
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('negative: one language missing its manifest entry fails, naming the language', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-locale-chunks-missing-'))
      try {
        writeClosureAndLocaleChunks(root, { localeCodes: LOCALE_CODES.filter((code) => code !== 'hu') })
        expect(() => assertLocaleLazyChunksOutsideFirstScreenClosure(root)).toThrow(/POO-420 A3/)
        expect(() => assertLocaleLazyChunksOutsideFirstScreenClosure(root)).toThrow(new RegExp(`${LOCALE_SOURCE_MARKER}hu\\.json`))
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('negative: a locale chunk folded INTO the first-screen closure fails — the chunk must be outside', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-locale-chunks-inclosure-'))
      try {
        // vendor-abc.js IS part of the first-screen closure, so the de
        // manifest entry pointing at it cannot satisfy the lazy-chunk
        // assertion even though the chunk file exists on disk.
        writeClosureAndLocaleChunks(root, {
          localeCodes: LOCALE_CODES,
          localeChunkFile: (code) => (code === 'de' ? 'assets/vendor-abc.js' : `assets/locale-${code}.js`),
        })
        expect(() => assertLocaleLazyChunksOutsideFirstScreenClosure(root)).toThrow(/POO-420 A3/)
        expect(() => assertLocaleLazyChunksOutsideFirstScreenClosure(root)).toThrow(/FIRST-SCREEN CLOSURE/)
        expect(() => assertLocaleLazyChunksOutsideFirstScreenClosure(root)).toThrow(/"de"/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('negative: a locale chunk absent from the build output fails closed', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-locale-chunks-stale-'))
      try {
        // (Round 2 C1: the old fixture also listed a 'zz-FUTURE' code the gate
        // never looks at — the gate iterates LOCALE_REGISTRY only.)
        writeClosureAndLocaleChunks(root, { localeCodes: LOCALE_CODES })
        rmSync(join(root, 'assets', 'locale-ja.js'))
        expect(() => assertLocaleLazyChunksOutsideFirstScreenClosure(root)).toThrow(/MISSING or EMPTY/)
        expect(() => assertLocaleLazyChunksOutsideFirstScreenClosure(root)).toThrow(/locale-ja\.js/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('negative: a missing or unreadable Vite manifest fails closed', () => {
      const root = mkdtempSync(join(tmpdir(), 'poo420-locale-chunks-nomanifest-'))
      try {
        writeClosureAndLocaleChunks(root, { localeCodes: LOCALE_CODES })
        rmSync(join(root, '.vite', 'manifest.json'))
        expect(() => assertLocaleLazyChunksOutsideFirstScreenClosure(root)).toThrow(/manifest MISSING or unreadable/)
        expect(() => assertLocaleLazyChunksOutsideFirstScreenClosure(root)).toThrow(/POO-420 A3/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  })
})
