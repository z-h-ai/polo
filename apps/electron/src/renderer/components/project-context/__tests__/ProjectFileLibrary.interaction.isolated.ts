import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import type { ReactNode } from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { PcAssetDto } from '@polo-ai/shared/protocol'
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
    Markdown: () => null,
    classifyFile: real.classifyFile,
    isPreviewableFileName: real.isPreviewableFileName,
    // POO-304 (U4 修复批 P1-8): the SHARED office entry (OfficeDocumentView,
    // reached through ProjectFileViewer) hosts these — inert stubs satisfy the
    // imports; this file never opens an office tab.
    OfficePreview: () => null,
    OfficeTextVersion: () => null,
    usePlatform: () => ({ onOpenFileExternal: async () => {}, onRevealInFinder: async () => {} }),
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
const { createElement } = await import('react')
const { getDefaultStore } = await import('jotai')
const { committedSpaceKindAtom } = await import('@/atoms/tab-browser')
// POO-328: the merged library reads the shell's compact flag and registers
// its compact detail layer — both need their providers (same wrapping the
// deleted facts-pane harness used).
const { AppShellProvider } = await import('@/context/AppShellContext')
const { DismissibleLayerProvider } = await import('@/context/DismissibleLayerContext')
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
    ...overrides,
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcListCapabilities: async () => harness.capabilities,
      pcListAssets: async (input: Record<string, unknown>) => {
        harness.listCalls.push(input)
        if (input.view === 'trash') {
          if (harness.trashFailuresLeft > 0) {
            harness.trashFailuresLeft -= 1
            throw Object.assign(new Error('down'), { code: 'pc_service_unavailable' })
          }
          return { assets: harness.trashAssets.map((row) => ({ ...row })), canManage: false }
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
      // POO-328: the merged page mounts the facts hook too (idle under the
      // 文件/事实源文件 type filters, entries-only otherwise). Entries are
      // inert here — the facts-side behavior is covered by
      // ProjectFileLibrary.facts-merge.isolated.ts.
      pcListFacts: async () => ({ items: [] }),
      pcGetEntry: async (input: Record<string, unknown>) => ({ entry: { id: String(input.entryId), title: 'x', bodyPreview: '', source: null, sourceNotice: null, status: 'active', revision: 1, version: 1, createdById: 'u', createdByName: null, createdAt: '', lastEditedById: null, lastEditedByName: null, lastEditedAt: '', archivedAt: null, archivedById: null, archivedByName: null, trashedAt: null, trashExpiresAt: null, deletedById: null, deletedByName: null, body: '' } }),
    },
  })
  return harness
}

function renderLibrary(harness: Harness, currentUserId: string | null = 'user-a') {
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
          scope: SCOPE,
          currentUserId,
        }),
      ),
    ),
  ))
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(async () => {
  toastCalls.length = 0
  await i18n.changeLanguage('en')
})
afterEach(cleanup)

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

    // 失败 filter: the failed row survives, the indexed row is filtered away client-side.
    fireEvent.click(screen.getByTestId('pc-status-filter-failed'))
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

    fireEvent.click(screen.getByTestId('pc-trash-button'))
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

    fireEvent.click(screen.getByTestId('pc-trash-button'))
    const error = await screen.findByTestId('pc-trash-error')
    expect(error.textContent).toContain('unreachable')
  })

  it('a disabled capability replaces the pane with neutral guidance and never fires a list call', async () => {
    const harness = makeHarness({
      capabilities: { featureEnabled: false, disabledReason: 'storage_unavailable', role: 'member', canManage: false, canShare: false, library: { status: 'none' }, limits: { maxUploadBytes: 100, downloadUrlTtlSeconds: 60 } },
    })
    renderLibrary(harness)

    const notice = await screen.findByTestId('pc-capability-notice')
    expect(notice.getAttribute('data-state')).toBe('storage_unavailable')
    expect(screen.getByTestId('pc-capability-title').textContent).toContain('storage')
    expect(screen.queryByTestId('pc-asset-row-a-1')).toBeNull()
    expect(screen.queryByTestId('pc-upload-button')).toBeNull()
    // S-08+E-3: a disabled feature must not issue a doomed list call.
    expect(harness.listCalls).toHaveLength(0)
  })

  it('the available status filter rides the wire as processing=available and keeps usable rows only', async () => {
    const harness = makeHarness({
      activeAssets: [
        asset({ id: 'a-indexed' }),
        asset({ id: 'a-unsupported', current: { version: 1, sizeBytes: 10, mime: 'application/x-unknown', checksumSha256: null, createdAt: '', createdById: 'u', processing: 'unsupported', confirmedAt: null, confirmedByUserId: null } as PcAssetDto['current'] }),
        asset({ id: 'a-failed', current: { version: 1, sizeBytes: 10, mime: 'text/html', checksumSha256: null, createdAt: '', createdById: 'u', processing: 'failed', confirmedAt: null, confirmedByUserId: null } as PcAssetDto['current'] }),
      ],
    })
    renderLibrary(harness)
    await screen.findByTestId('pc-asset-row-a-indexed')

    fireEvent.click(screen.getByTestId('pc-status-filter-available'))
    await waitFor(() => {
      expect(harness.listCalls.at(-1)).toMatchObject({ processing: 'available' })
    })
    // Unsupported content is still usable (S-09): it stays under 可用.
    await screen.findByTestId('pc-asset-row-a-unsupported')
    expect(screen.queryByTestId('pc-asset-row-a-failed')).toBeNull()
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
    // The personal merged empty hint replaces the team phrasing (POO-328).
    expect(screen.getByTestId('pc-empty').textContent).toContain(i18n.t('projectContext.library.emptyHintMergedPersonal'))
    expect(screen.getByTestId('pc-empty').textContent).not.toContain(i18n.t('projectContext.library.emptyHintMerged'))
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
    // The enterprise hint (team phrasing) is untouched (POO-328 merged copy).
    expect(screen.getByTestId('pc-empty').textContent).toContain(i18n.t('projectContext.library.emptyHintMerged'))
  })
})
