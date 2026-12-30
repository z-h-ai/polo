/**
 * POO-585 (plan §1-③ / §8-②) — `resolveZoomRequestTarget`, the pure verdict
 * that decides which built-in viewer a zoom nudge steps:
 *
 * - web / canvas tabs → none (they keep Main's `bpm.setTabZoom` channel);
 * - `polo-file://` RENDERED documents → none REGARDLESS of extension — the
 *   rendered page owns its zoom through the pageView (the Main-side branch is
 *   keyed on the URL shape, discipline ② in plan §8);
 * - viewer tabs resolve BY EXTENSION: pdf → the paged viewer, the image set
 *   → the image overlay (classifyFile), the NEW office formats (docx/xlsx/
 *   pptx) → the office renderer; the legacy .doc/.xls/.ppt are NOT zoom
 *   targets (rule 12 — they never reach a built-in viewer), and every
 *   markdown/text/code/unknown extension is none (no zoomable surface);
 * - sub-states ride the same extension rule (a missing tab's clicked path, a
 *   bound project tab's cache path) — the target is the VIEWER that will
 *   mount, not the sub-state.
 *
 * Pure module; the only stubs are the bun-hostile '@polo-ai/ui' barrel (the
 * REAL classifyFile loads by file path) and ThemeContext's Vite-only glob.
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/zoom-request-target.isolated.ts`
 */

import { describe, expect, it, mock } from 'bun:test'

mock.module('@polo-ai/ui', () => {
  const { classifyFile } = require('../../../../../../../packages/ui/src/lib/file-classification.ts')
  // The REAL viewer-chrome infra (pure react/react-dom) — the office module
  // graph name-imports its hooks at link time (AiQuietMarker's
  // useViewerChromeLayout et al.).
  const viewerChrome = require('../../../../../../../packages/ui/src/components/overlay/viewer-chrome.tsx')
  // The remaining barrel members the office graph name-imports (FileOsAction
  // Buttons' usePlatform, OfficeDocumentView's office faces) — passthroughs,
  // never rendered in a pure-module test.
  return { ...viewerChrome, classifyFile, usePlatform: () => ({}), OfficePreview: () => null, OfficeTextVersion: () => null }
})
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))

const { resolveZoomRequestTarget } = await import('../zoom-request-target')
import type { BrowserAreaTabInfo } from '../../../../shared/types'

type TabSeed = Partial<Pick<BrowserAreaTabInfo, 'kind' | 'url' | 'file' | 'title' | 'role'>> & { id?: string }

function tab(seed: TabSeed): BrowserAreaTabInfo {
  return {
    id: seed.id ?? 'tab-1',
    kind: seed.kind ?? 'file-html',
    role: seed.role ?? 'user',
    title: seed.title ?? 'file',
    url: seed.url ?? '/tmp/notes.txt',
    ...(seed.file ? { file: seed.file } : {}),
  } as BrowserAreaTabInfo
}

describe('resolveZoomRequestTarget — POO-585 plan §1-③', () => {
  it('web and canvas tabs are never targets (Main keeps setTabZoom for them)', () => {
    expect(resolveZoomRequestTarget(tab({ kind: 'web', url: 'https://example.com/report.pdf' }))).toBe('none')
    expect(resolveZoomRequestTarget(tab({ kind: 'canvas', url: '', title: 'App' }))).toBe('none')
  })

  it('rendered documents are none REGARDLESS of extension (§8-②: polo-file:// owns its own zoom)', () => {
    expect(resolveZoomRequestTarget(tab({ url: 'polo-file://local/tmp/report.html' }))).toBe('none')
    expect(resolveZoomRequestTarget(tab({ url: 'polo-file://local/tmp/guide.pdf' }))).toBe('none')
    expect(resolveZoomRequestTarget(tab({ url: 'polo-file://local/C:/Users/x/pic.png' }))).toBe('none')
  })

  it('viewer tabs resolve by extension: pdf → pdf', () => {
    expect(resolveZoomRequestTarget(tab({ url: '/tmp/sess/guide.pdf' }))).toBe('pdf')
    expect(resolveZoomRequestTarget(tab({ url: 'polo-file://local' + '/x' }))).toBe('none') // sanity: the polo-file branch
  })

  it('viewer tabs resolve by extension: the image set → image', () => {
    expect(resolveZoomRequestTarget(tab({ url: '/tmp/sess/pic.png' }))).toBe('image')
    expect(resolveZoomRequestTarget(tab({ url: '/tmp/sess/pic.JPG' }))).toBe('image')
    expect(resolveZoomRequestTarget(tab({ url: '/tmp/sess/pic.heic' }))).toBe('image')
  })

  it('viewer tabs resolve by extension: the NEW office formats → office', () => {
    expect(resolveZoomRequestTarget(tab({ url: '/tmp/sess/deck.pptx' }))).toBe('office')
    expect(resolveZoomRequestTarget(tab({ url: '/tmp/sess/book.docx' }))).toBe('office')
    expect(resolveZoomRequestTarget(tab({ url: '/tmp/sess/sheet.xlsx' }))).toBe('office')
  })

  it('the legacy .doc/.xls/.ppt are NOT targets (rule 12: no built-in viewer behind them)', () => {
    expect(resolveZoomRequestTarget(tab({ url: '/tmp/sess/old.doc' }))).toBe('none')
    expect(resolveZoomRequestTarget(tab({ url: '/tmp/sess/old.xls' }))).toBe('none')
    expect(resolveZoomRequestTarget(tab({ url: '/tmp/sess/old.ppt' }))).toBe('none')
  })

  it('every non-zoomable extension is none (markdown / text / code / unknown)', () => {
    expect(resolveZoomRequestTarget(tab({ url: '/tmp/sess/notes.md' }))).toBe('none')
    expect(resolveZoomRequestTarget(tab({ url: '/tmp/sess/notes.txt' }))).toBe('none')
    expect(resolveZoomRequestTarget(tab({ url: '/tmp/sess/app.ts' }))).toBe('none')
    expect(resolveZoomRequestTarget(tab({ url: '/tmp/sess/blob.bin' }))).toBe('none')
    expect(resolveZoomRequestTarget(tab({ url: 'polo-ref://project/as-1' }))).toBe('none')
  })

  it('sub-states ride the extension rule — the target is the viewer that mounts', () => {
    // A missing tab's CLICKED path classifies exactly like the local one.
    expect(resolveZoomRequestTarget(tab({
      url: '/tmp/sess/gone.pdf',
      file: { state: 'missing', requestedPath: '/tmp/sess/gone.pdf', candidates: [], sessionDir: '/tmp/sess' },
    }))).toBe('pdf')
    // A BOUND project tab's url IS the cache path (by-extension contract).
    expect(resolveZoomRequestTarget(tab({
      url: '/tmp/cache/deck.pptx',
      file: { state: 'project', assetId: 'as-1', version: 2, refVersion: 1 },
    }))).toBe('office')
    // A fact entry has no extension-bearing path at all.
    expect(resolveZoomRequestTarget(tab({
      url: 'polo-ref://entry/en-1',
      file: { state: 'entry', entryId: 'en-1', version: null },
    }))).toBe('none')
  })

  it('absent tab resolves to none (the nudge dies quietly)', () => {
    expect(resolveZoomRequestTarget(null)).toBe('none')
    expect(resolveZoomRequestTarget(undefined)).toBe('none')
  })
})
