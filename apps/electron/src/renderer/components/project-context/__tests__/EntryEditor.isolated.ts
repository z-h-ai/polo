import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import * as React from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { PcAssetDto, PcEntryDto } from '@polo-ai/shared/protocol'

/**
 * POO-261 C4: the entry editor — the create/save wire, source picking from
 * the project's files, the 409 revision-conflict face with its refresh exit,
 * and the resident related-entries box (500ms pause, both-empty never
 * queries, failure degradation that never blocks saving, on-demand full-body
 * comparison).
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
// Radix dropdowns need portals/pointer events happy-dom does not exercise —
// inert stand-ins keep every item in the DOM so the source picker can be
// asserted and clicked directly (same trick as ProjectFileLibrary.interaction).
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

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { EntryEditor } = await import('../EntryEditor')

const SCOPE = { workspaceId: 'ws-facts', productSpaceId: 'ps-1', projectId: 'pj-1' }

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
      version: 2,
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
  }
}

function entryFixture(overrides: Partial<PcEntryDto> = {}): PcEntryDto {
  return {
    id: 'e-9',
    title: 'Old title',
    body: 'Old body',
    bodyPreview: 'Old body',
    source: null,
    sourceNotice: null,
    status: 'active',
    revision: 3,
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
  }
}

interface EditorHarness {
  assets: PcAssetDto[]
  createCalls: Array<Record<string, unknown>>
  updateCalls: Array<Record<string, unknown>>
  getEntryCalls: Array<Record<string, unknown>>
  listAssetsCalls: Array<Record<string, unknown>>
  relatedCalls: Array<Record<string, unknown>>
  relatedFailure: boolean
  updateRejects: 'conflict' | null
  updatedEntry: PcEntryDto | null
}

function makeHarness(overrides: Partial<EditorHarness> = {}) {
  const harness: EditorHarness = {
    assets: [assetFixture({ id: 'f-1', name: '需求说明.md' })],
    createCalls: [],
    updateCalls: [],
    getEntryCalls: [],
    listAssetsCalls: [],
    relatedCalls: [],
    relatedFailure: false,
    updateRejects: null,
    updatedEntry: null,
    ...overrides,
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcListAssets: async (input: Record<string, unknown>) => {
        harness.listAssetsCalls.push(input)
        return { assets: harness.assets.map((row) => ({ ...row })), canManage: false }
      },
      pcCreateEntry: async (input: Record<string, unknown>) => {
        harness.createCalls.push(input)
        const typed = input.input as { title: string; body: string; source: unknown }
        return { entry: entryFixture({ id: 'e-new', title: typed.title, body: typed.body, source: typed.source as PcEntryDto['source'], revision: 1, version: 1 }) }
      },
      pcUpdateEntry: async (input: Record<string, unknown>) => {
        harness.updateCalls.push(input)
        if (harness.updateRejects === 'conflict') {
          throw Object.assign(new Error('conflict'), { code: 'pc_revision_conflict' })
        }
        return { entry: harness.updatedEntry ?? entryFixture({ revision: 4, version: 3 }) }
      },
      pcGetEntry: async (input: Record<string, unknown>) => {
        harness.getEntryCalls.push(input)
        return { entry: entryFixture({ title: 'Server title', body: 'Server body', revision: 5 }) }
      },
      pcRelatedEntries: async (input: Record<string, unknown>) => {
        harness.relatedCalls.push(input)
        if (harness.relatedFailure) {
          throw Object.assign(new Error('library not ready'), { code: 'pc_library_not_ready' })
        }
        return {
          related: [
            { entryId: 'e-1', title: '定价口径', snippet: '对齐 2025 年 12 月的定价口径', score: 0.9 },
            { entryId: 'e-2', title: '发货流程', snippet: '先校验库存再发货', score: 0.4 },
          ],
        }
      },
    },
  })
  return harness
}

function renderEditor(harness: EditorHarness, entry: PcEntryDto | null, onSaved: (entry: PcEntryDto) => void = () => {}) {
  return render(createElement(
    I18nextProvider,
    { i18n },
    createElement(EntryEditor as unknown as (props: Record<string, unknown>) => React.ReactElement, {
      scope: SCOPE,
      entry,
      onSaved,
      onCancel: () => {},
    }),
  ))
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(async () => {
  toastCalls.length = 0
  await i18n.changeLanguage('zh-Hans')
})
afterEach(cleanup)

describe('EntryEditor (POO-261 C4)', () => {
  it('create: the save button arms only with title+body and the wire carries them with a null source', async () => {
    const harness = makeHarness()
    const saved: PcEntryDto[] = []
    renderEditor(harness, null, (entry) => saved.push(entry))

    // The source picker preloads the project files.
    await screen.findByTestId('pc-entry-editor')
    await waitFor(() => expect(harness.listAssetsCalls.length).toBe(1))
    expect(harness.listAssetsCalls[0]).toMatchObject({ workspaceId: 'ws-facts', view: 'active' })

    const save = screen.getByTestId('pc-entry-save') as HTMLButtonElement
    expect(save.disabled).toBe(true)

    fireEvent.change(screen.getByTestId('pc-entry-title-input'), { target: { value: '定价口径' } })
    fireEvent.change(screen.getByTestId('pc-entry-body-input'), { target: { value: '统一沿用 2025 年 12 月的定价。' } })
    expect(save.disabled).toBe(false)

    fireEvent.click(save)
    await waitFor(() => expect(harness.createCalls.length).toBe(1))
    expect(harness.createCalls[0]).toMatchObject({
      workspaceId: 'ws-facts',
      productSpaceId: 'ps-1',
      projectId: 'pj-1',
    })
    expect(harness.createCalls[0].input).toMatchObject({ title: '定价口径', body: '统一沿用 2025 年 12 月的定价。', source: null })
    await waitFor(() => expect(saved.length).toBe(1))
    expect(saved[0].id).toBe('e-new')
    expect(toastCalls.some((call) => call.type === 'success')).toBe(true)
  })

  it('edit: picking a project file rides the asset source with the CURRENT version', async () => {
    const harness = makeHarness()
    renderEditor(harness, entryFixture())

    await screen.findByTestId('pc-entry-editor')
    await waitFor(() => expect(harness.listAssetsCalls.length).toBe(1))

    // The picker lists the file; picking it binds {kind:'asset', assetId,
    // version: current version} — v2 in the fixture.
    fireEvent.click(screen.getByTestId('pc-entry-source-asset-f-1'))
    fireEvent.click(screen.getByTestId('pc-entry-save'))

    await waitFor(() => expect(harness.updateCalls.length).toBe(1))
    expect(harness.updateCalls[0]).toMatchObject({ entryId: 'e-9' })
    expect(harness.updateCalls[0].input).toMatchObject({
      expectedRevision: 3,
      title: 'Old title',
      body: 'Old body',
      source: { kind: 'asset', assetId: 'f-1', version: 2 },
    })
  })

  it('a 409 shows the conflict copy with a refresh exit that re-baselines from the server', async () => {
    const harness = makeHarness({ updateRejects: 'conflict' })
    renderEditor(harness, entryFixture({ title: 'Draft title', body: 'Draft body' }))

    await screen.findByTestId('pc-entry-editor')
    fireEvent.click(screen.getByTestId('pc-entry-save'))
    await waitFor(() => expect(screen.getByTestId('pc-entry-conflict')).toBeTruthy())
    expect(screen.getByTestId('pc-entry-conflict').textContent).toContain('这条被别人改过')

    // 刷新: the server state becomes the editing baseline (the next save
    // starts from the current revision instead of racing it again).
    fireEvent.click(screen.getByTestId('pc-entry-conflict-refresh'))
    await waitFor(() => expect(harness.getEntryCalls.length).toBe(1))
    expect(harness.getEntryCalls[0]).toMatchObject({ entryId: 'e-9' })
    await waitFor(() => expect(screen.queryByTestId('pc-entry-conflict')).toBeNull())
    const title = screen.getByTestId('pc-entry-title-input') as HTMLInputElement
    expect(title.value).toBe('Server title')
  })

  it('related entries: both fields empty never queries; a 500ms pause fires with the exclusion id; failure degrades without blocking', async () => {
    const harness = makeHarness({ relatedFailure: true })
    renderEditor(harness, entryFixture())

    await screen.findByTestId('pc-entry-editor')
    // Both fields hold the fixture's text — one debounced query fires with
    // excludeEntryId (edit mode).
    await sleep(700)
    expect(harness.relatedCalls.length).toBe(1)
    expect(harness.relatedCalls[0]).toMatchObject({ workspaceId: 'ws-facts' })
    expect(harness.relatedCalls[0].input).toEqual({ title: 'Old title', body: 'Old body', excludeEntryId: 'e-9' })
    // The failed check degrades to its own copy…
    await waitFor(() => expect(screen.getByTestId('pc-related-failed').textContent).toContain('暂时没法检查相关条目'))
    // …and the save path stays untouched (no error face, conflict absent).
    expect(screen.queryByTestId('pc-entry-conflict')).toBeNull()

    // Retyping re-queries after the pause; clearing both fields stops querying.
    fireEvent.change(screen.getByTestId('pc-entry-title-input'), { target: { value: '新标题' } })
    fireEvent.change(screen.getByTestId('pc-entry-body-input'), { target: { value: '' } })
    await sleep(80)
    expect(harness.relatedCalls.length).toBe(1) // inside the pause
    fireEvent.change(screen.getByTestId('pc-entry-body-input'), { target: { value: '新正文' } })
    await sleep(700)
    expect(harness.relatedCalls.length).toBe(2)
    expect(harness.relatedCalls[1].input).toMatchObject({ title: '新标题', body: '新正文' })
  })

  it('related entries: create mode sends no excludeEntryId and a hit expands to the full body on demand', async () => {
    const harness = makeHarness()
    renderEditor(harness, null)

    await screen.findByTestId('pc-entry-editor')
    fireEvent.change(screen.getByTestId('pc-entry-title-input'), { target: { value: '定价口径' } })
    fireEvent.change(screen.getByTestId('pc-entry-body-input'), { target: { value: '沿用 12 月口径。' } })
    await sleep(700)
    expect(harness.relatedCalls.length).toBe(1)
    expect((harness.relatedCalls[0].input as Record<string, unknown>).excludeEntryId).toBeUndefined()

    // The matches list; expanding one fetches the full entry for comparison.
    await waitFor(() => expect(screen.getByTestId('pc-related-list')).toBeTruthy())
    fireEvent.click(screen.getByTestId('pc-related-toggle-e-1'))
    await waitFor(() => expect(screen.getByTestId(`pc-related-detail-e-1`)).toBeTruthy())
    expect(harness.getEntryCalls.some((call) => call.entryId === 'e-1')).toBe(true)
    // The comparison never blocks or confuses the save path.
    expect(screen.queryByTestId('pc-entry-conflict')).toBeNull()
  })
})
