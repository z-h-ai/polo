/**
 * POO-265 U8 r2 (review B-M1) — the file tab's rendered-document slot
 * (FileDocSlot) embed contract on a ZERO-SIZE mount.
 *
 * The pane's width springs 0%→N% (RightSidebarPane), so a file tab that is
 * active while the pane mounts (first tab, or expand from collapsed)
 * legitimately measures zero at mount. Like the web slot
 * (BrowserAreaContent), FileDocSlot must embed UNCONDITIONALLY at mount —
 * attaching the native view even at zero bounds — and move it into place
 * with the first measurable ResizeObserver report. The old measured-only
 * embed left the tab permanently blank until the next tab switch (Main
 * ignores setEmbedBounds for parked tabs, so a late measurable report could
 * never attach it).
 *
 * Isolated happy-dom coverage: zero-size mount → embed already called; a
 * later measurable size → setEmbedBounds with the real rect; re-measuring
 * the same size reports nothing further; the source-mode overlay withdraws
 * the view (unembed). Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/FileTabContent.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { fileURLToPath } from 'node:url'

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

if (typeof (globalThis as any).ResizeObserver === 'undefined') {
  ;(globalThis as any).ResizeObserver = class {
    callback: (entries: unknown[]) => void
    constructor(callback: (entries: unknown[]) => void) { this.callback = callback }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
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
// Captures the props the pane passes to the paged PDF viewer across renders
// (POO-449 flicker regression: loadPdfData identity must be stable).
const pdfPaneProps: Array<Record<string, unknown>> = []
mock.module('@polo-ai/ui', async () => {
  const passthrough = (tag: string) => ({ children }: any) => (createElement as any)(tag, null, children ?? null)
  // POO-368 rule 10: the project-file interception keys on the POO-304 type
  // table — the REAL pure module (no react-pdf in its import graph), the same
  // stand-in pattern the project-context suites use.
  const real = await import(fileURLToPath(new URL('../../../../../../../packages/ui/src/lib/file-classification.ts', import.meta.url)))
  // POO-585 U10: the REAL viewer-chrome infra (pure react/react-dom) — the
  // editor faces' graph name-imports its hooks (AiQuietMarker's
  // useViewerChromeLayout et al.); outside a tabbed host they resolve null,
  // which is exactly the provider-null path this suite pins.
  const viewerChrome = await import(fileURLToPath(new URL('../../../../../../../packages/ui/src/components/overlay/viewer-chrome.tsx', import.meta.url)))
  return {
    ...viewerChrome,
    // F1: FilePreviewPane lazily mounts the editing faces behind a centred-Spinner
    // Suspense — stubbed here like the rest of the barrel.
    Spinner: passthrough('div'),
    CodeBlock: passthrough('pre'),
    FullscreenOverlayBaseHeader: passthrough('div'),
    CodePreviewOverlay: passthrough('div'),
    ImagePreviewOverlay: passthrough('div'),
    JSONPreviewOverlay: passthrough('div'),
    PDFPreviewOverlay: passthrough('div'),
    // POO-449 (U5): the real FilePreviewPane now imports the paged PDF
    // viewer and the viewer-state provider from '@polo-ai/ui'.
    // POO-449 flicker regression: the recording stub asserts loadPdfData
    // identity stability across re-renders (module-level loader).
    PdfPagedViewer: (props: Record<string, unknown>) => {
      if (props?.filePath) pdfPaneProps.push(props)
      return (createElement as any)('div', null)
    },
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
    // The .cmd case (rule 10) must reach the cannot-render branch — every
    // other path in this file previews as plain text (html short-circuits in
    // the component before this runs).
    classifyFile: (filePath: string) => (/\.cmd$/i.test(filePath)
      ? { type: null, canPreview: false }
      : /\.pdf$/i.test(filePath)
        ? { type: 'pdf' as const, canPreview: true }
        : { canPreview: true, type: 'text' }),
    isPreviewableFileName: real.isPreviewableFileName,
    // POO-449 (U10): the legacy converter dispatch keys on the same real pure module.
    legacyOfficeKind: real.legacyOfficeKind,
    // FIX3 复查 (P1-1): the primary exit's open call is recorded — the
    // explanation page must hand it an ABSOLUTE fetched path, never the
    // `polo-ref://` marker.
    usePlatform: () => ({
      onOpenFileExternal: (path: string) => { openExternalCalls.push(path) },
      onRevealInFinder: () => {},
    }),
    // POO-304 (U4): the office renderer host + text version — this file's
    // cases never open an office tab; the stubs only satisfy the imports.
    OfficePreview: passthrough('div'),
    OfficeTextVersion: passthrough('div'),
  }
})

const toastCalls: Array<{ type: string; message: string }> = []
mock.module('sonner', () => {
  const toast = Object.assign((message: string) => {
    toastCalls.push({ type: 'success', message })
    return message
  }, {
    success: (message: string) => { toastCalls.push({ type: 'success', message }); return message },
    error: (message: string) => { toastCalls.push({ type: 'error', message }); return message },
  })
  return { toast, Toaster: () => null }
})

const paneCalls: Record<string, unknown[][]> = { embed: [], unembed: [], setEmbedBounds: [] }
const fetchProjectFileCalls: Array<Record<string, unknown>> = []
const showInFolderCalls: string[] = []
const openExternalCalls: string[] = []
// FIX3 复查 (P1-1): latch the oversized gate's first answer for the
// needsConfirm dialog flow.
let needsConfirmNext = false
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    browserPane: {
      embed: async (...args: unknown[]) => { paneCalls.embed.push(args); return undefined },
      unembed: async (...args: unknown[]) => { paneCalls.unembed.push(args); return undefined },
      setEmbedBounds: async (...args: unknown[]) => { paneCalls.setEmbedBounds.push(args); return undefined },
    },
    pcFetchProjectFile: async (input: Record<string, unknown>) => {
      fetchProjectFileCalls.push(input)
      if (needsConfirmNext && !input.largeFileConfirmed) {
        return { needsConfirm: true, sizeBytes: 60_000_000, version: 1, name: '档案.zip' }
      }
      return { path: '/tmp/project-folder/档案.zip', version: 1, name: '档案.zip', reused: false }
    },
    showInFolder: async (targetPath: string) => { showInFolderCalls.push(targetPath) },
  },
})

const { render, cleanup, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { FileTabContent } = await import('../FileTabContent')

const TAB = {
  id: 'tab-file-1',
  kind: 'file-html' as const,
  role: 'user' as const,
  title: 'index.html',
  url: 'polo-file://local/fixtures/local-html/index.html',
  path: '/tmp/ws/fixtures/local-html/index.html',
}

/** The slot's rect, controllable per test phase (happy-dom gives zero rects). */
let slotRect: { x: number; y: number; width: number; height: number } = { x: 0, y: 0, width: 0, height: 0 }
const realGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect
function stubSlotRect() {
  HTMLElement.prototype.getBoundingClientRect = function () {
    return { ...slotRect, top: slotRect.y, left: slotRect.x, right: slotRect.x + slotRect.width, bottom: slotRect.y + slotRect.height, toJSON: () => ({}) } as DOMRect
  }
}

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  HTMLElement.prototype.getBoundingClientRect = realGetBoundingClientRect
  slotRect = { x: 0, y: 0, width: 0, height: 0 }
  for (const record of [paneCalls]) for (const key of Object.keys(record)) record[key].length = 0
  fetchProjectFileCalls.length = 0
  showInFolderCalls.length = 0
  openExternalCalls.length = 0
  needsConfirmNext = false
  toastCalls.length = 0
})

describe('FileDocSlot embed on a zero-size mount (U8 r2 B-M1)', () => {
  it('embeds UNCONDITIONALLY at mount even when the slot measures zero', () => {
    stubSlotRect()
    // Pane open animation: the slot measures 0×full at mount.
    slotRect = { x: 900, y: 0, width: 0, height: 600 }
    render(createElement(FileTabContent, { tab: TAB } as never))
    // The native view is attached despite the zero width (the web-slot
    // contract) — the tab is NOT left blank until the next tab switch.
    expect(paneCalls.embed.map((args) => args[0])).toEqual(['tab-file-1'])
  })

  it('moves the attached view into place with the first measurable report', async () => {
    stubSlotRect()
    slotRect = { x: 900, y: 0, width: 0, height: 600 }
    render(createElement(FileTabContent, { tab: TAB } as never))
    expect(paneCalls.setEmbedBounds).toEqual([]) // zero-size reports are guarded away

    // The spring opens: the slot now measures real bounds.
    slotRect = { x: 900, y: 0, width: 420, height: 600 }
    await act(async () => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(paneCalls.setEmbedBounds.length).toBe(1)
    const bounds = paneCalls.setEmbedBounds[0][1] as { x: number; y: number; width: number; height: number }
    expect(bounds.width).toBe(420)
    expect(bounds.height).toBe(600)
  })

  it('reports nothing further for an unchanged size', async () => {
    stubSlotRect()
    slotRect = { x: 0, y: 0, width: 420, height: 600 }
    render(createElement(FileTabContent, { tab: TAB } as never))
    await act(async () => {
      window.dispatchEvent(new Event('resize'))
    })
    const afterFirst = paneCalls.setEmbedBounds.length
    await act(async () => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(paneCalls.setEmbedBounds.length).toBe(afterFirst)
  })

  it('hands the view back on unmount (tab switch / source takeover)', async () => {
    stubSlotRect()
    slotRect = { x: 0, y: 0, width: 420, height: 600 }
    const view = render(createElement(FileTabContent, { tab: TAB } as never))
    expect(paneCalls.embed.length).toBe(1)
    view.unmount()
    expect(paneCalls.unembed.map((args) => args[0])).toContain('tab-file-1')
  })
})

// ---------------------------------------------------------------------------
// POO-368 rule 10 (Q8+D): the unified 「无法预览」 faces — the legacy viewer-tab
// face AND the not-previewable project file's explanation page both render the
// shared UnsupportedFileNotice with the D copy.
// ---------------------------------------------------------------------------

const { screen, fireEvent, waitFor } = await import('@testing-library/react')
const { i18n, setupI18n } = await import('@polo-ai/shared/i18n')
setupI18n()
await i18n.changeLanguage('en')

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function projectTab(partial: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'tab-project-1',
    kind: 'file-html',
    role: 'user',
    title: '档案.zip',
    url: 'polo-ref://project/asset-9',
    file: {
      state: 'project',
      assetId: 'asset-9',
      productSpaceId: 'ps-1',
      projectId: 'pj-1',
      version: null,
      refVersion: null,
    },
    ...partial,
  }
}

describe('POO-368 rule 10: the unified cannot-preview faces', () => {
  it('a not-previewable PROJECT file opens the explanation page DIRECTLY (no download choreography first)', async () => {
    render(createElement(FileTabContent, { tab: projectTab() as never, sessionId: 'sess-1', workspaceId: 'ws-1' } as never))
    const face = await waitFor(() => screen.getByTestId('browser-area-file-unsupported-preview'))
    // The D copy — title + subtitle ride the shared component.
    expect(face.textContent).toContain('browserArea.file.unsupportedTitle')
    expect(face.textContent).toContain('browserArea.file.unsupportedBody')
    expect(screen.getByTestId('browser-area-file-unsupported-open-default-app')).toBeTruthy()
    // 「下载到本机」 is the second exit — the production fetch RPC with the
    // click as the size confirmation.
    expect(screen.getByTestId('browser-area-file-unsupported-download-local')).toBeTruthy()
    expect(screen.queryByTestId('browser-area-file-project-downloading')).toBeNull()

    fireEvent.click(screen.getByTestId('browser-area-file-unsupported-download-local'))
    await waitFor(() => expect(fetchProjectFileCalls).toHaveLength(1))
    expect(fetchProjectFileCalls[0]).toMatchObject({
      workspaceId: 'ws-1',
      productSpaceId: 'ps-1',
      projectId: 'pj-1',
      sessionId: 'sess-1',
      assetId: 'asset-9',
      largeFileConfirmed: true,
    })
    await waitFor(() => expect(toastCalls.some((entry) => entry.type === 'success')).toBe(true))
  })

  it('a PREVIEWABLE project file keeps the regular dispatch (the interception never hijacks it)', async () => {
    render(createElement(FileTabContent, {
      tab: projectTab({ title: '需求说明.md' }) as never,
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
    } as never))
    // The project download choreography owns the tab (the spinner face here).
    await waitFor(() => expect(screen.getByTestId('browser-area-file-project')).toBeTruthy())
    expect(screen.queryByTestId('browser-area-file-unsupported-preview')).toBeNull()
  })

  it('a local viewer tab the classifier rejects shows the unified face with the reveal exit (no download channel)', async () => {
    render(createElement(FileTabContent, {
      tab: { id: 'tab-cmd-1', kind: 'file-html', role: 'user', title: '安装脚本.cmd', url: '/tmp/ws/fixtures/安装脚本.cmd' } as never,
      sessionId: 'sess-1',
    } as never))
    const face = await waitFor(() => screen.getByTestId('browser-area-file-no-preview'))
    expect(face.textContent).toContain('browserArea.file.unsupportedTitle')
    expect(face.textContent).toContain('browserArea.file.unsupportedBody')
    expect(screen.getByTestId('browser-area-file-no-preview-open-default-app')).toBeTruthy()
    // The bytes are already local — reveal stays the second exit, the
    // download exit does not exist here.
    expect(screen.getByTestId('browser-area-file-no-preview-reveal')).toBeTruthy()
    expect(screen.queryByTestId('browser-area-file-no-preview-download-local')).toBeNull()
  })

  it('POO-449 flicker regression: loadPdfData identity is STABLE across re-renders', async () => {
    pdfPaneProps.length = 0
    const tab = { id: 'tab-pdf-1', kind: 'file-html' as const, role: 'user' as const, title: '指南.pdf', url: '/tmp/ws/fixtures/指南.pdf' } as never
    const view1 = render(createElement(FileTabContent, { tab, sessionId: 'sess-1' } as never))
    await waitFor(() => expect(pdfPaneProps.length).toBeGreaterThan(0))
    const first = pdfPaneProps[0]
    expect(typeof first.loadPdfData).toBe('function')
    // A parent re-render (any tab-strip / version-notice state change) must
    // NOT hand the viewer a new loader identity — a new identity re-runs the
    // load effect (bytes cleared → re-read) and the PDF visibly flashes.
    view1.rerender(createElement(FileTabContent, { tab, sessionId: 'sess-1' } as never))
    await waitFor(() => expect(pdfPaneProps.length).toBeGreaterThan(1))
    // Compare against the LATEST push — the post-rerender render is the one
    // that would carry a fresh inline-arrow identity (the regression).
    expect(pdfPaneProps[pdfPaneProps.length - 1].loadPdfData).toBe(first.loadPdfData)
    view1.unmount()
    pdfPaneProps.length = 0
  })
})

// ---------------------------------------------------------------------------
// FIX3 复查 (P1-1): the explanation page's primary exit. The pre-fix code
// handed the tab's `polo-ref://project/asset-9` MARKER to
// platform.onOpenFileExternal — validateFilePath rejected it, so 「用默认
// 应用打开」 failed on EVERY click. It now fetches the local copy through the
// production pcFetchProjectFile (honoring the oversized `needsConfirm` gate)
// and opens the fetched ABSOLUTE path.
// ---------------------------------------------------------------------------

describe('FIX3 复查 (P1-1): the explanation page primary exit opens a fetched ABSOLUTE path', () => {
  it('clicking 「用默认应用打开」 fetches via pcFetchProjectFile and opens the absolute path (never the polo-ref marker)', async () => {
    render(createElement(FileTabContent, { tab: projectTab() as never, sessionId: 'sess-1', workspaceId: 'ws-1' } as never))
    await screen.findByTestId('browser-area-file-unsupported-preview')

    fireEvent.click(screen.getByTestId('browser-area-file-unsupported-open-default-app'))
    // The fetch runs FIRST, without the size confirmation (the click is the
    // OPEN action, not the oversized confirmation — the gate asks honestly).
    await waitFor(() => expect(fetchProjectFileCalls).toHaveLength(1))
    expect(fetchProjectFileCalls[0]).toMatchObject({
      workspaceId: 'ws-1',
      productSpaceId: 'ps-1',
      projectId: 'pj-1',
      sessionId: 'sess-1',
      assetId: 'asset-9',
    })
    expect('largeFileConfirmed' in fetchProjectFileCalls[0]).toBe(false)
    // The open bridge receives the FETCHED absolute path — never the
    // `polo-ref://` marker the tab carries.
    await waitFor(() => expect(openExternalCalls).toEqual(['/tmp/project-folder/档案.zip']))
    expect(openExternalCalls[0]).not.toContain('polo-ref://')
  })

  it('an oversized grant raises the shared large-file dialog; confirming retries and opens the fetched path', async () => {
    needsConfirmNext = true
    render(createElement(FileTabContent, { tab: projectTab() as never, sessionId: 'sess-1', workspaceId: 'ws-1' } as never))
    await screen.findByTestId('browser-area-file-unsupported-preview')

    fireEvent.click(screen.getByTestId('browser-area-file-unsupported-open-default-app'))
    await waitFor(() => expect(fetchProjectFileCalls).toHaveLength(1))
    // The needsConfirm dialog (the same shape the no-session preview uses).
    const dialog = await waitFor(() => screen.getByTestId('browser-area-file-open-large-confirm'))
    expect(dialog.textContent).toContain('browserArea.file.largeTitle')
    expect(screen.queryByTestId('confirm-dialog-cancel')).toBeTruthy()

    fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    // The retry rides `largeFileConfirmed: true` and the open gets the path.
    await waitFor(() => expect(fetchProjectFileCalls).toHaveLength(2))
    expect(fetchProjectFileCalls[1]).toMatchObject({ assetId: 'asset-9', largeFileConfirmed: true })
    await waitFor(() => expect(openExternalCalls).toEqual(['/tmp/project-folder/档案.zip']))
  })

  it('cancelling the oversized dialog neither retries nor opens anything', async () => {
    needsConfirmNext = true
    render(createElement(FileTabContent, { tab: projectTab() as never, sessionId: 'sess-1', workspaceId: 'ws-1' } as never))
    await screen.findByTestId('browser-area-file-unsupported-preview')

    fireEvent.click(screen.getByTestId('browser-area-file-unsupported-open-default-app'))
    await waitFor(() => expect(fetchProjectFileCalls).toHaveLength(1))
    await waitFor(() => screen.getByTestId('browser-area-file-open-large-confirm'))

    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
    await act(async () => { await sleep(40) })
    expect(fetchProjectFileCalls).toHaveLength(1)
    expect(openExternalCalls).toHaveLength(0)
    await waitFor(() => expect(screen.queryByTestId('browser-area-file-open-large-confirm')).toBeNull())
  })
})
