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
mock.module('@polo-ai/ui', () => {
  const passthrough = (tag: string) => ({ children }: any) => (createElement as any)(tag, null, children ?? null)
  return {
    CodeBlock: passthrough('pre'),
    FullscreenOverlayBaseHeader: passthrough('div'),
    CodePreviewOverlay: passthrough('div'),
    ImagePreviewOverlay: passthrough('div'),
    JSONPreviewOverlay: passthrough('div'),
    PDFPreviewOverlay: passthrough('div'),
    Markdown: passthrough('div'),
    classifyFile: (filePath: string) => {
      // The test double mirrors the REAL module's markdown branch (the html
      // branch never reaches classifyFile — the component short-circuits).
      if (/\.md$/i.test(filePath)) return { type: 'markdown', canPreview: true }
      return { type: null, canPreview: false }
    },
    usePlatform: () => ({ onOpenFileExternal: async () => {}, onRevealInFinder: async () => {} }),
  }
})

const readFileCalls: string[] = []
let readFileResult = ''
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    readFile: async (path: string) => {
      readFileCalls.push(path)
      return readFileResult
    },
    readFileDataUrl: async () => 'data:',
    readFileBinary: async () => new Uint8Array(),
    pcFetchProjectFile: async () => new Promise(() => { /* never settles in this file */ }),
    pcGetAsset: async () => ({ asset: { current: { version: 3 }, trashedAt: null } }),
    browserArea: {
      openFile: async () => ({ status: 'opened' }),
      closeTab: async () => undefined,
    },
  },
})

const { render, cleanup, screen, fireEvent, act, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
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
