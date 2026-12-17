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
  assertPiAgentImageRuntimeInStagedOutput,
  collectRendererChunkFiles,
  DOCUMENT_TEXT_WORKER_ENTRY_MARKER,
  findPiAgentImageMarkerProblems,
  PI_AGENT_IMAGE_PATCH_FILE,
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
