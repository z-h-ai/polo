/** POO-261 C6 拍板点 2 — AssetRow「下载到本机」 (fetch-to-local; POO-304 FP-24
 * rename from 取到本机) isolated
 * happy-dom render with a FRESH stub, independent of the
 * useDistillEntries/interaction harnesses:
 * - the row menu carries the entry only when the caller can offer it (a
 *   hosting sessionId exists), and its title states the destination;
 * - the library-level flow reaches the wire with scope + sessionId + assetId,
 *   toasts the SAVED PATH with 「在文件夹中显示」, and maps
 *   `pc_local_file_failed` to its own copy (never the ~/Downloads copy). */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import type { ReactNode } from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { PcAssetDto } from '@polo-ai/shared/protocol'
import { fileURLToPath } from 'node:url'

GlobalRegistrator.register()
setupI18n()

type ToastEntry = { type: 'success' | 'error'; message: string; options?: { action?: { label: string; onClick: () => void } } }
const toastCalls: ToastEntry[] = []
mock.module('sonner', () => {
  const push = (type: 'success' | 'error') => (message: string, options?: { action?: { label: string; onClick: () => void } }) => {
    toastCalls.push({ type, message, ...(options ? { options } : {}) })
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

// The overlay host now pulls the shared viewer (POO-304 D10), which reads
// useOptionalTheme — ThemeContext uses Vite's import.meta.glob, so it is
// stubbed here (same stand-in as the FileTabContent test).
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))
// POO-333 组B: ProjectFileLibrary now reads the AppShell context
// (isCompactMode for the layout); this suite renders the library standalone,
// so a neutral non-compact value keeps the read closed.
mock.module('@/context/AppShellContext', () => ({
  AppShellProvider: ({ children }: { children?: unknown }) => children ?? null,
  useAppShellContext: () => ({ isCompactMode: false }),
  useOptionalAppShellContext: () => ({ isCompactMode: false }),
}))
// POO-333 组B: ProjectFileLibrary registers itself as a dismissible layer; the
// standalone render has no provider, so the registration becomes a no-op.
mock.module('@/context/DismissibleLayerContext', () => ({
  DismissibleLayerProvider: ({ children }: { children?: unknown }) => children ?? null,
  useDismissibleLayerRegistry: () => ({ registerLayer: () => () => {} }),
  useRegisterDismissibleLayer: () => {},
}))
// POO-304 (D10): AssetRow now imports `isPreviewableFileName` from the same
// barrel — the mock carries the REAL classification module (pure extension
// sets, no react-pdf in its import graph).
mock.module('@polo-ai/ui', async () => {
  const real = await import(fileURLToPath(new URL('../../../../../../../packages/ui/src/lib/file-classification.ts', import.meta.url)))
  // SourceNoticeIcon needs the Tooltip family and the overlay chain pulls the
  // Office renderers; neither surface is exercised by this suite, so passthrough
  // / null stubs keep the barrel imports closed (POO-333 组B).
  const Tooltip = ({ children }: { children?: unknown }) => children ?? null
  const TooltipTrigger = ({ children }: { children?: unknown }) => children ?? null
  const TooltipContent = ({ children }: { children?: unknown }) => children ?? null
  return {
    // POO-585 落地随车：viewer-chrome registry 系列进 barrel 后，图内 AiQuietMarker 等
    // 经 '@polo-ai/ui' 引用以下符号——惰性 stub（layout/capabilities 均 null 安全）。
    // 不补会触发 bun 的 link-time named-import 检查把整个文件打红（POO-333 组B 同款）。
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
    legacyOfficeKind: real.legacyOfficeKind, // POO-449 (U10) real pure module.
    usePlatform: () => ({ onOpenFileExternal: async () => {}, onRevealInFinder: async () => {} }),
    Tooltip,
    TooltipTrigger,
    TooltipContent,
    OfficePreview: () => null,
    OfficeTextVersion: () => null,
    // POO-585 (v0.124.0): the FilePreviewPane in the overlay chain names the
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
  DropdownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuTrigger: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => createElement('div', props, children),
}))
mock.module('@/components/ui/styled-dropdown', () => ({
  StyledDropdownMenuContent: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => createElement('div', props, children),
  StyledDropdownMenuItem: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('button', { type: 'button', ...props }, children),
  StyledDropdownMenuSeparator: () => createElement('hr'),
}))

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { AssetRow } = await import('../AssetRow')
const { ProjectFileLibrary } = await import('../ProjectFileLibrary')

const SCOPE = { workspaceId: 'ws-pc', productSpaceId: 'ps-1', projectId: 'pj-1' }
const SESSION_ID = 'session-77'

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

interface FetchHarness {
  fetchCalls: Array<Record<string, unknown>>
  fetchFailuresLeft: number
  showInFolderCalls: string[]
}

function makeFetchHarness(): FetchHarness {
  const harness: FetchHarness = { fetchCalls: [], fetchFailuresLeft: 0, showInFolderCalls: [] }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      // POO-385 F10: ProjectFileLibrary's batch-upload machinery subscribes
      // the throttled progress stream on mount; these flows never drive
      // batch uploads, so an unsubscribe-only stub keeps the mount alive
      // with the real (callback) => unsubscribe signature.
      onPcUploadProgress: () => () => {},
      pcListCapabilities: async () => ({ featureEnabled: true, role: 'member', canManage: false, canShare: false, library: { status: 'ready' }, limits: { maxUploadBytes: 100, downloadUrlTtlSeconds: 60 } }),
      pcListAssets: async () => ({ assets: [asset({ id: 'a-1' })], canManage: false }),
      pcFetchProjectFile: async (input: Record<string, unknown>) => {
        harness.fetchCalls.push(input)
        if (harness.fetchFailuresLeft > 0) {
          harness.fetchFailuresLeft -= 1
          throw Object.assign(new Error('local write failed'), { code: 'pc_local_file_failed' })
        }
        return { path: '/home/u/Polo/项目文件/空间/项目/报表.xlsx', version: 4, name: '报表.xlsx', reused: false }
      },
      showInFolder: async (targetPath: string) => {
        harness.showInFolderCalls.push(targetPath)
      },
    },
  })
  return harness
}

function renderLibrary(harness: FetchHarness, sessionId?: string) {
  return render(createElement(
    I18nextProvider,
    { i18n },
    createElement(ProjectFileLibrary as unknown as (props: Record<string, unknown>) => React.ReactElement, {
      scope: SCOPE,
      ...(sessionId ? { sessionId } : {}),
    }),
  ))
}

function renderRow(props: Record<string, unknown>) {
  return render(createElement(
    I18nextProvider,
    { i18n },
    createElement(AssetRow as unknown as (props: Record<string, unknown>) => React.ReactElement, props),
  ))
}

beforeEach(async () => {
  toastCalls.length = 0
  await i18n.changeLanguage('en')
})
afterEach(cleanup)

describe('AssetRow fetch-to-local menu item', () => {
  it('renders the 下载到本机 entry (with the destination hint) when the caller offers it', () => {
    const seen: PcAssetDto[] = []
    renderRow({
      asset: asset({ id: 'a-1' }),
      onFetchToLocal: (target: PcAssetDto) => seen.push(target),
    })
    const entry = screen.getByTestId('pc-asset-action-fetch-local-a-1') as HTMLButtonElement
    expect(entry.getAttribute('title')).toBe(i18n.t('projectContext.actions.fetchToLocalHint'))
    expect(entry.textContent).toContain(i18n.t('projectContext.actions.fetchToLocal'))

    fireEvent.click(entry)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.id).toBe('a-1')
  })

  it('no fetch-to-local entry when the caller cannot offer it (no session context)', () => {
    renderRow({ asset: asset({ id: 'a-1' }) })
    expect(screen.queryByTestId('pc-asset-action-fetch-local-a-1')).toBeNull()
  })

  // POO-304 U2 (review 测试缺口): the plain 下载 entry's hover hint — the
  // ~/Downloads destination that stays DISTINCT from the fetch-to-local one.
  it('the plain 下载 entry carries the Downloads-folder hint as its title', () => {
    renderRow({ asset: asset({ id: 'a-2' }), onDownload: () => {} })
    const entry = screen.getByTestId('pc-asset-action-download-a-2') as HTMLButtonElement
    expect(entry.getAttribute('title')).toBe(i18n.t('projectContext.actions.downloadHint'))
    expect(entry.textContent).toContain(i18n.t('projectContext.actions.download'))
  })
})

describe('ProjectFileLibrary fetch-to-local flow (POO-261 C6)', () => {
  it('clicking the entry reaches the wire with scope + sessionId + assetId and toasts the saved path', async () => {
    const harness = makeFetchHarness()
    renderLibrary(harness, SESSION_ID)
    await screen.findByTestId('pc-asset-row-a-1')

    fireEvent.click(screen.getByTestId('pc-asset-action-fetch-local-a-1'))
    await waitFor(() => expect(harness.fetchCalls).toHaveLength(1))
    expect(harness.fetchCalls[0]).toMatchObject({
      workspaceId: 'ws-pc',
      productSpaceId: 'ps-1',
      projectId: 'pj-1',
      sessionId: SESSION_ID,
      assetId: 'a-1',
    })
    // Success toast quotes the SAVED PATH; clicking 「在文件夹中显示」
    // reveals exactly that path.
    await waitFor(() => expect(toastCalls.some((entry) => entry.type === 'success' && entry.message.includes('/home/u/Polo/项目文件'))).toBe(true))
    const successToast = toastCalls.find((entry) => entry.type === 'success' && entry.message.includes('/home/u/Polo/项目文件'))
    expect(successToast?.options?.action?.label).toBe(i18n.t('projectContext.toast.reveal'))
    successToast?.options?.action?.onClick()
    await waitFor(() => expect(harness.showInFolderCalls).toEqual(['/home/u/Polo/项目文件/空间/项目/报表.xlsx']))
  })

  it('a pc_local_file_failed failure surfaces its OWN copy, never the ~/Downloads copy', async () => {
    const harness = makeFetchHarness()
    harness.fetchFailuresLeft = 1
    renderLibrary(harness, SESSION_ID)
    await screen.findByTestId('pc-asset-row-a-1')

    fireEvent.click(screen.getByTestId('pc-asset-action-fetch-local-a-1'))
    await waitFor(() => expect(harness.fetchCalls).toHaveLength(1))
    await waitFor(() => expect(toastCalls.some((entry) => entry.type === 'error')).toBe(true))
    expect(toastCalls.some((entry) => entry.type === 'error' && entry.message.includes('project folder'))).toBe(true)
    expect(toastCalls.some((entry) => entry.type === 'success')).toBe(false)
  })

  // POO-261 真机发现修复（41ed59a15）：项目还没有任何会话时「下载到本机」
  // 依然可用——sessionId 缺省，服务端走项目 id 兜底的文件夹名（拍板点 2 的
  // 人类入口不依赖 Agent 会话）。
  it('entry still renders without a sessionId and the wire call omits it (Agent-less embedding)', async () => {
    const harness = makeFetchHarness()
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-1')
    const item = screen.getByTestId('pc-asset-action-fetch-local-a-1')
    fireEvent.click(item)
    // 断言走 toastCalls（同文件既有姿势——findByText 对 toast 挂载时序不稳）
    await waitFor(() => expect(harness.fetchCalls).toHaveLength(1))
    await waitFor(() => expect(toastCalls.some((entry) => entry.type === 'success' && entry.message.includes('/home/u/Polo/项目文件'))).toBe(true))
    expect(harness.fetchCalls[0]).not.toHaveProperty('sessionId')
  })
})
