/**
 * POO-304 U3 — the PROJECT FILE tab content, isolated happy-dom coverage:
 *
 * - the download wait is a SPINNER ONLY (界面题 2 Q2-C): no percent, no text,
 *   no other face while the fetch is in flight;
 * - the version notice bar appears ONLY when the referenced version differs
 *   from the current one (Q3-A) and dismisses;
 * - a project HTML renders through the HARDENED sandbox (拍板点 1): the
 *   scripts-only iframe carries the injected non-relaxable CSP meta;
 * - over the 100 MB render gate the 「文件过大」 face shows and the file is
 *   never read (rule 15).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/ProjectFileTabContent.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
}))
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))
// POO-304 (U4 修复批 P1-8): the office events the SHARED viewer entry hands
// to the @polo-ai/ui host stub — assertable from the project tab.
const officeEvents: { previewProps: any[] } = { previewProps: [] }
mock.module('@polo-ai/ui', () => {
  const passthrough = (tag: string) => ({ children }: any) => (createElement as any)(tag, null, children ?? null)
  // POO-585 U10: the REAL viewer-chrome infra (pure react/react-dom) by file
  // path — the editor faces' graph name-imports its hooks; outside a tabbed
  // host they resolve null (the provider-null path this suite pins).
  const viewerChrome = require('../../../../../../../packages/ui/src/components/overlay/viewer-chrome.tsx')
  return {
    ...viewerChrome,
    // F1: FilePreviewPane lazily mounts the editing faces behind a centred-Spinner
    // Suspense — stubbed here like the rest of the barrel.
    Spinner: passthrough('div'),
    CodeBlock: passthrough('pre'),
    FullscreenOverlayBaseHeader: passthrough('div'),
    CodePreviewOverlay: passthrough('div'),
    // The image overlay loads its data asynchronously on mount — the real
    // overlay's shape; the D9 test rides this to reach the guarded loadDataUrl.
    ImagePreviewOverlay: (overlayProps: any) => {
      const { loadDataUrl, filePath } = overlayProps
      React.useEffect(() => {
        loadDataUrl(filePath).catch(() => { /* the guard flips the flag */ })
      }, [filePath])
      return (createElement as any)('div', { 'data-testid': 'image-overlay-stub' })
    },
    JSONPreviewOverlay: passthrough('div'),
    PDFPreviewOverlay: passthrough('div'),
    // POO-449 (U5): the real FilePreviewPane now imports the paged PDF
    // viewer and the viewer-state provider from '@polo-ai/ui'.
    PdfPagedViewer: passthrough('div'),
    // POO-450 (U9): FilePreviewPane imports the shared change-highlight
    // helpers from '@polo-ai/ui' — stubs (these suites never mark text).
    applyChangeHighlights: () => {},
    clearChangeHighlights: () => {},
    ensureFileEditorHighlightStyles: () => {},
    findTextRange: () => null,
    revealTextRange: () => {},
    // POO-450 review R6: FilePreviewPane's lazy-face boundary reports through
    // lib/error-reporting, which imports these two chunk helpers from the same
    // barrel — link-time stubs only (no report fires in this suite).
    loadChunkWithFreshUrl: (loader: () => Promise<unknown>) => loader(),
    pickChunkExport: (module: Record<string, unknown>, name: string) => module[name],
    ViewerStateKeyProvider: passthrough('div'),
    Markdown: passthrough('div'),
    classifyFile: (filePath: string) => {
      // The test double mirrors the REAL module's markdown / image branches
      // (the html branch never reaches classifyFile — the component
      // short-circuits).
      if (/\.md$/i.test(filePath)) return { type: 'markdown', canPreview: true }
      if (/\.(heic|heif|tiff|tif)$/i.test(filePath)) return { type: 'image', canPreview: true }
      return { type: null, canPreview: false }
    },
    // POO-449 (U10): the legacy converter dispatch — mirrors the real pure function.
    legacyOfficeKind: (filePath: string) => {
      const ext = filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase()
      return ext === 'doc' || ext === 'xls' || ext === 'ppt' ? ext : null
    },
    usePlatform: () => ({ onOpenFileExternal: async () => {}, onRevealInFinder: async () => {} }),
    // The SHARED office entry (OfficeDocumentView) hosts these — the project
    // docx case asserts through the preview stub.
    OfficePreview: (props: any) => {
      officeEvents.previewProps.push(props)
      return (createElement as any)('div', { 'data-testid': 'office-preview-stub', 'data-kind': props.kind })
    },
    OfficeTextVersion: (props: any) => (createElement as any)('div', { 'data-testid': 'office-text-stub' }, props.text),
  }
})

const readFileCalls: string[] = []
let readFileResult = ''
// POO-394: hold/unblock the HTML content read in flight (the frame-mount gate)
// and inject a read failure (the frame still mounts on the empty document).
let readFileHold: { promise: Promise<string>; resolve: (value: string) => void } | null = null
let readFileError: Error | null = null
// U4b 复查 (阻塞 1): the office read/extract channels are observable from the
// project tab — the same-instance path-switch cases assert through them.
const binaryCalls: string[] = []
const extractCalls: string[] = []
let extractResult: { status: string; text?: string; truncated?: boolean } = { status: 'unsupported' }
// D9: controllable readFileDataUrl — rejects with the coded transcode answer
// for the broken-HEIC case.
let readFileDataUrlError: Error | null = null
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    readFile: async (path: string) => {
      readFileCalls.push(path)
      if (readFileHold) return await readFileHold.promise
      if (readFileError) throw readFileError
      return readFileResult
    },
    readFileDataUrl: async () => {
      if (readFileDataUrlError) throw readFileDataUrlError
      return 'data:'
    },
    readFileBinary: async (path: string) => {
      binaryCalls.push(path)
      return new Uint8Array([1, 2, 3])
    },
    extractDocumentText: async (path: string) => {
      extractCalls.push(path)
      return extractResult
    },
    pcFetchProjectFile: async () => new Promise(() => { /* never settles in this file */ }),
    pcGetAsset: async () => ({ asset: { current: { version: 3 }, trashedAt: null } }),
    browserArea: {
      openFile: async () => ({ status: 'opened' }),
      closeTab: async () => undefined,
    },
  },
})

const { render, cleanup, screen, fireEvent, act, waitFor } = await import('@testing-library/react')
const React = await import('react')
const { createElement } = React
const { ProjectFileTabContent } = await import('../ProjectFileTabContent')

let nextTabId = 0

function projectTab(partial: Record<string, unknown> = {}): Record<string, unknown> {
  nextTabId += 1
  return {
    id: `pf-tab-${nextTabId}`,
    kind: 'file-html',
    role: 'user',
    title: '需求说明.md',
    url: 'polo-ref://project/asset-1',
    file: {
      state: 'project',
      assetId: 'asset-1',
      productSpaceId: 'ps-1',
      projectId: 'pj-1',
      version: null,
      refVersion: null,
    },
    ...partial,
  }
}

function boundTab(partial: Record<string, unknown> = {}): Record<string, unknown> {
  nextTabId += 1
  return {
    id: `pf-tab-${nextTabId}`,
    kind: 'file-html',
    role: 'user',
    title: '需求说明.md',
    url: '/tmp/project-folder/需求说明.md',
    sizeBytes: 1024,
    file: {
      state: 'project',
      assetId: 'asset-1',
      productSpaceId: 'ps-1',
      projectId: 'pj-1',
      version: 3,
      refVersion: null,
    },
    ...partial,
  }
}

afterEach(() => {
  cleanup()
  readFileCalls.length = 0
  readFileResult = ''
  readFileHold = null
  readFileError = null
  binaryCalls.length = 0
  extractCalls.length = 0
  extractResult = { status: 'unsupported' }
  readFileDataUrlError = null
  officeEvents.previewProps.length = 0
})

describe('POO-304 U3: the download wait is a spinner ONLY (Q2-C)', () => {
  it('shows no percent, no text and no other face while the fetch is in flight', async () => {
    const view = render(createElement(ProjectFileTabContent, { tab: projectTab() as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(view.getByTestId('browser-area-file-project-downloading')).toBeTruthy())
    const spinner = view.getByTestId('browser-area-file-project-downloading')
    // No text nodes at all (the a11y label is an attribute, not text).
    expect(spinner.textContent).toBe('')
    // The whole tab carries no percent and no digits that could read as a progress.
    const container = view.getByTestId('browser-area-file-project')
    expect(container.textContent).not.toContain('%')
    expect(container.textContent).toMatch(/^\s*$/)
    // The a11y label explains the wait.
    expect(spinner.getAttribute('aria-label')).toBe('browserArea.file.downloading')
    // No failure face, no viewer.
    expect(view.queryByTestId('browser-area-file-project-failure')).toBeNull()
    expect(view.queryByTestId('browser-area-file-project-viewer')).toBeNull()
  })
})

describe('POO-304 U3: the version notice appears only on a version mismatch (Q3-A)', () => {
  it('referenced v1 vs current v3 → the notice shows and dismisses', async () => {
    const tab = boundTab({ file: { state: 'project', assetId: 'asset-1', productSpaceId: 'ps-1', projectId: 'pj-1', version: 3, refVersion: 1 } })
    const view = render(createElement(ProjectFileTabContent, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    const notice = await waitFor(() => view.getByTestId('browser-area-file-project-version-notice'))
    expect(notice.textContent).toContain('browserArea.file.versionNotice')
    fireEvent.click(view.getByTestId('browser-area-file-project-version-notice-dismiss'))
    expect(view.queryByTestId('browser-area-file-project-version-notice')).toBeNull()
  })

  it('no referenced version (refVersion null) → no notice', async () => {
    const view = render(createElement(ProjectFileTabContent, { tab: boundTab() as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(view.getByTestId('browser-area-file-project-viewer')).toBeTruthy())
    expect(view.queryByTestId('browser-area-file-project-version-notice')).toBeNull()
  })

  it('referenced version EQUAL to the current one → no notice', async () => {
    const tab = boundTab({ file: { state: 'project', assetId: 'asset-1', productSpaceId: 'ps-1', projectId: 'pj-1', version: 3, refVersion: 3 } })
    const view = render(createElement(ProjectFileTabContent, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(view.getByTestId('browser-area-file-project-viewer')).toBeTruthy())
    expect(view.queryByTestId('browser-area-file-project-version-notice')).toBeNull()
  })
})

describe('POO-304 U3: project HTML renders through the hardened sandbox (拍板点 1)', () => {
  it('the iframe is scripts-only and its srcDoc carries the injected CSP meta', async () => {
    readFileResult = '<html><head><title>t</title></head><body><p>hello</p></body></html>'
    const tab = boundTab({ url: '/tmp/project-folder/页面.html', title: '页面.html' })
    const view = render(createElement(ProjectFileTabContent, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    // The shared viewer (D10) renders the frame — same test ids as the overlay path.
    const frame = await waitFor(() => view.getByTestId('project-file-viewer-html-frame'))
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
    const srcDoc = frame.getAttribute('srcdoc') ?? ''
    // The non-relaxable CSP meta rides FIRST in the document's own head.
    expect(srcDoc).toContain('http-equiv="Content-Security-Policy"')
    expect(srcDoc).toContain("default-src 'none'")
    // The hardened head injection precedes the document's own content.
    expect(srcDoc.indexOf('Content-Security-Policy')).toBeLessThan(srcDoc.indexOf('<title>'))
    // The document was read from the local copy (the bound path).
    expect(readFileCalls).toEqual(['/tmp/project-folder/页面.html'])
  })
})

describe('POO-394 (FB-XZGU-CYQ2): the HTML frame mounts only after the content arrives', () => {
  function htmlTab() {
    return boundTab({ url: '/tmp/project-folder/页面.html', title: '页面.html' })
  }

  it('content in flight → spinner placeholder, NO iframe (no doomed first about:srcdoc load)', async () => {
    let resolveRead: ((value: string) => void) | undefined
    readFileHold = { promise: new Promise<string>((resolve) => { resolveRead = resolve }), resolve: (v) => resolveRead?.(v) }
    const view = render(createElement(ProjectFileTabContent, { tab: htmlTab() as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(view.getByTestId('project-file-viewer-html-loading')).toBeTruthy())
    expect(view.queryByTestId('project-file-viewer-html-frame')).toBeNull()
    // The read left the renderer (the mount gate sits AFTER the fetch kicks off).
    expect(readFileCalls).toEqual(['/tmp/project-folder/页面.html'])
  })

  it('content arrived → the hardened frame mounts and the placeholder is gone', async () => {
    let resolveRead: ((value: string) => void) | undefined
    readFileHold = { promise: new Promise<string>((resolve) => { resolveRead = resolve }), resolve: (v) => resolveRead?.(v) }
    const view = render(createElement(ProjectFileTabContent, { tab: htmlTab() as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(view.getByTestId('project-file-viewer-html-loading')).toBeTruthy())
    readFileHold.resolve('<html><head><title>t</title></head><body><p>hello</p></body></html>')
    const frame = await waitFor(() => view.getByTestId('project-file-viewer-html-frame'))
    expect(view.queryByTestId('project-file-viewer-html-loading')).toBeNull()
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
    const srcDoc = frame.getAttribute('srcdoc') ?? ''
    expect(srcDoc).toContain('http-equiv="Content-Security-Policy"')
    expect(srcDoc).toContain('hello')
  })

  it('the read FAILING still mounts the frame (empty hardened document, the pre-fix face)', async () => {
    readFileError = new Error('read rejected')
    const view = render(createElement(ProjectFileTabContent, { tab: htmlTab() as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    const frame = await waitFor(() => view.getByTestId('project-file-viewer-html-frame'))
    expect(view.queryByTestId('project-file-viewer-html-loading')).toBeNull()
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
  })
})

describe('POO-304 U3: the 100 MB render gate (rule 15)', () => {
  it('over the gate the 文件过大 face shows with the two OS actions and the file is NEVER read', async () => {
    const tab = boundTab({ sizeBytes: 100 * 1000 * 1000 + 1 })
    const view = render(createElement(ProjectFileTabContent, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(view.getByTestId('browser-area-file-project-too-large')).toBeTruthy())
    expect(view.getByTestId('browser-area-file-project-too-large').textContent).toContain('browserArea.file.tooLarge')
    expect(view.getByTestId('browser-area-file-project-open-default-app')).toBeTruthy()
    expect(view.getByTestId('browser-area-file-project-reveal')).toBeTruthy()
    await act(async () => {})
    expect(readFileCalls).toHaveLength(0)
  })

  it('at or under the gate the viewer loads normally', async () => {
    readFileResult = '# 计划'
    const view = render(createElement(ProjectFileTabContent, { tab: boundTab({ sizeBytes: 100 * 1000 * 1000 }) as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(view.getByTestId('browser-area-file-project-viewer')).toBeTruthy())
    await waitFor(() => expect(readFileCalls).toHaveLength(1))
    expect(view.queryByTestId('browser-area-file-project-too-large')).toBeNull()
  })
})

// --- U4 修复批 (P1-8): the SHARED office entry + the D9 face ----------------

describe('POO-304 U4 修复批: project office files render through the SHARED viewer entry', () => {
  it('a bound project docx opens into the office renderer (menu said 可预览 — the tab must not say 无法预览)', async () => {
    const tab = boundTab({ url: '/tmp/project-folder/需求文档.docx', title: '需求文档.docx' })
    const view = render(createElement(ProjectFileTabContent, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    // The office renderer host mounts with the right kind and the file's bytes
    // via the SAME read path as the local tab (readFileBinary)…
    await waitFor(() => expect(view.getByTestId('office-preview-stub')).toBeTruthy())
    expect(officeEvents.previewProps[0].kind).toBe('docx')
    expect(officeEvents.previewProps[0].fileName).toBe('需求文档.docx')
    // …the tab itself never shows the cannot-render face for an office file.
    expect(view.queryByTestId('project-file-viewer-unpreviewable')).toBeNull()
  })

  it('an office render failure continues the shared fallback chain (text version → cannot-preview)', async () => {
    const tab = boundTab({ url: '/tmp/project-folder/表格.xlsx', title: '表格.xlsx' })
    const view = render(createElement(ProjectFileTabContent, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    // OfficePreview stub mounts; its onRenderFailed hands the chain to the
    // text extractor, which answers unsupported → the cannot-preview face.
    await waitFor(() => expect(officeEvents.previewProps.length).toBeGreaterThan(0))
    officeEvents.previewProps[0].onRenderFailed(new Error('render failed'))
    await waitFor(() => expect(view.getByTestId('browser-area-file-office-cannot-preview')).toBeTruthy())
    expect(view.getByTestId('browser-area-file-office-cannot-preview-open-default-app')).toBeTruthy()
    expect(view.getByTestId('browser-area-file-office-cannot-preview-reveal')).toBeTruthy()
  })
})

// --- U4b 复查 (阻塞 1 / 随批改进 1) ------------------------------------------

describe('POO-304 U4b: project tab same-instance path switch + the sizeBytes chain', () => {
  it('阻塞 1: switching the SAME bound tab to another file re-reads THAT file — docx A → xlsx B renders B with B\'s bytes', async () => {
    const tabA = boundTab({ url: '/tmp/project-folder/方案A.docx', title: '方案A.docx' })
    const view = render(createElement(ProjectFileTabContent, { tab: tabA as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(view.getByTestId('office-preview-stub')).toBeTruthy())
    expect(binaryCalls).toEqual(['/tmp/project-folder/方案A.docx'])
    // The SAME tab (same id, same file sub-state) now binds a DIFFERENT
    // document — the keyless viewer used to keep A's phase/bytes, so B
    // rendered A's bytes instead of reading its own file.
    view.rerender(
      createElement(ProjectFileTabContent, { tab: { ...tabA, url: '/tmp/project-folder/排期B.xlsx', title: '排期B.xlsx' } as never, sessionId: 'sess-1', workspaceId: 'ws-1' }),
    )
    await waitFor(() => expect(binaryCalls).toEqual(['/tmp/project-folder/方案A.docx', '/tmp/project-folder/排期B.xlsx']))
    await waitFor(() => expect(officeEvents.previewProps.at(-1)?.kind).toBe('xlsx'))
  })

  it('阻塞 1: a document that fell to the text version must not leak its text into the NEXT document (A 文字版 → B 不显示 A 的文本)', async () => {
    const tabA = boundTab({ url: '/tmp/project-folder/方案A.docx', title: '方案A.docx' })
    const view = render(createElement(ProjectFileTabContent, { tab: tabA as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(officeEvents.previewProps.length).toBeGreaterThan(0))
    extractResult = { status: 'ok', text: 'A 的正文', truncated: false }
    officeEvents.previewProps[0].onRenderFailed(new Error('render failed'))
    await waitFor(() => expect(view.getByTestId('office-text-stub').textContent).toBe('A 的正文'))
    // B starts the chain from scratch: read → (fail) → extract → B's own text.
    extractResult = { status: 'ok', text: 'B 的正文', truncated: false }
    view.rerender(
      createElement(ProjectFileTabContent, { tab: { ...tabA, url: '/tmp/project-folder/方案B.docx', title: '方案B.docx' } as never, sessionId: 'sess-1', workspaceId: 'ws-1' }),
    )
    await waitFor(() => expect(binaryCalls.at(-1)).toBe('/tmp/project-folder/方案B.docx'))
    await waitFor(() => expect(officeEvents.previewProps.length).toBe(2))
    officeEvents.previewProps[1].onRenderFailed(new Error('render failed'))
    await waitFor(() => expect(view.getByTestId('office-text-stub').textContent).toBe('B 的正文'))
    expect(extractCalls).toEqual(['/tmp/project-folder/方案A.docx', '/tmp/project-folder/方案B.docx'])
  })

  it('随批改进 1: a project xlsx over the library 25 MiB goes straight to the text version — the tab mirror sizeBytes judged it pre-read', async () => {
    extractResult = { status: 'ok', text: '表格文字', truncated: false }
    const tab = boundTab({ url: '/tmp/project-folder/大表.xlsx', title: '大表.xlsx', sizeBytes: 26_214_401 })
    const view = render(createElement(ProjectFileTabContent, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    await waitFor(() => expect(view.getByTestId('office-text-stub').textContent).toBe('表格文字'))
    // The render attempt never happened (the local tab always had this; the
    // project tab used to read the file first and rely on the library's own
    // rejection).
    expect(binaryCalls).toEqual([])
    expect(extractCalls).toEqual(['/tmp/project-folder/大表.xlsx'])
    expect(officeEvents.previewProps).toEqual([])
  })
})

describe('POO-304 U4 修复批: the D9 image-transcode face on the project viewer', () => {
  it('a broken HEIC (the coded transcode refusal) lands on the localized unsupported face', async () => {
    const { IMAGE_TRANSCODE_UNSUPPORTED } = await import('@polo-ai/shared/utils/image-transcode')
    readFileDataUrlError = new Error(IMAGE_TRANSCODE_UNSUPPORTED)
    const tab = boundTab({ url: '/tmp/project-folder/白板.heic', title: '白板.heic' })
    const view = render(createElement(ProjectFileTabContent, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    // The image overlay attempts its data URL load, the guard flips…
    await waitFor(() => expect(view.getByTestId('project-file-viewer-image-unsupported')).toBeTruthy())
    expect(view.getByTestId('project-file-viewer-image-unsupported').textContent).toContain('browserArea.file.imageUnsupported')
    expect(view.getByTestId('project-file-viewer-image-unsupported-open-default-app')).toBeTruthy()
    expect(view.getByTestId('project-file-viewer-image-unsupported-reveal')).toBeTruthy()
    // …and the viewer is GONE.
    expect(view.queryByTestId('image-overlay-stub')).toBeNull()
  })
})

// --- POO-368 rule 10 (D): the viewer's cannot-render face is the unified one

describe('POO-368 rule 10: the shared viewer face is the unified cannot-preview notice', () => {
  it('a bound copy whose bytes the viewer cannot render shows the D copy with open + reveal', async () => {
    // A PREVIEWABLE title (so the tab's own interception does not fire) whose
    // local bytes fail the classification — the defensive face inside the
    // shared viewer.
    const tab = boundTab({ url: '/tmp/project-folder/报告.bin', title: '报告.md' })
    const view = render(createElement(ProjectFileTabContent, { tab: tab as never, sessionId: 'sess-1', workspaceId: 'ws-1' }))
    const face = await waitFor(() => view.getByTestId('project-file-viewer-unpreviewable'))
    expect(face.textContent).toContain('browserArea.file.unsupportedTitle')
    expect(face.textContent).toContain('browserArea.file.unsupportedBody')
    expect(view.getByTestId('project-file-viewer-open-default-app')).toBeTruthy()
    // The bytes are on disk — reveal stays the second exit here.
    expect(view.getByTestId('project-file-viewer-reveal')).toBeTruthy()
    expect(view.queryByTestId('project-file-viewer-unpreviewable-download-local')).toBeNull()
  })
})
