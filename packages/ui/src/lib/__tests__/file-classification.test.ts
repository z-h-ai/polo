/**
 * POO-304 (U4 判据) — file classification for the NEW preview capabilities:
 *
 * - the NEW Office formats are previewable files (the files-page row offers
 *   「预览」) while the LEGACY .doc/.xls/.ppt get NO preview item (rule 12 —
 *   no extra parser, FP-15);
 * - HEIC/HEIF/TIFF classify as IMAGES (D9 — `file:readDataUrl` transcodes;
 *   the tab previews them in-app wherever the device can decode);
 * - the classify() result for the office formats stays NON-previewable — the
 *   OFFICE renderer dispatches on the extension BEFORE classifyFile (D8), and
 *   classifyFile's preview types have no 'office' member;
 * - the linkify extension pattern stays in sync with the image set moves.
 *
 * Run per-file: `bun test ./packages/ui/src/lib/__tests__/file-classification.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { classifyFile, FILE_EXTENSIONS_PATTERN, isPreviewableFileName } from '../file-classification'

describe('isPreviewableFileName (files-page 「预览」 item)', () => {
  it('offers the item for the NEW Office formats and the established types', () => {
    for (const name of ['需求文档.docx', '排期表.XLSX', '方案汇报.pptx', 'photo.png', 'README.md', 'main.ts', 'notes.txt', 'data.json', 'manual.pdf']) {
      expect(isPreviewableFileName(name)).toBe(true)
    }
  })

  it('gives the LEGACY Office formats NO preview item (rule 12)', () => {
    for (const name of ['合同.doc', '旧表.xls', '老稿.ppt']) {
      expect(isPreviewableFileName(name)).toBe(false)
    }
  })

  it('gives archives / audio / video / installers no item', () => {
    for (const name of ['bundle.zip', 'song.mp3', 'clip.mp4', 'setup.msi']) {
      expect(isPreviewableFileName(name)).toBe(false)
    }
  })
})

describe('classifyFile', () => {
  it('routes HEIC/HEIF/TIFF to the image preview (D9 transcode path)', () => {
    for (const path of ['/Users/me/Pictures/IMG_0001.heic', '/tmp/scan.heif', '/docs/chart.tiff', '/docs/chart.TIF']) {
      expect(classifyFile(path)).toEqual({ type: 'image', canPreview: true })
    }
  })

  it('keeps the established image formats in place', () => {
    expect(classifyFile('/a/b.png').type).toBe('image')
    expect(classifyFile('/a/b.avif').type).toBe('image')
  })

  it('does NOT classify the office formats — the renderer dispatches on the extension first', () => {
    for (const path of ['/docs/需求文档.docx', '/docs/排期表.xlsx', '/docs/方案汇报.pptx']) {
      expect(classifyFile(path)).toEqual({ type: null, canPreview: false })
    }
    expect(classifyFile('/docs/合同.doc')).toEqual({ type: null, canPreview: false })
  })
})

describe('FILE_EXTENSIONS_PATTERN (linkify detection stays in sync)', () => {
  it('still recognizes the moved image extensions as file paths', () => {
    for (const ext of ['heic', 'heif', 'tiff', 'tif']) {
      expect(FILE_EXTENSIONS_PATTERN.split('|')).toContain(ext)
    }
  })
})
