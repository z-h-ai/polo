/**
 * POO-450 review R6 (F1) — FilePreviewPane.lazy-fallback.isolated: a lazy
 * editing face that REFUSES to load (the chunk import rejects) must land the
 * pane-local read-only fallback — not climb to the root boundary and blank
 * the whole window into the crash page (React 18 caches the failed payload):
 * - the markdown face falls back to the read-only <Markdown> render of the
 *   same content (the pane chrome stays) with a retry affordance;
 * - the plain-text face falls back to a plain text display with retry.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/app-shell/__tests__/FilePreviewPane.lazy-fallback.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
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
  Trans: ({ children }: { children?: unknown }) => children ?? null,
}))

// R6: the faces' chunks REFUSE — the dynamic import rejects before any face
// code loads, so the boundary (not the face) is what this file exercises.
mock.module('@/components/file-editor/MarkdownFileEditor', () => {
  throw new Error('lazy refused: markdown face chunk')
})
mock.module('@/components/file-editor/PlainTextFileEditor', () => {
  throw new Error('lazy refused: plain-text face chunk')
})

// The @polo-ai/ui BARREL evaluates a Vite-only pdfjs worker import that bun
// cannot load — the same link-time passthrough set the sibling harnesses use
// (only the imports must resolve; the fallback Markdown renders children).
mock.module('@polo-ai/ui', () => {
  const { createElement } = require('react')
  const passthrough = (tag: string) => ({ children, content, code, filePath }: any) =>
    createElement(tag, null, children ?? content ?? code ?? filePath ?? null)
  return {
    BrowserControls: passthrough('div'),
    SimpleDropdown: passthrough('div'),
    SimpleDropdownItem: passthrough('div'),
    CodeBlock: passthrough('pre'),
    FullscreenOverlayBaseHeader: passthrough('div'),
    CodePreviewOverlay: passthrough('div'),
    ImagePreviewOverlay: passthrough('div'),
    JSONPreviewOverlay: passthrough('div'),
    PDFPreviewOverlay: passthrough('div'),
    PdfPagedViewer: passthrough('div'),
    Spinner: passthrough('div'),
    ViewerStateKeyProvider: passthrough('div'),
    Markdown: passthrough('div'),
    OfficePreview: passthrough('div'),
    OfficeTextVersion: passthrough('div'),
    classifyFile: () => ({ canPreview: true, type: 'text' }),
    isPreviewableFileName: () => true,
    legacyOfficeKind: () => null,
    applyChangeHighlights: () => {},
    clearChangeHighlights: () => {},
    ensureFileEditorHighlightStyles: () => {},
    findTextRange: () => null,
    revealTextRange: () => {},
    // The pane's boundary reports through lib/error-reporting, which imports
    // these two chunk helpers from the same barrel — link-time stubs only
    // (the report itself never fires in this suite's happy path).
    loadChunkWithFreshUrl: (loader: () => Promise<unknown>) => loader(),
    pickChunkExport: (module: Record<string, unknown>, name: string) => module[name],
    usePlatform: () => ({ onOpenFileExternal: () => {}, onRevealInFinder: () => {} }),
    // POO-585 (U8): the pane's chrome wiring — this suite stays OUTSIDE any
    // tabbed host, so the null-registry stubs keep every path unchanged.
    useViewerChrome: () => null,
    useViewerChromeLayout: () => null,
    useViewerChromeCapabilities: () => {},
    ViewerChromePortal: ({ children }: { children?: React.ReactNode }) => children ?? null,
  }
})

import { setFileEditorClockForTests } from '@/components/file-editor/fileEditorRegistry'
import { __resetAutoSaveForTests, setFileEditorBridgeForTests } from '@/components/file-editor/useAutoSave'
import { ManualClock } from '@/components/file-editor/__tests__/manual-clock'

const React = await import('react')
const { createElement } = React
const { render, cleanup, act } = await import('@testing-library/react')

const MD_PATH = '/tmp/session/notes.md'
const TXT_PATH = '/tmp/session/notes.txt'
const REV1 = '1'.repeat(64)
const MD_SOURCE = '# Notes\n\nSome **bold** text.\n'
const TXT_SOURCE = 'plain line\n'

const settleMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function installElectronApi(paths: Record<string, string>): void {
  const electronApi = {
    fileEdit: async (request: { op: string; path?: string }): Promise<unknown> => {
      const content = paths[request.path ?? ''] ?? ''
      if (request.op === 'describe') {
        return {
          op: 'describe',
          result: { realPath: request.path, kind: 'text', sizeBytes: content.length, mtimeMs: 0, textEditable: true, writeScope: 'own', rev: REV1 },
        }
      }
      if (request.op === 'readText') {
        return {
          op: 'readText',
          result: { status: 'ok', realPath: request.path, content, rev: REV1, sizeBytes: content.length, mtimeMs: 0, eol: 'lf', bom: false },
        }
      }
      throw new Error(`unexpected op ${request.op}`)
    },
    onSessionEvent: (_cb: unknown) => () => {},
    takeWorkspacesRecoveryNotice: async () => null,
    readFileBinary: async () => new Uint8Array(),
    readFileDataUrl: async () => 'data:',
  }
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: electronApi })
}

async function mountPane(props: {
  state: { type: string; filePath: string; content: string | null; error?: string | undefined }
}): Promise<Awaited<ReturnType<typeof render>>> {
  const { FilePreviewPane } = await import('@/components/app-shell/FilePreviewPane')
  const { FileEditorHost } = await import('@/components/file-editor/FileEditorHost')
  const format = props.state.type === 'markdown' ? 'markdown' as const : 'text' as const
  const pane = createElement(FilePreviewPane as unknown as React.FC<Record<string, unknown>>, {
    state: props.state,
    onClose: () => {},
    onRetry: () => {},
    loadDataUrl: async () => 'data:',
    loadPdfData: async () => new Uint8Array(),
    isDark: false,
  })
  const view = render(createElement(
    FileEditorHost,
    { options: { realPath: props.state.filePath, fileName: props.state.filePath.split('/').pop() ?? props.state.filePath, format } },
    pane,
  ))
  for (let i = 0; i < 4; i++) {
    await act(async () => { await settleMicrotasks() })
  }
  return view
}

beforeEach(() => {
  __resetAutoSaveForTests()
  setFileEditorBridgeForTests({ fileWriteText: async () => ({ status: 'written', rev: REV1, sizeBytes: 1, historyId: null }) })
})

afterEach(() => {
  cleanup()
  __resetAutoSaveForTests()
  setFileEditorClockForTests(null)
  setFileEditorBridgeForTests(null)
})

describe('POO-450 review R6: the lazy face refusal lands the pane-local fallback', () => {
  it('markdown face refuses → the read-only <Markdown> fallback renders under the pane chrome with retry', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    installElectronApi({ [MD_PATH]: MD_SOURCE })
    const view = await mountPane({ state: { type: 'markdown', filePath: MD_PATH, content: MD_SOURCE } })

    // The pane did NOT crash: the chrome and the fallback body are both there.
    expect(view.container.querySelector('[data-testid="file-preview-pane"]')).not.toBeNull()
    const fallback = view.container.querySelector('[data-testid="file-preview-pane-markdown-fallback"]')
    expect(fallback).not.toBeNull()
    // The fallback carries the SAME content read-only (the <Markdown> render).
    expect(fallback?.textContent).toContain('bold')
    // Retry affordance present; the editing face is not.
    expect(view.container.querySelector('[data-testid="file-preview-pane-face-retry"]')).not.toBeNull()
    expect(view.container.querySelector('[data-testid="markdown-file-editor"]')).toBeNull()
    // The Suspense spinner is not the final state (the boundary replaced it).
    expect(view.container.querySelector('[data-testid="file-preview-pane-markdown-fallback"] .tiptap-prose')).toBeNull()
  })

  it('plain-text face refuses → the plain text fallback renders with retry', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    installElectronApi({ [TXT_PATH]: TXT_SOURCE })
    const view = await mountPane({ state: { type: 'text', filePath: TXT_PATH, content: TXT_SOURCE } })

    const fallback = view.container.querySelector('[data-testid="file-preview-pane-plaintext-fallback"]')
    expect(fallback).not.toBeNull()
    // 普通文本展示 — the raw bytes, not an editor face.
    expect(fallback?.textContent).toContain('plain line')
    expect(view.container.querySelector('[data-testid="file-preview-pane-face-retry"]')).not.toBeNull()
    expect(view.container.querySelector('[data-testid="plain-text-file-editor"]')).toBeNull()
    expect(view.container.querySelector('[data-testid="plain-text-editor-area"]')).toBeNull()
  })
})
