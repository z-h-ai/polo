/**
 * POO-265 U8b — the file tab menu item DEFINITION module (pure, no DOM):
 * the path decode mirrors Main's buildPoloFileUrl/resolvePoloFileUrlPath
 * pair, the 「⋯」 action list scopes view source to rendered documents, and
 * U7's context-menu additions are declared without being wired anywhere.
 * Run per-file: `bun test ./apps/electron/src/renderer/components/browser/__tests__/file-tab-menu-items.test.ts`
 */

import { describe, expect, it } from 'bun:test'

const {
  fileTabPathFromUrl,
  isFileTabRenderedDocument,
  fileTabActionMenuItems,
  fileTabContextMenuItems,
} = await import('../file-tab-menu-items')

describe('isFileTabRenderedDocument (U8a mirror contract)', () => {
  it('rendered documents carry the polo-file URL, viewer tabs the absolute path', () => {
    expect(isFileTabRenderedDocument('polo-file://local/tmp/ws/report.html')).toBe(true)
    expect(isFileTabRenderedDocument('polo-file://local/C:/Users/x/a.svg')).toBe(true)
    expect(isFileTabRenderedDocument('/tmp/ws/notes.txt')).toBe(false)
    expect(isFileTabRenderedDocument('/tmp/ws/image.png')).toBe(false)
    expect(isFileTabRenderedDocument('')).toBe(false)
  })
})

describe('fileTabPathFromUrl — the renderer-side mirror of the Main URL shape', () => {
  it('viewer tabs pass the path through verbatim', () => {
    expect(fileTabPathFromUrl('/tmp/ws/notes.txt')).toBe('/tmp/ws/notes.txt')
  })

  it('decodes a polo-file URL segment by segment into the absolute path', () => {
    expect(fileTabPathFromUrl('polo-file://local/tmp/poo265-workspace-x/fixtures/local-html/index.html'))
      .toBe('/tmp/poo265-workspace-x/fixtures/local-html/index.html')
    expect(fileTabPathFromUrl('polo-file://local/tmp/my%20dir/a%20b.html'))
      .toBe('/tmp/my dir/a b.html')
    // Main decodes per segment and re-joins — the decoded name's embedded
    // slash stays part of one filename's string, exactly like resolvePoloFileUrlPath.
    expect(fileTabPathFromUrl('polo-file://local/tmp/weird%2Fname.html'))
      .toBe('/tmp/weird/name.html')
  })

  it('reconstructs Windows drive paths without a double slash', () => {
    expect(fileTabPathFromUrl('polo-file://local/C:/Users/x/report.html')).toBe('C:/Users/x/report.html')
  })

  it('fails closed: foreign hosts and unparsable input return the input unchanged', () => {
    expect(fileTabPathFromUrl('polo-file://evil/tmp/x.html')).toBe('polo-file://evil/tmp/x.html')
    expect(fileTabPathFromUrl('polo-file://%local/x.html')).toBe('polo-file://%local/x.html')
    expect(fileTabPathFromUrl('not a url')).toBe('not a url')
  })
})

describe('fileTabActionMenuItems — the 「⋯」 menu (exactly one, U4a review m12)', () => {
  it('a rendered document gets open-with-default-app, reveal, view source', () => {
    const items = fileTabActionMenuItems('polo-file://local/tmp/a.html')
    expect(items.map(i => i.id)).toEqual(['open-default-app', 'reveal-in-folder', 'view-source'])
    expect(items.map(i => i.i18nKey)).toEqual([
      'browserArea.file.openWithDefaultApp',
      'browserArea.file.revealInFolder',
      'browserPane.sidebar.viewSource',
    ])
  })

  it('a viewer tab has no view source (its content IS the source)', () => {
    const items = fileTabActionMenuItems('/tmp/notes.txt')
    expect(items.map(i => i.id)).toEqual(['open-default-app', 'reveal-in-folder'])
  })

  it('the reveal item is marked for fileManager interpolation', () => {
    const items = fileTabActionMenuItems('/tmp/notes.txt')
    expect(items.find(i => i.id === 'reveal-in-folder')?.fileManagerInterpolated).toBe(true)
  })
})

describe('fileTabContextMenuItems — U7 menu additions (wired in U9: BPM builds them for isFileTab tabs)', () => {
  it('rendered documents additionally offer open-in-system-browser first', () => {
    const items = fileTabContextMenuItems('polo-file://local/tmp/a.html')
    expect(items.map(i => i.id)).toEqual(['open-in-system-browser', 'open-default-app', 'reveal-in-folder'])
  })

  it('viewer tabs get the OS actions only', () => {
    const items = fileTabContextMenuItems('/tmp/notes.txt')
    expect(items.map(i => i.id)).toEqual(['open-default-app', 'reveal-in-folder'])
  })
})
