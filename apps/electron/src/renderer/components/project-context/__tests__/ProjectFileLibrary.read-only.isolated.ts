import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import type { ReactElement } from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { PcAssetDto, PcEntryDto } from '@polo-ai/shared/protocol'
import { fileURLToPath } from 'node:url'

/**
 * POO-358 — the read-only FILE PAGE face for a member of a 仅管理员可编辑
 * project (isolated happy-dom render):
 *
 * - PFC-05: every write entry hides (upload / batch / 新建事实 / replace /
 *   fact-source bookmark / retry / trash / delete), the light notice shows,
 *   and browse/search/preview/download stay;
 * - PFC-06: no trash entry, the 已归档 filter keeps working, and the fact
 *   detail is the pure reading face (history readable, no restore buttons);
 * - PFC-09 (review fix B3): a `pc_forbidden` write on a STALE everyone
 *   answer invalidates the shared capability store unconditionally; the
 *   refreshed verdict (role member + !canShare) flips the page to the
 *   read-only face with the POLICY copy — no local policy snapshot, no
 *   reload, no generic no-permission face;
 * - PFC-10: the reverse convergence — a policy back to everyone restores
 *   the write entries on the SAME mounted page once the capabilities are
 *   invalidated and refetched;
 * - review fixes: the per-file retry on a FAILED row rides canShare (B2),
 *   and losing canShare INSIDE the trash view falls back to the read-only
 *   list face (M3).
 */

GlobalRegistrator.register()
setupI18n()

const toastCalls: Array<{ type: 'success' | 'error'; message: string }> = []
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
mock.module('@/lib/client-workbench-style', () => ({
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))
mock.module('@polo-ai/ui', async () => {
  const real = await import(fileURLToPath(new URL('../../../../../../../packages/ui/src/lib/file-classification.ts', import.meta.url)))
  return {
    // POO-585 落地随车：viewer-chrome registry 系列进 barrel 后，图内 AiQuietMarker
    // 等经 '@polo-ai/ui' 引用 useViewerChromeLayout——惰性 stub（组件 null 安全）。
    // POO-585 落地随车：viewer-chrome registry 系列进 barrel 后，图内 AiQuietMarker 等
    // 经 '@polo-ai/ui' 引用以下符号——惰性 stub（layout/capabilities 均 null 安全）。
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
    Spinner: ({ children }: { children?: unknown }) => children ?? null,
    // U9/F1 stub completion: FilePreviewPane's barrel imports the shared
    // change-highlight helpers (no-op here — these suites never mark text).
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
    Tooltip: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
    TooltipTrigger: ({ children, ...props }: { children?: React.ReactNode } & Record<string, unknown>) => createElement('div', props, children),
    TooltipContent: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
    TooltipProvider: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
    CodeBlock: () => null,
    FullscreenOverlayBaseHeader: () => null,
    CodePreviewOverlay: () => null,
    ImagePreviewOverlay: () => null,
    JSONPreviewOverlay: () => null,
    PDFPreviewOverlay: () => null,
    // POO-449 (U5): the real FilePreviewPane imports these from '@polo-ai/ui'.
    PdfPagedViewer: () => null,
    ViewerStateKeyProvider: ({ children }: { children?: unknown }) => children ?? null,
    Markdown: () => null,
    classifyFile: real.classifyFile,
    isPreviewableFileName: real.isPreviewableFileName,
    // POO-449 (U10): FileTabContent's graph name-imports this from the barrel.
    legacyOfficeKind: real.legacyOfficeKind,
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
mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  DropdownMenuTrigger: ({ children, ...props }: { children?: React.ReactNode } & Record<string, unknown>) => createElement('div', props, children),
}))
mock.module('@/components/ui/styled-dropdown', () => ({
  StyledDropdownMenuContent: ({ children, ...props }: { children?: React.ReactNode } & Record<string, unknown>) => createElement('div', props, children),
  StyledDropdownMenuItem: ({ children, ...props }: { children?: React.ReactNode } & Record<string, unknown>) =>
    createElement('button', { type: 'button', ...props }, children),
  StyledDropdownMenuSeparator: () => createElement('hr'),
}))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { DismissibleLayerProvider } = await import('@/context/DismissibleLayerContext')
const { ProductSpaceProvider: SpaceProvider } = await import('@/context/ProductSpaceContext')
const { TooltipProvider } = await import('@polo-ai/ui')
const { ProjectFileLibrary } = await import('../ProjectFileLibrary')
const { invalidateProjectCapabilities, resetProjectCapabilitiesCacheForTests } = await import('../useProjectAssets')

const SCOPE = { workspaceId: 'ws-readonly', productSpaceId: 'ps-1', projectId: 'pj-1' }

const T0 = Date.parse('2026-12-01T00:00:00.000Z')
const HOUR = 3_600_000
const at = (hoursAgo: number) => new Date(T0 - hoursAgo * HOUR).toISOString()

function assetFixture(partial: Partial<PcAssetDto> & { id: string }): PcAssetDto {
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
    createdAt: at(10),
    updatedAt: at(2),
    trashedAt: null,
    trashExpiresAt: null,
    deletedById: null,
    current: {
      version: 1,
      sizeBytes: 10,
      mime: 'text/markdown',
      checksumSha256: null,
      createdAt: at(10),
      createdById: 'user-a',
      processing: 'indexed',
      confirmedAt: null,
      confirmedByUserId: null,
    },
    ...partial,
  } as PcAssetDto
}

function entryFixture(overrides: Record<string, unknown> = {}): PcEntryDto {
  return {
    id: 'e-1',
    title: '定价口径',
    body: '统一沿用 2025 年 12 月的定价。',
    bodyPreview: '统一沿用 2025 年 12 月的定价。',
    source: null,
    sourceNotice: null,
    status: 'active',
    revision: 2,
    version: 2,
    createdById: 'user-a',
    createdByName: 'Alice',
    createdAt: at(3),
    lastEditedById: 'user-a',
    lastEditedByName: 'Alice',
    lastEditedAt: at(1),
    archivedAt: null,
    archivedById: null,
    archivedByName: null,
    trashedAt: null,
    trashExpiresAt: null,
    deletedById: null,
    deletedByName: null,
    ...overrides,
  } as PcEntryDto
}

interface ReadOnlyHarness {
  /** The CURRENT capabilities answer; tests flip it to converge the face. */
  caps: { featureEnabled: boolean; role: string; canManage: boolean; canShare: boolean; library: { status: string }; limits: { maxUploadBytes: number; downloadUrlTtlSeconds: number } }
  assets: PcAssetDto[]
  entries: PcEntryDto[]
  entryVersions: Array<{ version: number; kind: string; createdByName: string | null; createdAt: string; restoredFromVersion: number | null }>
  currentEntryVersion: number
  trashCalls: Array<Record<string, unknown>>
  trashFailuresLeft: number
  listCapabilitiesCalls: number
  uploadCalls: number
  uploadFailuresLeft: number
  dialogPaths: string[][]
  fileBodies: Record<string, Uint8Array>
  createEntryCalls: number
  createEntryFailuresLeft: number
}

function makeHarness(overrides: Partial<ReadOnlyHarness> = {}): ReadOnlyHarness {
  const harness: ReadOnlyHarness = {
    caps: { featureEnabled: true, role: 'member', canManage: false, canShare: false, library: { status: 'ready' }, limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 } },
    assets: [assetFixture({ id: 'f-1' })],
    entries: [entryFixture()],
    entryVersions: [
      { version: 1, kind: 'create', createdByName: 'Alice', createdAt: at(9), restoredFromVersion: null },
      { version: 2, kind: 'edit', createdByName: 'Alice', createdAt: at(1), restoredFromVersion: null },
    ],
    currentEntryVersion: 2,
    trashCalls: [],
    trashFailuresLeft: 0,
    listCapabilitiesCalls: 0,
    uploadCalls: 0,
    uploadFailuresLeft: 0,
    dialogPaths: [],
    fileBodies: {},
    createEntryCalls: 0,
    createEntryFailuresLeft: 0,
    ...overrides,
  }
  const entryById = (id: unknown) => harness.entries.find((candidate) => candidate.id === id)
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcListCapabilities: async () => {
        harness.listCapabilitiesCalls += 1
        return { ...harness.caps }
      },
      // POO-385 F10: useBatchUpload subscribes on mount — this suite never
      // drives batch uploads, so an unsubscribe-only stub suffices.
      onPcUploadProgress: () => () => {},
      // POO-385: the pick prep is now ONE streamed size+sha256 pass in the
      // MAIN process — the dialog's file summary renders from this answer,
      // and the old renderer-side readFileBinary pick path is gone from the
      // dialog flow. Same shape as the AssetUploadDialog suite's mock.
      pcPrepareUpload: async (input: { filePath: string }) => {
        const bytes = harness.fileBodies[input.filePath]
        if (!bytes) throw new Error('not found')
        return { sizeBytes: bytes.byteLength, mime: 'application/octet-stream', checksumSha256: 'a'.repeat(64), uploadToken: 'tok-readonly-00001' }
      },
      pcCancelUpload: async () => ({ cancelled: false }),
      pcUploadFile: async () => {
        harness.uploadCalls += 1
        if (harness.uploadFailuresLeft > 0) {
          harness.uploadFailuresLeft -= 1
          // The policy switch landed admin-side: the fresh capability read
          // that follows the refusal answers the NEW verdict.
          harness.caps = { ...harness.caps, canShare: false }
          throw Object.assign(new Error('policy refuses'), { code: 'pc_forbidden' })
        }
        return { asset: assetFixture({ id: `up-${harness.uploadCalls}`, status: 'active' }), published: true }
      },
      openFileDialog: async () => harness.dialogPaths.shift() ?? [],
      readFileBinary: async (path: string) => {
        const bytes = harness.fileBodies[path]
        if (!bytes) throw new Error('not found')
        return bytes
      },
      getFilePath: (file: File) => `/picked/${file.name}`,
      pcListAssets: async (input: Record<string, unknown>) => {
        if (input.view === 'trash') return { assets: [], canManage: false }
        return { assets: harness.assets.map((row) => ({ ...row })), nextCursor: undefined, canManage: false }
      },
      pcListFacts: async (input: Record<string, unknown>) => {
        const view = (input.view as 'active' | 'archived' | 'trash') ?? 'active'
        if (view !== 'active') return { items: [], nextCursor: undefined }
        return { items: harness.entries.map((entry) => ({ kind: 'entry', entry })), nextCursor: undefined }
      },
      pcGetEntry: async (input: Record<string, unknown>) => {
        const entry = entryById(input.entryId)
        if (!entry) throw Object.assign(new Error('gone'), { code: 'pc_not_found' })
        return { entry }
      },
      pcGetEntryVersion: async (input: Record<string, unknown>) => {
        const entry = entryById(input.entryId)
        if (!entry) throw Object.assign(new Error('gone'), { code: 'pc_not_found' })
        const version = typeof input.version === 'number' ? input.version : entry.version
        return { entry: { ...entry, version, body: `v${version} ${entry.body}` } }
      },
      pcListEntryVersions: async (input: Record<string, unknown>) => {
        const entry = entryById(input.entryId)
        if (!entry) throw Object.assign(new Error('gone'), { code: 'pc_not_found' })
        return { currentVersion: harness.currentEntryVersion, versions: harness.entryVersions.map((row) => ({ ...row })) }
      },
      pcGetAsset: async (input: Record<string, unknown>) => {
        return { asset: harness.assets.find((candidate) => candidate.id === input.assetId) ?? assetFixture({ id: String(input.assetId) }) }
      },
      pcTrashAsset: async (input: Record<string, unknown>) => {
        harness.trashCalls.push(input)
        if (harness.trashFailuresLeft > 0) {
          harness.trashFailuresLeft -= 1
          // The policy switch landed admin-side: the same read that follows
          // the refusal answers the NEW verdict (member can no longer write).
          harness.caps = { ...harness.caps, canShare: false }
          throw Object.assign(new Error('denied'), { code: 'pc_forbidden' })
        }
        return { asset: assetFixture({ id: String(input.assetId), status: 'trashed', trashedAt: at(0) }) }
      },
      pcSetConfirmed: async (input: Record<string, unknown>) => {
        return { asset: assetFixture({ id: String(input.assetId) }) }
      },
      pcRelatedEntries: async () => ({ related: [] }),
      pcCreateEntry: async (input: Record<string, unknown>) => {
        harness.createEntryCalls += 1
        void input
        if (harness.createEntryFailuresLeft > 0) {
          harness.createEntryFailuresLeft -= 1
          // The policy switch landed admin-side: the fresh capability read
          // that follows the refusal answers the NEW verdict.
          harness.caps = { ...harness.caps, canShare: false }
          throw Object.assign(new Error('policy refuses'), { code: 'pc_forbidden' })
        }
        return { entry: entryFixture({ id: 'e-new', revision: 1, version: 1 }) }
      },
    },
  })
  return harness
}

const AppProvider = AppShellProvider as unknown as (props: { children?: ReactElement; value?: unknown }) => ReactElement
const LayerProvider = DismissibleLayerProvider as unknown as (props: { children?: ReactElement }) => ReactElement
const TooltipWrapper = TooltipProvider as unknown as (props: { children?: ReactElement }) => ReactElement

function renderLibrary(harness: ReadOnlyHarness, space?: Record<string, unknown>) {
  const library = createElement(
    ProjectFileLibrary as unknown as (props: Record<string, unknown>) => React.ReactElement,
    { scope: SCOPE, active: true },
  )
  return render(createElement(
    AppProvider,
    { value: { isCompactMode: false } },
    createElement(
      LayerProvider,
      {},
      createElement(
        TooltipWrapper,
        {},
        createElement(
          I18nextProvider,
          { i18n },
          space
            ? createElement(SpaceProvider as unknown as (props: Record<string, unknown>) => React.ReactElement, { value: space }, library)
            : library,
        ),
      ),
    ),
  ))
}

/** The menu content renders inline under the inert dropdown stand-ins; this
 * helper just opens the row menu and waits for a READ item (download — the
 * preview item needs a previewable file name). */
async function openRowMenu(assetId: string) {
  fireEvent.click(screen.getByTestId(`pc-asset-menu-${assetId}`))
  await waitFor(() => expect(screen.getByTestId(`pc-asset-action-download-${assetId}`)).toBeTruthy())
}

beforeEach(async () => {
  toastCalls.length = 0
  resetProjectCapabilitiesCacheForTests()
  await i18n.changeLanguage('zh-Hans')
})
afterEach(cleanup)

describe('ProjectFileLibrary read-only face (POO-358 / PFC-05)', () => {
  it('a member of a managers-only project sees the light notice and NO write entries; browse/search/download stay', async () => {
    const harness = makeHarness()
    renderLibrary(harness)
    await waitFor(() => expect(screen.getByTestId('pc-list')).toBeTruthy())

    // The notice: the settings read-only bar's exact color/size language.
    expect(screen.getByTestId('pc-readonly-notice').textContent).toContain(i18n.t('projectContext.readOnlyNotice'))

    // Toolbar: search + the 「更多」 menu stay; upload hides, and the menu's
    // WRITE entries (新建事实 / 回收站) hide behind the same canShare gate
    // (POO-456) while the filter-type entries stay.
    expect(screen.getByTestId('pc-search')).toBeTruthy()
    expect(screen.queryByTestId('pc-upload-button')).toBeNull()
    expect(screen.getByTestId('pll-more-button')).toBeTruthy()
    expect(screen.queryByTestId('pll-more-new-fact')).toBeNull()
    expect(screen.queryByTestId('pll-more-trash')).toBeNull()
    expect(screen.getByTestId('pll-more-factsource')).toBeTruthy()

    // Row menu: preview/download/versions/fetch-local stay; replace /
    // fact-source confirm / delete hide; the bookmark hides.
    await openRowMenu('f-1')
    expect(screen.getByTestId(`pc-asset-action-download-f-1`)).toBeTruthy()
    expect(screen.getByTestId(`pc-asset-action-fetch-local-f-1`)).toBeTruthy()
    expect(screen.getByTestId(`pc-asset-action-versions-f-1`)).toBeTruthy()
    expect(screen.queryByTestId(`pc-asset-action-replace-f-1`)).toBeNull()
    expect(screen.queryByTestId(`pc-asset-action-confirm-f-1`)).toBeNull()
    expect(screen.queryByTestId(`pc-asset-action-delete-f-1`)).toBeNull()
    expect(screen.queryByTestId('pc-asset-bookmark-f-1')).toBeNull()
  })

  // POO-358 review fix (B2): the per-file retry on a FAILED row rides the
  // WRITE permission like every other mutation affordance.
  it('a FAILED row offers the per-file retry only when the viewer canShare; a read-only viewer sees none', async () => {
    const failedRow = assetFixture({
      id: 'f-fail',
      current: { ...assetFixture({ id: 'f-fail' }).current, processing: 'failed' },
    })

    const readOnly = makeHarness({ assets: [failedRow] })
    renderLibrary(readOnly)
    await waitFor(() => expect(screen.getByTestId('pc-asset-row-f-fail')).toBeTruthy())
    await openRowMenu('f-fail')
    expect(screen.queryByTestId('pc-asset-action-index-retry-f-fail')).toBeNull()
    expect(screen.getByTestId('pc-asset-action-versions-f-fail')).toBeTruthy()
    cleanup()

    const writable = makeHarness({ assets: [failedRow] })
    writable.caps = { ...writable.caps, canShare: true }
    renderLibrary(writable)
    await waitFor(() => expect(screen.getByTestId('pc-asset-row-f-fail')).toBeTruthy())
    await openRowMenu('f-fail')
    expect(screen.getByTestId('pc-asset-action-index-retry-f-fail')).toBeTruthy()
  })

  it('PFC-04 regression on the same mount: an everyone-editable member keeps the full write face', async () => {
    const harness = makeHarness()
    harness.caps = { ...harness.caps, canShare: true }
    renderLibrary(harness)
    await waitFor(() => expect(screen.getByTestId('pc-list')).toBeTruthy())

    expect(screen.queryByTestId('pc-readonly-notice')).toBeNull()
    expect(screen.getByTestId('pc-upload-button')).toBeTruthy()
    // POO-456: the write entries render in the 「更多」 menu.
    expect(screen.getByTestId('pll-more-new-fact')).toBeTruthy()
    expect(screen.getByTestId('pll-more-trash')).toBeTruthy()
    expect(screen.getByTestId('pc-asset-bookmark-f-1')).toBeTruthy()
    await openRowMenu('f-1')
    expect(screen.getByTestId(`pc-asset-action-replace-f-1`)).toBeTruthy()
    expect(screen.getByTestId(`pc-asset-action-confirm-f-1`)).toBeTruthy()
    expect(screen.getByTestId(`pc-asset-action-delete-f-1`)).toBeTruthy()
  })
})

describe('ProjectFileLibrary read-only face (POO-358 / PFC-06)', () => {
  it('no trash entry, the archived filter keeps working, and the fact detail is the pure reading face', async () => {
    const harness = makeHarness()
    renderLibrary(harness)
    // POO-456: fact rows render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await waitFor(() => expect(screen.getByTestId('pc-fact-row-entry-e-1')).toBeTruthy())

    // The trash entry stays write-gated (in the 「更多」 menu now); the
    // 已归档 entry stays as the menu's filter item.
    expect(screen.queryByTestId('pll-more-trash')).toBeNull()
    expect(screen.getByTestId('pll-more-archived')).toBeTruthy()

    // The fact row's quick menu is gone (archive/delete were its items).
    expect(screen.queryByTestId('pc-fact-menu-e-1')).toBeNull()

    // The detail: pure reading — history opens, edit/archive/delete hide.
    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-1'))
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail')).toBeTruthy())
    expect(screen.getByTestId('pc-fact-detail-title').textContent).toContain('定价口径')
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail-body')).toBeTruthy())
    expect(screen.queryByTestId('pc-fact-detail-edit')).toBeNull()
    expect(screen.queryByTestId('pc-fact-detail-archive')).toBeNull()
    expect(screen.queryByTestId('pc-fact-detail-delete')).toBeNull()
    expect(screen.getByTestId('pc-fact-detail-history')).toBeTruthy()

    // History reads fine and carries NO restore buttons.
    fireEvent.click(screen.getByTestId('pc-fact-detail-history'))
    await waitFor(() => expect(screen.getByTestId('pc-entry-history-overlay')).toBeTruthy())
    expect(screen.getByTestId('pc-entry-history-popover').textContent).toContain(i18n.t('projectContext.entry.historyTitle'))
    expect(screen.queryByTestId('pc-entry-history-restore-1')).toBeNull()
  })
})

describe('ProjectFileLibrary policy convergence (POO-358 / PFC-09 + PFC-10)', () => {
  it('PFC-09 (review fix B3): a pc_forbidden write on a STALE everyone answer refetches the capabilities; the refreshed verdict flips the page read-only with the POLICY copy', async () => {
    const harness = makeHarness()
    // The true stale state: this page's capability snapshot still says
    // everyone-editable (canShare=true) while the server has already
    // switched to managers-only — the refusal is the FIRST signal, no local
    // policy snapshot involved.
    harness.caps = { ...harness.caps, canShare: true }
    harness.trashFailuresLeft = 1
    renderLibrary(harness)
    await waitFor(() => expect(screen.getByTestId('pc-upload-button')).toBeTruthy())
    const capabilitiesBeforeDelete = harness.listCapabilitiesCalls

    // The member clicks delete: the confirm opens (the stale canShare still
    // offers the entry), the server answers pc_forbidden.
    fireEvent.click(screen.getByTestId('pc-asset-menu-f-1'))
    fireEvent.click(screen.getByTestId('pc-asset-action-delete-f-1'))
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))

    // Review round 2 (必改 2): the dialog copy is judged from the REFRESHED
    // answer — this space is writable (no committed-space context reads as
    // not-read-only), so member+!canShare names the PRECISE policy, never
    // the generic no-permission line.
    await waitFor(() => {
      expect(screen.getByTestId('confirm-dialog-error').textContent).toContain(i18n.t('projectContext.errors.fileEditPolicyForbidden'))
    })
    // PFC-09 convergence: the unconditional invalidation forced a FRESH
    // capability read, and its canShare=false answer took the write entries
    // away and put the POLICY notice up — no remount, no reload, and NOT the
    // generic no-permission face (no pc-error banner: the re-read itself
    // succeeded).
    await waitFor(() => expect(screen.queryByTestId('pc-upload-button')).toBeNull())
    expect(harness.listCapabilitiesCalls).toBeGreaterThan(capabilitiesBeforeDelete)
    await waitFor(() => expect(screen.getByTestId('pc-readonly-notice')).toBeTruthy())
    expect(screen.getByTestId('pc-readonly-notice').textContent).toContain(i18n.t('projectContext.readOnlyNotice'))
    expect(screen.queryByTestId('pc-error')).toBeNull()
    // The refreshed read-only face hides the rest of the write affordances
    // (POO-456: the menu's write entries with them).
    expect(screen.queryByTestId('pll-more-new-fact')).toBeNull()
    expect(screen.queryByTestId('pll-more-trash')).toBeNull()
    expect(screen.queryByTestId('pc-asset-bookmark-f-1')).toBeNull()
  })

  // Review round 2 (必改 2 contrast + N1): the SAME refusal in a READ-ONLY
  // enterprise space keeps the GENERIC copy — the refreshed answer says
  // member+!canShare, but the space-level read-only must never be labeled
  // 仅管理员可编辑, and the policy notice never shows (N1).
  it('a pc_forbidden write in a READ-ONLY enterprise space keeps the generic copy and never shows the policy notice', async () => {
    const harness = makeHarness()
    harness.caps = { ...harness.caps, canShare: true }
    harness.trashFailuresLeft = 1
    renderLibrary(harness, {
      accountId: 'acct-readonly-space',
      activeProductSpaceId: 'ps-1',
      activeProductSpace: { id: 'ps-1', kind: 'enterprise', accessMode: 'read_only', name: 'Read-only space' },
      productSpaces: [],
      allProductSpaces: [],
      personalProductSpaceId: 'ps-personal',
      productSpaceContextKey: 'acct-readonly-space|ps-1',
      contextVersion: 1,
      pendingSwitch: null,
      onSelectProductSpace: () => {},
      onConfirmStopAndSwitch: () => {},
      onRetryFailedStops: () => {},
      onRetryTargetLoad: () => {},
      onCancelSwitch: () => {},
      onDismissTargetAccessLost: () => {},
      onStopSwitchExecution: () => {},
    })
    await waitFor(() => expect(screen.getByTestId('pc-upload-button')).toBeTruthy())
    // N1 sanity on the pre-refusal stale face: member + canShare=true shows
    // no notice even before anything fails.
    expect(screen.queryByTestId('pc-readonly-notice')).toBeNull()

    fireEvent.click(screen.getByTestId('pc-asset-menu-f-1'))
    fireEvent.click(screen.getByTestId('pc-asset-action-delete-f-1'))
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))

    // The refreshed verdict (member + !canShare) does NOT name the policy:
    // the read-only space's remedy is the space, not the project setting.
    await waitFor(() => {
      expect(screen.getByTestId('confirm-dialog-error').textContent).toContain(i18n.t('projectContext.errors.forbidden'))
    })
    expect(screen.getByTestId('confirm-dialog-error').textContent).not.toContain(i18n.t('projectContext.errors.fileEditPolicyForbidden'))
    // The write entries still hide (the server's own canShare bit), but the
    // POLICY notice stays absent (N1).
    await waitFor(() => expect(screen.queryByTestId('pc-upload-button')).toBeNull())
    expect(screen.queryByTestId('pc-readonly-notice')).toBeNull()
  })

  // Review round 3 (R1): the UPLOAD dialog path — a stale-everyone upload
  // refused with pc_forbidden shows the PRECISE policy copy in the dialog
  // face while the page behind flips read-only (write-through).
  it('R1: a refused UPLOAD shows the precise policy copy in the dialog and flips the page read-only', async () => {
    const harness = makeHarness()
    harness.caps = { ...harness.caps, canShare: true }
    harness.uploadFailuresLeft = 1
    renderLibrary(harness)
    await waitFor(() => expect(screen.getByTestId('pc-upload-button')).toBeTruthy())

    // Open the upload dialog and prepare a small file (real pick machinery).
    fireEvent.click(screen.getByTestId('pc-upload-button'))
    await waitFor(() => expect(screen.getByTestId('pc-upload-form')).toBeTruthy())
    harness.dialogPaths.push(['/tmp/late-upload.md'])
    harness.fileBodies['/tmp/late-upload.md'] = new TextEncoder().encode('# late upload')
    fireEvent.click(screen.getByTestId('pc-upload-pick'))
    await screen.findByTestId('pc-upload-file-summary')

    const capabilitiesBeforeUpload = harness.listCapabilitiesCalls
    fireEvent.click(screen.getByTestId('pc-upload-submit'))

    // The dialog face names the POLICY, never the generic no-permission line.
    const dialogError = await screen.findByTestId('pc-upload-error')
    await waitFor(() => expect(dialogError.textContent).toContain(i18n.t('projectContext.errors.fileEditPolicyForbidden')))
    expect(dialogError.textContent).not.toContain(i18n.t('projectContext.errors.forbidden'))
    // The refusal forced a FRESH capability read, and its canShare=false
    // answer flipped the page behind the dialog — no reload.
    expect(harness.listCapabilitiesCalls).toBeGreaterThan(capabilitiesBeforeUpload)
    await waitFor(() => expect(screen.queryByTestId('pc-upload-button')).toBeNull())
    expect(screen.getByTestId('pc-readonly-notice')).toBeTruthy()
  })

  // Review round 3 (R1): the REPLACE dialog path — same judgment, same flip.
  it('R1: a refused REPLACE shows the precise policy copy in the dialog and flips the page read-only', async () => {
    const harness = makeHarness()
    harness.caps = { ...harness.caps, canShare: true }
    harness.uploadFailuresLeft = 1
    renderLibrary(harness)
    await waitFor(() => expect(screen.getByTestId('pc-upload-button')).toBeTruthy())

    fireEvent.click(screen.getByTestId('pc-asset-menu-f-1'))
    fireEvent.click(screen.getByTestId('pc-asset-action-replace-f-1'))
    await waitFor(() => expect(screen.getByTestId('pc-replace-dialog')).toBeTruthy())
    harness.dialogPaths.push(['/tmp/replacement.md'])
    harness.fileBodies['/tmp/replacement.md'] = new TextEncoder().encode('# replacement')
    fireEvent.click(screen.getByTestId('pc-replace-pick'))
    await screen.findByTestId('pc-replace-file-summary')

    fireEvent.click(screen.getByTestId('pc-replace-submit'))

    const dialogError = await screen.findByTestId('pc-replace-error')
    await waitFor(() => expect(dialogError.textContent).toContain(i18n.t('projectContext.errors.fileEditPolicyForbidden')))
    await waitFor(() => expect(screen.queryByTestId('pc-upload-button')).toBeNull())
    expect(screen.getByTestId('pc-readonly-notice')).toBeTruthy()
  })

  // Review round 4 (缺陷 1+2): the CREATE-FACT save path — the last write
  // path off the classifier. A stale-everyone member opens 新建事实, saves,
  // and the pc_forbidden shows the PRECISE policy copy in the drawer while
  // the page behind flips read-only.
  it('a refused CREATE-FACT save shows the precise policy copy in the editor and flips the page read-only', async () => {
    const harness = makeHarness()
    harness.caps = { ...harness.caps, canShare: true }
    harness.createEntryFailuresLeft = 1
    renderLibrary(harness)
    await waitFor(() => expect(screen.getByTestId('pc-upload-button')).toBeTruthy())

    // Open the 新建事实 editor (POO-456: the 「更多」 menu entry) and fill
    // title + body.
    fireEvent.click(screen.getByTestId('pll-more-new-fact'))
    await waitFor(() => expect(screen.getByTestId('pc-entry-editor')).toBeTruthy())
    fireEvent.change(screen.getByTestId('pc-entry-title-input'), { target: { value: '新事实' } })
    fireEvent.change(screen.getByTestId('pc-entry-body-input'), { target: { value: '内容正文' } })

    const capabilitiesBeforeSave = harness.listCapabilitiesCalls
    fireEvent.click(screen.getByTestId('pc-entry-save'))

    // The editor's error face names the POLICY, never the generic
    // no-permission facts copy.
    const editorError = await screen.findByTestId('pc-entry-error')
    await waitFor(() => expect(editorError.textContent).toContain(i18n.t('projectContext.errors.fileEditPolicyForbidden')))
    expect(editorError.textContent).not.toContain(i18n.t('projectContext.errors.forbidden'))
    // The refusal forced a FRESH capability read, and its canShare=false
    // answer flipped the page behind the editor — no reload.
    expect(harness.createEntryCalls).toBe(1)
    expect(harness.listCapabilitiesCalls).toBeGreaterThan(capabilitiesBeforeSave)
    await waitFor(() => expect(screen.queryByTestId('pc-upload-button')).toBeNull())
    expect(screen.getByTestId('pc-readonly-notice')).toBeTruthy()
  })

  // Review round 4 (缺陷 5): the EMPTY state for a viewer without the write
  // permission is neutral — no upload/distill guidance, no write controls.
  it('the read-only empty state carries the neutral hint and NO write-guidance controls', async () => {
    const harness = makeHarness({ assets: [], entries: [] })
    renderLibrary(harness)
    await waitFor(() => expect(screen.getByTestId('pc-empty')).toBeTruthy())

    expect(screen.getByTestId('pc-empty').textContent).toContain(i18n.t('projectContext.library.emptyHintMergedReadOnly'))
    expect(screen.getByTestId('pc-empty').textContent).not.toContain(i18n.t('projectContext.library.emptyHintMerged'))
    expect(screen.queryByTestId('pc-empty-upload')).toBeNull()
    expect(screen.queryByTestId('pc-empty-new-fact')).toBeNull()
    cleanup()

    // Writable regression guard: the same empty library for a canShare
    // viewer keeps the upload/distill guidance and its two entry buttons.
    const writable = makeHarness({ assets: [], entries: [] })
    writable.caps = { ...writable.caps, canShare: true }
    renderLibrary(writable)
    await waitFor(() => expect(screen.getByTestId('pc-empty')).toBeTruthy())
    // POO-456: the empty card reads the files-scope hint keys (POO-454 owns
    // their values) and offers ONLY the upload entry — 新建事实 lives in the
    // 「更多」 menu.
    expect(screen.getByTestId('pc-empty').textContent).toContain(i18n.t('projectContext.library.emptyHint'))
    expect(screen.getByTestId('pc-empty-upload')).toBeTruthy()
    expect(screen.queryByTestId('pc-empty-new-fact')).toBeNull()
    expect(screen.getByTestId('pll-more-new-fact')).toBeTruthy()
  })

  it('PFC-10: invalidation + refetch on the SAME mount restores the write entries when the policy returns to everyone', async () => {
    const harness = makeHarness()
    // The stale verdict: policy everyone, but the cached snapshot still says
    // canShare=false (the managers-only window just ended).
    harness.caps = { ...harness.caps, canShare: false }
    renderLibrary(harness)
    await waitFor(() => expect(screen.getByTestId('pc-list')).toBeTruthy())
    expect(screen.queryByTestId('pc-upload-button')).toBeNull()

    // The admin switched the policy back; the next capability read says so.
    harness.caps = { ...harness.caps, canShare: true }
    act(() => {
      invalidateProjectCapabilities(SCOPE)
    })
    await waitFor(() => expect(screen.getByTestId('pc-upload-button')).toBeTruthy())
    expect(screen.queryByTestId('pc-readonly-notice')).toBeNull()
    expect(screen.getByTestId('pc-asset-bookmark-f-1')).toBeTruthy()
  })

  // POO-358 review fix (M3): a viewer who lost the write permission while
  // sitting INSIDE the trash view falls back to the list face — no restore
  // buttons, no trash chrome, the read-only notice instead.
  it('M3: losing canShare inside the trash view falls back to the read-only list face', async () => {
    const harness = makeHarness()
    harness.caps = { ...harness.caps, canShare: true }
    renderLibrary(harness)
    await waitFor(() => expect(screen.getByTestId('pc-upload-button')).toBeTruthy())

    // Enter the trash view while still writable (POO-456: the 「更多」 menu).
    fireEvent.click(screen.getByTestId('pll-more-trash'))
    await waitFor(() => expect(screen.getByTestId('pc-library-trash')).toBeTruthy())
    expect(screen.getByTestId('pc-trash-kind-files')).toBeTruthy()

    // The policy flips under us; the store invalidation + refetch lands the
    // new verdict on the same mount.
    harness.caps = { ...harness.caps, canShare: false }
    act(() => {
      invalidateProjectCapabilities(SCOPE)
    })

    // The trash UI is gone — the list face with the policy notice shows.
    await waitFor(() => expect(screen.queryByTestId('pc-library-trash')).toBeNull())
    expect(screen.queryByTestId('pc-trash-kind-files')).toBeNull()
    expect(screen.getByTestId('pc-readonly-notice')).toBeTruthy()
    expect(screen.getByTestId('pc-readonly-notice').textContent).toContain(i18n.t('projectContext.readOnlyNotice'))
    // The write affordances stay gone in the fallback face.
    expect(screen.queryByTestId('pc-upload-button')).toBeNull()
    expect(screen.queryByTestId('pll-more-trash')).toBeNull()
  })
})
