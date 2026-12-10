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
  assertDocumentTextWorkerChunkInMainOutput,
  assertOfficePatchShapesInRendererOutput,
  collectRendererChunkFiles,
  DOCUMENT_TEXT_WORKER_ENTRY_MARKER,
} from '../assert-production-electron-output'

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

  it('passes on a chunk carrying the entry-unique marker beside a clean main.cjs', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo318-assert-'))
    try {
      const chunkPath = join(root, 'document-text-worker.cjs')
      // The minified REAL chunk keeps the entry's fail-loud literal (a string
      // no minifier can drop) AND the `.parentPort` property access.
      writeFileSync(
        chunkPath,
        `if(!require("worker_threads").parentPort)throw new Error("${DOCUMENT_TEXT_WORKER_ENTRY_MARKER} (parentPort missing)")`,
      )
      writeFileSync(join(root, 'main.cjs'), '/* the main bundle never mentions the worker entry */')
      const result = assertDocumentTextWorkerChunkInMainOutput(root)
      expect(result.path).toBe(chunkPath)
      expect(result.bytes).toBeGreaterThan(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('the worker entry leaking INTO main.cjs turns the assertion red (reverse direction)', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo318-assert-'))
    try {
      const chunkPath = join(root, 'document-text-worker.cjs')
      writeFileSync(chunkPath, `throw new Error("${DOCUMENT_TEXT_WORKER_ENTRY_MARKER}")`)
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
        `throw new Error("${DOCUMENT_TEXT_WORKER_ENTRY_MARKER}")`,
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
