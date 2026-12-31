/**
 * POO-450 (U10) — FilePreviewPane.direct-edit-face.isolated: the pane-level
 * dispatch end to end. Inside a FileEditorHost:
 * - a markdown state renders the MarkdownFileEditor editing face (the pane
 *   chrome — header + outline toggle — stays);
 * - a text state renders the PlainTextFileEditor face;
 * - WITHOUT the host context the same pane renders the read-only faces with
 *   ZERO editor DOM (UEE-33);
 * - POO-585 (U8/U9): under a tabbed host the pane drops its own header and
 *   publishes the edit-face caps (marker/outline + editChips + editToggle);
 *   the face's status row portals into the second row's outlet.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/app-shell/__tests__/FilePreviewPane.direct-edit-face.isolated.ts`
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
    readFileBinary: async () => new Uint8Array(),
    readFileDataUrl: async () => 'data:',
  }
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: electronApi })
}

async function mountPane(props: {
  state: { type: string; filePath: string; content: string | null; error?: string | undefined }
  withHost: boolean
}): Promise<Awaited<ReturnType<typeof render>>> {
  const { FilePreviewPane } = await import('@/components/app-shell/FilePreviewPane')
  const pane = createElement(FilePreviewPane as unknown as React.FC<Record<string, unknown>>, {
    state: props.state,
    onClose: () => {},
    onRetry: () => {},
    loadDataUrl: async () => 'data:',
    loadPdfData: async () => new Uint8Array(),
    isDark: false,
  })
  let tree: React.ReactNode = pane
  if (props.withHost) {
    const { FileEditorHost } = await import('@/components/file-editor/FileEditorHost')
    const format = props.state.type === 'markdown' ? 'markdown' as const : 'text' as const
    tree = createElement(
      FileEditorHost,
      { options: { realPath: props.state.filePath, fileName: props.state.filePath.split('/').pop() ?? props.state.filePath, format } },
      pane,
    )
  }
  const view = render(tree)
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

describe('POO-450 U10 pane dispatch (接线)', () => {
  it('markdown pane inside the host renders the editing face under the pane chrome', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    installElectronApi({ [MD_PATH]: MD_SOURCE })
    const view = await mountPane({ state: { type: 'markdown', filePath: MD_PATH, content: MD_SOURCE }, withHost: true })

    // F1 懒加载边界：编辑面经 React.lazy 首载，冷进程下 chunk 解析不在同步
    // 帧内完成（Suspense 先出 Spinner）——轮询到面落位再断言。
    let face: Element | null = null
    for (let i = 0; i < 100 && !face; i++) {
      face = view.container.querySelector('[data-testid="markdown-file-editor"]')
      if (!face) await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(face).not.toBeNull()
    expect(view.container.querySelector('[data-testid="markdown-file-editor-loading"]')).toBeNull()
    // POO-585 (U9): the format strip is deleted (the selection bubble covers
    // bold/headings) — the status row carries only chips + the mode toggle.
    expect(view.container.querySelector('[data-testid="format-strip"]')).toBeNull()
    expect(view.container.querySelector('[data-testid="markdown-mode-wysiwyg"]')).not.toBeNull()
    // The pane chrome stayed: the file preview pane testid + header badge.
    expect(view.container.querySelector('[data-testid="file-preview-pane"]')).not.toBeNull()
    // And the face is WYSIWYG: the ProseMirror prose carries the content.
    expect(view.container.querySelector('.tiptap-prose')?.textContent).toContain('bold')
  })

  it('POO-585: under a tabbed host the edit face portals into the second row', async () => {
    const { createViewerChromeRegistry, ViewerChromeProvider, ViewerChromeOutlet } = await import('@polo-ai/ui')
    const registry = createViewerChromeRegistry()
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    installElectronApi({ [MD_PATH]: MD_SOURCE })
    const { FilePreviewPane } = await import('@/components/app-shell/FilePreviewPane')
    const { FileEditorHost } = await import('@/components/file-editor/FileEditorHost')
    const pane = createElement(FilePreviewPane as unknown as React.FC<Record<string, unknown>>, {
      state: { type: 'markdown', filePath: MD_PATH, content: MD_SOURCE },
      onClose: () => {},
      onRetry: () => {},
      loadDataUrl: async () => 'data:',
      loadPdfData: async () => new Uint8Array(),
      isDark: false,
    })
    const view = render(
      createElement(
        ViewerChromeProvider,
        {
          registry,
          children: [
            createElement(ViewerChromeOutlet, { registry }),
            createElement(
              FileEditorHost,
              { options: { realPath: MD_PATH, fileName: 'notes.md', format: 'markdown' as const } },
              pane,
            ),
          ],
        },
      ),
    )
    for (let i = 0; i < 100; i++) {
      const face = view.container.querySelector('[data-testid="markdown-file-editor"]')
      if (face) break
      await act(async () => { await settleMicrotasks() })
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const outlet = document.querySelector('[data-testid="browser-area-row2-controls"]')!
    expect(outlet).not.toBeNull()

    // The pane publishes the edit-face caps: quiet marker absent (no change
    // records) but the outline toggle ('# Notes' is an h1) plus chips and the
    // mode toggle ride the row.
    expect(registry.getCaps()).toEqual({
      marker: false,
      toggleCount: 1,
      toggleLabeled: false,
      pageNav: false,
      zoom: false,
      editChips: true,
      editToggle: true,
    })
    // The mode toggle lives in the OUTLET (portaled), not inside the pane.
    expect(outlet.querySelector('[data-testid="markdown-mode-wysiwyg"]')).not.toBeNull()
    const paneEl = view.container.querySelector('[data-testid="file-preview-pane"]')!
    expect(paneEl.querySelector('[data-testid="markdown-mode-wysiwyg"]')).toBeNull()
    // The outline toggle portaled from the pane's header path.
    expect(outlet.querySelector('[data-testid="markdown-outline-toggle"]')).not.toBeNull()
    view.unmount()
  })

  it('text pane inside the host renders the plain-text face', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    installElectronApi({ [TXT_PATH]: TXT_SOURCE })
    const view = await mountPane({ state: { type: 'text', filePath: TXT_PATH, content: TXT_SOURCE }, withHost: true })

    expect(view.container.querySelector('[data-testid="plain-text-file-editor"]')).not.toBeNull()
    expect(view.container.querySelector('[data-testid="plain-text-editor-area"]')?.textContent).toContain('plain line')
    // 文字类不出格式条.
    expect(view.container.querySelector('[data-testid="format-strip"]')).toBeNull()
  })

  it('without the host context the same panes stay read-only with zero editor DOM (UEE-33)', async () => {
    installElectronApi({ [MD_PATH]: MD_SOURCE })
    const mdView = await mountPane({ state: { type: 'markdown', filePath: MD_PATH, content: MD_SOURCE }, withHost: false })
    expect(mdView.container.querySelector('[data-testid="markdown-file-editor"]')).toBeNull()
    expect(mdView.container.querySelector('[data-testid="markdown-file-editor-loading"]')).toBeNull()
    expect(mdView.container.querySelector('.tiptap-prose')).toBeNull()
    expect(mdView.container.querySelector('[data-testid="file-preview-pane"]')).not.toBeNull()

    const txtView = await mountPane({ state: { type: 'text', filePath: TXT_PATH, content: TXT_SOURCE }, withHost: false })
    expect(txtView.container.querySelector('[data-testid="plain-text-file-editor"]')).toBeNull()
  })
})
