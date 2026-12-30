/**
 * POO-304 (U4, D8) — the OFFICE dispatch in FileTabContent, isolated:
 *
 * - the office branch mounts for .docx/.xlsx/.pptx tabs and drives the
 *   fallback chain: render failure → text version (rule 11);
 * - an xlsx over the LIBRARY's 25 MiB (26,214,400 bytes) skips the render
 *   attempt entirely and goes straight to the text version;
 * - the 100 MB render gate (rule 15) shows the 「文件过大」 face and NEVER
 *   reads the file or extracts text;
 * - a text extraction that answers unsupported/timeout/failed lands on the
 *   cannot-preview face with the two OS actions.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/FileTabContent.office.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { fileURLToPath } from 'node:url'

if (typeof window === 'undefined') GlobalRegistrator.register()

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
}))
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))

// The office renderer host + text version doubles — they expose the props the
// dispatch hands over so the chain is assertable.
const React = await import('react')
const { createElement } = React
const officeEvents: { renderedPreview: string[]; renderedText: string[]; previewProps: any[] } = {
  renderedPreview: [],
  renderedText: [],
  previewProps: [],
}
mock.module('@polo-ai/ui', async () => {
  const passthrough = (tag: string) => ({ children }: any) => (createElement as any)(tag, null, children ?? null)
  // POO-368 rule 10: FileTabContent's project-file interception imports the
  // POO-304 type table — the REAL pure module (no react-pdf in its graph).
  const real = await import(fileURLToPath(new URL('../../../../../../../packages/ui/src/lib/file-classification.ts', import.meta.url)))
  // POO-585 U10: the REAL viewer-chrome infra (pure react/react-dom) — the
  // editor faces' graph name-imports its hooks; outside a tabbed host they
  // resolve null (the provider-null path this suite pins).
  const viewerChrome = await import(fileURLToPath(new URL('../../../../../../../packages/ui/src/components/overlay/viewer-chrome.tsx', import.meta.url)))
  return {
    ...viewerChrome,
    // F1: FilePreviewPane lazily mounts the editing faces behind a centred-Spinner
    // Suspense — stubbed here like the rest of the barrel.
    Spinner: passthrough('div'),
    // The real FilePreviewPane (unmocked) also imports these from '@polo-ai/ui'.
    CodeBlock: passthrough('pre'),
    FullscreenOverlayBaseHeader: passthrough('div'),
    CodePreviewOverlay: passthrough('div'),
    ImagePreviewOverlay: passthrough('div'),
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
    classifyFile: () => ({ canPreview: true, type: 'text' }),
    isPreviewableFileName: real.isPreviewableFileName,
    // POO-449 (U10): the legacy converter dispatch keys on the same real pure module.
    legacyOfficeKind: real.legacyOfficeKind,
    usePlatform: () => ({ onOpenFileExternal: () => {}, onRevealInFinder: () => {} }),
    OfficePreview: (props: any) => {
      officeEvents.previewProps.push(props)
      officeEvents.renderedPreview.push(props.kind)
      // The renderer FAILED immediately (rule 11 trigger) when asked to.
      if (failOfficeRender) setTimeout(() => props.onRenderFailed(new Error('render failed')), 0)
      return createElement('div', { 'data-testid': 'office-preview-stub', 'data-kind': props.kind })
    },
    OfficeTextVersion: (props: any) => {
      officeEvents.renderedText.push(props.text)
      return createElement('div', { 'data-testid': 'office-text-stub' }, props.text)
    },
  }
})

let failOfficeRender = false
const binaryCalls: string[] = []
const extractCalls: string[] = []
let extractResult: { status: string; text?: string; truncated?: boolean } = { status: 'unsupported' }
const closeCalls: string[] = []
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    readFileBinary: async (path: string) => {
      binaryCalls.push(path)
      return new Uint8Array([1, 2, 3])
    },
    extractDocumentText: async (path: string) => {
      extractCalls.push(path)
      return extractResult
    },
    browserArea: {
      closeTab: async (input: { tabId: string }) => { closeCalls.push(input.tabId) },
    },
  },
})

const { render, cleanup, screen, waitFor } = await import('@testing-library/react')
const { FileTabContent } = await import('../FileTabContent')

afterEach(() => {
  cleanup()
  failOfficeRender = false
  binaryCalls.length = 0
  extractCalls.length = 0
  closeCalls.length = 0
  officeEvents.renderedPreview.length = 0
  officeEvents.renderedText.length = 0
  officeEvents.previewProps.length = 0
  extractResult = { status: 'unsupported' }
})

function officeTab(path: string, sizeBytes?: number) {
  return {
    id: 'tab-office-1',
    kind: 'file-html' as const,
    role: 'user' as const,
    title: path.split('/').pop() ?? path,
    url: path,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  }
}

describe('FileTabContent office dispatch', () => {
  it('renders a .docx through the preview host; a render failure falls back to the text version', async () => {
    failOfficeRender = true
    extractResult = { status: 'ok', text: '提取出的正文', truncated: false }
    const { getByTestId, queryByTestId } = render(
      createElement(FileTabContent, { tab: officeTab('/Users/me/需求文档.docx', 5_000), sessionId: 's1' }),
    )
    // The renderer mounted with the loaded bytes…
    await waitFor(() => expect(officeEvents.renderedPreview).toEqual(['docx']))
    expect(binaryCalls).toEqual(['/Users/me/需求文档.docx'])
    // …then failed and the chain continued to the text version (the failed
    // renderer unmounted — the text version replaced it).
    await waitFor(() => expect(getByTestId('office-text-stub').textContent).toBe('提取出的正文'))
    expect(extractCalls).toEqual(['/Users/me/需求文档.docx'])
    expect(queryByTestId('office-preview-stub')).toBeNull()
  })

  it('an xlsx over the library 25 MiB goes straight to the text version — no bytes read', async () => {
    extractResult = { status: 'ok', text: '表格文字', truncated: false }
    const { getByTestId } = render(
      createElement(FileTabContent, { tab: officeTab('/Users/me/排期表.xlsx', 26_214_401), sessionId: 's1' }),
    )
    await waitFor(() => expect(getByTestId('office-text-stub').textContent).toBe('表格文字'))
    expect(binaryCalls).toEqual([])
    expect(extractCalls).toEqual(['/Users/me/排期表.xlsx'])
    expect(officeEvents.renderedPreview).toEqual([])
  })

  it('收口 (rule 15): the GENERIC tab gate runs before the office dispatch — 100,000,001 bytes shows the too-large face and never reads or extracts', async () => {
    const { getByTestId, queryByTestId } = render(
      createElement(FileTabContent, { tab: officeTab('/Users/me/巨大.pptx', 100_000_001), sessionId: 's1' }),
    )
    // The generic face (not the office-internal one) — the dispatch decided
    // before any viewer/office mount; the office gate stays as the defensive
    // layer for a tab whose sizeBytes were unknown at dispatch time.
    await waitFor(() => expect(getByTestId('browser-area-file-too-large')).toBeTruthy())
    expect((getByTestId('browser-area-file-too-large').textContent ?? '').includes('browserArea.file.tooLarge')).toBe(true)
    expect(getByTestId('browser-area-file-open-default-app')).toBeTruthy()
    expect(getByTestId('browser-area-file-reveal')).toBeTruthy()
    expect(queryByTestId('office-preview-stub')).toBeNull()
    expect(binaryCalls).toEqual([])
    expect(extractCalls).toEqual([])
  })

  it('收口 (rule 15): the boundary — 100,000,000 bytes exactly renders through the office dispatch (strictly greater)', async () => {
    const { getByTestId } = render(
      createElement(FileTabContent, { tab: officeTab('/Users/me/方案汇报.pptx', 100_000_000), sessionId: 's1' }),
    )
    await waitFor(() => expect(getByTestId('office-preview-stub')).toBeTruthy())
    expect(officeEvents.renderedPreview).toEqual(['pptx'])
    expect(binaryCalls).toEqual(['/Users/me/方案汇报.pptx'])
  })

  it('收口 (rule 15): the gate covers NON-office viewer tabs too — 100,000,001 generic bytes face, 100,000,000 renders', async () => {
    // Over the gate on a plain text tab: the face, and the file is NEVER read.
    const over = render(
      createElement(FileTabContent, { tab: officeTab('/Users/me/巨大日志.txt', 100_000_001), sessionId: 's1' }),
    )
    await waitFor(() => expect(over.getByTestId('browser-area-file-too-large')).toBeTruthy())
    expect(over.queryByTestId('file-preview-pane')).toBeNull()

    // Exactly at the gate: the viewer mounts as usual.
    const at = render(
      createElement(FileTabContent, { tab: { ...officeTab('/Users/me/边界日志.txt', 100_000_000), id: 'tab-office-2' }, sessionId: 's1' }),
    )
    await waitFor(() => expect(at.getByTestId('file-preview-pane')).toBeTruthy())
  })

  it('an unsupported extraction lands on the cannot-preview face with the OS actions', async () => {
    failOfficeRender = true
    const { getByTestId } = render(
      createElement(FileTabContent, { tab: officeTab('/Users/me/损坏.docx', 5_000), sessionId: 's1' }),
    )
    // First the render attempt (bytes load), then the failure → extraction → unsupported.
    await waitFor(() => expect(getByTestId('browser-area-file-office-cannot-preview')).toBeTruthy())
    expect((getByTestId('browser-area-file-office-cannot-preview').textContent ?? '').includes('browserArea.file.noPreview')).toBe(true)
    expect(getByTestId('browser-area-file-office-cannot-preview-open-default-app')).toBeTruthy()
    expect(getByTestId('browser-area-file-office-cannot-preview-reveal')).toBeTruthy()
    expect(screen.queryByTestId('office-text-stub')).toBeNull()
  })

  it('the office branch ignores legacy .doc tabs (rule 12 — the generic viewer face)', async () => {
    const { getByTestId, queryByTestId } = render(
      createElement(FileTabContent, { tab: officeTab('/Users/me/合同.doc', 5_000), sessionId: 's1' }),
    )
    // classifyFile is stubbed to text-previewable here, so the generic viewer
    // mounts instead of the office dispatch — no office testids ever appear.
    await waitFor(() => expect(getByTestId('browser-area-content-file')).toBeTruthy())
    expect(queryByTestId('office-preview-stub')).toBeNull()
    expect(extractCalls).toEqual([])
  })

  it('the header close maps to closing the tab', async () => {
    render(createElement(FileTabContent, { tab: officeTab('/Users/me/方案汇报.pptx', 5_000), sessionId: 's1' }))
    await waitFor(() => expect(officeEvents.previewProps.length).toBeGreaterThan(0))
    officeEvents.previewProps[0].onClose()
    await waitFor(() => expect(closeCalls).toEqual(['tab-office-1']))
  })
})

// --- U4b 复查 (阻塞 1): the shared viewer entry must RESET on a path switch --

describe('FileTabContent office dispatch: same-instance path switch (U4b 阻塞 1)', () => {
  it('switching the SAME tab slot to another document re-reads THAT file — docx A → xlsx B renders B with B\'s bytes', async () => {
    const first = render(
      createElement(FileTabContent, { tab: officeTab('/Users/me/方案A.docx', 5_000), sessionId: 's1' }),
    )
    await waitFor(() => expect(officeEvents.renderedPreview).toEqual(['docx']))
    expect(binaryCalls).toEqual(['/Users/me/方案A.docx'])
    // The SAME tab id now carries a DIFFERENT document (the mirror reused the
    // slot) — the keyless instance used to keep A's phase/bytes: B rendered
    // A's bytes and fell off the chain instead of reading its own file.
    first.rerender(
      createElement(FileTabContent, { tab: officeTab('/Users/me/排期B.xlsx', 5_000), sessionId: 's1' }),
    )
    await waitFor(() => expect(binaryCalls).toEqual(['/Users/me/方案A.docx', '/Users/me/排期B.xlsx']))
    await waitFor(() => expect(officeEvents.renderedPreview).toEqual(['docx', 'xlsx']))
  })

  it('a document that fell to the text version must not leak its text into the NEXT document (A 文字版 → B 不显示 A 的文本)', async () => {
    failOfficeRender = true
    extractResult = { status: 'ok', text: 'A 的正文', truncated: false }
    const first = render(
      createElement(FileTabContent, { tab: officeTab('/Users/me/方案A.docx', 5_000), sessionId: 's1' }),
    )
    await waitFor(() => expect(first.getByTestId('office-text-stub').textContent).toBe('A 的正文'))
    // B renders (and extracts) on its own — the keyless instance stayed in
    // the text phase and kept showing A's extracted text.
    extractResult = { status: 'ok', text: 'B 的正文', truncated: false }
    first.rerender(
      createElement(FileTabContent, { tab: officeTab('/Users/me/方案B.docx', 5_000), sessionId: 's1' }),
    )
    await waitFor(() => expect(first.getByTestId('office-text-stub').textContent).toBe('B 的正文'))
    expect(extractCalls).toEqual(['/Users/me/方案A.docx', '/Users/me/方案B.docx'])
  })
})
