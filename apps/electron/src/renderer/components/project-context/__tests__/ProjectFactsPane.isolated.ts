import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import type { ReactElement } from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { PcAssetDto, PcEntryDto } from '@polo-ai/shared/protocol'

/**
 * POO-261 C4: the facts page pane — the three required faces (loading /
 * empty / list), the segment (全部/条目/文件) and view (已归档/回收站)
 * switches reaching the wire, the detail open (wide column) with the full
 * entry fetch, the row quick menu (归档 wire + the confirm-asked 删除),
 * the 新建事实 → create-save wire → created detail, and the compact-mode
 * list-covering detail with its back exit.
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
// Row quick menu renders through Radix dropdowns — inert stand-ins keep the
// items in the DOM (same trick as ProjectFileLibrary.interaction).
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
// The @polo-ai/ui barrel pulls react-pdf (Vite's ?url pipeline) — replace it
// with inert stand-ins; only Tooltip primitives are consumed here.
mock.module('@polo-ai/ui', () => ({
  Tooltip: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  TooltipTrigger: ({ children, ...props }: { children?: React.ReactNode } & Record<string, unknown>) => createElement('div', props, children),
  TooltipContent: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  TooltipProvider: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
}))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { DismissibleLayerProvider } = await import('@/context/DismissibleLayerContext')
const { TooltipProvider } = await import('@polo-ai/ui')
const { ProjectFactsPane } = await import('../ProjectFactsPane')

const SCOPE = { workspaceId: 'ws-facts', productSpaceId: 'ps-1', projectId: 'pj-1' }

function entrySummaryFixture(overrides: Record<string, unknown> = {}): PcEntryDto {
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
    ...overrides,
  } as PcEntryDto
}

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
      sizeBytes: 10,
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

interface PaneHarness {
  activeItems: Array<Record<string, unknown>>
  archivedItems: Array<Record<string, unknown>>
  trashItems: Array<Record<string, unknown>>
  listCalls: Array<Record<string, unknown>>
  getEntryCalls: Array<Record<string, unknown>>
  archiveCalls: Array<Record<string, unknown>>
  deleteCalls: Array<Record<string, unknown>>
  createCalls: Array<Record<string, unknown>>
  listAssets: PcAssetDto[]
}

function makeHarness(overrides: Partial<PaneHarness> = {}) {
  const harness: PaneHarness = {
    activeItems: [
      { kind: 'entry', entry: entrySummaryFixture() },
      { kind: 'asset', asset: assetFixture({ id: 'f-1', name: '需求说明.md' }), markedByName: 'Alice', markedAt: '2026-01-03T00:00:00.000Z' },
    ],
    archivedItems: [],
    trashItems: [],
    listCalls: [],
    getEntryCalls: [],
    archiveCalls: [],
    deleteCalls: [],
    createCalls: [],
    listAssets: [],
    ...overrides,
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcListFacts: async (input: Record<string, unknown>) => {
        harness.listCalls.push(input)
        const view = input.view ?? 'active'
        if (view === 'archived') return { items: harness.archivedItems }
        if (view === 'trash') return { items: harness.trashItems }
        return { items: harness.activeItems, nextCursor: 'cursor-1' }
      },
      pcGetEntry: async (input: Record<string, unknown>) => {
        harness.getEntryCalls.push(input)
        return { entry: entrySummaryFixture({ id: String(input.entryId) }) }
      },
      pcGetAsset: async (input: Record<string, unknown>) => {
        return { asset: assetFixture({ id: String(input.assetId) }) }
      },
      pcArchiveEntry: async (input: Record<string, unknown>) => {
        harness.archiveCalls.push(input)
        return { entry: entrySummaryFixture({ id: String(input.entryId), status: 'archived' }) }
      },
      pcDeleteEntry: async (input: Record<string, unknown>) => {
        harness.deleteCalls.push(input)
        return { entry: entrySummaryFixture({ id: String(input.entryId), status: 'trashed', trashedAt: '2026-02-01T00:00:00.000Z', trashExpiresAt: '2026-03-03T00:00:00.000Z' }) }
      },
      pcCreateEntry: async (input: Record<string, unknown>) => {
        harness.createCalls.push(input)
        const typed = input.input as { title: string; body: string }
        return { entry: entrySummaryFixture({ id: 'e-new', title: typed.title, body: typed.body, bodyPreview: typed.body, revision: 1, version: 1 }) }
      },
      pcListAssets: async () => ({ assets: harness.listAssets, canManage: false }),
      pcRelatedEntries: async () => ({ related: [] }),
    },
  })
  return harness
}

const AppProvider = AppShellProvider as unknown as (props: { children?: ReactElement; value?: unknown }) => ReactElement
const LayerProvider = DismissibleLayerProvider as unknown as (props: { children?: ReactElement }) => ReactElement
const TooltipWrapper = TooltipProvider as unknown as (props: { children?: ReactElement }) => ReactElement

function paneElement(harness: PaneHarness, options: { isCompactMode?: boolean; initialEntryId?: { id: string } | null; onInitialEntryConsumed?: () => void } = {}) {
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
          createElement(ProjectFactsPane as unknown as (props: Record<string, unknown>) => React.ReactElement, {
            scope: SCOPE,
            active: true,
            onOpenInFiles: () => {},
            ...(options.initialEntryId !== undefined ? { initialEntryId: options.initialEntryId } : {}),
            ...(options.onInitialEntryConsumed ? { onInitialEntryConsumed: options.onInitialEntryConsumed } : {}),
          }),
        ),
      ),
    ),
  )
}

function renderPane(harness: PaneHarness, options: { isCompactMode?: boolean; initialEntryId?: { id: string } | null; onInitialEntryConsumed?: () => void } = {}) {
  return render(paneElement(harness, options))
}

beforeEach(async () => {
  toastCalls.length = 0
  await i18n.changeLanguage('zh-Hans')
})
afterEach(cleanup)

describe('ProjectFactsPane (POO-261 C4)', () => {
  it('renders the mixed list, and the segment switch reaches the wire (active view keeps the kind param)', async () => {
    const harness = makeHarness()
    renderPane(harness)

    await screen.findByTestId('pc-fact-row-entry-e-1')
    expect(screen.getByTestId('pc-fact-row-asset-f-1')).toBeTruthy()
    expect(harness.listCalls[0]).toMatchObject({ workspaceId: 'ws-facts', view: 'active', kind: 'all', limit: 50 })
    // The source-notice icon is absent without a notice; the marker line shows on the file row.
    expect(screen.queryByTestId('pc-source-notice-icon')).toBeNull()
    expect(screen.getByTestId('pc-fact-row-asset-f-1').textContent).toContain('标为事实源')
    // Cursor page available → 加载更多.
    expect(screen.getByTestId('pc-facts-load-more')).toBeTruthy()

    fireEvent.click(screen.getByTestId('pc-facts-kind-entries'))
    await waitFor(() => expect(harness.listCalls.at(-1)).toMatchObject({ kind: 'entries' }))
    expect(harness.listCalls.at(-1)?.cursor).toBeUndefined()
  })

  it('the 已归档/回收站 toggles switch the view (no kind param) and each shows its own empty face', async () => {
    const harness = makeHarness()
    renderPane(harness)
    await screen.findByTestId('pc-fact-row-entry-e-1')
    const baseline = harness.listCalls.length

    fireEvent.click(screen.getByTestId('pc-facts-view-archived'))
    await waitFor(() => expect(harness.listCalls.at(-1)).toMatchObject({ view: 'archived' }))
    expect(harness.listCalls.at(-1)?.kind).toBeUndefined()
    await waitFor(() => expect(screen.getByTestId('pc-facts-empty').textContent).toContain('没有已归档的事实'))

    fireEvent.click(screen.getByTestId('pc-facts-view-trash'))
    await waitFor(() => expect(harness.listCalls.at(-1)).toMatchObject({ view: 'trash' }))
    await waitFor(() => expect(screen.getByTestId('pc-facts-empty').textContent).toContain('回收站是空的'))

    // Both toggles at the right end return to active when pressed again.
    fireEvent.click(screen.getByTestId('pc-facts-view-trash'))
    await waitFor(() => expect(harness.listCalls.at(-1)).toMatchObject({ view: 'active', kind: 'all' }))
    expect(harness.listCalls.length).toBeGreaterThan(baseline)
  })

  it('clicking an entry opens the wide detail column with the full body and provenance', async () => {
    const harness = makeHarness()
    renderPane(harness)
    await screen.findByTestId('pc-fact-row-entry-e-1')

    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-1'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())
    expect(harness.getEntryCalls[0]).toMatchObject({ entryId: 'e-1' })
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail-body').textContent).toContain('统一沿用 2025 年 12 月的定价'))
    expect(screen.getByTestId('pc-fact-detail-title').textContent).toContain('定价口径')
    // Source line: no source → the honest none-copy.
    expect(screen.getByTestId('pc-fact-detail-source').textContent).toContain('不关联文件')
    // 留痕: creator + last editor.
    expect(screen.getByTestId('pc-fact-detail-audit').textContent).toContain('由 Alice 创建')

    // Selecting the file row swaps the detail to the file-fact face.
    fireEvent.click(screen.getByTestId('pc-fact-row-asset-f-1'))
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail').getAttribute('data-detail-kind')).toBe('asset'))
    expect(screen.getByTestId('pc-fact-detail-view-in-files')).toBeTruthy()
    expect(screen.getByTestId('pc-fact-detail-download')).toBeTruthy()
  })

  it('the row quick menu archives directly (wire + toast + re-sync) and asks before deleting', async () => {
    const harness = makeHarness()
    renderPane(harness)
    await screen.findByTestId('pc-fact-row-entry-e-1')
    const baseline = harness.listCalls.length

    fireEvent.click(screen.getByTestId('pc-fact-action-archive-e-1'))
    await waitFor(() => expect(harness.archiveCalls.length).toBe(1))
    expect(harness.archiveCalls[0]).toMatchObject({ entryId: 'e-1' })
    expect(harness.archiveCalls[0].input).toMatchObject({ expectedRevision: 2 })
    await waitFor(() => expect(toastCalls.some((call) => call.message.includes('归档'))).toBe(true))
    await waitFor(() => expect(harness.listCalls.length).toBe(baseline + 1))

    fireEvent.click(screen.getByTestId('pc-fact-action-delete-e-1'))
    await waitFor(() => expect(screen.getByTestId('pc-entry-delete-confirm')).toBeTruthy())
    expect(screen.getByTestId('pc-entry-delete-confirm').textContent).toContain('定价口径')
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(harness.deleteCalls.length).toBe(1))
    expect(harness.deleteCalls[0].input).toMatchObject({ expectedRevision: 2 })
  })

  it('新建事实 opens the create editor; saving rides pcCreateEntry and opens the created detail', async () => {
    const harness = makeHarness()
    renderPane(harness)
    await screen.findByTestId('pc-fact-row-entry-e-1')
    const baseline = harness.listCalls.length

    fireEvent.click(screen.getByTestId('pc-facts-new'))
    await waitFor(() => expect(screen.getByTestId('pc-entry-editor')).toBeTruthy())
    expect(screen.getByTestId('pc-entry-editor-heading').textContent).toContain('新建事实')

    fireEvent.change(screen.getByTestId('pc-entry-title-input'), { target: { value: '发货流程' } })
    fireEvent.change(screen.getByTestId('pc-entry-body-input'), { target: { value: '先校验库存再发货。' } })
    fireEvent.click(screen.getByTestId('pc-entry-save'))

    await waitFor(() => expect(harness.createCalls.length).toBe(1))
    expect(harness.createCalls[0].input).toMatchObject({ title: '发货流程', body: '先校验库存再发货。' })
    // The created entry becomes the open detail; the list re-syncs.
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail-title').textContent).toContain('发货流程'))
    await waitFor(() => expect(harness.listCalls.length).toBe(baseline + 1))
  })

  it('compact mode: the selected detail covers the list and the back button returns', async () => {
    const harness = makeHarness()
    renderPane(harness, { isCompactMode: true })
    await screen.findByTestId('pc-fact-row-entry-e-1')

    fireEvent.click(screen.getByTestId('pc-fact-row-entry-e-1'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-overlay')).toBeTruthy())
    // The list is covered — only the detail face renders.
    expect(screen.queryByTestId('pc-facts-list')).toBeNull()
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail-body')).toBeTruthy())

    fireEvent.click(screen.getByTestId('pc-fact-detail-back'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-list')).toBeTruthy())
    expect(screen.queryByTestId('pc-facts-detail-overlay')).toBeNull()
  })

  it('shows the retryable error face when the list fails', async () => {
    const harness = makeHarness()
    // Break the wire after mount: the failure surfaces through the banner.
    const original = (window.electronAPI as unknown as { pcListFacts: unknown }).pcListFacts
    let failed = false
    Object.defineProperty(window.electronAPI, 'pcListFacts', {
      configurable: true,
      value: async (input: Record<string, unknown>) => {
        if (failed) throw Object.assign(new Error('down'), { code: 'pc_service_unavailable' })
        failed = true
        return (original as (input: Record<string, unknown>) => Promise<unknown>)(input)
      },
    })
    renderPane(harness)
    await screen.findByTestId('pc-fact-row-entry-e-1')

    // Segment change re-queries → the failure lands in the banner.
    fireEvent.click(screen.getByTestId('pc-facts-kind-files'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-error')).toBeTruthy())
    fireEvent.click(screen.getByTestId('pc-facts-error-retry'))
    await waitFor(() => expect(screen.queryByTestId('pc-facts-error')).toBeNull())
  })

  it('a 「参考了」 jump resets a narrowed page (view/search) and STILL opens the target (F8)', async () => {
    const harness = makeHarness()
    // This wire HONORS view and q: archived is empty, and q filters the list
    // — a jump into the narrowed page cannot find its target without the
    // reset (the exact defect under test).
    Object.defineProperty(window.electronAPI, 'pcListFacts', {
      configurable: true,
      value: async (input: Record<string, unknown>) => {
        harness.listCalls.push(input)
        const view = input.view ?? 'active'
        if (view === 'archived') return { items: harness.archivedItems }
        if (view === 'trash') return { items: harness.trashItems }
        const q = typeof input.q === 'string' ? input.q : ''
        const items = harness.activeItems.filter(item => q === ''
          || JSON.stringify(item).includes(q))
        return { items, nextCursor: 'cursor-1' }
      },
    })
    const consumed: string[] = []
    const view = renderPane(harness)
    await screen.findByTestId('pc-fact-row-entry-e-1')

    // Narrow the page: archived view (target NOT visible) + a search that the
    // target would not survive once combined with the archived view.
    fireEvent.click(screen.getByTestId('pc-facts-view-archived'))
    await waitFor(() => expect(screen.getByTestId('pc-facts-empty')).toBeTruthy())

    // The jump lands on the narrowed page…
    view.rerender(paneElement(harness, { initialEntryId: { id: 'e-1' }, onInitialEntryConsumed: () => consumed.push('e-1') }))
    // …the pane resets to active/all/no-search (the reset reaches the wire)…
    await waitFor(() => expect(harness.listCalls.at(-1)).toMatchObject({ view: 'active', kind: 'all' }))
    // …the host's request is consumed…
    await waitFor(() => expect(consumed).toEqual(['e-1']))
    // …and the target entry opens in the detail.
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('pc-fact-detail-title').textContent).toContain('定价口径'))

    // ChatPage cleared its copy (prop null) — the open detail survives.
    view.rerender(paneElement(harness, { initialEntryId: null }))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())

    // The SAME reference clicked a second time (fresh request object) fires
    // the jump again after the detail was closed.
    fireEvent.click(screen.getByTestId('pc-fact-detail-close'))
    await waitFor(() => expect(screen.queryByTestId('pc-facts-detail-column')).toBeNull())
    view.rerender(paneElement(harness, { initialEntryId: { id: 'e-1' }, onInitialEntryConsumed: () => consumed.push('e-1') }))
    await waitFor(() => expect(consumed).toEqual(['e-1', 'e-1']))
    await waitFor(() => expect(screen.getByTestId('pc-facts-detail-column')).toBeTruthy())
  })
})
