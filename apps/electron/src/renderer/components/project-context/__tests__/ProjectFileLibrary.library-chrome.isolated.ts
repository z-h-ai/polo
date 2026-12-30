import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import type { ReactElement, ReactNode } from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { PcAssetDto, PcEntryDto } from '@polo-ai/shared/protocol'
import { fileURLToPath } from 'node:url'

/**
 * POO-456 资料库页收一层（LIB-LIB-01..05 的单测层等价物）：
 * - LIB-LIB-01 顶栏集合：搜索 / 上传 / 更多（⋯）；新建事实与回收站只活在
 *   「更多」菜单里，写项按 canShare 门隐藏，筛选项对只读成员保持。
 * - LIB-LIB-02 筛选集合：资料|事实 两 chip（默认资料）、无状态 chip 行、
 *   两类条目不混排、搜索占位沿用 searchPlaceholderMerged 键（值归 POO-454）。
 * - LIB-LIB-03 空态卡：emptyTitle + emptyHint + 上传，无独立新建事实按钮，
 *   chip 行仍在（fd-empty-sentence 定案画面）。
 * - LIB-LIB-04 页面级拖放（Plan 决策 5）：单文件直传（与上传弹窗确认后同
 *   一条 prepare→handleUploadSubmit 链路，不弹框）；文件夹 / zip / 多文件
 *   开现有上传弹窗确认（不绕过批量确认）；只读成员与隐藏页签完全 inert；
 *   handler stopPropagation 不冒泡到父层。
 * - LIB-LIB-05 行面不变：上传成功行照常落列表、状态徽章（pc-asset-status-*）
 *   照常渲染——行内细节回归由 AssetRow 与 interaction / read-only 套件覆盖。
 *
 * Harness 与 ProjectFileLibrary.interaction.isolated.ts 同构。
 */

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

type ToastEntry = { type: 'success' | 'error'; message: string }
const toastCalls: ToastEntry[] = []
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
    Markdown: () => null,
    classifyFile: real.classifyFile,
    isPreviewableFileName: real.isPreviewableFileName,
    // v0.88.0 合并后 ProjectFileViewer 从桶里引 legacyOfficeKind（旧格式转换
    // 分派）——本测的图不覆盖旧格式面，恒 null 让转换分支不进。
    legacyOfficeKind: () => null,
    OfficePreview: () => null,
    OfficeTextVersion: () => null,
    usePlatform: () => ({ onOpenFileExternal: async () => {}, onRevealInFinder: async () => {} }),
    // v0.88.0 合并后 lib/error-reporting 链路从同桶引 chunk 助手——链接期桩
    // （本套件不触发上报）。
    loadChunkWithFreshUrl: (loader: () => Promise<unknown>) => loader(),
    pickChunkExport: (module: Record<string, unknown>, name: string) => module[name],
    // 同链还挂 U9 改动高亮助手与预览组件——链接期桩（本套件不读它们）。
    applyChangeHighlights: () => {},
    clearChangeHighlights: () => {},
    ensureFileEditorHighlightStyles: () => {},
    findTextRange: () => null,
    revealTextRange: () => {},
    PdfPagedViewer: () => null,
    ViewerStateKeyProvider: ({ children }: { children?: unknown }) => children ?? null,
    Spinner: () => null,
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
// Radix dropdown/portal vocabulary — inert stand-ins keep every menu item in
// the DOM so the menu set can be asserted and clicked directly.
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

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { DismissibleLayerProvider } = await import('@/context/DismissibleLayerContext')
const { __resetProjectListCachesForTests } = await import('../useProjectAssets')
const { __resetProjectFactsCacheForTests } = await import('../useProjectFacts')
const { ProjectFileLibrary } = await import('../ProjectFileLibrary')

const SCOPE = { workspaceId: 'ws-chrome', productSpaceId: 'ps-1', projectId: 'pj-1' }

const WRITER_CAPS = { featureEnabled: true, role: 'member', canManage: false, canShare: true, library: { status: 'ready' }, limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 } }
const READONLY_CAPS = { featureEnabled: true, role: 'member', canManage: false, canShare: false, library: { status: 'ready' }, limits: { maxUploadBytes: 100 * 1024 * 1024, downloadUrlTtlSeconds: 60 } }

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
  } as PcAssetDto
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
} as unknown as PcEntryDto

interface ChromeHarness {
  caps: Record<string, unknown>
  assets: PcAssetDto[]
  entries: PcEntryDto[]
  listAssetsCalls: Array<Record<string, unknown>>
  prepareCalls: Array<Record<string, unknown>>
  uploadCalls: Array<Record<string, unknown>>
  uploadResponses: Array<{ asset: PcAssetDto; published: boolean }>
  uploadFailuresLeft: number
}

function makeHarness(overrides: Partial<ChromeHarness> = {}): ChromeHarness {
  const harness: ChromeHarness = {
    caps: WRITER_CAPS,
    assets: [assetFixture({ id: 'f-1' })],
    entries: [FACT_ENTRY],
    listAssetsCalls: [],
    prepareCalls: [],
    uploadCalls: [],
    uploadResponses: [],
    uploadFailuresLeft: 0,
    ...overrides,
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcListCapabilities: async () => harness.caps,
      onPcUploadProgress: () => () => {},
      pcListAssets: async (input: Record<string, unknown>) => {
        harness.listAssetsCalls.push(input)
        if (input.view === 'trash') return { assets: [], canManage: false }
        const q = typeof input.q === 'string' ? input.q.toLowerCase() : null
        let pool = harness.assets.filter((asset) => asset.status === 'active')
        if (q) pool = pool.filter((asset) => asset.name.toLowerCase().includes(q))
        return { assets: pool.map((row) => ({ ...row })), canManage: false }
      },
      pcListFacts: async () => {
        return { items: harness.entries.map((entry) => ({ kind: 'entry', entry })) }
      },
      pcGetEntry: async (input: Record<string, unknown>) => {
        return { entry: FACT_ENTRY }
      },
      pcRelatedEntries: async () => ({ related: [] }),
      // POO-385 prep (main-process stream) — the page drop rides the SAME
      // prepared shape the dialog's confirmed submit uses.
      pcPrepareUpload: async (input: Record<string, unknown>) => {
        harness.prepareCalls.push(input)
        return { sizeBytes: 10, mime: 'application/octet-stream', checksumSha256: 'b'.repeat(64), uploadToken: `tok-drop-${harness.prepareCalls.length}` }
      },
      pcCancelUpload: async () => ({ cancelled: false }),
      pcUploadFile: async (input: Record<string, unknown>) => {
        harness.uploadCalls.push(input)
        if (harness.uploadFailuresLeft > 0) {
          harness.uploadFailuresLeft -= 1
          throw Object.assign(new Error('refused'), { code: 'pc_forbidden' })
        }
        const response = harness.uploadResponses.shift()
          ?? { asset: assetFixture({ id: `f-drop-${harness.uploadCalls.length}`, name: String(input.name ?? 'dropped') }), published: true }
        return response
      },
      getFilePath: (file: { name?: string }) => `/tmp/polo-drop/${file?.name ?? 'unknown'}`,
    },
  })
  return harness
}

const AppProvider = AppShellProvider as unknown as (props: { children?: ReactElement; value?: unknown }) => ReactElement
const LayerProvider = DismissibleLayerProvider as unknown as (props: { children?: ReactElement }) => ReactElement

function libraryNode(harness: ChromeHarness, options: { active?: boolean } = {}): ReactElement {
  return createElement(
    AppProvider,
    { value: { isCompactMode: false } },
    createElement(
      LayerProvider,
      {},
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ProjectFileLibrary as unknown as (props: Record<string, unknown>) => ReactElement, {
          scope: SCOPE,
          active: options.active ?? true,
        }),
      ),
    ),
  )
}

/** The library wrapped in a parent that records bubbled drop events — the
 * page takeover must stopPropagation and keep them exclusive. */
function renderWrappedLibrary(harness: ChromeHarness, options: { active?: boolean } = {}) {
  const parentDrops: string[] = []
  const Parent = (): ReactElement =>
    createElement('div', {
      'data-testid': 'drop-parent',
      onDrop: () => parentDrops.push('parent-drop'),
      onDragEnter: () => parentDrops.push('parent-dragenter'),
    }, libraryNode(harness, options))
  const view = render(createElement(Parent))
  return { view, parentDrops }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A Files drop payload stub — one dataTransfer item per path shape. */
function dropPayload(items: Array<{ name: string; isDirectory?: boolean }>): { dataTransfer: Record<string, unknown> } {
  return {
    dataTransfer: {
      types: ['Files'],
      items: items.map((item) => ({
        kind: 'file',
        webkitGetAsEntry: () => ({ isDirectory: item.isDirectory === true }),
        getAsFile: () => ({ name: item.name }),
      })),
      files: [],
    },
  }
}

beforeEach(async () => {
  toastCalls.length = 0
  __resetProjectListCachesForTests()
  __resetProjectFactsCacheForTests()
  await i18n.changeLanguage('zh-Hans')
})
afterEach(async () => {
  cleanup()
  await sleep(20)
})

describe('POO-456 LIB-LIB-01: 顶栏集合', () => {
  it('可写成员：只留 搜索/上传/更多；新建事实与回收站只在「更多」菜单（工具栏按钮已撤）', async () => {
    const harness = makeHarness()
    render(libraryNode(harness))
    await screen.findByTestId('pc-asset-row-f-1')

    expect(screen.getByTestId('pc-search')).toBeTruthy()
    expect(screen.getByTestId('pc-upload-button')).toBeTruthy()
    expect(screen.getByTestId('pll-more-button')).toBeTruthy()
    // The retired toolbar buttons are GONE (not merely hidden) — POO-456.
    expect(screen.queryByTestId('pc-facts-new')).toBeNull()
    expect(screen.queryByTestId('pc-trash-button')).toBeNull()

    // The 「更多」 menu carries the six retired affordances with the
    // EXISTING copy keys (values belong to POO-454).
    expect(screen.getByTestId('pll-more-new-fact').textContent).toContain(i18n.t('projectContext.facts.newEntry'))
    expect(screen.getByTestId('pll-more-trash').textContent).toContain(i18n.t('projectContext.library.trash'))
    expect(screen.getByTestId('pll-more-factsource').textContent).toContain(i18n.t('projectContext.library.factSourceOnly'))
    expect(screen.getByTestId('pll-more-processing').textContent).toContain(i18n.t('projectContext.statusFilter.processing'))
    expect(screen.getByTestId('pll-more-failed').textContent).toContain(i18n.t('projectContext.statusFilter.failed'))
    expect(screen.getByTestId('pll-more-archived').textContent).toContain(i18n.t('projectContext.facts.archivedView'))

    // The menu write actions keep their old toolbar semantics.
    fireEvent.click(screen.getByTestId('pll-more-trash'))
    await waitFor(() => expect(screen.getByTestId('pc-library-trash')).toBeTruthy())
  })

  it('只读成员：菜单写项隐藏（canShare 门），筛选项保持；上传按钮隐藏', async () => {
    const harness = makeHarness({ caps: READONLY_CAPS })
    render(libraryNode(harness))
    await screen.findByTestId('pc-asset-row-f-1')

    expect(screen.queryByTestId('pc-upload-button')).toBeNull()
    expect(screen.queryByTestId('pll-more-new-fact')).toBeNull()
    expect(screen.queryByTestId('pll-more-trash')).toBeNull()
    // The filter-type items keep the old filter bar's ungated visibility.
    expect(screen.getByTestId('pll-more-factsource')).toBeTruthy()
    expect(screen.getByTestId('pll-more-processing')).toBeTruthy()
    expect(screen.getByTestId('pll-more-failed')).toBeTruthy()
    expect(screen.getByTestId('pll-more-archived')).toBeTruthy()
    expect(screen.getByTestId('pc-readonly-notice')).toBeTruthy()
  })
})

describe('POO-456 LIB-LIB-02: 两筛选与不混排', () => {
  it('筛选只有 资料|事实 两 chip、默认资料；无状态 chip 行；占位沿用现有键', async () => {
    const harness = makeHarness()
    render(libraryNode(harness))
    await screen.findByTestId('pc-asset-row-f-1')

    const kindRow = screen.getByTestId('pll-kind-row')
    expect(kindRow.children).toHaveLength(2)
    expect(screen.getByTestId('pll-kind-files').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('pll-kind-facts').getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByTestId('pll-kind-files').textContent).toContain(i18n.t('projectContext.kindFilter.files'))
    expect(screen.getByTestId('pll-kind-facts').textContent).toContain(i18n.t('projectContext.tabs.facts'))

    // The old production filter row (kind chips / factsource toggle / status
    // chips / 已归档 toggle) is gone from the normal face.
    expect(screen.queryByTestId('pc-filter-row')).toBeNull()
    expect(screen.queryByTestId('pc-filter-factsonly')).toBeNull()
    expect(screen.queryByTestId('pc-status-filter-processing')).toBeNull()
    expect(screen.queryByTestId('pc-facts-view-archived')).toBeNull()

    // 搜索占位 rides the EXISTING key (POO-454 renames the value to 搜索资料).
    const search = screen.getByTestId('pc-search') as HTMLInputElement
    expect(search.placeholder).toBe(i18n.t('projectContext.library.searchPlaceholderMerged'))
  })

  it('不混排：资料视图只有文件行；事实视图只有条目行', async () => {
    const harness = makeHarness()
    render(libraryNode(harness))
    await screen.findByTestId('pc-asset-row-f-1')

    const rowIds = () => Array.from(document.querySelectorAll('[data-testid="pc-list"] > [data-testid]'))
      .map((el) => el.getAttribute('data-testid') ?? '')
    expect(rowIds()).toEqual(['pc-asset-row-f-1'])

    fireEvent.click(screen.getByTestId('pll-kind-facts'))
    await screen.findByTestId('pc-fact-row-entry-e-1')
    expect(rowIds()).toEqual(['pc-fact-row-entry-e-1'])
    expect(screen.queryByTestId('pc-asset-row-f-1')).toBeNull()

    fireEvent.click(screen.getByTestId('pll-kind-files'))
    await screen.findByTestId('pc-asset-row-f-1')
    expect(screen.queryByTestId('pc-fact-row-entry-e-1')).toBeNull()
  })
})

describe('POO-456 LIB-LIB-03: 空态卡', () => {
  it('「还没有资料」+ 那句话 + 上传；不再有独立新建事实按钮；chip 行仍在', async () => {
    const harness = makeHarness({ assets: [], entries: [] })
    render(libraryNode(harness))
    await screen.findByTestId('pc-empty')

    const card = screen.getByTestId('pc-empty')
    // The keys are the EXISTING ones (POO-454 fixes their values to the
    // finalized copy 「还没有资料」 + the 12-17 sentence).
    expect(card.textContent).toContain(i18n.t('projectContext.library.emptyTitle'))
    expect(card.textContent).toContain(i18n.t('projectContext.library.emptyHint'))
    expect(screen.getByTestId('pc-empty-upload')).toBeTruthy()
    // No standalone 新建事实 button on the card — it lives in 「更多」.
    expect(screen.queryByTestId('pc-empty-new-fact')).toBeNull()
    expect(screen.getByTestId('pll-more-new-fact')).toBeTruthy()
    // The fd-empty-sentence face keeps the 资料|事实 chip row.
    expect(screen.getByTestId('pll-kind-row')).toBeTruthy()
    expect(screen.getByTestId('pc-upload-button')).toBeTruthy()
  })
})

describe('POO-456 LIB-LIB-04: 页面级拖放', () => {
  it('拖单个文件：直接走与上传弹窗同一条上传链路（prep→pcUploadFile），不弹框', async () => {
    const harness = makeHarness()
    const { parentDrops } = renderWrappedLibrary(harness)
    await screen.findByTestId('pc-asset-row-f-1')

    // Drag-over arms the takeover (the drop hint overlay)…
    fireEvent.dragEnter(screen.getByTestId('pc-library'), { dataTransfer: { types: ['Files'] } })
    expect(screen.getByTestId('pc-library-drop-overlay')).toBeTruthy()
    // …and does NOT leak to the parent layer (stopPropagation).
    expect(parentDrops).toEqual([])

    fireEvent.drop(screen.getByTestId('pc-library'), dropPayload([{ name: 'spec.md' }]))
    // preventDefault WAS called (fireEvent returns false for prevented).
    expect(parentDrops).toEqual([])
    await waitFor(() => expect(harness.prepareCalls).toHaveLength(1))
    expect(harness.prepareCalls[0].filePath).toBe('/tmp/polo-drop/spec.md')
    await waitFor(() => expect(harness.uploadCalls).toHaveLength(1))
    // The SAME input shape the dialog's confirmed submit hands over.
    expect(harness.uploadCalls[0]).toMatchObject({
      workspaceId: 'ws-chrome',
      productSpaceId: 'ps-1',
      projectId: 'pj-1',
      mode: 'create',
      filePath: '/tmp/polo-drop/spec.md',
      name: 'spec.md',
      sizeBytes: 10,
      checksumSha256: 'b'.repeat(64),
    })
    // The prep-registered control token rides along (the renderer mints it;
    // the mock's main-side echo is ignored, same as in production).
    expect(typeof harness.uploadCalls[0].uploadToken).toBe('string')
    expect((harness.uploadCalls[0].uploadToken as string).length).toBeGreaterThan(0)
    // No dialog, and the user hears about it.
    expect(screen.queryByTestId('pc-upload-dialog')).toBeNull()
    expect(toastCalls.some((entry) => entry.type === 'success')).toBe(true)
    // The overlay disarms after the drop.
    await waitFor(() => expect(screen.queryByTestId('pc-library-drop-overlay')).toBeNull())
  })

  it('拖 zip：打开现有上传弹窗确认（不绕过批量确认，不直接上传）', async () => {
    const harness = makeHarness()
    render(libraryNode(harness))
    await screen.findByTestId('pc-asset-row-f-1')

    fireEvent.drop(screen.getByTestId('pc-library'), dropPayload([{ name: 'bundle.zip' }]))
    await waitFor(() => expect(screen.getByTestId('pc-upload-dialog')).toBeTruthy())
    expect(harness.uploadCalls).toHaveLength(0)
    expect(harness.prepareCalls).toHaveLength(0)
  })

  it('拖文件夹：打开现有上传弹窗确认（文件夹扫描不绕过确认）', async () => {
    const harness = makeHarness()
    render(libraryNode(harness))
    await screen.findByTestId('pc-asset-row-f-1')

    fireEvent.drop(screen.getByTestId('pc-library'), dropPayload([{ name: 'docs', isDirectory: true }]))
    await waitFor(() => expect(screen.getByTestId('pc-upload-dialog')).toBeTruthy())
    expect(harness.uploadCalls).toHaveLength(0)
    expect(harness.prepareCalls).toHaveLength(0)
  })

  it('拖多个文件：打开现有上传弹窗确认（页面不擅自批量写）', async () => {
    const harness = makeHarness()
    render(libraryNode(harness))
    await screen.findByTestId('pc-asset-row-f-1')

    fireEvent.drop(screen.getByTestId('pc-library'), dropPayload([{ name: 'a.md' }, { name: 'b.md' }]))
    await waitFor(() => expect(screen.getByTestId('pc-upload-dialog')).toBeTruthy())
    expect(harness.uploadCalls).toHaveLength(0)
    expect(harness.prepareCalls).toHaveLength(0)
  })

  it('弹窗开着时页面拖放让位（弹窗自己的拖放区保持原样）', async () => {
    const harness = makeHarness()
    render(libraryNode(harness))
    await screen.findByTestId('pc-asset-row-f-1')

    fireEvent.drop(screen.getByTestId('pc-library'), dropPayload([{ name: 'bundle.zip' }]))
    await waitFor(() => expect(screen.getByTestId('pc-upload-dialog')).toBeTruthy())
    const prepareCallsAtDialog = harness.prepareCalls.length

    // A drop onto the PAGE while the dialog is open does nothing here — the
    // dialog owns its drop zone and the page takeover stands down.
    fireEvent.drop(screen.getByTestId('pc-library'), dropPayload([{ name: 'other.md' }]))
    await act(async () => { await sleep(60) })
    expect(harness.prepareCalls.length).toBe(prepareCallsAtDialog)
    expect(harness.uploadCalls).toHaveLength(0)
    expect(screen.queryByTestId('pc-library-drop-overlay')).toBeNull()
  })

  it('只读成员拖放完全 inert：不接住、不阻止默认、不拦冒泡、无上传', async () => {
    const harness = makeHarness({ caps: READONLY_CAPS })
    const { parentDrops } = renderWrappedLibrary(harness)
    await screen.findByTestId('pc-asset-row-f-1')

    fireEvent.dragEnter(screen.getByTestId('pc-library'), { dataTransfer: { types: ['Files'] } })
    expect(screen.queryByTestId('pc-library-drop-overlay')).toBeNull()

    // fireEvent returns TRUE when nothing called preventDefault — the event
    // traveled exactly as before the takeover existed (the parent layer sees
    // both the enter and the drop untouched).
    const handled = fireEvent.drop(screen.getByTestId('pc-library'), dropPayload([{ name: 'spec.md' }]))
    expect(handled).toBe(true)
    expect(parentDrops).toEqual(['parent-dragenter', 'parent-drop'])
    await act(async () => { await sleep(60) })
    expect(harness.prepareCalls).toHaveLength(0)
    expect(harness.uploadCalls).toHaveLength(0)
    expect(screen.queryByTestId('pc-upload-dialog')).toBeNull()
  })

  it('隐藏页签（active=false）拖放同样 inert', async () => {
    const harness = makeHarness()
    const { parentDrops } = renderWrappedLibrary(harness, { active: false })
    // active=false pauses the reads — the pane renders its loading face; the
    // takeover must still be fully inert while hidden.
    expect(screen.getByTestId('pc-library')).toBeTruthy()

    const handled = fireEvent.drop(screen.getByTestId('pc-library'), dropPayload([{ name: 'spec.md' }]))
    expect(handled).toBe(true)
    expect(parentDrops).toEqual(['parent-drop'])
    await act(async () => { await sleep(60) })
    expect(harness.prepareCalls).toHaveLength(0)
    expect(harness.uploadCalls).toHaveLength(0)
    expect(screen.queryByTestId('pc-upload-dialog')).toBeNull()
  })

  it('直传失败走共享 pc_* 错误文案（toast），不弹框不留半截状态', async () => {
    const harness = makeHarness({ uploadFailuresLeft: 1 })
    render(libraryNode(harness))
    await screen.findByTestId('pc-asset-row-f-1')

    fireEvent.drop(screen.getByTestId('pc-library'), dropPayload([{ name: 'spec.md' }]))
    await waitFor(() => expect(harness.uploadCalls).toHaveLength(1))
    await waitFor(() => expect(toastCalls.some((entry) => entry.type === 'error')).toBe(true))
    expect(screen.queryByTestId('pc-upload-dialog')).toBeNull()
  })
})

describe('POO-456 LIB-LIB-05: 行面与状态标记不变', () => {
  it('直传成功的新行照常落列表；处理中行照常带状态徽章', async () => {
    const harness = makeHarness({
      assets: [
        assetFixture({ id: 'f-1' }),
        assetFixture({ id: 'f-prep', current: { version: 1, sizeBytes: 10, mime: 'text/markdown', checksumSha256: null, createdAt: '', createdById: 'u', processing: 'processing', confirmedAt: null, confirmedByUserId: null } as PcAssetDto['current'] }),
      ],
    })
    render(libraryNode(harness))
    await screen.findByTestId('pc-asset-row-f-1')

    // The processing badge (正在准备) renders on the row exactly as before.
    expect(screen.getByTestId('pc-asset-status-f-prep')).toBeTruthy()

    // A dropped file lands as a regular row after the wire answers.
    fireEvent.drop(screen.getByTestId('pc-library'), dropPayload([{ name: 'dropped.md' }]))
    harness.assets = [...harness.assets, assetFixture({ id: 'f-dropped', name: 'dropped.md' })]
    await waitFor(() => expect(screen.getByTestId('pc-asset-row-f-dropped')).toBeTruthy())
    expect(screen.getByTestId('pc-asset-name-f-dropped')).toBeTruthy()
  })
})
