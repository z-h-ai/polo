/**
 * POO-449 (编排者改动) — the viewer-state bucket move, isolated: the
 * ViewerStateKeyProvider wraps the viewer at the FILE-TAB / PROJECT-VIEWER
 * hosts, not inside FilePreviewPane.
 *
 * - the SAME local file opened in TWO different tabs gets two DIFFERENT
 *   buckets (`file-tab:<tabId>:<path>`) — page/zoom/slide state can never
 *   leak across tabs;
 * - the same tab showing a different document gets a different bucket too
 *   (the path is part of the key);
 * - a PROJECT file's bucket keys on the bound copy path (`project-file:<path>`
 *   — stable per bound asset), covering the office dispatch and the
 *   FilePreviewPane family alike.
 *
 * The provider is a CAPTURING stub (records `stateKey`, renders children);
 * FilePreviewPane is a passthrough. The store semantics themselves (bounded
 * Map, FIFO, no-provider no-op) are covered in packages/ui
 * viewer-state.isolated.ts — this file pins WHERE the keys come from.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/FileTabContent.viewer-state-key.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { fileURLToPath } from 'node:url'

if (typeof window === 'undefined') GlobalRegistrator.register()

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}))
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))

const stateKeys: string[] = []
const paneMounts: string[] = []
const officeMounts: string[] = []

mock.module('@polo-ai/ui', async () => {
  const passthrough = (tag: string, testId?: string) => (props: Record<string, unknown>) =>
    (createElement as any)(tag, { 'data-testid': testId }, props.children ?? null)
  // POO-585 U10: the REAL viewer-chrome infra (pure react/react-dom) by file
  // path — the editor faces' graph name-imports its hooks; outside a tabbed
  // host they resolve null (the provider-null path this suite pins).
  const real = await import(fileURLToPath(new URL('../../../../../../../packages/ui/src/lib/file-classification.ts', import.meta.url)))
  const viewerChrome = require('../../../../../../../packages/ui/src/components/overlay/viewer-chrome.tsx')
  return {
    ...viewerChrome,
    // The CAPTURING provider — the heart of this file: it records every
    // bucket key the hosts wrap their viewers with.
    ViewerStateKeyProvider: (props: { stateKey: string; children?: React.ReactNode }) => {
      stateKeys.push(props.stateKey)
      return (createElement as any)('div', { 'data-testid': 'capturing-viewer-state' }, props.children ?? null)
    },
    CodeBlock: passthrough('pre'),
    FullscreenOverlayBaseHeader: passthrough('div'),
    CodePreviewOverlay: passthrough('div'),
    ImagePreviewOverlay: passthrough('div'),
    JSONPreviewOverlay: passthrough('div'),
    PdfPagedViewer: passthrough('div'),
    Markdown: passthrough('div'),
    classifyFile: (filePath: string) => real.classifyFile(filePath),
    isPreviewableFileName: real.isPreviewableFileName,
    legacyOfficeKind: real.legacyOfficeKind,
    usePlatform: () => ({ onOpenFileExternal: () => {}, onRevealInFinder: () => {} }),
    OfficePreview: passthrough('div'),
    OfficeTextVersion: passthrough('div'),
  }
})

// FilePreviewPane is the electron pane — replaced by a recording passthrough
// (its own branches are covered in FilePreviewPane.markdown.isolated.tsx).
mock.module('@/components/app-shell/FilePreviewPane', () => ({
  FilePreviewPane: (props: { state?: { filePath?: string } }) => {
    paneMounts.push(props.state?.filePath ?? '')
    return (createElement as any)('div', { 'data-testid': 'stub-file-preview-pane' })
  },
}))

// The project viewer's office entry — stubbed. officePreviewKind is
// replicated INLINE (the same extension map): importing the real module
// inside its own mock factory deadlocks bun's mock registry. The dispatch
// shape is pinned by FileTabContent.office.isolated.ts over the real module.
// The hook stub returns STABLE identities — FileViewerSlot's effect keys on
// `reset`, and a fresh object per render would loop forever.
const OFFICE_PREVIEW_KINDS: Record<string, string> = { docx: 'docx', xlsx: 'xlsx', pptx: 'pptx' }
const stableResetTranscode = (): void => {}
const stableLoadDataUrl = async (): Promise<string> => ''
mock.module('../OfficeDocumentView', () => ({
  OfficeDocumentView: (props: { path?: string }) => {
    officeMounts.push(props.path ?? '')
    return (createElement as any)('div', { 'data-testid': 'stub-office-document-view' })
  },
  ImageUnsupportedFace: () => (createElement as any)('div'),
  useTranscodeGuard: () => ({
    imageUnsupported: false,
    reset: stableResetTranscode,
    loadDataUrl: stableLoadDataUrl,
  }),
  officePreviewKind: (path: string) => {
    const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
    return (OFFICE_PREVIEW_KINDS[ext] as never) ?? null
  },
}))

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    readFile: async () => 'file body',
    readFileBinary: async () => new Uint8Array([1]),
  },
})

const React = await import('react')
const { createElement } = React
const { render, cleanup, waitFor } = await import('@testing-library/react')
const { FileTabContent } = await import('../FileTabContent')
const { ProjectFileViewer } = await import('../ProjectFileViewer')

afterEach(() => {
  cleanup()
  stateKeys.length = 0
  paneMounts.length = 0
  officeMounts.length = 0
})

function localTab(id: string, path: string): Record<string, unknown> {
  return {
    id,
    kind: 'file-html',
    role: 'user',
    title: path.split('/').pop(),
    url: path,
    sizeBytes: 128,
  }
}

describe('viewer-state bucket keys after the provider move (编排者改动)', () => {
  it('the SAME file in TWO tabs gets two DIFFERENT buckets (页签隔离)', async () => {
    const first = render(createElement(FileTabContent, { tab: localTab('tab-a', '/tmp/notes.md') } as never))
    await waitForMounted(first, 'stub-file-preview-pane')
    first.unmount()

    const second = render(createElement(FileTabContent, { tab: localTab('tab-b', '/tmp/notes.md') } as never))
    await waitForMounted(second, 'stub-file-preview-pane')
    second.unmount()

    expect(stateKeys.length).toBe(2)
    expect(stateKeys[0]).toBe('file-tab:tab-a:/tmp/notes.md')
    expect(stateKeys[1]).toBe('file-tab:tab-b:/tmp/notes.md')
    // Distinct buckets → page numbers can never affect each other.
    expect(new Set(stateKeys).size).toBe(2)
    // The pane re-renders once its async read lands — the recorded MOUNTS
    // dedupe to one per tab.
    expect([...new Set(paneMounts)]).toEqual(['/tmp/notes.md'])
  })

  it('the same tab showing ANOTHER document moves to that document bucket', async () => {
    const rendered = render(createElement(FileTabContent, { tab: localTab('tab-a', '/tmp/notes.md') } as never))
    await waitForMounted(rendered, 'stub-file-preview-pane')
    rendered.rerender(createElement(FileTabContent, { tab: localTab('tab-a', '/tmp/other.md') } as never))
    await waitFor(() => expect(paneMounts.at(-1)).toBe('/tmp/other.md'))
    rendered.unmount()
    expect(stateKeys.at(-1)).toBe('file-tab:tab-a:/tmp/other.md')
    expect(new Set(stateKeys).size).toBe(2)
  })

  it('a PROJECT file keys on the bound copy path — the office viewer and the pane family share the bucket', async () => {
    const rendered = render(
      createElement(ProjectFileViewer, { path: '/tmp/cache/asset-9/deck.pptx', onClose: () => {} }),
    )
    // The viewer may re-render once (its read-effect bootstrap) — the KEY is
    // the assertion, not the mount count.
    await waitFor(() => expect(officeMounts.length).toBeGreaterThan(0))
    rendered.unmount()
    expect([...new Set(officeMounts)]).toEqual(['/tmp/cache/asset-9/deck.pptx'])
    expect([...new Set(stateKeys)]).toEqual(['project-file:/tmp/cache/asset-9/deck.pptx'])

    const pane = render(
      createElement(ProjectFileViewer, { path: '/tmp/cache/asset-9/notes.md', onClose: () => {} }),
    )
    await waitFor(() => expect(paneMounts.at(-1)).toBe('/tmp/cache/asset-9/notes.md'))
    pane.unmount()
    expect(stateKeys.at(-1)).toBe('project-file:/tmp/cache/asset-9/notes.md')
  })
})

/** Tiny waitFor over testing-library's queryByTestId. */
async function waitForMounted(rendered: { getByTestId: (id: string) => HTMLElement }, testId: string): Promise<void> {
  const { waitFor } = await import('@testing-library/react')
  await waitFor(() => expect(rendered.getByTestId(testId)).toBeTruthy())
}
