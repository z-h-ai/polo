/**
 * POO-449 U7 — FilePreviewPane's MARKDOWN branch: the outline toggle, the
 * left panel and the click-to-scroll navigation.
 *
 * - a document WITHOUT headings shows no toggle (无标题不显示);
 * - a document WITH headings shows the toggle; opening it renders the
 *   outline panel with every heading in document order (levels drive the
 *   indent); clicking an item scrollIntoViews the REAL heading element;
 * - the html branch keeps its source toggle (no outline chrome);
 * - while loading (content null) neither toggle nor panel appear.
 *
 * Markdown is a STUB that renders `#`-prefixed lines as real h1..h3 elements
 * (the collection runs against the RENDERED DOM — that contract is what the
 * test pins, together with collectHeadings' own coverage in
 * markdown-outline.isolated.ts). ViewerStateKeyProvider is the REAL ui
 * module: this pane must NOT wrap one itself anymore (the bucket moved to
 * the FileTabContent / ProjectFileViewer hosts).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/app-shell/__tests__/FilePreviewPane.markdown.isolated.tsx`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}))

const React = await import('react')
const { createElement } = React

/**
 * The Markdown stand-in: lines like `# 标题` become REAL h1..h6 nodes, any
 * other line a paragraph — the DOM shape collectHeadings reads.
 */
let markdownRenderCalls = 0
mock.module('@polo-ai/ui', () => ({
  // F1: FilePreviewPane lazily mounts the editing faces behind a centred-Spinner
  // Suspense — stubbed here like the rest of the barrel.
  Spinner: ({ children }: { children?: unknown }) => children ?? null,
  // POO-450 (U9): the pane imports the shared change-highlight helpers from
  // '@polo-ai/ui' — stubs (this suite never marks text).
  applyChangeHighlights: () => {},
  clearChangeHighlights: () => {},
  ensureFileEditorHighlightStyles: () => {},
  findTextRange: () => null,
  revealTextRange: () => {},
  Markdown: ({ children }: { children?: React.ReactNode }) => {
    markdownRenderCalls += 1
    const lines = String(children ?? '').split('\n')
    return createElement(
      'div',
      null,
      lines.map((line, index) => {
        const match = /^(#{1,6})\s+(.*)$/.exec(line)
        if (match) return createElement(`h${match[1]!.length}`, { key: index }, match[2])
        return createElement('p', { key: index }, line)
      }),
    )
  },
  CodeBlock: ({ code }: { code?: string }) => createElement('pre', null, code ?? ''),
  FullscreenOverlayBaseHeader: (props: { onClose?: () => void; headerActions?: React.ReactNode; filePath?: string }) =>
    createElement(
      'div',
      { 'data-testid': 'stub-preview-header' },
      createElement('button', { 'data-testid': 'stub-preview-close', onClick: props.onClose }),
      props.headerActions ?? null,
    ),
  CodePreviewOverlay: () => createElement('div', { 'data-testid': 'stub-code-overlay' }),
  ImagePreviewOverlay: () => createElement('div'),
  JSONPreviewOverlay: () => createElement('div'),
  PdfPagedViewer: () => createElement('div'),
  // POO-450 review R6: the pane's lazy-face boundary reports through
  // lib/error-reporting, which imports these two chunk helpers from the same
  // barrel — link-time stubs only (no report fires in this suite).
  loadChunkWithFreshUrl: (loader: () => Promise<unknown>) => loader(),
  pickChunkExport: (module: Record<string, unknown>, name: string) => module[name],
}))

const scrollCalls: Array<{ el: HTMLElement; options: unknown }> = []
const realScrollIntoView = HTMLElement.prototype.scrollIntoView

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  scrollCalls.length = 0
  HTMLElement.prototype.scrollIntoView = realScrollIntoView
})

const { render, cleanup, fireEvent, waitFor } = await import('@testing-library/react')
const { FilePreviewPane } = await import('../FilePreviewPane')

const markdownState = (content: string | null) => ({
  type: 'markdown' as const,
  filePath: '/tmp/notes/outline-notes.md',
  content,
})

const renderPane = (content: string | null) =>
  render(
    createElement(FilePreviewPane, {
      state: markdownState(content),
      onClose: () => {},
      onRetry: () => {},
      loadDataUrl: async () => '',
      loadPdfData: async () => new Uint8Array(),
      isDark: false,
    }),
  )

describe('FilePreviewPane markdown outline (POO-449 U7)', () => {
  const DOC = '# 总体说明\n正文\n## 安装\n### 依赖版本\n## 使用\n'

  it('hides the toggle while loading and for documents without headings', async () => {
    const loading = renderPane(null)
    await waitFor(() => expect(markdownRenderCalls).toBeGreaterThanOrEqual(0))
    expect(loading.queryByTestId('markdown-outline-toggle')).toBeNull()
    loading.unmount()

    const plain = renderPane('只有正文，没有标题')
    await waitFor(() => expect(plain.container.textContent).toContain('只有正文'))
    // The collect effect ran (post-commit) and found nothing → no toggle.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(plain.queryByTestId('markdown-outline-toggle')).toBeNull()
    plain.unmount()

    // The CODE branch keeps its own overlay chrome (no outline either).
    const codePane = render(
      createElement(FilePreviewPane, {
        state: { type: 'code' as const, filePath: '/tmp/a.ts', content: 'const a = 1', language: 'ts' },
        onClose: () => {},
        onRetry: () => {},
        loadDataUrl: async () => '',
        loadPdfData: async () => new Uint8Array(),
        isDark: false,
      }),
    )
    expect(codePane.queryByTestId('markdown-outline-toggle')).toBeNull()
    codePane.unmount()
  })

  it('shows the toggle for a document with headings; the panel lists them in order', async () => {
    const rendered = renderPane(DOC)
    const toggle = await waitFor(() => {
      const element = rendered.getByTestId('markdown-outline-toggle')
      expect(element.getAttribute('aria-pressed')).toBe('false')
      return element
    })
    expect(rendered.queryByTestId('markdown-outline')).toBeNull()

    fireEvent.click(toggle)
    const panel = rendered.getByTestId('markdown-outline')
    expect(panel.getAttribute('aria-label')).toBe('viewer.markdown.outlineToggle')
    const items = [0, 1, 2, 3].map((index) => rendered.getByTestId(`markdown-outline-item-${index}`))
    expect(items.map((item) => item.textContent)).toEqual(['总体说明', '安装', '依赖版本', '使用'])
    // Hierarchy indent grows with the level (h1 → no indent step, h3 → two).
    expect(Number.parseInt(items[2]!.style.paddingLeft, 10)).toBeGreaterThan(
      Number.parseInt(items[0]!.style.paddingLeft, 10),
    )
    // Toggling off removes the panel, keeps the document.
    fireEvent.click(rendered.getByTestId('markdown-outline-toggle'))
    expect(rendered.queryByTestId('markdown-outline')).toBeNull()
    expect(rendered.container.textContent).toContain('总体说明')
  })

  it('clicking an item scrollIntoViews the REAL heading element (block: start)', async () => {
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement, options?: unknown) {
      scrollCalls.push({ el: this, options })
    } as typeof HTMLElement.prototype.scrollIntoView
    const rendered = renderPane(DOC)
    fireEvent.click(await waitFor(() => rendered.getByTestId('markdown-outline-toggle')))
    fireEvent.click(rendered.getByTestId('markdown-outline-item-1'))
    expect(scrollCalls.length).toBe(1)
    expect(scrollCalls[0]!.el.tagName).toBe('H2')
    expect(scrollCalls[0]!.el.textContent).toBe('安装')
    expect((scrollCalls[0]!.options as Record<string, unknown>).block).toBe('start')
    // The scroll-margin contract: the target carries the 8px top margin.
    expect(scrollCalls[0]!.el.style.scrollMarginTop).toBe('8px')
  })

  it('the html branch keeps its source toggle and gains no outline chrome', async () => {
    const rendered = render(
      createElement(FilePreviewPane, {
        state: { type: 'html' as const, filePath: '/tmp/page.html', content: '<p>hello</p>' },
        onClose: () => {},
        onRetry: () => {},
        loadDataUrl: async () => '',
        loadPdfData: async () => new Uint8Array(),
        isDark: false,
      }),
    )
    await waitFor(() => expect(rendered.container.querySelector('iframe')).toBeTruthy())
    // The html branch renders its view-source toggle (srcDoc iframe 分支不加
    // 大纲): no outline toggle, no outline panel.
    expect(rendered.queryByTestId('markdown-outline-toggle')).toBeNull()
    expect(rendered.queryByTestId('markdown-outline')).toBeNull()
    expect(rendered.getByTitle('browserPane.sidebar.viewSource')).toBeTruthy()
  })
})
