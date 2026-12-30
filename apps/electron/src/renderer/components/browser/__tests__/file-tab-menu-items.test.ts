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
  groupFileTabMenuItems,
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
  it('a rendered document gets the OS trio (①), 保存到资料库 (②), then 历史版本 + view source (③, POO-585 grouped order)', () => {
    // POO-585 (plan §1-⑩): ① open/OS → ② project/entry → ③ history/source —
    // the OS trio FIRST, the upload item moves into the project group, and
    // 历史版本 precedes 查看源码 inside group ③.
    const items = fileTabActionMenuItems({ url: 'polo-file://local/tmp/a.html' })
    expect(items.map(i => i.id)).toEqual(['open-default-app', 'reveal-in-folder', 'copy-path', 'upload-to-project-files', 'history-versions', 'view-source'])
    expect(items.map(i => i.i18nKey)).toEqual([
      'browserArea.file.openWithDefaultApp',
      'browserArea.file.revealInFolder',
      'browserArea.file.copyPath',
      'projectContext.saveToProject.entryMenu',
      'fileEditor.history.title',
      'browserPane.sidebar.viewSource',
    ])
  })

  it('a viewer tab gets the OS trio, the upload item, and ends with 历史版本 (no view source — its content IS the source)', () => {
    const items = fileTabActionMenuItems({ url: '/tmp/notes.txt' })
    expect(items.map(i => i.id)).toEqual(['open-default-app', 'reveal-in-folder', 'copy-path', 'upload-to-project-files', 'history-versions'])
  })

  it('the reveal item is marked for fileManager interpolation', () => {
    const items = fileTabActionMenuItems({ url: '/tmp/notes.txt' })
    expect(items.find(i => i.id === 'reveal-in-folder')?.fileManagerInterpolated).toBe(true)
  })

  it('a BOUND project file offers the OS trio first (①), then the files-page jump (②) — no 历史版本 (裁决 3: project tabs never show local history)', () => {
    const items = fileTabActionMenuItems({ url: '/tmp/cache/需求说明.md', file: { state: 'project', assetId: 'as-1', version: 2, refVersion: 1 } })
    expect(items.map(i => i.id)).toEqual(['open-default-app', 'reveal-in-folder', 'copy-path', 'show-in-files-page'])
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

describe('groupFileTabMenuItems — POO-585 plan §1-⑩ grouped action menu', () => {
  it('a local-file menu splits into the three canonical groups in order ① open/OS → ② project → ③ history/source', () => {
    const items = fileTabActionMenuItems({ url: 'polo-file://local/tmp/a.html' })
    const groups = groupFileTabMenuItems(items)
    expect(groups.map(group => group.map(i => i.id))).toEqual([
      ['open-default-app', 'reveal-in-folder', 'copy-path'],
      ['upload-to-project-files'],
      ['history-versions', 'view-source'],
    ])
  })

  it('a single-item menu yields one group (empty groups are omitted — one separator between consecutive groups)', () => {
    expect(groupFileTabMenuItems(fileTabActionMenuItems({ url: '/tmp/gone.md', file: { state: 'missing', requestedPath: '/tmp/gone.md', candidates: [], sessionDir: '/tmp/s' } })))
      .toEqual([fileTabActionMenuItems({ url: '/tmp/gone.md', file: { state: 'missing', requestedPath: '/tmp/gone.md', candidates: [], sessionDir: '/tmp/s' } })])
    expect(groupFileTabMenuItems([])).toEqual([])
  })

  it('a bound project menu puts the OS trio before the files-page jump across the ①/② boundary', () => {
    const groups = groupFileTabMenuItems(fileTabActionMenuItems({ url: '/tmp/cache/需求说明.md', file: { state: 'project', assetId: 'as-1', version: 2, refVersion: 1 } }))
    expect(groups.map(group => group.map(i => i.id))).toEqual([
      ['open-default-app', 'reveal-in-folder', 'copy-path'],
      ['show-in-files-page'],
    ])
  })

  it('unnamed items keep their production place as a trailing extra group, stable within groups', () => {
    const unnamed: import('../file-tab-menu-items').FileTabMenuItem[] = [
      { id: 'open-in-system-browser', i18nKey: 'browserArea.file.openInSystemBrowser' },
    ]
    const groups = groupFileTabMenuItems([
      { id: 'history-versions', i18nKey: 'fileEditor.history.title' },
      ...unnamed,
      { id: 'open-default-app', i18nKey: 'browserArea.file.openWithDefaultApp' },
    ])
    expect(groups.map(group => group.map(i => i.id))).toEqual([
      ['open-default-app'],
      ['history-versions'],
      ['open-in-system-browser'],
    ])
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
