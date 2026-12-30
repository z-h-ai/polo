/**
 * POO-304 U3 (D10 / FP-17) — the files-page 「预览」 entry, in isolation:
 *
 * - the item is offered for every PREVIEWABLE type (image / markdown / code
 *   +HTML / text / JSON / PDF / new Office) and withheld for archives,
 *   audio/video, other binaries and the legacy .doc/.xls/.ppt (rule 12);
 * - WITH a selected session the click opens the sidebar reference tab via
 *   `browserArea.openFile({sessionId, ref, title})` — the conversation-click
 *   flow, nothing downloads here;
 * - WITHOUT a session the SAME download runs (`pcFetchProjectFile`, no
 *   sessionId): the >50 MB ask raises THIS surface's ConfirmDialog — cancel
 *   shows nothing, confirm refetches with `largeFileConfirmed: true` — and
 *   the local copy lands in the generic overlay (the shared tab viewer).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/project-context/__tests__/ProjectFileLibrary.preview.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { fileURLToPath } from 'node:url'
import { I18nextProvider } from 'react-i18next'
import type { ReactNode } from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { PcAssetDto } from '@polo-ai/shared/protocol'

GlobalRegistrator.register()
setupI18n()

type ToastEntry = { type: 'success' | 'error'; message: string }
const toastCalls: ToastEntry[] = []
import { mock } from 'bun:test'
mock.module('sonner', () => {
  const push = (type: 'success' | 'error') => (message: string) => {
    toastCalls.push({ type, message })
    return message
  }
  const toast = Object.assign((message: string) => {
    toastCalls.push({ type: 'success', message })
    return message
  }, { success: push('success'), error: push('error') })
  return { toast, Toaster: () => null }
})
mock.module('@/hooks/useTheme', () => ({
  useTheme: () => ({ isDark: false }),
}))
// The shared viewer reads useOptionalTheme (ThemeContext pulls Vite's
// import.meta.glob — inert stand-in, same as the FileTabContent test).
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))
mock.module('@/lib/client-workbench-style', () => ({
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))
// The @polo-ai/ui barrel pulls react-pdf (a Vite ?url pipeline bun lacks) —
// inert stand-ins, with the REAL classification module (pure extension sets)
// so the visibility test exercises the actual D10 predicate and the shared
// viewer's markdown branch works for the .md fixture.
mock.module('@polo-ai/ui', async () => {
  const passthrough = (tag: string) => ({ children }: any) => (createElement as any)(tag, null, children ?? null)
  // P3 review: fileURLToPath — `.pathname` is percent-encoded and breaks on
  // paths with spaces or CJK characters.
  const real = await import(fileURLToPath(new URL('../../../../../../../packages/ui/src/lib/file-classification.ts', import.meta.url)))
  // FIX4 item 8: HeaderIconButton (in the AssetRow chain) imports the tooltip
  // trio from the same barrel — without those names in the stub, bun's
  // link-time named-import check fails the whole file (baseline-red on dev
  // too, verified: the same SyntaxError fires at the dev tip). Load the REAL
  // trio by path like the TabStrip interaction suite does; no tooltip is
  // opened here (no pointer events), so the radix internals stay inert.
  const realTooltip = await import(fileURLToPath(new URL('../../../../../../../packages/ui/src/components/tooltip.tsx', import.meta.url)))
  return {
    // POO-585 落地随车：viewer-chrome registry 系列进 barrel 后，图内 AiQuietMarker 等
    // 经 '@polo-ai/ui' 引用以下符号——惰性 stub（layout/capabilities 均 null 安全）。
    // 不补会触发 bun 的 link-time named-import 检查把整个文件打红（同 FIX4 item 8）。
    ViewerChromeProvider: ({ children }: { children?: unknown }) => children ?? null,
    ViewerChromeOutlet: () => null,
    ViewerChromePortal: () => null,
    useViewerChrome: () => null,
    useViewerChromeLayout: () => null,
    useViewerChromeCapabilities: () => null,
    useViewerChromeMenuActions: () => null,
    useViewerChromeZoom: () => null,
    createViewerChromeRegistry: () => null,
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
    PdfPagedViewer: passthrough('div'),
    ViewerStateKeyProvider: passthrough('div'),
    Markdown: passthrough('div'),
    // POO-450 (U9): change-highlight helper stubs (the U5 viewer stubs above
    // already cover PdfPagedViewer / ViewerStateKeyProvider).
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
    classifyFile: real.classifyFile,
    isPreviewableFileName: real.isPreviewableFileName,
    legacyOfficeKind: real.legacyOfficeKind, // POO-449 (U10) real pure module.
    // The bare HeaderIconButtons need a Provider ABOVE their Tooltip — each
    // Root auto-wraps one here (innermost = nearest, same as the TabStrip
    // suite's stub).
    Tooltip: (tooltipProps: Record<string, unknown>) => createElement(
      realTooltip.TooltipProvider,
      { delayDuration: 0 },
      createElement(realTooltip.Tooltip, tooltipProps),
    ),
    TooltipTrigger: realTooltip.TooltipTrigger,
    TooltipContent: realTooltip.TooltipContent,
    TooltipProvider: realTooltip.TooltipProvider,
    // POO-304 (U4 修复批 P1-8): the SHARED office entry (OfficeDocumentView,
    // reached through ProjectFileViewer) hosts these — inert stubs satisfy the
    // imports; this file never opens an office tab.
    OfficePreview: () => null,
    OfficeTextVersion: () => null,
    usePlatform: () => ({ onOpenFileExternal: async () => {}, onRevealInFinder: async () => {} }),
    // POO-585 (v0.124.0): the FilePreviewPane in this graph names the
    // viewer-chrome barrel exports; this suite's stub predates them. Hooks
    // resolve to the「outside a tabbed host」null path (the pre-POO-585
    // rendering); the host-side registry (unused here — no tabbed host mounts)
    // is a no-op object matching the real one's initial state. Snapshot
    // getters return STABLE references — useSyncExternalStore compares with
    // Object.is (the real registry caches these fields too).
    useViewerChrome: () => null,
    useViewerChromeLayout: () => null,
    useViewerChromeCapabilities: () => {},
    useViewerChromeMenuActions: () => {},
    useViewerChromeZoom: () => {},
    ViewerChromePortal: () => null,
    ViewerChromeOutlet: () => null,
    ViewerChromeProvider: ({ children }: { children?: unknown }) => children ?? null,
    createViewerChromeRegistry: () => {
      const zeroCaps = { marker: false, toggleCount: 0, toggleLabeled: false, pageNav: false, zoom: false, editChips: false, editToggle: false }
      const fullLayout = { showSource: true, showToggles: true, showPageTotal: true, zoomForm: 'full', markerForm: 'full', editToggleForm: 'full', showSaveStatus: true, syncChipCompact: false }
      const noMenuActions: unknown[] = []
      return {
        setOutlet: () => {},
        setWidth: () => {},
        setCaps: () => {},
        setLayout: () => {},
        requestZoom: () => {},
        publishMenuActions: () => {},
        subscribe: () => () => {},
        getCaps: () => zeroCaps,
        getLayout: () => fullLayout,
        getZoomRequest: () => null,
        getMenuActions: () => noMenuActions,
      }
    },
  }
})
// Radix dropdowns need portals/pointer events happy-dom does not exercise —
// inert stand-ins keep every item in the DOM (same trick as the interaction
// test).
mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuTrigger: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => createElement('div', props, children),
}))
mock.module('@/components/ui/styled-dropdown', () => ({
  StyledDropdownMenuContent: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => createElement('div', props, children),
  StyledDropdownMenuItem: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('button', { type: 'button', ...props }, children),
  StyledDropdownMenuSeparator: () => createElement('hr'),
}))

const { cleanup, fireEvent, render, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
// FIX4 item 8: ProjectFileLibrary mounts the module-level SWR list caches —
// every case below assumes a cold cache, so both families reset up front.
const { __resetProjectListCachesForTests } = await import('../useProjectAssets')
const { __resetProjectFactsCacheForTests } = await import('../useProjectFacts')
// FIX4 item 8 (same stub class as the Tooltip trio): ProjectFileLibrary now
// reads the shell context (useAppShellContext) and registers with the
// dismissible-layer bridge — the harness wraps it with the real providers,
// same shape as the facts-merge/interaction suites.
const { AppShellProvider } = await import('@/context/AppShellContext')
const { DismissibleLayerProvider } = await import('@/context/DismissibleLayerContext')
const { AssetRow } = await import('../AssetRow')
const { ProjectFileLibrary } = await import('../ProjectFileLibrary')

const FULL_SCOPE = { workspaceId: 'ws-pc', productSpaceId: 'ps-1', projectId: 'pj-1' }

const BASE_CURRENT = {
  version: 1,
  sizeBytes: 1024,
  mime: 'text/markdown',
  checksumSha256: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  createdById: 'user-a',
  processing: 'indexed',
  confirmedAt: null,
  confirmedByUserId: null,
} as const

function asset(partial: Partial<PcAssetDto> & { id: string; name?: string }): PcAssetDto {
  return {
    name: `File ${partial.id}`,
    tags: [],
    uploaderUserId: 'user-a',
    uploaderDisplayName: 'Alice',
    source: { kind: 'file', note: null },
    status: 'active',
    currentVersion: 1,
    revision: 1,
    pinned: false,
    pinnedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    trashedAt: null,
    trashExpiresAt: null,
    deletedById: null,
    current: { ...BASE_CURRENT },
    ...partial,
  }
}

function withMime(mime: string): PcAssetDto['current'] {
  return { ...BASE_CURRENT, mime }
}

let fetchCalls: Array<Record<string, unknown>> = []
let openFileCalls: Array<Record<string, unknown>> = []
let readFileCalls: string[] = []
let fetchQueue: Array<Record<string, unknown> | Error> = []
let listAssets: PcAssetDto[] = []
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    pcListCapabilities: async () => ({ featureEnabled: true, role: 'member', canManage: false, canShare: false, library: { status: 'ready' }, limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 } }),
    // POO-385 F10: useBatchUpload subscribes on mount — this suite never
    // drives batch uploads, so an unsubscribe-only stub suffices.
    onPcUploadProgress: () => () => {},
    pcListAssets: async () => ({ assets: listAssets, canManage: false }),
    readFile: async (path: string) => {
      readFileCalls.push(path)
      return '# 计划'
    },
    readFileDataUrl: async () => 'data:',
    readFileBinary: async () => new Uint8Array(),
    pcFetchProjectFile: async (input: Record<string, unknown>) => {
      fetchCalls.push(input)
      const queued = fetchQueue.shift()
      if (queued instanceof Error) throw queued
      if (queued) return queued
      throw Object.assign(new Error('no fetch queued'), { code: 'pc_service_unavailable' })
    },
    showInFolder: async () => {},
    pcGetPreviewUrl: async () => { throw Object.assign(new Error('no grant'), { code: 'pc_service_unavailable' }) },
    pcReadAsset: async () => { throw Object.assign(new Error('no read'), { code: 'pc_service_unavailable' }) },
    browserArea: {
      openFile: async (...args: unknown[]) => {
        openFileCalls.push(args[0] as Record<string, unknown>)
        return { status: 'opened' }
      },
    },
  },
})

function renderLibrary(props: Record<string, unknown> = {}) {
  const AppProvider = AppShellProvider as unknown as (props: { children?: React.ReactNode; value?: unknown }) => React.ReactElement
  const LayerProvider = DismissibleLayerProvider as unknown as (props: { children?: React.ReactNode }) => React.ReactElement
  return render(createElement(
    AppProvider,
    { value: { isCompactMode: false } },
    createElement(
      LayerProvider,
      {},
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProjectFileLibrary as unknown as (props: Record<string, unknown>) => React.ReactElement, {
          scope: FULL_SCOPE,
          ...props,
        }),
      ),
    ),
  ))
}

/** Mounts with ONE asset and opens its row menu. */
async function openRowMenu(harnessAsset: PcAssetDto, props: Record<string, unknown> = {}) {
  listAssets = [harnessAsset]
  const view = renderLibrary(props)
  await waitFor(() => expect(view.getByTestId(`pc-asset-row-${harnessAsset.id}`)).toBeTruthy())
  fireEvent.click(view.getByTestId(`pc-asset-menu-${harnessAsset.id}`))
  return view
}

afterEach(() => {
  cleanup()
  fetchCalls = []
  openFileCalls = []
  readFileCalls = []
  fetchQueue = []
  listAssets = []
})

beforeEach(async () => {
  toastCalls.length = 0
  __resetProjectListCachesForTests()
  __resetProjectFactsCacheForTests()
  await i18n.changeLanguage('en')
})

describe('POO-304 U3: the preview item visibility (FP-17 / D10)', () => {
  const CASES: Array<[string, string, boolean]> = [
    ['doc.md', 'text/markdown', true],
    ['pic.png', 'image/png', true],
    ['page.html', 'text/html', true],
    ['data.json', 'application/json', true],
    ['scan.pdf', 'application/pdf', true],
    ['doc.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', true],
    ['sheet.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', true],
    ['deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', true],
    ['archive.zip', 'application/zip', false],
    ['clip.mp4', 'video/mp4', false],
    ['song.mp3', 'audio/mpeg', false],
    ['blob.bin', 'application/octet-stream', false],
    ['legacy.doc', 'application/msword', false],
    ['legacy.xls', 'application/vnd.ms-excel', false],
    ['legacy.ppt', 'application/vnd.ms-powerpoint', false],
  ]

  for (const [name, mime, expected] of CASES) {
    it(`${name} → ${expected ? 'shows' : 'withholds'} the preview item`, async () => {
      const view = render(createElement(
        I18nextProvider,
        { i18n },
        createElement(AssetRow as unknown as (props: Record<string, unknown>) => React.ReactElement, {
          asset: asset({ id: 'a-1', name, current: withMime(mime) }),
          onPreview: () => {},
        }),
      ))
      await waitFor(() => expect(view.getByTestId('pc-asset-menu-a-1')).toBeTruthy())
      fireEvent.click(view.getByTestId('pc-asset-menu-a-1'))
      const item = view.queryByTestId('pc-asset-action-preview-a-1')
      expect(item === null).toBe(!expected)
    })
  }
})

describe('POO-304 U3: with a selected session the preview IS the sidebar tab', () => {
  it('openFile rides the ref (current version + scope ids + title); nothing downloads here', async () => {
    const view = await openRowMenu(asset({ id: 'a-1', name: '需求说明.md' }), { sessionId: 'sess-1' })
    fireEvent.click(view.getByTestId('pc-asset-action-preview-a-1'))
    await waitFor(() => expect(openFileCalls).toHaveLength(1))
    expect(openFileCalls[0]).toEqual({
      sessionId: 'sess-1',
      ref: {
        type: 'project-file',
        id: 'a-1',
        version: 1,
        refVersion: 1,
        productSpaceId: 'ps-1',
        projectId: 'pj-1',
      },
      title: '需求说明.md',
    })
    expect(fetchCalls).toHaveLength(0)
    expect(view.queryByTestId('pc-preview-overlay')).toBeNull()
  })
})

describe('POO-304 U3: without a session the overlay downloads first (D10)', () => {
  it('the local copy lands in the generic overlay (the shared viewer mounts and reads THE LOCAL COPY)', async () => {
    const COPY_PATH = '/tmp/project-folder/需求说明.md'
    fetchQueue = [{ path: COPY_PATH, version: 1, name: '需求说明.md', reused: false }]
    const view = await openRowMenu(asset({ id: 'a-1', name: '需求说明.md' }))
    fireEvent.click(view.getByTestId('pc-asset-action-preview-a-1'))
    await waitFor(() => expect(view.getByTestId('pc-preview-overlay')).toBeTruthy())
    // The download omitted the sessionId (the pre-session files pane) and
    // did NOT confirm the size (the tab flow owns that gate).
    expect(fetchCalls[0]).toMatchObject({ workspaceId: 'ws-pc', productSpaceId: 'ps-1', projectId: 'pj-1', assetId: 'a-1' })
    expect(fetchCalls[0]!.sessionId).toBeUndefined()
    expect(fetchCalls[0]!.largeFileConfirmed).toBeUndefined()
    // P2 review fix (空转断言): the shared viewer REALLY mounts — the
    // markdown branch reads the registered LOCAL COPY path, not the display
    // name and not the asset row. (The request-counter guard makes a re-read
    // harmless; every call must still be the copy path.)
    await waitFor(() => expect(readFileCalls.length).toBeGreaterThan(0))
    expect(readFileCalls.every((called) => called === COPY_PATH)).toBe(true)
  })

  it('the >50 MB ask confirms on THIS surface: cancel shows nothing, confirm refetches with largeFileConfirmed:true', async () => {
    fetchQueue = [
      { needsConfirm: true, sizeBytes: 51_000_000, version: 1, name: '大文件.md' },
      { path: '/tmp/project-folder/大文件.md', version: 1, name: '大文件.md', reused: false },
    ]
    const view = await openRowMenu(asset({ id: 'a-big', name: '大文件.md' }))
    fireEvent.click(view.getByTestId('pc-asset-action-preview-a-big'))
    await waitFor(() => expect(view.getByTestId('pc-preview-large-confirm')).toBeTruthy())
    // Real i18n (en): the Q8-B pair + the download button, size = ceil MB.
    const dialogText = view.getByTestId('pc-preview-large-confirm').textContent ?? ''
    expect(dialogText).toContain('Large file (51 MB)')
    expect(dialogText).toContain('Download to this device to view it?')
    // Cancel: no tab (there is none), no overlay, no second call.
    fireEvent.click(view.getByTestId('confirm-dialog-cancel'))
    await waitFor(() => expect(view.queryByTestId('pc-preview-large-confirm')).toBeNull())
    expect(fetchCalls).toHaveLength(1)
    expect(view.queryByTestId('pc-preview-overlay')).toBeNull()

    // Second ask: confirm → the refetch carries largeFileConfirmed:true.
    fetchQueue = [
      { needsConfirm: true, sizeBytes: 51_000_000, version: 1, name: '大文件.md' },
      { path: '/tmp/project-folder/大文件.md', version: 1, name: '大文件.md', reused: false },
    ]
    fireEvent.click(view.getByTestId('pc-asset-action-preview-a-big'))
    await waitFor(() => expect(view.getByTestId('pc-preview-large-confirm')).toBeTruthy())
    fireEvent.click(view.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(fetchCalls).toHaveLength(3))
    expect(fetchCalls[2]!.largeFileConfirmed).toBe(true)
    await waitFor(() => expect(view.getByTestId('pc-preview-overlay')).toBeTruthy())
  })
})

describe('POO-304 清理批: the overlay render gate at 100 MB decimal (rule 15)', () => {
  it('over the gate (100,000,001 granted bytes): the too-large face replaces the viewer, with the two OS actions', async () => {
    fetchQueue = [
      { needsConfirm: true, sizeBytes: 100_000_001, version: 1, name: '巨无霸.md' },
      { path: '/tmp/project-folder/巨无霸.md', version: 1, name: '巨无霸.md', reused: false },
    ]
    const view = await openRowMenu(asset({ id: 'a-huge', name: '巨无霸.md' }))
    fireEvent.click(view.getByTestId('pc-asset-action-preview-a-huge'))
    // The >50 MB ask still runs (the download itself is the point — the copy
    // lands in the project folder); confirm it.
    await waitFor(() => expect(view.getByTestId('pc-preview-large-confirm')).toBeTruthy())
    fireEvent.click(view.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(view.getByTestId('pc-preview-overlay')).toBeTruthy())
    // The gate face instead of the shared viewer: the copy IS on disk, the
    // in-app render is not — the grant's 100,000,001 bytes decided it.
    expect(view.getByTestId('pc-preview-too-large')).toBeTruthy()
    expect(view.getByTestId('pc-preview-too-large').textContent).toContain('The file is too large to preview')
    expect(view.getByTestId('pc-preview-too-large-open-default-app').textContent).toContain('Open with default app')
    expect(view.getByTestId('pc-preview-too-large-reveal').textContent).toContain('Show in')
    expect(view.queryByTestId('project-file-viewer-unpreviewable')).toBeNull()
  })

  it('at the gate (exactly 100,000,000 granted bytes): the viewer mounts as usual (boundary is not over)', async () => {
    fetchQueue = [
      { needsConfirm: true, sizeBytes: 100_000_000, version: 1, name: '边界.md' },
      { path: '/tmp/project-folder/边界.md', version: 1, name: '边界.md', reused: false },
    ]
    const view = await openRowMenu(asset({ id: 'a-edge', name: '边界.md' }))
    fireEvent.click(view.getByTestId('pc-asset-action-preview-a-edge'))
    await waitFor(() => expect(view.getByTestId('pc-preview-large-confirm')).toBeTruthy())
    fireEvent.click(view.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(view.getByTestId('pc-preview-overlay')).toBeTruthy())
    expect(view.queryByTestId('pc-preview-too-large')).toBeNull()
  })

  it('a direct save without a grant (≤50 MB) keeps the viewer — no gate without a granted size', async () => {
    fetchQueue = [{ path: '/tmp/project-folder/需求说明.md', version: 1, name: '需求说明.md', reused: false }]
    const view = await openRowMenu(asset({ id: 'a-plain', name: '需求说明.md' }))
    fireEvent.click(view.getByTestId('pc-asset-action-preview-a-plain'))
    await waitFor(() => expect(view.getByTestId('pc-preview-overlay')).toBeTruthy())
    expect(view.queryByTestId('pc-preview-too-large')).toBeNull()
    expect(view.queryByTestId('pc-preview-large-confirm')).toBeNull()
  })

  it('收口 (rule 15 盲区门): a REUSED registered copy over the gate (sizeBytes 100,000,001) shows the too-large face', async () => {
    // The copy was already registered — no grant, no confirm round-trip;
    // the trusted side stats it and rides `sizeBytes` on the saved shape.
    fetchQueue = [{ path: '/tmp/project-folder/巨型副本.md', version: 1, name: '巨型副本.md', reused: true, sizeBytes: 100_000_001 }]
    const view = await openRowMenu(asset({ id: 'a-reused-huge', name: '巨型副本.md' }))
    fireEvent.click(view.getByTestId('pc-asset-action-preview-a-reused-huge'))
    await waitFor(() => expect(view.getByTestId('pc-preview-overlay')).toBeTruthy())
    expect(view.getByTestId('pc-preview-too-large')).toBeTruthy()
    expect(view.getByTestId('pc-preview-too-large-open-default-app')).toBeTruthy()
    expect(view.getByTestId('pc-preview-too-large-reveal')).toBeTruthy()
    // The viewer never mounted — no local read, no gate dodging.
    expect(readFileCalls).toEqual([])
  })

  it('收口 (rule 15 盲区门): the reused boundary — exactly 100,000,000 bytes renders', async () => {
    fetchQueue = [{ path: '/tmp/project-folder/边界副本.md', version: 1, name: '边界副本.md', reused: true, sizeBytes: 100_000_000 }]
    const view = await openRowMenu(asset({ id: 'a-reused-edge', name: '边界副本.md' }))
    fireEvent.click(view.getByTestId('pc-asset-action-preview-a-reused-edge'))
    await waitFor(() => expect(view.getByTestId('pc-preview-overlay')).toBeTruthy())
    expect(view.queryByTestId('pc-preview-too-large')).toBeNull()
    await waitFor(() => expect(readFileCalls.length).toBeGreaterThan(0))
    expect(readFileCalls.every((called) => called === '/tmp/project-folder/边界副本.md')).toBe(true)
  })
})

// POO-383 review F2: the file-family failure copy carries {{name}} — the
// 「下载到本机」 failure toast renders it with the REAL asset name, never the
// raw placeholder on screen.
describe('POO-383 review F2: the fetch-to-local failure toast interpolates the file name', () => {
  it('a failed 「下载到本机」 toast names the asset and never shows a {{…}} placeholder', async () => {
    fetchQueue = [Object.assign(new Error('the file could not be saved to the project folder'), { code: 'pc_local_file_failed' })]
    const view = await openRowMenu(asset({ id: 'a-local', name: '季度报告.md' }))
    fireEvent.click(view.getByTestId('pc-asset-action-fetch-local-a-local'))
    await waitFor(() => expect(toastCalls.some((call) => call.type === 'error')).toBe(true))
    const failure = toastCalls.find((call) => call.type === 'error')
    expect(failure?.message).toContain('季度报告.md')
    expect(failure?.message).not.toContain('{{name}}')
    expect(failure?.message).not.toContain('{{')
  })
})
