/**
 * POO-304 (D8) — unit coverage for the production-output Office patch marker
 * assertion (the third leak-guard: 「产物断言进发布脚本」). The logic runs on
 * injected chunk lists / fixture trees; the real fail-closed wiring is the
 * `electron:build` tail (`--require-output`), whose full-build verification
 * lands with the U5 harness.
 *
 * Run per-file: `bun test scripts/__tests__/assert-production-electron-output.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertOfficePatchMarkersInRendererOutput,
  collectRendererChunkFiles,
} from '../assert-production-electron-output'

describe('assert-production-electron-output', () => {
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

  it('passes when the xlsx marker exists and the tooltip chunk carries the escape map', () => {
    const chunks = [
      'const grid = { onOpenLink: (url) => host(url) }',
      // Minified shape of the patched formatter: renamed locals, verbatim strings.
      'const fmt = k => String(k ??"").replace(/[&<>"\']/g,M =>({"&":"&amp;","<":"&lt;",">":"&gt;",\'"\':"&quot;","\'":"&#39;"})[M]);return `${C(I.seriesName)}<br/>x: ${C(I.value[0])}, y: ${C(I.value[1])}, size: ${C(I.value[2])}`',
    ]
    expect(assertOfficePatchMarkersInRendererOutput('/dist/renderer', chunks, (path) => path)).toEqual({ chunks: 2 })
  })

  it('fails closed when the tooltip chunk lacks the escape map (pristine formatter)', () => {
    const chunks = [
      'const grid = { onOpenLink: (url) => host(url) }',
      // PRISTINE: the same template, no escape map — an UNPATCHED tooltip.
      'return `${k.seriesName}<br/>x: ${k.value[0]}, y: ${k.value[1]}, size: ${k.value[2]}`',
    ]
    expect(() => assertOfficePatchMarkersInRendererOutput('/dist/renderer', chunks, (path) => path))
      .toThrow(/@aiden0z\/pptx-renderer tooltip escape/)
  })

  it('fails closed when a marker is absent, naming the patch', () => {
    const chunks = ['const grid = { onOpenLink: (url) => host(url) }']
    expect(() => assertOfficePatchMarkersInRendererOutput('/dist/renderer', chunks, (path) => path))
      .toThrow(/@aiden0z\/pptx-renderer tooltip escape/)
    expect(() => assertOfficePatchMarkersInRendererOutput('/dist/renderer', [], (path) => path))
      .toThrow(/no renderer chunks/)
  })

  it('fails closed when the xlsx onOpenLink is missing', () => {
    const chunks = ['return `${k.seriesName}<br/>x: ${k.value[0]}`'.replace('<br/>x: ', 'NOPE') + ' const fmt = k => String(k ?? "").replace(/[&<>"\']/g,M =>({"&":"&amp;","<":"&lt;",">":"&gt;"}[M]))']
    // No tooltip template chunk and no onOpenLink: both labels named.
    expect(() => assertOfficePatchMarkersInRendererOutput('/dist/renderer', chunks, (path) => path))
      .toThrow(/onOpenLink/)
  })
})
