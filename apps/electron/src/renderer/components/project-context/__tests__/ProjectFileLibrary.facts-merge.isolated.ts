import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import type { ReactElement } from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { PcAssetDto, PcEntryDto } from '@polo-ai/shared/protocol'
import { fileURLToPath } from 'node:url'

/**
 * POO-328: the MERGED library (ProjectFileLibrary) — the facts page merged
 * into the files page. This suite carries the coverage of the deleted
 * ProjectFactsPane.isolated.ts (POO-261 C4's eight cases, re-targeted) plus
 * the POO-328 Proof checklist: the D3 request matrix, the shared search, the
 * watermark-merged order and its two-source 加载更多, the archived view +
 * unarchive, the facts trash page (restore + purge), wide/compact detail,
 * both jump paths (on-page target and the direct-fetch fallback), the
 * min-w-0 list column (D9), the row quick menu and 新建事实.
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
// The @polo-ai/ui barrel pulls react-pdf (Vite's ?url pipeline) — replace it
// with inert stand-ins that carry the REAL classification module (same shape
// as ProjectFileLibrary.interaction.isolated).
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
// Row quick menu renders through Radix dropdowns — inert stand-ins keep the
// items in the DOM (same trick as the sibling interaction suites).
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
const { TooltipProvider } = await import('@polo-ai/ui')
// POO-368 U4 handoff: the SWR caches are MODULE-level and deliberately live
// across unmounts — every suite must start from a clean cache or rows from a
// previous test bleed into the next (the 8-fail baseline this fixed).
const { __resetProjectListCachesForTests } = await import('../useProjectAssets')
const { __resetProjectFactsCacheForTests } = await import('../useProjectFacts')
const { ProjectFileLibrary } = await import('../ProjectFileLibrary')

const SCOPE = { workspaceId: 'ws-merge', productSpaceId: 'ps-1', projectId: 'pj-1' }

const T0 = Date.parse('2026-12-01T00:00:00.000Z')
const HOUR = 3_600_000
const at = (hoursAgo: number) => new Date(T0 - hoursAgo * HOUR).toISOString()

function entrySummaryFixture(hoursAgo: number, overrides: Record<string, unknown> = {}): PcEntryDto {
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
    createdAt: at(hoursAgo + 1),
    lastEditedById: 'user-a',
    lastEditedByName: 'Alice',
    lastEditedAt: at(hoursAgo),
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

function assetFixture(partial: Partial<PcAssetDto> & { id: string; updatedAt?: string }): PcAssetDto {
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

interface MergeHarness {
  assets: PcAssetDto[]
  assetsCursor: string | null
  entries: PcEntryDto[]
  archivedEntries: PcEntryDto[]
  trashedEntries: PcEntryDto[]
  entriesCursor: string | null
  listAssetsCalls: Array<Record<string, unknown>>
  listFactsCalls: Array<Record<string, unknown>>
  listFactsFailuresLeft: number
  getEntryCalls: Array<Record<string, unknown>>
  archiveCalls: Array<Record<string, unknown>>
  deleteCalls: Array<Record<string, unknown>>
  restoreEntryCalls: Array<Record<string, unknown>>
  unarchiveCalls: Array<Record<string, unknown>>
  createCalls: Array<Record<string, unknown>>
  listAssetsFailuresLeft: number
}

function makeHarness(overrides: Partial<MergeHarness> = {}): MergeHarness {
  const harness: MergeHarness = {
    assets: [
      assetFixture({ id: 'f-new', updatedAt: at(2) }),
      assetFixture({ id: 'f-old', updatedAt: at(9) }),
    ],
    assetsCursor: null,
    entries: [
      entrySummaryFixture(1, { id: 'e-new' }),
      entrySummaryFixture(4, { id: 'e-mid', title: '验收口径' }),
      entrySummaryFixture(12, { id: 'e-old' }),
    ],
    archivedEntries: [entrySummaryFixture(20, { id: 'e-arch', status: 'archived', archivedAt: at(19), title: '历史口径' })],
    trashedEntries: [entrySummaryFixture(30, { id: 'e-trash', status: 'trashed', trashedAt: at(29), trashExpiresAt: at(-720), title: '废弃口径' })],
    entriesCursor: null,
    listAssetsCalls: [],
    listFactsCalls: [],
    listFactsFailuresLeft: 0,
    getEntryCalls: [],
    archiveCalls: [],
    deleteCalls: [],
    restoreEntryCalls: [],
    unarchiveCalls: [],
    createCalls: [],
    listAssetsFailuresLeft: 0,
    ...overrides,
  }
  const entryById = (id: unknown) =>
    [...harness.entries, ...harness.archivedEntries, ...harness.trashedEntries].find((candidate) => candidate.id === id)
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      // POO-358: this suite drives the WRITE flows (create/archive/trash/
      // restore) — it runs as a member of an everyone-editable project
      // (canShare true). The read-only member face has its own suite
      // (ProjectFileLibrary.read-only.isolated.ts).
      pcListCapabilities: async () => ({ featureEnabled: true, role: 'member', canManage: false, canShare: true, library: { status: 'ready' }, limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 } }),
      // POO-385 F10: useBatchUpload subscribes on mount — this suite never
      // drives batch uploads, so an unsubscribe-only stub suffices.
      onPcUploadProgress: () => () => {},
      pcListAssets: async (input: Record<string, unknown>) => {
        harness.listAssetsCalls.push(input)
        if (input.view === 'trash') return { assets: [], canManage: false }
        if (harness.listAssetsFailuresLeft > 0) {
          harness.listAssetsFailuresLeft -= 1
          throw Object.assign(new Error('down'), { code: 'pc_service_unavailable' })
        }
        const q = typeof input.q === 'string' ? input.q.toLowerCase() : null
        const factSource = typeof input.factSource === 'string' ? input.factSource : null
        const processing = typeof input.processing === 'string' ? input.processing : null
        let pool = harness.assets.filter((asset) => asset.status === 'active')
        if (q) pool = pool.filter((asset) => asset.name.toLowerCase().includes(q))
        if (factSource === 'true') pool = pool.filter((asset) => asset.current.confirmedAt !== null)
        if (processing) pool = pool.filter((asset) => asset.current.processing === processing)
        pool = [...pool].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
        const offset = typeof input.cursor === 'number' ? input.cursor : 0
        return { assets: pool.slice(offset, offset + 50), nextCursor: harness.assetsCursor ?? undefined, canManage: false }
      },
      pcListFacts: async (input: Record<string, unknown>) => {
        harness.listFactsCalls.push(input)
        if (harness.listFactsFailuresLeft > 0) {
          harness.listFactsFailuresLeft -= 1
          throw Object.assign(new Error('down'), { code: 'pc_service_unavailable' })
        }
        const view = (input.view as 'active' | 'archived' | 'trash') ?? 'active'
        const q = typeof input.q === 'string' ? input.q.toLowerCase() : ''
        const kind = (input.kind as 'all' | 'entries' | 'files' | undefined) ?? 'all'
        const byQ = (entry: PcEntryDto) => !q || entry.title.toLowerCase().includes(q)
        const items: Array<Record<string, unknown>> = []
        if (view === 'active') {
          if (kind === 'all' || kind === 'entries') {
            for (const entry of harness.entries) if (byQ(entry)) items.push({ kind: 'entry', entry })
          }
          if (kind === 'all' || kind === 'files') {
            for (const asset of harness.assets) {
              if (asset.current.confirmedAt === null) continue
              if (q && !asset.name.toLowerCase().includes(q)) continue
              items.push({ kind: 'asset', asset, markedByName: 'Alice', markedAt: asset.current.confirmedAt })
            }
          }
          items.sort((a, b) => {
            const at2 = a.kind === 'entry' ? Date.parse((a.entry as PcEntryDto).lastEditedAt) : Date.parse((a.asset as PcAssetDto).updatedAt)
            const bt = b.kind === 'entry' ? Date.parse((b.entry as PcEntryDto).lastEditedAt) : Date.parse((b.asset as PcAssetDto).updatedAt)
            return bt - at2
          })
        } else {
          const status = view === 'archived' ? 'archived' : 'trashed'
          const pool = status === 'archived' ? harness.archivedEntries : harness.trashedEntries
          for (const entry of pool) if (byQ(entry)) items.push({ kind: 'entry', entry })
        }
        return { items, nextCursor: harness.entriesCursor ?? undefined }
      },
      pcGetEntry: async (input: Record<string, unknown>) => {
        harness.getEntryCalls.push(input)
        const entry = entryById(input.entryId)
        if (!entry) throw Object.assign(new Error('gone'), { code: 'pc_not_found' })
        return { entry }
      },
      pcGetAsset: async (input: Record<string, unknown>) => {
        return { asset: harness.assets.find((candidate) => candidate.id === input.assetId) ?? assetFixture({ id: String(input.assetId) }) }
      },
      pcArchiveEntry: async (input: Record<string, unknown>) => {
        harness.archiveCalls.push(input)
        const entry = entryById(input.entryId)
        return { entry: { ...entry!, status: 'archived', archivedAt: at(0) } as PcEntryDto }
      },
      pcUnarchiveEntry: async (input: Record<string, unknown>) => {
        harness.unarchiveCalls.push(input)
        const entry = entryById(input.entryId)
        return { entry: { ...entry!, status: 'active', archivedAt: null } as PcEntryDto }
      },
      pcDeleteEntry: async (input: Record<string, unknown>) => {
        harness.deleteCalls.push(input)
        const entry = entryById(input.entryId)
        return { entry: { ...entry!, status: 'trashed', trashedAt: at(0), trashExpiresAt: at(-720) } as PcEntryDto }
      },
      pcRestoreEntry: async (input: Record<string, unknown>) => {
        harness.restoreEntryCalls.push(input)
        const entry = entryById(input.entryId)
        return { entry: { ...entry!, status: 'active', trashedAt: null, trashExpiresAt: null } as PcEntryDto }
      },
      pcCreateEntry: async (input: Record<string, unknown>) => {
        harness.createCalls.push(input)
        const typed = input.input as { title: string; body: string }
        return { entry: entrySummaryFixture(0, { id: 'e-new-created', title: typed.title, body: typed.body, bodyPreview: typed.body, revision: 1, version: 1 }) }
      },
      pcRelatedEntries: async () => ({ related: [] }),
    },
  })
  return harness
}

const AppProvider = AppShellProvider as unknown as (props: { children?: ReactElement; value?: unknown }) => ReactElement
const LayerProvider = DismissibleLayerProvider as unknown as (props: { children?: ReactElement }) => ReactElement
const TooltipWrapper = TooltipProvider as unknown as (props: { children?: ReactElement }) => ReactElement

function libraryElement(harness: MergeHarness, options: { isCompactMode?: boolean; initialEntryId?: { id: string } | null; onInitialEntryConsumed?: () => void } = {}) {
  return createElement(
    AppProvider,
    { value: { isCompactMode: options.isCompactMode ?? false } },
    createElement(
      LayerProvider,
      {},
      createElement(
        TooltipWrapper,
        {},
        createElement(
          I18nextProvider,
          { i18n },
          createElement(ProjectFileLibrary as unknown as (props: Record<string, unknown>) => React.ReactElement, {
            scope: SCOPE,
            active: true,
            ...(options.initialEntryId !== undefined ? { initialEntryId: options.initialEntryId } : {}),
            ...(options.onInitialEntryConsumed ? { onInitialEntryConsumed: options.onInitialEntryConsumed } : {}),
          }),
        ),
      ),
    ),
  )
}

function renderLibrary(harness: MergeHarness, options: { isCompactMode?: boolean; initialEntryId?: { id: string } | null; onInitialEntryConsumed?: () => void } = {}) {
  return render(libraryElement(harness, options))
}

const rowIds = () => Array.from(document.querySelectorAll('[data-testid="pc-list"] > [data-testid]'))
  .map((el) => (el.getAttribute('data-testid') ?? ''))

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(async () => {
  toastCalls.length = 0
  __resetProjectListCachesForTests()
  __resetProjectFactsCacheForTests()
  await i18n.changeLanguage('zh-Hans')
})
afterEach(cleanup)

describe('ProjectFileLibrary × 类型筛选落请求（POO-456 两视图矩阵）', () => {
  it('资料（默认）：文件请求不带 factSource、事实 hook 不发请求，列表只有文件行；切「事实」只发事实请求且只有条目行（不混排）', async () => {
    const harness = makeHarness()
    renderLibrary(harness)

    await screen.findByTestId('pc-asset-row-f-new')
    expect(screen.getByTestId('pc-asset-row-f-old')).toBeTruthy()
    expect(harness.listAssetsCalls.at(-1)).toMatchObject({ workspaceId: 'ws-merge', view: 'active' })
    expect(harness.listAssetsCalls.at(-1)?.factSource).toBeUndefined()
    // POO-456 收一层: the default 资料 view does not need entries — the
    // facts hook stays idle (no requests at all).
    expect(harness.listFactsCalls).toHaveLength(0)
    // 不混排: files only, newest first.
    expect(rowIds()).toEqual(['pc-asset-row-f-new', 'pc-asset-row-f-old'])

    // 事实: one facts request (kind entries); the list flips to entries ONLY.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await waitFor(() => expect(harness.listFactsCalls.at(-1)).toMatchObject({ view: 'active', kind: 'entries', limit: 50 }))
    await screen.findByTestId('pc-fact-row-entry-e-new')
    expect(screen.getByTestId('pc-fact-row-entry-e-mid')).toBeTruthy()
    expect(screen.getByTestId('pc-fact-row-entry-e-old')).toBeTruthy()
    expect(screen.queryByTestId('pc-asset-row-f-new')).toBeNull()
    expect(rowIds()).toEqual(['pc-fact-row-entry-e-new', 'pc-fact-row-entry-e-mid', 'pc-fact-row-entry-e-old'])
  })

  it('「仅看事实源」菜单项：开=factSource=true 文件视图、关=回资料（POO-368 规则 07 的线参数原样）', async () => {
    const harness = makeHarness()
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-f-new')
    // POO-456: the default 资料 view never asks the facts hook.
    expect(harness.listFactsCalls).toHaveLength(0)

    // POO-368 rule 07: the retired 事实源文件 chip rides the SAME wire param
    // — POO-456 moves the entry into the 「更多」 menu (copy unchanged).
    const toggle = screen.getByTestId('pll-more-factsource')
    expect(toggle.textContent).toContain(i18n.t('projectContext.library.factSourceOnly'))

    fireEvent.click(toggle)
    await waitFor(() => expect(harness.listAssetsCalls.at(-1)).toMatchObject({ factSource: 'true' }))
    // The fixture has no confirmed files — the files-only face is the filtered empty one.
    await waitFor(() => expect(screen.getByTestId('pc-empty-filtered')).toBeTruthy())
    expect(harness.listFactsCalls).toHaveLength(0)

    // OFF returns to 资料 — the factSource wire param clears and the plain
    // files view returns.
    fireEvent.click(screen.getByTestId('pll-more-factsource'))
    await waitFor(() => expect(harness.listAssetsCalls.at(-1)?.factSource).toBeUndefined())
    expect(screen.getByTestId('pll-kind-files').getAttribute('aria-pressed')).toBe('true')
    await screen.findByTestId('pc-asset-row-f-new')
    expect(screen.queryByTestId('pc-fact-row-entry-e-new')).toBeNull()
  })

  it('「仅看事实源」菜单项在事实视图同样可达；已归档视图收起整个 chip 行（POO-368 规则 07 + POO-456）', async () => {
    const harness = makeHarness()
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-f-new')
    expect(screen.getByTestId('pll-more-factsource')).toBeTruthy()

    // 事实 view: the chip pair flips (the menu item stays reachable).
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await waitFor(() => expect(screen.getByTestId('pc-fact-row-entry-e-new')).toBeTruthy())
    expect(screen.getByTestId('pll-more-factsource')).toBeTruthy()
    expect(screen.queryByTestId('pc-filter-factsonly')).toBeNull()

    // Clicking it from the facts view lands on the factSource FILES view.
    fireEvent.click(screen.getByTestId('pll-more-factsource'))
    await waitFor(() => expect(harness.listAssetsCalls.at(-1)).toMatchObject({ factSource: 'true' }))
    expect(screen.queryByTestId('pc-fact-row-entry-e-new')).toBeNull()

    // The archived view (reached from the 「更多」 menu) swaps the chip row
    // for the production bar with only the pressed 已归档 toggle.
    fireEvent.click(screen.getByTestId('pll-more-archived'))
    await waitFor(() => expect(screen.getByTestId('pc-fact-row-entry-e-arch')).toBeTruthy())
    expect(screen.queryByTestId('pll-kind-row')).toBeNull()
    expect(screen.queryByTestId('pc-filter-factsonly')).toBeNull()
    expect(screen.getByTestId('pc-facts-view-archived').getAttribute('aria-pressed')).toBe('true')
  })

  it('事实：只发事实请求；状态收窄只进文件请求（「更多」菜单），事实视图不挂状态', async () => {
    const harness = makeHarness({
      assets: [assetFixture({ id: 'f-fail', updatedAt: at(2), current: { version: 1, sizeBytes: 10, mime: 'text/html', checksumSha256: null, createdAt: at(10), createdById: 'user-a', processing: 'failed', confirmedAt: null, confirmedByUserId: null } as PcAssetDto['current'] })],
    })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-f-fail')

    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await waitFor(() => expect(harness.listFactsCalls.at(-1)).toMatchObject({ kind: 'entries' }))
    await waitFor(() => expect(screen.getByTestId('pc-fact-row-entry-e-new')).toBeTruthy())
    const factsCalls = harness.listFactsCalls.length
    const assetsCalls = harness.listAssetsCalls.length
    // The status chips are hidden under 事实 (the whole chip row is the
    // 资料|事实 pair now).
    expect(screen.queryByTestId('pc-status-filter-failed')).toBeNull()
    await act(async () => { await sleep(60) })
    expect(harness.listFactsCalls.length).toBe(factsCalls)
    expect(harness.listAssetsCalls.length).toBe(assetsCalls)

    // Back to 资料: a 「更多」 status narrow re-keys the FILES request only —
    // the facts hook goes idle (no entries under a status).
    fireEvent.click(screen.getByTestId('pll-kind-files'))
    await screen.findByTestId('pc-asset-row-f-fail')
    fireEvent.click(screen.getByTestId('pll-more-failed'))
    await waitFor(() => expect(harness.listAssetsCalls.at(-1)).toMatchObject({ processing: 'failed' }))
    await waitFor(() => expect(screen.getByTestId('pc-asset-row-f-fail')).toBeTruthy())
    expect(screen.queryByTestId('pc-fact-row-entry-e-new')).toBeNull()
    expect(harness.listFactsCalls.length).toBe(factsCalls)
  })
})

describe('ProjectFileLibrary × 搜索与各视图加载更多（POO-328 D5 + POO-456 两视图）', () => {
  it('一个搜索框同时写进两个 hook（各自防抖落 wire），事实视图只显示条目行', async () => {
    const harness = makeHarness()
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-f-new')
    // POO-456: search feeds both hooks from the 事实 view (the facts hook is
    // active there; the assets hook stays enabled for the flip-back).
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-new')
    const assetsBase = harness.listAssetsCalls.length
    const factsBase = harness.listFactsCalls.length

    fireEvent.change(screen.getByTestId('pc-search'), { target: { value: '验收' } })
    await act(async () => { await sleep(80) })
    expect(harness.listAssetsCalls.length).toBe(assetsBase)
    expect(harness.listFactsCalls.length).toBe(factsBase)
    await act(async () => { await sleep(400) })
    expect(harness.listAssetsCalls.at(-1)).toMatchObject({ q: '验收' })
    expect(harness.listFactsCalls.at(-1)).toMatchObject({ q: '验收' })
    // The entry whose title carries the word survives the fixture's q filter
    // — and the list stays entries-only (不混排).
    await waitFor(() => expect(screen.getByTestId('pc-fact-row-entry-e-mid')).toBeTruthy())
    expect(screen.queryByTestId('pc-asset-row-f-new')).toBeNull()
    expect(screen.queryByTestId('pc-fact-row-entry-e-new')).toBeNull()
  })

  it('资料视图：加载更多续取文件页（cursor 透传；事实 hook 保持停用）', async () => {
    const harness = makeHarness({ assetsCursor: 'cursor-a', entriesCursor: 'cursor-f' })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-f-new')
    expect(screen.getByTestId('pc-asset-row-f-old')).toBeTruthy()

    // Files only, newest first, and 加载更多 rides the assets wire alone.
    expect(rowIds()).toEqual(['pc-asset-row-f-new', 'pc-asset-row-f-old', 'pc-load-more'])
    const assetsCalls = harness.listAssetsCalls.length
    const factsCalls = harness.listFactsCalls.length

    fireEvent.click(screen.getByTestId('pc-load-more'))
    await waitFor(() => expect(harness.listAssetsCalls.length).toBe(assetsCalls + 1))
    expect(harness.listAssetsCalls.at(-1)?.cursor).toBe('cursor-a')
    await act(async () => { await sleep(60) })
    expect(harness.listFactsCalls.length).toBe(factsCalls)
  })

  it('事实视图：加载更多续取条目页（cursor 透传；文件请求不跟）', async () => {
    const harness = makeHarness({
      assets: [assetFixture({ id: 'f-new', updatedAt: at(2) }), assetFixture({ id: 'f-deep', updatedAt: at(15) })],
      entriesCursor: 'cursor-f',
    })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-f-new')

    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-new')
    // Entries only, newest first, and 加载更多 rides the facts wire alone.
    expect(rowIds()).toEqual(['pc-fact-row-entry-e-new', 'pc-fact-row-entry-e-mid', 'pc-fact-row-entry-e-old', 'pc-load-more'])
    expect(screen.getByTestId('pc-load-more')).toBeTruthy()
    const factsCalls = harness.listFactsCalls.length
    const assetsCalls = harness.listAssetsCalls.length

    fireEvent.click(screen.getByTestId('pc-load-more'))
    await waitFor(() => expect(harness.listFactsCalls.length).toBe(factsCalls + 1))
    expect(harness.listFactsCalls.at(-1)?.cursor).toBe('cursor-f')
    await act(async () => { await sleep(60) })
    expect(harness.listAssetsCalls.length).toBe(assetsCalls)
  })
})

describe('ProjectFileLibrary × 条目详情（POO-328 D8/D9）', () => {
  it('宽屏：点条目打开 380px 详情列，正文与留痕由 pcGetEntry 补齐；列表列带 min-w-0', async () => {
    const harness = makeHarness()
    renderLibrary(harness)
    // POO-456: fact rows render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-new')

    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-new'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())
    expect(harness.getEntryCalls[0]).toMatchObject({ entryId: 'e-new' })
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail-body').textContent).toContain('统一沿用 2025 年 12 月的定价'))
    expect(screen.getByTestId('pc-fact-detail-title').textContent).toContain('定价口径')
    expect(screen.getByTestId('pc-fact-detail-source').textContent).toContain('不关联文件')
    expect(screen.getByTestId('pc-fact-detail-audit').textContent).toContain('由 Alice 创建')

    // D9: the list column is shrinkable — the 380px detail never leaves the page.
    expect((screen.getByTestId('pc-list').parentElement as HTMLElement).className).toContain('min-w-0')
    expect((screen.getByTestId('pc-list').parentElement as HTMLElement).className).not.toContain('shrink-0')
    expect(screen.getByTestId('pc-facts-detail-column').className).toContain('w-[380px]')

    fireEvent.click(screen.getByTestId('pc-fact-detail-close'))
    await waitFor(() => expect(screen.queryByTestId('pc-facts-detail-column')).toBeNull())
  })

  it('紧凑态：详情层盖住列表，返回后列表恢复', async () => {
    const harness = makeHarness()
    renderLibrary(harness, { isCompactMode: true })
    // POO-456: fact rows render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-new')

    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-new'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-overlay')).toBeTruthy())
    expect(screen.queryByTestId('pc-list')).toBeNull()
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail-body')).toBeTruthy())

    fireEvent.click(screen.getByTestId('pc-fact-detail-back'))
    await waitFor(() => expect(screen.getByTestId('pc-list')).toBeTruthy())
    expect(screen.queryByTestId('pc-facts-detail-overlay')).toBeNull()
  })

  it('新建事实：「更多」菜单进详情列创建态，保存走 pcCreateEntry 并打开新详情', async () => {
    const harness = makeHarness()
    renderLibrary(harness)
    // Run from the 事实 view so the post-save re-read lands on the wire and
    // the created row is visible beside the detail (the old toolbar path's
    // semantics).
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-new')
    const factsCalls = harness.listFactsCalls.length

    // POO-456: 新建事实 lives in the 「更多」 menu (the toolbar keeps only
    // 搜索/上传/更多).
    fireEvent.click(screen.getByTestId('pll-more-new-fact'))
    await waitFor(() => expect(screen.getByTestId('pc-entry-editor')).toBeTruthy())
    expect(screen.getByTestId('pc-entry-editor-heading').textContent).toContain('新建事实')

    fireEvent.change(screen.getByTestId('pc-entry-title-input'), { target: { value: '发货流程' } })
    fireEvent.change(screen.getByTestId('pc-entry-body-input'), { target: { value: '先校验库存再发货。' } })
    fireEvent.click(screen.getByTestId('pc-entry-save'))

    await waitFor(() => expect(harness.createCalls.length).toBe(1))
    expect(harness.createCalls[0].input).toMatchObject({ title: '发货流程', body: '先校验库存再发货。' })
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail-title').textContent).toContain('发货流程'))
    await waitFor(() => expect(harness.listFactsCalls.length).toBe(factsCalls + 1))
  })
})

describe('ProjectFileLibrary × 行内快捷操作（POO-261 C4 迁移）', () => {
  it('行菜单归档直达 wire + toast + 重读；删除有确认', async () => {
    const harness = makeHarness()
    renderLibrary(harness)
    // POO-456: fact rows render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-new')
    const factsCalls = harness.listFactsCalls.length

    fireEvent.click(screen.getByTestId('pc-fact-action-archive-e-new'))
    await waitFor(() => expect(harness.archiveCalls.length).toBe(1))
    expect(harness.archiveCalls[0]).toMatchObject({ entryId: 'e-new' })
    expect(harness.archiveCalls[0].input).toMatchObject({ expectedRevision: 2 })
    await waitFor(() => expect(toastCalls.some((call) => call.message.includes('归档'))).toBe(true))
    await waitFor(() => expect(harness.listFactsCalls.length).toBe(factsCalls + 1))

    fireEvent.click(screen.getByTestId('pc-fact-action-delete-e-mid'))
    await waitFor(() => expect(screen.getByTestId('pc-entry-delete-confirm')).toBeTruthy())
    expect(screen.getByTestId('pc-entry-delete-confirm').textContent).toContain('验收口径')
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(harness.deleteCalls.length).toBe(1))
    expect(harness.deleteCalls[0].input).toMatchObject({ expectedRevision: 2 })
  })
})

describe('ProjectFileLibrary × 已归档与回收站（POO-328 D6/D7）', () => {
  it('已归档（「更多」入口）：view 落 archived、chip 行收起、详情里可取消归档', async () => {
    const harness = makeHarness()
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-f-new')

    // POO-456: the archived view is reached from the 「更多」 menu.
    fireEvent.click(screen.getByTestId('pll-more-archived'))
    await waitFor(() => expect(harness.listFactsCalls.at(-1)).toMatchObject({ view: 'archived' }))
    expect(harness.listFactsCalls.at(-1)?.kind).toBeUndefined()
    await waitFor(() => expect(screen.getByTestId('pc-fact-row-entry-e-arch')).toBeTruthy())
    // D6 + POO-456: the chip row is gone; the production bar keeps only the
    // pressed 已归档 toggle as the way out.
    expect(screen.queryByTestId('pll-kind-row')).toBeNull()
    expect(screen.queryByTestId('pc-filter-row')).toBeTruthy()
    expect(screen.getByTestId('pc-facts-view-archived').getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-arch'))
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail-unarchive')).toBeTruthy())
    fireEvent.click(screen.getByTestId('pc-fact-detail-unarchive'))
    await waitFor(() => expect(harness.unarchiveCalls.length).toBe(1))
    expect(harness.unarchiveCalls[0]).toMatchObject({ entryId: 'e-arch' })

    // Off again → the 资料 view returns with the chip pair restored (the
    // facts hook goes idle there — no re-read to wait for).
    fireEvent.click(screen.getByTestId('pc-facts-view-archived'))
    await waitFor(() => expect(screen.getByTestId('pc-asset-row-f-new')).toBeTruthy())
    expect(screen.getByTestId('pll-kind-files').getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByTestId('pc-facts-detail-column')).toBeNull()
  })

  it('回收站：「更多」单入口 + 「文件 | 事实」切换，事实页能恢复（无手动彻底删除）', async () => {
    const harness = makeHarness()
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-f-new')

    fireEvent.click(screen.getByTestId('pll-more-trash'))
    await waitFor(() => expect(screen.getByTestId('pc-library-trash')).toBeTruthy())
    // Default = 文件 (the assets trash view).
    expect(screen.getByTestId('pc-trash-kind-files').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('pc-trash-view')).toBeTruthy()

    fireEvent.click(screen.getByTestId('pc-trash-kind-facts'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-trash-section')).toBeTruthy())
    await waitFor(() => expect(harness.listFactsCalls.at(-1)).toMatchObject({ view: 'trash' }))
    await waitFor(() => expect(screen.getByTestId('pc-fact-row-entry-e-trash')).toBeTruthy())

    // Restore rides pcRestoreEntry from the detail.
    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-trash'))
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail-restore')).toBeTruthy())
    // 删除按钮只对 active/archived 条目存在：admin 对条目只有软删除
    // （DELETE 即 trash，没有 purge 端点），回收站条目只能恢复、保留期后
    // 自动清除——真机走查（2026-12-11）证实的接口事实。断言须在恢复前：
    // 条目一旦恢复回 active，删除按钮（语义=移入回收站）理应回来。
    expect(screen.queryByTestId('pc-fact-detail-delete')).toBeNull()
    fireEvent.click(screen.getByTestId('pc-fact-detail-restore'))
    await waitFor(() => expect(screen.getByTestId('pc-entry-restore-confirm')).toBeTruthy())
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(harness.restoreEntryCalls.length).toBe(1))
    expect(harness.restoreEntryCalls[0]).toMatchObject({ entryId: 'e-trash' })

    // 「← 返回」 goes back to the library list (资料 view).
    fireEvent.click(screen.getByTestId('pc-facts-trash-back'))
    await waitFor(() => expect(screen.getByTestId('pc-library')).toBeTruthy())
    expect(screen.queryByTestId('pc-library-trash')).toBeNull()
  })
})

describe('ProjectFileLibrary × 请求失败（PFMERGE-15）', () => {
  it('事实请求失败：错误条只挂在需要事实的视图上；重试后条目恢复，资料视图不受牵连', async () => {
    const harness = makeHarness({ listFactsFailuresLeft: 1 })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-f-new')

    // POO-456: the 资料 view does not need entries — the facts hook stays
    // idle and NO facts error face hangs over the file list.
    await act(async () => { await sleep(60) })
    expect(screen.queryByTestId('pc-facts-error')).toBeNull()
    expect(screen.getByTestId('pc-asset-row-f-new')).toBeTruthy()

    // Switching to 事实 needs the entries read — the mapped retryable error
    // bar appears instead of rows.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-error')).toBeTruthy())
    expect(screen.queryByTestId('pc-fact-row-entry-e-new')).toBeNull()

    fireEvent.click(screen.getByTestId('pc-facts-error-retry'))
    await waitFor(() => expect(screen.queryByTestId('pc-facts-error')).toBeNull())
    await waitFor(() => expect(screen.getByTestId('pc-fact-row-entry-e-new')).toBeTruthy())
  })
})

describe('ProjectFileLibrary × 「参考了」跳转（POO-328 D10）', () => {
  it('目标在已加载页：复位类型/搜索/归档后打开详情，宿主请求被消费', async () => {
    const harness = makeHarness()
    const consumed: string[] = []
    const view = renderLibrary(harness)
    // POO-456: fact rows render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-new')

    // Narrow the page first: archived view (target NOT visible).
    fireEvent.click(screen.getByTestId('pll-more-archived'))
    await waitFor(() => expect(screen.getByTestId('pc-fact-row-entry-e-arch')).toBeTruthy())

    view.rerender(libraryElement(harness, { initialEntryId: { id: 'e-new' }, onInitialEntryConsumed: () => consumed.push('e-new') }))
    // The reset reaches the wire (archived → active, kind entries)…
    await waitFor(() => expect(harness.listFactsCalls.at(-1)).toMatchObject({ view: 'active', kind: 'entries' }))
    // …the host's request is consumed…
    await waitFor(() => expect(consumed).toEqual(['e-new']))
    // …and the target opens in the detail.
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail-title').textContent).toContain('定价口径'))

    // ChatPage cleared its copy (prop null) — the open detail survives.
    view.rerender(libraryElement(harness, { initialEntryId: null }))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())

    // The SAME reference clicked again (fresh object) fires the jump anew.
    fireEvent.click(screen.getByTestId('pc-fact-detail-close'))
    await waitFor(() => expect(screen.queryByTestId('pc-facts-detail-column')).toBeNull())
    view.rerender(libraryElement(harness, { initialEntryId: { id: 'e-new' }, onInitialEntryConsumed: () => consumed.push('e-new') }))
    await waitFor(() => expect(consumed).toEqual(['e-new', 'e-new']))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())
  })

  it('目标不在已加载页：pcGetEntry 直接取这一条打开详情（不再干等），失败走共享错误提示', async () => {
    const harness = makeHarness()
    // The wire only answers PAGE ONE with a narrow cursor — the target entry
    // is on a later page the library has not loaded.
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        ...(window.electronAPI as unknown as Record<string, unknown>),
        pcListFacts: async (input: Record<string, unknown>) => {
          harness.listFactsCalls.push(input)
          if (input.view === 'trash') return { items: [] }
          if (input.view === 'archived') return { items: [] }
          const page = (input.cursor ? harness.entries : harness.entries.filter((entry) => entry.id === 'e-new'))
          return { items: page.map((entry) => ({ kind: 'entry', entry })), nextCursor: input.cursor ? undefined : 'cursor-2' }
        },
        pcGetEntry: async (input: Record<string, unknown>) => {
          harness.getEntryCalls.push(input)
          return { entry: entrySummaryFixture(50, { id: 'e-deep', title: '深层条目' }) }
        },
      },
    })
    const consumed: string[] = []
    renderLibrary(harness, { initialEntryId: { id: 'e-deep' }, onInitialEntryConsumed: () => consumed.push('e-deep') })

    await waitFor(() => expect(consumed).toEqual(['e-deep']))
    // The FALLBACK fetch (not the detail panel's own load) carries the jump —
    // the panel re-fetches once it mounts, so ≥1 with the jump first.
    await waitFor(() => expect(harness.getEntryCalls.length).toBeGreaterThanOrEqual(1))
    expect(harness.getEntryCalls[0]).toMatchObject({ entryId: 'e-deep' })
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail-title').textContent).toContain('深层条目'))
    // The list shows no highlight for the fetched-off-page target.
    expect(document.querySelector('[data-selected="true"]')).toBeNull()
  })
})
