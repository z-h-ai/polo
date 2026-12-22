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
  fileTabRevealRef,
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
  it('a rendered document gets upload-to-project first, the OS trio, view source, then POO-450 历史版本 LAST', () => {
    // POO-367 Q3-B: 「上传到项目文件」 FIRST on local file tabs (顶栏零新增图标);
    // POO-304 (D11): the local-file trio, view source AFTER them (FP-22);
    // POO-450 (U11): 「历史版本」 at the very end (local/session files only).
    const items = fileTabActionMenuItems({ url: 'polo-file://local/tmp/a.html' })
    expect(items.map(i => i.id)).toEqual(['upload-to-project-files', 'open-default-app', 'reveal-in-folder', 'copy-path', 'view-source', 'history-versions'])
    expect(items.map(i => i.i18nKey)).toEqual([
      'projectContext.saveToProject.entryMenu',
      'browserArea.file.openWithDefaultApp',
      'browserArea.file.revealInFolder',
      'browserArea.file.copyPath',
      'browserPane.sidebar.viewSource',
      'fileEditor.history.title',
    ])
  })

  it('a viewer tab gets the upload item first, has no view source (its content IS the source), and ends with 历史版本', () => {
    const items = fileTabActionMenuItems({ url: '/tmp/notes.txt' })
    expect(items.map(i => i.id)).toEqual(['upload-to-project-files', 'open-default-app', 'reveal-in-folder', 'copy-path', 'history-versions'])
  })

  it('the reveal item is marked for fileManager interpolation', () => {
    const items = fileTabActionMenuItems({ url: '/tmp/notes.txt' })
    expect(items.find(i => i.id === 'reveal-in-folder')?.fileManagerInterpolated).toBe(true)
  })

  it('a BOUND project file offers the files-page jump first, then the OS trio (FP-22 order) — no 历史版本 (裁决 3: project tabs never show local history)', () => {
    const items = fileTabActionMenuItems({ url: '/tmp/cache/需求说明.md', file: { state: 'project', assetId: 'as-1', version: 2, refVersion: 1 } })
    expect(items.map(i => i.id)).toEqual(['show-in-files-page', 'open-default-app', 'reveal-in-folder', 'copy-path'])
    expect(items.find(i => i.id === 'history-versions')).toBeUndefined()
  })

  it('an UNBOUND project file offers only the files-page jump (no local copy yet)', () => {
    const items = fileTabActionMenuItems({ url: 'polo-ref://project/as-1', file: { state: 'project', assetId: 'as-1', version: null, refVersion: null } })
    expect(items.map(i => i.id)).toEqual(['show-in-files-page'])
  })

  it('a fact entry offers only the fact-entry jump (POO-328 D11: 「查看这条事实」 on the merged files page)', () => {
    const items = fileTabActionMenuItems({ url: 'polo-ref://entry/en-1', file: { state: 'entry', entryId: 'en-1', version: null } })
    expect(items.map(i => i.id)).toEqual(['show-in-facts-page'])
    expect(items.map(i => i.i18nKey)).toEqual(['browserArea.file.viewFactEntry'])
  })

  it('a missing tab offers only 复制路径 (定案 final-q4-a keeps the ⋯ on its address line)', () => {
    const items = fileTabActionMenuItems({ url: '/tmp/gone.md', file: { state: 'missing', requestedPath: '/tmp/gone.md', candidates: [], sessionDir: '/tmp/s' } })
    expect(items.map(i => i.id)).toEqual(['copy-path'])
  })

  it('fileTabRevealRef maps the sub-state to the wire ref', () => {
    expect(fileTabRevealRef({ file: { state: 'project', assetId: 'as-9', version: null, refVersion: null } })).toEqual({ type: 'project-file', id: 'as-9' })
    expect(fileTabRevealRef({ file: { state: 'entry', entryId: 'en-9', version: null } })).toEqual({ type: 'fact-entry', id: 'en-9' })
    expect(fileTabRevealRef({ file: undefined })).toBe(null)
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
