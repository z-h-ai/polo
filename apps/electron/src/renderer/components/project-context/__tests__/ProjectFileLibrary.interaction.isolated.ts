import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import type { ReactNode } from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { PcAssetDto } from '@polo-ai/shared/protocol'
import type { BrowserAreaInfo } from '../../../../shared/types'
// Type-only import — erased at runtime, so it cannot bypass the mocks below.
import type { BrowserAreaMirror } from '@/atoms/browser-area'
import { fileURLToPath } from 'node:url'

/**
 * POO-196 ProjectFileLibrary interaction (isolated happy-dom render, same
 * pattern as KnowledgeBaseApp.upload-guard.isolated.ts):
 * capability gating of the upload entry, the debounced search reaching the
 * wire, the trash view's restore semantics and the three required faces
 * (loading / empty / list). POO-328: the 只看事实源 toggle is retired (the
 * type filter's 事实源文件 owns that wire param — covered by
 * ProjectFileLibrary.facts-merge.isolated.ts), and the merged page also
 * mounts the facts hook, so the harness stubs pcListFacts.
 */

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
// The theme hook needs the singleton provider; the library only reads isDark.
mock.module('@/hooks/useTheme', () => ({
  useTheme: () => ({ isDark: false }),
}))
mock.module('@/lib/client-workbench-style', () => ({
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))

// The overlay host now pulls the shared viewer (POO-304 D10), which reads
// useOptionalTheme — ThemeContext uses Vite's import.meta.glob, so it is
// stubbed here (same stand-in as the FileTabContent test).
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))
// FilePreviewPane (pulled in for the HTML preview overlay) goes through the
// @polo-ai/ui barrel whose react-pdf import needs Vite's ?url pipeline — bun
// has no such pipeline, so the barrel is replaced with inert stand-ins here.
// POO-304 (D10): AssetRow now imports `isPreviewableFileName` from the same
// barrel — the mock carries the REAL classification module (pure extension
// sets, no react-pdf in its import graph).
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
    // POO-328: FactDetailPanel (merged into this graph) pulls SourceNoticeIcon,
    // whose tooltip primitives come from the same barrel — inert stand-ins.
    Tooltip: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    TooltipTrigger: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => createElement('div', props, children),
    TooltipContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    TooltipProvider: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    CodeBlock: () => null,
    FullscreenOverlayBaseHeader: () => null,
    CodePreviewOverlay: () => null,
    ImagePreviewOverlay: () => null,
    JSONPreviewOverlay: () => null,
    PDFPreviewOverlay: () => null,
    // POO-449 (U5): the real FilePreviewPane now imports the paged PDF
    // viewer and the viewer-state provider from '@polo-ai/ui'.
    PdfPagedViewer: () => null,
    ViewerStateKeyProvider: ({ children }: { children?: unknown }) => children ?? null,
    Markdown: () => null,
    classifyFile: real.classifyFile,
    isPreviewableFileName: real.isPreviewableFileName,
    legacyOfficeKind: real.legacyOfficeKind, // POO-449 (U10) real pure module.
    // POO-304 (U4 修复批 P1-8): the SHARED office entry (OfficeDocumentView,
    // reached through ProjectFileViewer) hosts these — inert stubs satisfy the
    // imports; this file never opens an office tab.
    OfficePreview: () => null,
    OfficeTextVersion: () => null,
    usePlatform: () => ({ onOpenFileExternal: async () => {}, onRevealInFinder: async () => {} }),
    // POO-585 (v0.124.0): the FilePreviewPane in this graph names the
    // viewer-chrome barrel exports; this suite's POO-450-era stub predates
    // them. Hooks resolve to the「outside a tabbed host」null path (the
    // pre-POO-585 rendering); the host-side registry (unused here — no tabbed
    // host mounts) is a no-op object matching the real one's initial state.
    useViewerChrome: () => null,
    useViewerChromeLayout: () => null,
    useViewerChromeCapabilities: () => {},
    useViewerChromeMenuActions: () => {},
    useViewerChromeZoom: () => {},
    ViewerChromePortal: () => null,
    ViewerChromeOutlet: () => null,
    ViewerChromeProvider: ({ children }: { children?: unknown }) => children ?? null,
    createViewerChromeRegistry: () => {
      // Snapshot getters return STABLE references — useSyncExternalStore
      // compares with Object.is (the real registry caches these fields too).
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
// POO-215 U5: the row action menu renders through Radix dropdowns, which
// need portals/pointer events happy-dom does not exercise well — inert
// stand-ins keep every item in the DOM so the menu can be asserted and
// clicked directly (same trick as ProductSpaceSwitcher.interaction).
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

const { cleanup, fireEvent, render, screen, waitFor, act } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { createElement } = await import('react')
const { getDefaultStore } = await import('jotai')
const { committedSpaceKindAtom } = await import('@/atoms/tab-browser')
// POO-368 rules 09/11: the activation outline and the detail↔pane mutex read
// the browser-area mirror — tests preset the atom directly (pure reads, the
// AppShell-resident sync is not mounted here).
const { browserAreaMirrorsAtom, areaKey } = await import('@/atoms/browser-area')
// POO-328: the merged library reads the shell's compact flag and registers
// its compact detail layer — both need their providers (same wrapping the
// deleted facts-pane harness used).
const { AppShellProvider } = await import('@/context/AppShellContext')
const { DismissibleLayerProvider } = await import('@/context/DismissibleLayerContext')
// POO-368 U4 handoff: module-level SWR caches survive unmounts by design —
// reset them per test (the facts-merge suite's fix, mirrored here).
const { __resetProjectListCachesForTests } = await import('../useProjectAssets')
const { __resetProjectFactsCacheForTests } = await import('../useProjectFacts')
const { ProjectFileLibrary } = await import('../ProjectFileLibrary')

const SCOPE = { workspaceId: 'ws-pc', productSpaceId: 'ps-1' }

function asset(partial: Partial<PcAssetDto> & { id: string }): PcAssetDto {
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
    current: {
      version: 1,
      sizeBytes: 1024,
      mime: 'text/markdown',
      checksumSha256: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      createdById: 'user-a',
      processing: 'indexed',
      confirmedAt: null,
      confirmedByUserId: null,
    },
    ...partial,
  }
}

interface Harness {
  capabilities: Record<string, unknown> | null
  activeAssets: PcAssetDto[]
  trashAssets: PcAssetDto[]
  listCalls: Array<Record<string, unknown>>
  restoreCalls: Array<Record<string, unknown>>
  trashFailuresLeft: number
  indexRetryCalls: Array<Record<string, unknown>>
  indexRetryFailuresLeft: number
  /** POO-368 U4 wiring tests: failures for the ACTIVE list revalidation. */
  listFailuresLeft: number
  /** POO-368 U4 wiring tests: artificial latency for the ACTIVE list read. */
  listDelayMs: number
  /** FIX3 批六: artificial latency for the FACTS list read (borrow window). */
  factsDelayMs: number
  /** FIX3 批六: failures for the FACTS list revalidation (stale-bar path). */
  factsFailuresLeft: number
  /**
   * FIX3 批六 (P1-4): latency of Main's COLLAPSE BROADCAST in the setCollapsed
   * mock. The synchronous broadcast HIDES the restore-direction race (the
   * real IPC lands a beat later), so the default is one beat (30ms) and the
   * mutex waits for the mirrored truth before judging.
   */
  broadcastDelayMs: number
  /** POO-368 rules 09/11: the browserArea calls the library rides. */
  openFileCalls: Array<Record<string, unknown>>
  setCollapsedCalls: Array<Record<string, unknown>>
  /** POO-368 rule 11: one fact entry so the detail column can open. */
  factEntries: Array<Record<string, unknown>>
}

function makeHarness(overrides: Partial<Harness> = {}): Harness {
  const harness: Harness = {
    capabilities: { featureEnabled: true, role: 'member', canManage: false, canShare: false, library: { status: 'ready' }, limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 } },
    activeAssets: [asset({ id: 'a-1' }), asset({ id: 'a-2', current: { version: 2, sizeBytes: 10, mime: 'text/html', checksumSha256: null, createdAt: '', createdById: 'u', processing: 'failed', confirmedAt: null, confirmedByUserId: null } as PcAssetDto['current'] })],
    trashAssets: [asset({ id: 't-1', status: 'trashed', trashedAt: '2026-01-03T00:00:00.000Z', trashExpiresAt: '2026-02-02T00:00:00.000Z', revision: 3 })],
    listCalls: [],
    restoreCalls: [],
    trashFailuresLeft: 0,
    indexRetryCalls: [],
    indexRetryFailuresLeft: 0,
    listFailuresLeft: 0,
    listDelayMs: 0,
    factsDelayMs: 0,
    factsFailuresLeft: 0,
    broadcastDelayMs: 30,
    openFileCalls: [],
    setCollapsedCalls: [],
    factEntries: [],
    ...overrides,
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcListCapabilities: async () => harness.capabilities,
      // POO-385 F10: useBatchUpload subscribes on mount — this suite never
      // drives batch uploads, so an unsubscribe-only stub suffices.
      onPcUploadProgress: () => () => {},
      pcListAssets: async (input: Record<string, unknown>) => {
        if (harness.listDelayMs > 0) await sleep(harness.listDelayMs)
        harness.listCalls.push(input)
        if (input.view === 'trash') {
          if (harness.trashFailuresLeft > 0) {
            harness.trashFailuresLeft -= 1
            throw Object.assign(new Error('down'), { code: 'pc_service_unavailable' })
          }
          return { assets: harness.trashAssets.map((row) => ({ ...row })), canManage: false }
        }
        if (harness.listFailuresLeft > 0) {
          harness.listFailuresLeft -= 1
          throw Object.assign(new Error('down'), { code: 'pc_service_unavailable' })
        }
        return { assets: harness.activeAssets.map((row) => ({ ...row })), canManage: false }
      },
      pcRestoreAsset: async (input: Record<string, unknown>) => {
        harness.restoreCalls.push(input)
        const row = harness.trashAssets.find((candidate) => candidate.id === input.assetId)!
        return { asset: { ...row, status: 'active' } }
      },
      pcIndexRetry: async (input: Record<string, unknown>) => {
        harness.indexRetryCalls.push(input)
        if (harness.indexRetryFailuresLeft > 0) {
          harness.indexRetryFailuresLeft -= 1
          throw Object.assign(new Error('not retryable'), { code: 'pc_validation_error' })
        }
        return { jobId: `job-${harness.indexRetryCalls.length}` }
      },
      // POO-368 rules 09/11: the session-link preview and the mutex's pane
      // collapse ride these channels — recorded for the assertions below.
      browserArea: {
        openFile: async (input: Record<string, unknown>) => {
          harness.openFileCalls.push(input)
          return { status: 'opened' }
        },
        setCollapsed: async (input: Record<string, unknown>) => {
          harness.setCollapsedCalls.push(input)
          // Simulate Main's broadcast so the mirror reflects the collapse —
          // the mutex's restore branch keys on the mirrored truth. FIX3 批六
          // (P1-4): the broadcast lands a BEAT later (real IPC shape) — the
          // synchronous version hid the restore-direction race.
          if (harness.broadcastDelayMs > 0) await sleep(harness.broadcastDelayMs)
          const store = getDefaultStore()
          const mirrors = store.get(browserAreaMirrorsAtom)
          const key = areaKey(SCOPE.workspaceId, String(input.sessionId))
          const entry = mirrors.get(key)
          if (entry) {
            const next = new Map(mirrors)
            next.set(key, { ...entry, info: { ...entry.info, collapsed: input.collapsed === true } })
            store.set(browserAreaMirrorsAtom, next)
          }
          return null
        },
      },
      pcSetConfirmed: async (input: Record<string, unknown>) => {
        const confirmed = (input.input as { confirmed: boolean }).confirmed
        return {
          asset: asset({ id: String(input.assetId), current: { version: 1, sizeBytes: 10, mime: 'text/markdown', checksumSha256: null, createdAt: '', createdById: 'u', processing: 'indexed', confirmedAt: confirmed ? '2026-01-05T00:00:00.000Z' : null, confirmedByUserId: confirmed ? 'user-a' : null } as PcAssetDto['current'] }),
        }
      },
      // POO-328: the merged page mounts the facts hook too (idle under the
      // 文件/事实源文件 type filters, entries-only otherwise). Entries are
      // inert here — the facts-side behavior is covered by
      // ProjectFileLibrary.facts-merge.isolated.ts. FIX3 批六: latency and
      // failure budgets for the borrow / stale-bar tests.
      pcListFacts: async () => {
        if (harness.factsDelayMs > 0) await sleep(harness.factsDelayMs)
        if (harness.factsFailuresLeft > 0) {
          harness.factsFailuresLeft -= 1
          throw Object.assign(new Error('down'), { code: 'pc_service_unavailable' })
        }
        return {
          items: harness.factEntries.map((entry) => ({ kind: 'entry', entry })),
        }
      },
      // The detail panel back-fills the body (and title) with pcGetEntry —
      // answer with the SAME fixture the list carries, so a jumped-open
      // detail keeps its real title (the jump fallback uses it too).
      pcGetEntry: async (input: Record<string, unknown>) => {
        const hit = harness.factEntries.find((candidate) => candidate.id === String(input.entryId))
        return { entry: hit ?? { id: String(input.entryId), title: 'x', bodyPreview: '', source: null, sourceNotice: null, status: 'active', revision: 1, version: 1, createdById: 'u', createdByName: null, createdAt: '', lastEditedById: null, lastEditedByName: null, lastEditedAt: '', archivedAt: null, archivedById: null, archivedByName: null, trashedAt: null, trashExpiresAt: null, deletedById: null, deletedByName: null, body: '' } }
      },
      pcRelatedEntries: async () => ({ related: [] }),
    },
  })
  return harness
}

function renderLibrary(
  harness: Harness,
  currentUserId: string | null = 'user-a',
  options: { sessionId?: string; compact?: boolean; initialEntryId?: { id: string } | null } = {},
) {
  const AppProvider = AppShellProvider as unknown as (props: { children?: React.ReactNode; value?: unknown }) => React.ReactElement
  const LayerProvider = DismissibleLayerProvider as unknown as (props: { children?: React.ReactNode }) => React.ReactElement
  const library = ProjectFileLibrary as unknown as (props: Record<string, unknown>) => React.ReactElement
  const tree = (overrides: { sessionId?: string; compact?: boolean; initialEntryId?: { id: string } | null } = {}) =>
    createElement(
      AppProvider,
      { value: { isCompactMode: overrides.compact ?? false } },
      createElement(
        LayerProvider,
        {},
        createElement(
          I18nextProvider,
          { i18n },
          createElement(library, {
            scope: SCOPE,
            currentUserId,
            ...(overrides.sessionId ? { sessionId: overrides.sessionId } : {}),
            ...(overrides.initialEntryId !== undefined ? { initialEntryId: overrides.initialEntryId } : {}),
          }),
        ),
      ),
    )
  const view = render(tree(options))
  // FIX3 批六: rerender with different sessionId / compact / jump props for
  // the mutex hand-over tests (the production shell switches the prop).
  return {
    view,
    rerender: (overrides: { sessionId?: string; compact?: boolean; initialEntryId?: { id: string } | null } = {}) =>
      view.rerender(tree(overrides)),
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * POO-456 adaptation helper: waits for the pane-collapse BROADCAST to land
 * in the mirror atom AND flushes the commit through the component (the
 * mutex's pending flags clear on that effect run). The 事实 view renders no
 * asset row, so the old outline-clearing wait on pc-asset-row-* is replaced
 * by the mirror atom — the same mirrored truth, read one hop earlier.
 */
async function waitForMirrorCollapsed(sessionId: string, collapsed: boolean) {
  await waitFor(() => {
    const entry = getDefaultStore().get(browserAreaMirrorsAtom).get(areaKey(SCOPE.workspaceId, sessionId))
    expect(entry?.info.collapsed).toBe(collapsed)
  })
  await act(async () => { await sleep(40) })
}

/** Preset the browser-area mirror the library reads (rules 09/11). */
function setAreaMirror(sessionId: string, patch: { collapsed?: boolean; popout?: BrowserAreaInfo['popout'] } = {}) {
  const info: BrowserAreaInfo = {
    workspaceId: SCOPE.workspaceId,
    remoteWorkspaceId: null,
    sessionId,
    tabs: [{
      id: 'tab-1',
      kind: 'file-html',
      role: 'user',
      title: 'File a-1',
      url: '/tmp/project-folder/File a-1.md',
      file: { state: 'project', assetId: 'a-1', productSpaceId: SCOPE.productSpaceId, projectId: 'pj-1', version: 1, refVersion: 1 },
    }],
    activeTabId: 'tab-1',
    collapsed: false,
    popout: null,
    recentlyClosed: [],
    ...patch,
  }
  const mirror: BrowserAreaMirror = {
    info,
    agentControl: { active: false, mode: 'none', supported: false },
    areaFocus: false,
    localTabOrder: null,
    draggingTabId: null,
    flashingTabIds: [],
  }
  getDefaultStore().set(browserAreaMirrorsAtom, new Map([[areaKey(SCOPE.workspaceId, sessionId), mirror]]))
}

const FACT_ENTRY = {
  id: 'e-1',
  title: '定价口径',
  body: '统一沿用 2025 年 12 月的定价。',
  bodyPreview: '统一沿用 2025 年 12 月的定价。',
  source: null,
  sourceNotice: null,
  status: 'active',
  revision: 1,
  version: 1,
  createdById: 'user-a',
  createdByName: 'Alice',
  createdAt: '2026-01-01T00:00:00.000Z',
  lastEditedById: 'user-a',
  lastEditedByName: 'Alice',
  lastEditedAt: '2026-01-02T00:00:00.000Z',
  archivedAt: null,
  archivedById: null,
  archivedByName: null,
  trashedAt: null,
  trashExpiresAt: null,
  deletedById: null,
  deletedByName: null,
}

beforeEach(async () => {
  toastCalls.length = 0
  __resetProjectListCachesForTests()
  __resetProjectFactsCacheForTests()
  getDefaultStore().set(browserAreaMirrorsAtom, new Map())
  await i18n.changeLanguage('en')
})
afterEach(async () => {
  cleanup()
  // FIX3 批六 (P1-4): the collapse BROADCAST now lands a beat late — wait it
  // out BEFORE clearing the shared mirrors atom, or a previous test's
  // in-flight broadcast writes into the NEXT test's mirror (same session
  // key) and flips its pane state under it.
  await sleep(50)
  getDefaultStore().set(browserAreaMirrorsAtom, new Map())
})

describe('ProjectFileLibrary interaction (POO-196)', () => {
  it('renders the list face with capability gating: no canShare means no upload entry', async () => {
    const harness = makeHarness()
    renderLibrary(harness)

    // The list face renders both rows with their provenance line.
    await screen.findByTestId('pc-asset-row-a-1')
    expect(screen.getByTestId('pc-asset-row-a-2')).toBeTruthy()
    // canShare=false in capabilities → the upload entry stays hidden.
    expect(screen.queryByTestId('pc-upload-button')).toBeNull()
    // POO-358 (rule 15): the trash entry is a WRITE-side affordance too —
    // a viewer who cannot share never sees it (the trash list answers 403).
    expect(screen.queryByTestId('pc-trash-button')).toBeNull()
    // Every pc call names the workspace scope.
    expect(harness.listCalls[0]).toMatchObject({ workspaceId: 'ws-pc', productSpaceId: 'ps-1' })
  })

  it('shows the empty face with an upload guide when the project has no files and canShare is on', async () => {
    const harness = makeHarness({
      activeAssets: [],
      capabilities: { featureEnabled: true, role: 'member', canManage: false, canShare: true, library: { status: 'ready' }, limits: { maxUploadBytes: 100, downloadUrlTtlSeconds: 60 } },
    })
    renderLibrary(harness)

    expect(await screen.findByTestId('pc-empty')).toBeTruthy()
    // canShare=true → the guide offers the upload entry.
    expect(screen.getByTestId('pc-empty-upload')).toBeTruthy()
  })

  it('search is debounced onto the wire (300ms) and status filtering keeps failed rows only', async () => {
    const harness = makeHarness()
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-1')
    const baseCalls = harness.listCalls.length

    const search = screen.getByTestId('pc-search') as HTMLInputElement
    fireEvent.change(search, { target: { value: 'spec' } })
    // Inside the debounce window: nothing fired yet.
    await act(async () => { await sleep(80) })
    expect(harness.listCalls.length).toBe(baseCalls)

    await act(async () => { await sleep(350) })
    expect(harness.listCalls.length).toBe(baseCalls + 1)
    expect(harness.listCalls.at(-1)).toMatchObject({ q: 'spec' })

    // 失败 filter (POO-456: the status narrows live in the 「更多」 menu now):
    // the failed row survives, the indexed row is filtered away client-side.
    fireEvent.click(screen.getByTestId('pll-more-failed'))
    await screen.findByTestId('pc-asset-row-a-2')
    expect(screen.queryByTestId('pc-asset-row-a-1')).toBeNull()
  })

  it('the trash view lists trashed files with retention copy and restores via the wire CAS input', async () => {
    // POO-358: the trash entry (and its view) belongs to viewers who can
    // write — run this flow as an everyone-editable member.
    const harness = makeHarness({
      capabilities: { featureEnabled: true, role: 'member', canManage: false, canShare: true, library: { status: 'ready' }, limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 } },
    })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-1')

    // POO-456: the trash entry lives in the 「更多」 menu now.
    fireEvent.click(screen.getByTestId('pll-more-trash'))
    const row = await screen.findByTestId('pc-asset-row-t-1')
    expect(row.getAttribute('data-testid')).toBe('pc-asset-row-t-1')

    fireEvent.click(screen.getByTestId('pc-asset-restore-t-1'))
    await waitFor(() => expect(harness.restoreCalls).toHaveLength(1))
    expect(harness.restoreCalls[0]).toMatchObject({
      workspaceId: 'ws-pc',
      productSpaceId: 'ps-1',
      assetId: 't-1',
      input: { expectedRevision: 3 },
    })
    // Restored rows leave the trash list.
    await waitFor(() => expect(screen.queryByTestId('pc-asset-row-t-1')).toBeNull())
    // And the user hears about it.
    expect(toastCalls.some((entry) => entry.type === 'success')).toBe(true)
  })

  it('a failing trash load surfaces the mapped pc_* copy instead of a blank pane', async () => {
    // POO-358: same write-side entry gate as the trash view test above.
    const harness = makeHarness({
      trashFailuresLeft: 1,
      capabilities: { featureEnabled: true, role: 'member', canManage: false, canShare: true, library: { status: 'ready' }, limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 } },
    })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-1')

    fireEvent.click(screen.getByTestId('pll-more-trash'))
    const error = await screen.findByTestId('pc-trash-error')
    // POO-383 U5: pc_service_unavailable rides the class copy now
    // (「服务暂时不可用」-shaped, no 检查网络).
    expect(error.textContent).toContain('temporarily unavailable')
    expect(error.textContent).not.toContain('Check your connection')
  })

  it('a disabled capability replaces the pane with neutral guidance; the parallel list request fires but lands NO data (SX-15)', async () => {
    const harness = makeHarness({
      capabilities: { featureEnabled: false, disabledReason: 'storage_unavailable', role: 'member', canManage: false, canShare: false, library: { status: 'none' }, limits: { maxUploadBytes: 100, downloadUrlTtlSeconds: 60 } },
    })
    renderLibrary(harness)

    const notice = await screen.findByTestId('pc-capability-notice')
    expect(notice.getAttribute('data-state')).toBe('storage_unavailable')
    expect(screen.getByTestId('pc-capability-title').textContent).toContain('storage')
    expect(screen.queryByTestId('pc-asset-row-a-1')).toBeNull()
    expect(screen.queryByTestId('pc-upload-button')).toBeNull()
    // POO-368 U4 / SX-15 (有意变化): capabilities and the list now fire in
    // PARALLEL, and the gate — judged once BOTH answer — discards the list:
    // the request still went out (1 call), but no row ever lands and no
    // cache entry is written.
    await act(async () => { await sleep(80) })
    expect(harness.listCalls).toHaveLength(1)
    expect(screen.queryByTestId('pc-asset-row-a-1')).toBeNull()
  })

  it('POO-456: the status chip row is retired — the 「更多」 正在准备 narrow rides the wire and keeps processing rows only', async () => {
    const harness = makeHarness({
      activeAssets: [
        asset({ id: 'a-indexed' }),
        asset({ id: 'a-preparing', current: { version: 1, sizeBytes: 10, mime: 'text/html', checksumSha256: null, createdAt: '', createdById: 'u', processing: 'processing', confirmedAt: null, confirmedByUserId: null } as PcAssetDto['current'] }),
        asset({ id: 'a-failed', current: { version: 1, sizeBytes: 10, mime: 'text/html', checksumSha256: null, createdAt: '', createdById: 'u', processing: 'failed', confirmedAt: null, confirmedByUserId: null } as PcAssetDto['current'] }),
      ],
    })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-indexed')

    // The old chip row (已就绪 / 正在准备 / 处理失败 / 仅看事实源 / 已归档) is
    // gone — the two-chip 资料|事实 row replaced it (LIB-LIB-02).
    expect(screen.queryByTestId('pc-status-filter-available')).toBeNull()
    expect(screen.queryByTestId('pc-filter-row')).toBeNull()

    // The menu's 正在准备 narrow rides the SAME wire param the old chip set.
    fireEvent.click(screen.getByTestId('pll-more-processing'))
    await waitFor(() => {
      expect(harness.listCalls.at(-1)).toMatchObject({ processing: 'processing' })
    })
    await screen.findByTestId('pc-asset-row-a-preparing')
    expect(screen.queryByTestId('pc-asset-row-a-indexed')).toBeNull()
    expect(screen.queryByTestId('pc-asset-row-a-failed')).toBeNull()

    // Clicking again deselects (back to 不限状态) — the old chip's semantics.
    fireEvent.click(screen.getByTestId('pll-more-processing'))
    await waitFor(() => {
      expect(harness.listCalls.at(-1)?.processing).toBeUndefined()
    })
    await screen.findByTestId('pc-asset-row-a-indexed')
  })

  it('custom member tags no longer render as filter chips (POO-261 dropped the tag vocabulary)', async () => {
    const harness = makeHarness({
      activeAssets: [asset({ id: 'a-1', tags: [{ id: 'risk-register', label: 'Risk register', preset: false }] })],
    })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-1')

    // No tag chip row exists at all — neither the preset ids nor tags
    // discovered from the loaded rows.
    expect(screen.queryByTestId('pc-tag-filter-risk-register')).toBeNull()
    expect(screen.queryByTestId('pc-tag-filter-source')).toBeNull()
  })
})

describe('ProjectFileLibrary index-retry interaction (POO-215 U5, POO-261 D4)', () => {
  const failedRow = (id: string, uploader: string): PcAssetDto =>
    asset({ id, uploaderUserId: uploader, current: { version: 1, sizeBytes: 10, mime: 'text/html', checksumSha256: null, createdAt: '', createdById: uploader, processing: 'failed', confirmedAt: null, confirmedByUserId: null } as PcAssetDto['current'] })

  it('a member sees an enabled retry entry on a failed row only; the click reaches the wire with scope + assetId and re-syncs', async () => {
    const harness = makeHarness({
      activeAssets: [asset({ id: 'a-1' }), failedRow('a-2', 'user-a')],
      // POO-358 review fix (B2): the retry rides the WRITE permission — a
      // writable (everyone-policy) member is the caller here.
      capabilities: { featureEnabled: true, role: 'member', canManage: false, canShare: true, library: { status: 'ready' }, limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 } },
    })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-2')

    // Only the FAILED row carries the entry — a healthy row never offers it.
    const entry = screen.getByTestId('pc-asset-action-index-retry-a-2') as HTMLButtonElement
    expect(entry.disabled).toBe(false)
    expect(entry.getAttribute('data-retry-blocked')).toBeNull()
    expect(screen.queryByTestId('pc-asset-action-index-retry-a-1')).toBeNull()

    const baseCalls = harness.listCalls.length
    fireEvent.click(entry)
    await waitFor(() => expect(harness.indexRetryCalls).toHaveLength(1))
    expect(harness.indexRetryCalls[0]).toMatchObject({
      workspaceId: 'ws-pc',
      productSpaceId: 'ps-1',
      assetId: 'a-2',
    })
    // The accepted retry re-syncs the library so the badge flips to processing.
    await waitFor(() => expect(harness.listCalls.length).toBeGreaterThan(baseCalls))
    // No advertised parse budget (old-admin shape) → the conservative slow copy.
    expect(toastCalls.some((entry) => entry.type === 'success' && entry.message.includes('a few minutes'))).toBe(true)
  })

  it('POO-261 D4: a member who is neither the uploader nor a manager sees an ENABLED entry on someone else\'s failed row', async () => {
    const harness = makeHarness({
      activeAssets: [failedRow('a-2', 'user-b')],
      // POO-358 review fix (B2): the retry rides the WRITE permission.
      capabilities: { featureEnabled: true, role: 'member', canManage: false, canShare: true, library: { status: 'ready' }, limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 } },
    })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-2')

    // D4 opened the per-file retry to every member — the uploader/manager
    // presentation gate is gone (the admin re-checks authoritatively).
    const entry = screen.getByTestId('pc-asset-action-index-retry-a-2') as HTMLButtonElement
    expect(entry.disabled).toBe(false)
    expect(entry.getAttribute('data-retry-blocked')).toBeNull()
    fireEvent.click(entry)
    await waitFor(() => expect(harness.indexRetryCalls).toHaveLength(1))
    expect(harness.indexRetryCalls[0]).toMatchObject({ assetId: 'a-2' })
  })

  it('a manager still sees an enabled entry on a failed row they did not upload', async () => {
    const harness = makeHarness({
      capabilities: { featureEnabled: true, role: 'manager', canManage: true, canShare: true, library: { status: 'ready' }, limits: { maxUploadBytes: 100, downloadUrlTtlSeconds: 60 } },
      activeAssets: [failedRow('a-2', 'user-b')],
    })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-2')

    const entry = screen.getByTestId('pc-asset-action-index-retry-a-2') as HTMLButtonElement
    expect(entry.disabled).toBe(false)
    fireEvent.click(entry)
    await waitFor(() => expect(harness.indexRetryCalls).toHaveLength(1))
    expect(harness.indexRetryCalls[0]).toMatchObject({ assetId: 'a-2' })
  })

  it('the processing toast quotes the advertised parse budget when capabilities carry the parsing block', async () => {
    const harness = makeHarness({
      capabilities: { featureEnabled: true, role: 'member', canManage: false, canShare: true, library: { status: 'ready' }, limits: { maxUploadBytes: 100, downloadUrlTtlSeconds: 60 }, parsing: { searchable: ['pdf'], storeOnly: ['zip'], expectedParsingSeconds: 45 } },
      activeAssets: [failedRow('a-2', 'user-a')],
    })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-2')

    fireEvent.click(screen.getByTestId('pc-asset-action-index-retry-a-2'))
    await waitFor(() => expect(harness.indexRetryCalls).toHaveLength(1))
    const success = toastCalls.find((entry) => entry.type === 'success')
    expect(success?.message).toContain('45')
  })

  it('a refused retry (non-failed asset) surfaces the mapped pc_* copy instead of a success toast', async () => {
    const harness = makeHarness({
      activeAssets: [failedRow('a-2', 'user-a')],
      indexRetryFailuresLeft: 1,
      // POO-358 review fix (B2): the retry rides the WRITE permission.
      capabilities: { featureEnabled: true, role: 'member', canManage: false, canShare: true, library: { status: 'ready' }, limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 } },
    })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-2')

    fireEvent.click(screen.getByTestId('pc-asset-action-index-retry-a-2'))
    await waitFor(() => expect(harness.indexRetryCalls).toHaveLength(1))
    await waitFor(() => expect(toastCalls.some((entry) => entry.type === 'error')).toBe(true))
    expect(toastCalls.some((entry) => entry.type === 'success')).toBe(false)
  })
})

describe('ProjectFileLibrary personal upload gate (POO-269 U6 / PSP-07)', () => {
  /** The same NOT-ready library both space kinds share: the background opens
   * the file library on the FIRST upload, so a fresh personal project sits at
   * status 'none' with canShare=true forever. */
  const NOT_READY_CAPABILITIES = {
    featureEnabled: true,
    role: 'owner',
    canManage: true,
    canShare: true,
    library: { status: 'none' },
    limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 },
  }

  beforeEach(() => {
    getDefaultStore().set(committedSpaceKindAtom, null)
  })
  afterEach(() => {
    getDefaultStore().set(committedSpaceKindAtom, null)
  })

  it('POO-269 flip: a PERSONAL space gates the upload entries on canShare alone — both entries are usable at library.status none', async () => {
    getDefaultStore().set(committedSpaceKindAtom, 'personal')
    const harness = makeHarness({
      activeAssets: [],
      capabilities: NOT_READY_CAPABILITIES,
    })
    renderLibrary(harness)

    expect(await screen.findByTestId('pc-empty')).toBeTruthy()
    // canShare=true → the toolbar entry renders and is ENABLED although the
    // library has never been 'ready' (the old gate kept it dead forever).
    const upload = screen.getByTestId('pc-upload-button') as HTMLButtonElement
    expect(upload.disabled).toBe(false)
    // The empty face offers the upload entry on the same canShare gate.
    const emptyUpload = screen.getByTestId('pc-empty-upload') as HTMLButtonElement
    expect(emptyUpload.disabled).toBe(false)
    // POO-456/POO-454: the empty card reads the files-scope keys (emptyTitle /
    // emptyHint) whose VALUE is now one unified sentence — the old POO-328
    // Merged-vs-MergedPersonal discrimination is meaningless at the text level
    // (POO-454 naming-changed) and lives on as key-level assertions in the
    // library-chrome suite (LIB-LIB-03). Here we keep the POO-269 gate intent:
    // personal space + canShare → the card renders WITH a usable upload entry.
    expect(screen.getByTestId('pc-empty').textContent).toContain(i18n.t('projectContext.library.emptyHint'))
  })

  it('the ENTERPRISE gate keeps libraryReady: the same fixture stays disabled', async () => {
    getDefaultStore().set(committedSpaceKindAtom, 'enterprise')
    const harness = makeHarness({
      activeAssets: [],
      capabilities: NOT_READY_CAPABILITIES,
    })
    renderLibrary(harness)

    expect(await screen.findByTestId('pc-empty')).toBeTruthy()
    const upload = screen.getByTestId('pc-upload-button') as HTMLButtonElement
    expect(upload.disabled).toBe(true)
    // The empty-face upload entry requires a ready library in an enterprise.
    expect(screen.queryByTestId('pc-empty-upload')).toBeNull()
    // POO-456: the empty card reads the files-scope hint keys (emptyTitle /
    // emptyHint — POO-454 owns their values); the enterprise face keeps the
    // team-phrasing hint key.
    expect(screen.getByTestId('pc-empty').textContent).toContain(i18n.t('projectContext.library.emptyHint'))
  })
})

describe('POO-368 rule 09: 点行即右栏预览（Q8）', () => {
  it('clicking the name opens the pane preview tab via the session link; row-end controls never do', async () => {
    // POO-358: the row-end bookmark is a WRITE affordance — this rule 09
    // interaction runs as an everyone-editable member (read-only members are
    // covered by the read-only suite; the PREVIEW itself needs no write bit).
    const harness = makeHarness({
      capabilities: { featureEnabled: true, role: 'member', canManage: false, canShare: true, library: { status: 'ready' }, limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 } },
    })
    renderLibrary(harness, 'user-a', { sessionId: 'sess-9' })
    await screen.findByTestId('pc-asset-row-a-1')

    // The name button IS the row entry — its click rides the SAME openFile
    // ref the conversation clicks use (collapsed pane auto-expands and tab
    // reuse live in Main; nothing else happens here).
    fireEvent.click(screen.getByTestId('pc-asset-name-a-1'))
    await waitFor(() => expect(harness.openFileCalls).toHaveLength(1))
    expect(harness.openFileCalls[0]).toMatchObject({
      sessionId: 'sess-9',
      title: 'File a-1',
      ref: { type: 'project-file', id: 'a-1', productSpaceId: 'ps-1' },
    })

    // The row-end bookmark toggles the fact source — never the row preview.
    fireEvent.click(screen.getByTestId('pc-asset-bookmark-a-1'))
    await act(async () => { await sleep(40) })
    expect(harness.openFileCalls).toHaveLength(1)
  })

  it('a drag-select (mousedown→mouseup displacement) does not fire the row preview', async () => {
    const harness = makeHarness()
    renderLibrary(harness, 'user-a', { sessionId: 'sess-9' })
    await screen.findByTestId('pc-asset-row-a-1')
    const name = screen.getByTestId('pc-asset-name-a-1')

    // Word-selection drag: the press and the (pseudo-element covered) release
    // land far apart — the displacement guard skips the activation. FIX3 批六
    // (P2-8): `detail: 1` — a REAL mouse click's event.detail (happy-dom's
    // fireEvent default of 0 is the KEYBOARD activation shape now).
    fireEvent.mouseDown(name, { clientX: 10, clientY: 10 })
    fireEvent.click(name, { clientX: 90, clientY: 14, detail: 1 })
    await act(async () => { await sleep(40) })
    expect(harness.openFileCalls).toHaveLength(0)

    // A clean click still activates.
    fireEvent.mouseDown(name, { clientX: 10, clientY: 10 })
    fireEvent.click(name, { clientX: 11, clientY: 10, detail: 1 })
    await waitFor(() => expect(harness.openFileCalls).toHaveLength(1))
  })

  it('a live text selection suppresses the click activation (selection guard)', async () => {
    const harness = makeHarness()
    renderLibrary(harness, 'user-a', { sessionId: 'sess-9' })
    await screen.findByTestId('pc-asset-row-a-1')
    const name = screen.getByTestId('pc-asset-name-a-1')

    const original = window.getSelection
    window.getSelection = () => ({ toString: () => 'selected words' }) as Selection
    try {
      fireEvent.mouseDown(name, { clientX: 10, clientY: 10 })
      // FIX3 批六 (P2-8): a real mouse click rides detail 1 (detail 0 is the
      // keyboard shape now and passes the guards by design).
      fireEvent.click(name, { clientX: 11, clientY: 10, detail: 1 })
      await act(async () => { await sleep(40) })
      expect(harness.openFileCalls).toHaveLength(0)
    } finally {
      window.getSelection = original
    }
  })

  it('回收站行不可点：trash rows render the bare name, no click entry', async () => {
    // POO-358: same write-side entry gate as the trash view tests above —
    // reach the trash view as an everyone-editable member; the assertion
    // under test (trash rows offer no row-click entry) is read-side.
    const harness = makeHarness({
      capabilities: { featureEnabled: true, role: 'member', canManage: false, canShare: true, library: { status: 'ready' }, limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 } },
    })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-1')

    fireEvent.click(screen.getByTestId('pll-more-trash'))
    await screen.findByTestId('pc-asset-row-t-1')
    expect(screen.queryByTestId('pc-asset-name-t-1')).toBeNull()
    expect(screen.getByTestId('pc-asset-restore-t-1')).toBeTruthy()
  })

  it('rules 08+13⑧: the 「事实源」 badge rides the confirmed version and clears with the bookmark', async () => {
    // POO-358: unmarking rides the WRITE permission — run the badge-clear
    // flow as an everyone-editable member.
    const harness = makeHarness({
      capabilities: { featureEnabled: true, role: 'member', canManage: false, canShare: true, library: { status: 'ready' }, limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 } },
      activeAssets: [
        asset({ id: 'a-marked', current: { version: 1, sizeBytes: 10, mime: 'text/markdown', checksumSha256: null, createdAt: '', createdById: 'u', processing: 'indexed', confirmedAt: '2026-01-05T00:00:00.000Z', confirmedByUserId: 'user-a' } as PcAssetDto['current'] }),
        asset({ id: 'a-plain' }),
      ],
    })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-marked')

    // The light badge beside the name: Bookmark icon + text, NO title (it
    // must not borrow the row-end bookmark's action copy).
    const badge = screen.getByTestId('pc-asset-factsource-a-marked')
    expect(badge.getAttribute('title')).toBeNull()
    expect(badge.textContent).toContain(i18n.t('projectContext.badges.factSource'))
    expect(screen.queryByTestId('pc-asset-factsource-a-plain')).toBeNull()

    // Unmarking is a local-first write — the badge disappears immediately.
    fireEvent.click(screen.getByTestId('pc-asset-bookmark-a-marked'))
    await waitFor(() => expect(screen.queryByTestId('pc-asset-factsource-a-marked')).toBeNull())
  })
})

describe('POO-368 rule 09: 激活描边派生自右栏镜像', () => {
  it('the outline marks the row whose file tab is ACTIVE in an EXPANDED pane; collapse/popout/tab-switch clear it', async () => {
    setAreaMirror('sess-9')
    const harness = makeHarness()
    renderLibrary(harness, 'user-a', { sessionId: 'sess-9' })
    await screen.findByTestId('pc-asset-row-a-1')

    expect(screen.getByTestId('pc-asset-row-a-1').getAttribute('data-active-in-pane')).toBe('true')
    expect(screen.getByTestId('pc-asset-row-a-2').getAttribute('data-active-in-pane')).toBeNull()

    // Pane collapsed → the pane shows nothing.
    setAreaMirror('sess-9', { collapsed: true })
    await waitFor(() => expect(screen.getByTestId('pc-asset-row-a-1').getAttribute('data-active-in-pane')).toBeNull())

    // Popout carries the tabs → never lights a row (rule 05).
    setAreaMirror('sess-9', { popout: { windowId: 9, manual: true, bounds: null } })
    await waitFor(() => expect(screen.getByTestId('pc-asset-row-a-1').getAttribute('data-active-in-pane')).toBeNull())

    // The active tab moved off the file → gone (close/switch clears it).
    setAreaMirror('sess-9')
    const store = getDefaultStore()
    const mirrors = store.get(browserAreaMirrorsAtom)
    const key = areaKey(SCOPE.workspaceId, 'sess-9')
    const entry = mirrors.get(key)!
    const next = new Map(mirrors)
    next.set(key, { ...entry, info: { ...entry.info, activeTabId: null } })
    store.set(browserAreaMirrorsAtom, next)
    await waitFor(() => expect(screen.getByTestId('pc-asset-row-a-1').getAttribute('data-active-in-pane')).toBeNull())
  })
})

describe('POO-368 rule 11: 详情列与右栏无条件互斥（Q9-A）', () => {
  it('opening the wide detail collapses the pane; closing it by any means restores (most recent action wins)', async () => {
    setAreaMirror('sess-9')
    const harness = makeHarness({ factEntries: [FACT_ENTRY] })
    renderLibrary(harness, 'user-a', { sessionId: 'sess-9' })
    await screen.findByTestId('pc-asset-row-a-1')
    // POO-456: fact rows render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-1')
    expect(harness.setCollapsedCalls).toHaveLength(0)

    // Detail opens → the pane collapses (the detail is the latest action).
    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-1'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())
    await waitFor(() => expect(harness.setCollapsedCalls).toEqual([
      { sessionId: 'sess-9', collapsed: true },
    ]))
    // FIX3 批六: the broadcast lands a beat later — wait for the mirrored
    // truth before the next step, as the real flow does.
    await waitForMirrorCollapsed('sess-9', true)

    // ANY close (the × here) restores the pane — the mutex's own collapse is
    // what gets undone.
    fireEvent.click(screen.getByTestId('pc-fact-detail-close'))
    await waitFor(() => expect(screen.queryByTestId('pc-facts-detail-column')).toBeNull())
    await waitFor(() => expect(harness.setCollapsedCalls).toEqual([
      { sessionId: 'sess-9', collapsed: true },
      { sessionId: 'sess-9', collapsed: false },
    ]))
  })

  it('a filter change closing the detail restores the pane as well', async () => {
    setAreaMirror('sess-9')
    const harness = makeHarness({ factEntries: [FACT_ENTRY] })
    renderLibrary(harness, 'user-a', { sessionId: 'sess-9' })
    await screen.findByTestId('pc-asset-row-a-1')
    // POO-456: fact rows render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-1')

    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-1'))
    await waitFor(() => expect(harness.setCollapsedCalls.some((call) => call.collapsed === true)).toBe(true))
    // FIX3 批六: wait for the collapse broadcast to land before closing.
    await waitForMirrorCollapsed('sess-9', true)

    // Switching to 资料 re-targets the list → the detail closes → restore.
    fireEvent.click(screen.getByTestId('pll-kind-files'))
    await waitFor(() => expect(screen.queryByTestId('pc-facts-detail-column')).toBeNull())
    await waitFor(() => expect(harness.setCollapsedCalls.some((call) => call.collapsed === false)).toBe(true))
  })

  it('a popped-out area never triggers the mutex (rule 05)', async () => {
    setAreaMirror('sess-9', { popout: { windowId: 9, manual: true, bounds: null } })
    const harness = makeHarness({ factEntries: [FACT_ENTRY] })
    renderLibrary(harness, 'user-a', { sessionId: 'sess-9' })
    await screen.findByTestId('pc-asset-row-a-1')
    // POO-456: fact rows render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-1')

    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-1'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())
    await act(async () => { await sleep(40) })
    expect(harness.setCollapsedCalls).toHaveLength(0)
  })

  it('compact keeps the overlay form — the mutex never participates', async () => {
    setAreaMirror('sess-9')
    const harness = makeHarness({ factEntries: [FACT_ENTRY] })
    const AppProvider = AppShellProvider as unknown as (props: { children?: React.ReactNode; value?: unknown }) => React.ReactElement
    const LayerProvider = DismissibleLayerProvider as unknown as (props: { children?: React.ReactNode }) => React.ReactElement
    render(createElement(
      AppProvider,
      { value: { isCompactMode: true } },
      createElement(
        LayerProvider,
        {},
        createElement(
          I18nextProvider,
          { i18n },
          createElement(ProjectFileLibrary as unknown as (props: Record<string, unknown>) => React.ReactElement, {
            scope: SCOPE,
            sessionId: 'sess-9',
          }),
        ),
      ),
    ))
    // POO-456: fact rows render in their own 事实 view now (the compact
    // overlay covers the same list).
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-1')

    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-1'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-overlay')).toBeTruthy())
    await act(async () => { await sleep(40) })
    expect(harness.setCollapsedCalls).toHaveLength(0)
  })
})

describe('POO-368 U4 wiring: 降权 / 进度线 / stale 条（rule 13④⑤⑦ + rule 17⑥）', () => {
  it('a slow revalidation shows the 2px line past the threshold; the result swaps it out', async () => {
    const harness = makeHarness({ listDelayMs: 450 })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-1')
    // The first (parallel) load validated too fast to ever owe a line.
    expect(screen.queryByTestId('pc-list-progress-line')).toBeNull()

    // The debounced search revalidates a NEW key: the fetch outlives 300ms →
    // the line appears, then the answer replaces it.
    fireEvent.change(screen.getByTestId('pc-search'), { target: { value: 'spec' } })
    await screen.findByTestId('pc-list-progress-line', {}, { timeout: 3000 })
    await waitFor(() => expect(screen.queryByTestId('pc-list-progress-line')).toBeNull(), { timeout: 3000 })
    expect(harness.listCalls.at(-1)).toMatchObject({ q: 'spec' })
    // 负载预算：listDelayMs 450 真实定时器 + 三段 3s 等待链，共享开发机高负载
    // （load≥5.7）下会超过默认 5s 用例预算（isolated sweep 记录 75s 后红；
    // 单文件与专项低负载 sweep 恒绿），放宽到 30s——断言与等待语义不变。
  }, 30000)

  it('a cache miss borrows the previous rows DEGRADED (half-transparent, inert) until the truth lands', async () => {
    const harness = makeHarness({ listDelayMs: 450 })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-1')

    fireEvent.click(screen.getByTestId('pll-more-failed'))
    // The miss borrows the previous key's rows — visible but degraded.
    const degradedList = await screen.findByTestId('pc-list')
    await waitFor(() => expect(degradedList.className).toContain('opacity-60'))
    expect(degradedList.className).toContain('pointer-events-none')
    expect(degradedList.getAttribute('aria-busy')).toBe('true')
    // The answer swaps the borrow out — normal weight returns.
    await waitFor(() => expect(screen.getByTestId('pc-list').className).not.toContain('opacity-60'), { timeout: 3000 })
    expect(screen.getByTestId('pc-asset-row-a-2')).toBeTruthy()
    expect(screen.queryByTestId('pc-asset-row-a-1')).toBeNull()
  })

  it('a failed revalidation keeps the rows and shows the stale bar; 重试 re-syncs (rule 13⑦)', async () => {
    const harness = makeHarness()
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-1')
    // Only the REVALIDATION fails — the first (seed) load succeeded, so the
    // kept rows + stale pill path is the one under test (not the no-cache
    // error face).
    harness.listFailuresLeft = 1

    fireEvent.click(screen.getByTestId('pll-more-failed'))
    // The revalidation failed over kept data — the inline staleness bar.
    await screen.findByTestId('pc-stale-banner', {}, { timeout: 3000 })
    expect(screen.getByTestId('pc-asset-row-a-1')).toBeTruthy()
    // 重试 re-runs the revalidation (the failure budget is spent) — the bar
    // clears with the fresh answer.
    fireEvent.click(screen.getByTestId('pc-stale-retry'))
    await waitFor(() => expect(screen.queryByTestId('pc-stale-banner')).toBeNull(), { timeout: 3000 })
    expect(harness.listCalls.filter((call) => call.processing === 'failed').length).toBeGreaterThanOrEqual(2)
  })
})

// ---------------------------------------------------------------------------
// FIX3 修复批六 — P1-3 / P1-4 / P2-7 / P2-10 / P2-12 / P2-13.
// ---------------------------------------------------------------------------

describe('FIX3 批六 (P1-3): 事实借用的降权只压需要事实的视图', () => {
  it('facts 借用在途时切「资料」→ 列表立即恢复正常（不被禁用 hook 的降权旗锁死）', async () => {
    const harness = makeHarness({ factEntries: [FACT_ENTRY], factsDelayMs: 400 })
    renderLibrary(harness, 'user-a', { sessionId: 'sess-9' })
    await screen.findByTestId('pc-asset-row-a-1')
    // POO-456: facts render in their own 事实 view now — switch there first
    // so the initial facts read lands BEFORE the search re-keys (a
    // key-change over an empty cache is a plain load, not a borrow).
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-1')

    // The search re-keys BOTH hooks: assets land instantly, the facts read
    // is held 400ms — the cached facts rows borrow DEGRADED meanwhile.
    fireEvent.change(screen.getByTestId('pc-search'), { target: { value: 'File' } })
    await waitFor(() => expect(harness.listCalls.at(-1)).toMatchObject({ q: 'File' }), { timeout: 3000 })
    await waitFor(() => expect(screen.getByTestId('pc-list').className).toContain('opacity-60'), { timeout: 3000 })
    expect(screen.getByTestId('pc-list').getAttribute('aria-busy')).toBe('true')

    // 切「资料」 while the facts borrow is still in flight: the list returns
    // to normal weight IMMEDIATELY (pre-fix the disabled facts hook's stale
    // `isDegraded` kept the file list locked inert).
    fireEvent.click(screen.getByTestId('pll-kind-files'))
    await waitFor(() => expect(screen.getByTestId('pc-list').className).not.toContain('opacity-60'), { timeout: 3000 })
    expect(screen.getByTestId('pc-list').getAttribute('aria-busy')).toBeNull()

    // The held facts answer lands later — the file list stays normal.
    await act(async () => { await sleep(500) })
    expect(screen.getByTestId('pc-list').className).not.toContain('opacity-60')
    expect(screen.getByTestId('pc-asset-row-a-1')).toBeTruthy()
  })
})

describe('FIX3 批六 (P1-4): 恢复方向竞态 — 「参考了」跳转重开详情，右栏按最近动作重新收栏', () => {
  it('详情 A 开着跳事实 B：详情保持 B、收栏重发（修复前：右栏在 B 下展开，或 B 被关掉）', async () => {
    setAreaMirror('sess-9')
    const entryB = { ...FACT_ENTRY, id: 'e-2', title: '节奏口径' }
    const harness = makeHarness({ factEntries: [FACT_ENTRY, entryB] })
    const { rerender } = renderLibrary(harness, 'user-a', { sessionId: 'sess-9' })
    await screen.findByTestId('pc-asset-row-a-1')
    // POO-456: fact rows render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-1')

    // Detail A opens → the pane collapses (the mutex) — and the broadcast
    // lands (the async one-beat mock).
    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-1'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())
    await waitFor(() => expect(harness.setCollapsedCalls).toEqual([{ sessionId: 'sess-9', collapsed: true }]))
    await waitForMirrorCollapsed('sess-9', true)

    // The 「参考了」 jump to fact B: it closes the detail (the mutex sends
    // the restore) and re-opens it on B once the list settles — all before
    // the restore's broadcast lands.
    rerender({ sessionId: 'sess-9', initialEntryId: { id: 'e-2' } })

    await waitFor(() => expect(screen.getByTestId('pc-fact-detail-title').textContent).toContain('节奏口径'), { timeout: 3000 })
    // The restore lands under the RE-OPENED detail: the detail is the most
    // recent action — the mutex re-sends the collapse (never closes B).
    await waitFor(() => expect(harness.setCollapsedCalls).toEqual([
      { sessionId: 'sess-9', collapsed: true },
      { sessionId: 'sess-9', collapsed: false },
      { sessionId: 'sess-9', collapsed: true },
    ]), { timeout: 3000 })
    expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy()
    expect(screen.getByTestId('pc-fact-detail-title').textContent).toContain('节奏口径')
  })
})

describe('FIX3 批六 (P2-7): stale 条与 error 条同门控', () => {
  it('facts 的 stale 条不悬挂在「资料」视图', async () => {
    const harness = makeHarness({ factEntries: [FACT_ENTRY] })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-1')
    // POO-456: facts render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-1')

    // Only the FACTS revalidation fails over kept data — the staleness bar
    // shows while facts are wanted (rule 13⑦).
    harness.factsFailuresLeft = 1
    fireEvent.change(screen.getByTestId('pc-search'), { target: { value: 'File' } })
    await screen.findByTestId('pc-stale-banner', {}, { timeout: 3000 })

    // 切「资料」: facts are no longer wanted — the disabled hook's stale
    // flag must stop gating the banner (the error bar's exact gate).
    fireEvent.click(screen.getByTestId('pll-kind-files'))
    await waitFor(() => expect(screen.queryByTestId('pc-stale-banner')).toBeNull(), { timeout: 3000 })
    expect(screen.getByTestId('pc-asset-row-a-1')).toBeTruthy()
  })
})

describe('FIX3 批六 (P2-10): 互斥边角三条', () => {
  it('a) 镜像未到时开详情 → 镜像首到（expanded）补发收栏而非关详情', async () => {
    const harness = makeHarness({ factEntries: [FACT_ENTRY] })
    renderLibrary(harness, 'user-a', { sessionId: 'sess-9' })
    await screen.findByTestId('pc-asset-row-a-1')
    // POO-456: fact rows render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-1')
    expect(harness.setCollapsedCalls).toHaveLength(0)

    // The detail opens while NO mirror exists (the area has not reported).
    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-1'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())
    await act(async () => { await sleep(40) })
    expect(harness.setCollapsedCalls).toHaveLength(0)

    // The mirror's FIRST arrival reads expanded — the detail's yield was
    // never sent, so it is sent NOW, and the detail stays (pre-fix the
    // arrival was misread as a user re-expand and closed the detail).
    setAreaMirror('sess-9')
    await waitFor(() => expect(harness.setCollapsedCalls).toEqual([{ sessionId: 'sess-9', collapsed: true }]))
    expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy()
  })

  it('b) 带详情切会话：原会话互斥收起的栏恢复，新会话镜像首到再收栏', async () => {
    setAreaMirror('sess-9')
    const harness = makeHarness({ factEntries: [FACT_ENTRY] })
    const { rerender } = renderLibrary(harness, 'user-a', { sessionId: 'sess-9' })
    await screen.findByTestId('pc-asset-row-a-1')
    // POO-456: fact rows render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-1')

    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-1'))
    await waitFor(() => expect(harness.setCollapsedCalls).toEqual([{ sessionId: 'sess-9', collapsed: true }]))
    // The broadcast lands a beat later — wait for the mirrored truth.
    await waitForMirrorCollapsed('sess-9', true)

    // Switching the session with the detail open: the OLD session's mutex
    // collapse is undone — the pane must not stay collapsed by a mutex that
    // no longer owns it.
    rerender({ sessionId: 'sess-10' })
    await waitFor(() => expect(harness.setCollapsedCalls).toEqual([
      { sessionId: 'sess-9', collapsed: true },
      { sessionId: 'sess-9', collapsed: false },
    ]))

    // The new session's mirror arrives expanded — the (still open) detail
    // wins and the new pane collapses.
    setAreaMirror('sess-10')
    await waitFor(() => expect(harness.setCollapsedCalls).toEqual([
      { sessionId: 'sess-9', collapsed: true },
      { sessionId: 'sess-9', collapsed: false },
      { sessionId: 'sess-10', collapsed: true },
    ]))
    expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy()
  })

  it('c) compact 开着详情切宽屏：收栏而非关详情', async () => {
    setAreaMirror('sess-9')
    const harness = makeHarness({ factEntries: [FACT_ENTRY] })
    const { rerender } = renderLibrary(harness, 'user-a', { sessionId: 'sess-9', compact: true })
    // POO-456: fact rows render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-1')

    // The compact overlay form — the mutex never participates.
    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-1'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-overlay')).toBeTruthy())
    await act(async () => { await sleep(40) })
    expect(harness.setCollapsedCalls).toHaveLength(0)

    // Widening with the detail open: the detail's yield was never sent (the
    // mutex was compact-exempt) — the PANE yields, not the detail (pre-fix
    // the wide re-judge closed the detail instead).
    rerender({ sessionId: 'sess-9', compact: false })
    await waitFor(() => expect(harness.setCollapsedCalls).toEqual([{ sessionId: 'sess-9', collapsed: true }]))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())
    expect(screen.queryByTestId('pc-facts-detail-overlay')).toBeNull()
  })
})

describe('FIX3 批六 (P2-12): rule 13⑤ 首载骨架行', () => {
  it('首载（无借用内容）渲染 5 条固定行高骨架行，而非「加载中」文字', async () => {
    const harness = makeHarness({ listDelayMs: 250 })
    renderLibrary(harness)
    const loading = await screen.findByTestId('pc-loading')
    expect(loading.children).toHaveLength(5)
    for (const child of Array.from(loading.children)) {
      expect(child.className).toContain('animate-pulse')
      expect(child.className).toContain('h-[52px]')
      expect(child.className).toContain('rounded-xl')
    }
    // No 「加载中」 text — the skeleton IS the status face (role=status stays).
    expect(loading.textContent).toBe('')
    await waitFor(() => expect(screen.queryByTestId('pc-loading')).toBeNull(), { timeout: 3000 })
    await screen.findByTestId('pc-asset-row-a-1')
  })
})

describe('FIX3 批六 (P2-13): 互斥与跳转的断言缺口', () => {
  it('栏重现（用户自行展开）→ 详情让位；用户展开不被重发的 IPC 覆盖', async () => {
    setAreaMirror('sess-9')
    const harness = makeHarness({ factEntries: [FACT_ENTRY] })
    renderLibrary(harness, 'user-a', { sessionId: 'sess-9' })
    await screen.findByTestId('pc-asset-row-a-1')
    // POO-456: fact rows render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-1')

    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-1'))
    await waitFor(() => expect(harness.setCollapsedCalls).toEqual([{ sessionId: 'sess-9', collapsed: true }]))
    // The broadcast lands a beat later — wait for the mirrored truth.
    await waitForMirrorCollapsed('sess-9', true)

    // The user expands the pane under the open detail — the pane is the
    // most recent action: the detail yields (栏重现→关详情).
    setAreaMirror('sess-9', { collapsed: false })
    // The atom write lands outside act — flush the mirror commit through the
    // component before polling (the mutex closes the detail on that run).
    await act(async () => { await sleep(100) })
    await waitFor(() => expect(screen.queryByTestId('pc-facts-detail-column')).toBeNull())
    await act(async () => { await sleep(60) })
    // …and the mutex neither re-collapses nor sends a redundant restore —
    // the user's own expand is not overridden.
    expect(harness.setCollapsedCalls).toEqual([{ sessionId: 'sess-9', collapsed: true }])
  })

  it('facts 校对在途的「参考了」跳转不永久等待（isValidating 单独翻转即清闸）', async () => {
    const harness = makeHarness({ factEntries: [FACT_ENTRY] })
    const { rerender } = renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-1')
    // POO-456: facts render in their own view; the jump below needs the
    // facts cache seeded either way.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-1')

    // A settled search seeds both caches; the jump then resets it — the
    // cleared facts key revalidates from CACHE (isValidating alone marks
    // that pass, never `loading`), so the settle gate must clear on it.
    fireEvent.change(screen.getByTestId('pc-search'), { target: { value: 'zz' } })
    await waitFor(() => expect(harness.listCalls.at(-1)).toMatchObject({ q: 'zz' }), { timeout: 3000 })
    await act(async () => { await sleep(120) })

    rerender({ initialEntryId: { id: 'e-1' } })
    // The anti-starvation pin: the settle gate (awaitFactsSettleRef) must
    // clear on the silent revalidation's isValidating flip — whichever path
    // then resolves (the cached list hit or the direct pcGetEntry fallback,
    // depending on which list snapshot the gate clears against), the detail
    // OPENS instead of waiting forever.
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy(), { timeout: 3000 })
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail-title').textContent.length).toBeGreaterThan(0), { timeout: 3000 })
  })

  it('打开详情后焦点留在行上（详情列不抢焦点）', async () => {
    setAreaMirror('sess-9')
    const harness = makeHarness({ factEntries: [FACT_ENTRY] })
    renderLibrary(harness, 'user-a', { sessionId: 'sess-9' })
    // POO-456: fact rows render in their own 事实 view now.
    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-1')

    const user = userEvent.setup()
    await user.click(screen.getByTestId('pc-fact-row-entry-e-1'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())
    expect(document.activeElement?.getAttribute('data-testid')).toBe('pc-fact-row-entry-e-1')
  })
})
