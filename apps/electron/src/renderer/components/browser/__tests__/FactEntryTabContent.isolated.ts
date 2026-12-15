/**
 * POO-304 U3 (D6, FP-13) — the FACT ENTRY tab content, isolated happy-dom
 * coverage:
 *
 * - the body renders as PLAIN TEXT (`whitespace-pre-wrap`) — the raw body
 *   string with its newlines, never a Markdown render;
 * - there is NO address row (no 「项目事实 · 版本」 text, no path, no copy
 *   button — Spec 第八节, 定案 Q6-A 备注);
 * - the referenced-vs-current version notice shows on a mismatch and dismisses;
 * - the failure faces are the closed set (deleted / recycled / no permission /
 *   offline / no project context) with 重试 that re-fetches.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/FactEntryTabContent.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
}))
mock.module('@polo-ai/ui', () => {
  const passthrough = (tag: string) => ({ children }: any) => (createElement as any)(tag, null, children ?? null)
  return {
    CodeBlock: passthrough('pre'),
    usePlatform: () => ({ onOpenFileExternal: async () => {}, onRevealInFinder: async () => {} }),
  }
})

type GetEntryResult = Record<string, unknown>
let getEntryCalls: Array<Record<string, unknown>> = []
let getEntryQueue: Array<GetEntryResult | Error> = []

function codedError(code: string): Error {
  return Object.assign(new Error(`stub: ${code}`), { code })
}

function entryDto(partial: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'entry-1',
    title: '排期约定',
    bodyPreview: '',
    source: { kind: 'manual' },
    sourceNotice: null,
    status: 'active',
    revision: 1,
    version: 3,
    createdById: 'u1',
    createdByName: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastEditedById: null,
    lastEditedByName: null,
    lastEditedAt: null,
    archivedAt: null,
    archivedById: null,
    archivedByName: null,
    trashedAt: null,
    trashExpiresAt: null,
    deletedById: null,
    deletedByName: null,
    body: '第一行\n第二行 **不是 Markdown**',
    ...partial,
  }
}

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    pcGetEntry: async (input: Record<string, unknown>) => {
      getEntryCalls.push(input)
      const queued = getEntryQueue.shift()
      if (queued instanceof Error) throw queued
      if (queued) return queued
      return new Promise(() => { /* never settles */ })
    },
  },
})

const { render, cleanup, screen, fireEvent, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { FactEntryTabContent } = await import('../FactEntryTabContent')

let nextTabId = 0

function entryTab(partial: Record<string, unknown> = {}): Record<string, unknown> {
  nextTabId += 1
  return {
    id: `entry-tab-${nextTabId}`,
    kind: 'file-html',
    role: 'user',
    title: '排期约定',
    url: 'polo-ref://entry/entry-1',
    file: {
      state: 'entry',
      entryId: 'entry-1',
      productSpaceId: 'ps-1',
      projectId: 'pj-1',
      version: null,
    },
    ...partial,
  }
}

afterEach(() => {
  cleanup()
  getEntryCalls = []
  getEntryQueue = []
})

describe('POO-304 U3: the entry body is PLAIN TEXT (FP-13 / Q6-A)', () => {
  it('renders the raw body with its newlines under whitespace-pre-wrap, no Markdown DOM', async () => {
    getEntryQueue = [{ entry: entryDto() }]
    const view = render(createElement(FactEntryTabContent, { tab: entryTab() as never, workspaceId: 'ws-1' }))
    const body = await waitFor(() => view.getByTestId('browser-area-file-entry-text'))
    expect(body.className).toContain('whitespace-pre-wrap')
    // The raw body — the `**` pair survives verbatim (no Markdown strong).
    expect(body.textContent).toBe('第一行\n第二行 **不是 Markdown**')
    expect(body.querySelector('strong')).toBeNull()
  })

  it('there is NO address row: no 「项目事实 · 版本」, no path, no copy button', async () => {
    getEntryQueue = [{ entry: entryDto() }]
    const view = render(createElement(FactEntryTabContent, { tab: entryTab() as never, workspaceId: 'ws-1' }))
    await waitFor(() => expect(view.getByTestId('browser-area-file-entry-text')).toBeTruthy())
    const container = view.getByTestId('browser-area-file-entry')
    expect(container.textContent).not.toContain('browserArea.file.projectAddress')
    expect(container.textContent).not.toContain('browserArea.file.projectAddressNoVersion')
    expect(container.textContent).not.toContain('browserArea.file.copyPath')
    expect(view.queryByTestId('browser-area-file-entry-address')).toBeNull()
  })

  it('the referenced-vs-current mismatch shows the SAME notice bar, dismissible (Q3-A)', async () => {
    getEntryQueue = [{ entry: entryDto({ version: 3 }) }]
    const tab = entryTab({ file: { state: 'entry', entryId: 'entry-1', productSpaceId: 'ps-1', projectId: 'pj-1', version: 2 } })
    const view = render(createElement(FactEntryTabContent, { tab: tab as never, workspaceId: 'ws-1' }))
    const notice = await waitFor(() => view.getByTestId('browser-area-file-entry-version-notice'))
    expect(notice.textContent).toContain('browserArea.file.versionNotice')
    fireEvent.click(view.getByTestId('browser-area-file-entry-version-notice-dismiss'))
    expect(view.queryByTestId('browser-area-file-entry-version-notice')).toBeNull()
  })

  it('a matching referenced version shows no notice', async () => {
    getEntryQueue = [{ entry: entryDto({ version: 3 }) }]
    const tab = entryTab({ file: { state: 'entry', entryId: 'entry-1', productSpaceId: 'ps-1', projectId: 'pj-1', version: 3 } })
    const view = render(createElement(FactEntryTabContent, { tab: tab as never, workspaceId: 'ws-1' }))
    await waitFor(() => expect(view.getByTestId('browser-area-file-entry-text')).toBeTruthy())
    expect(view.queryByTestId('browser-area-file-entry-version-notice')).toBeNull()
  })
})

describe('POO-304 U3: the entry failure faces are the closed set with 重试', () => {
  it('pc_not_found → notFound (已删除); 重试 re-fetches and a good answer renders the body', async () => {
    getEntryQueue = [codedError('pc_not_found'), { entry: entryDto() }]
    const view = render(createElement(FactEntryTabContent, { tab: entryTab() as never, workspaceId: 'ws-1' }))
    const face = await waitFor(() => view.getByTestId('browser-area-file-entry-failure'))
    expect(face.getAttribute('data-failure-reason')).toBe('notFound')
    expect(view.getByTestId('browser-area-file-entry-failure-retry')).toBeTruthy()

    fireEvent.click(view.getByTestId('browser-area-file-entry-failure-retry'))
    await waitFor(() => expect(view.getByTestId('browser-area-file-entry-text')).toBeTruthy())
    expect(getEntryCalls).toHaveLength(2)
    expect(view.queryByTestId('browser-area-file-entry-failure')).toBeNull()
  })

  it('pc_forbidden → forbidden; offline codes → offline; unmapped → unknown', async () => {
    getEntryQueue = [codedError('pc_forbidden')]
    const view = render(createElement(FactEntryTabContent, { tab: entryTab() as never, workspaceId: 'ws-1' }))
    expect((await waitFor(() => view.getByTestId('browser-area-file-entry-failure'))).getAttribute('data-failure-reason')).toBe('forbidden')
    cleanup()

    // POO-383 (PFR-49): a server-side outage has its OWN face now — only a
    // genuine transport loss reads offline.
    getEntryQueue = [codedError('pc_service_unavailable')]
    const serviceView = render(createElement(FactEntryTabContent, { tab: entryTab() as never, workspaceId: 'ws-1' }))
    expect((await waitFor(() => serviceView.getByTestId('browser-area-file-entry-failure'))).getAttribute('data-failure-reason')).toBe('serviceUnavailable')
    cleanup()

    getEntryQueue = [codedError('pc_network_unreachable')]
    const offlineView = render(createElement(FactEntryTabContent, { tab: entryTab() as never, workspaceId: 'ws-1' }))
    expect((await waitFor(() => offlineView.getByTestId('browser-area-file-entry-failure'))).getAttribute('data-failure-reason')).toBe('offline')
    cleanup()

    getEntryQueue = [codedError('pc_revision_conflict')]
    const unknownView = render(createElement(FactEntryTabContent, { tab: entryTab() as never, workspaceId: 'ws-1' }))
    expect((await waitFor(() => unknownView.getByTestId('browser-area-file-entry-failure'))).getAttribute('data-failure-reason')).toBe('unknown')
  })

  it('a recycled entry (trashedAt set on the DTO) reads 「已进回收站」', async () => {
    getEntryQueue = [{ entry: entryDto({ trashedAt: '2026-12-01T00:00:00.000Z' }) }]
    const view = render(createElement(FactEntryTabContent, { tab: entryTab() as never, workspaceId: 'ws-1' }))
    expect((await waitFor(() => view.getByTestId('browser-area-file-entry-failure'))).getAttribute('data-failure-reason')).toBe('trashed')
  })

  it('without a project scope the face is noProject and NOTHING is fetched', async () => {
    const view = render(createElement(FactEntryTabContent, { tab: entryTab({ file: { state: 'entry', entryId: 'entry-1', version: null } }) as never, workspaceId: 'ws-1' }))
    expect((await waitFor(() => view.getByTestId('browser-area-file-entry-failure'))).getAttribute('data-failure-reason')).toBe('noProject')
    expect(getEntryCalls).toHaveLength(0)
  })

  it('the entry rides pcGetEntry with the full pc scope', async () => {
    getEntryQueue = [{ entry: entryDto() }]
    render(createElement(FactEntryTabContent, { tab: entryTab() as never, workspaceId: 'ws-1' }))
    await waitFor(() => expect(getEntryCalls).toHaveLength(1))
    expect(getEntryCalls[0]).toEqual({ workspaceId: 'ws-1', productSpaceId: 'ps-1', projectId: 'pj-1', entryId: 'entry-1' })
  })
})

describe('POO-304 U3: the wait face', () => {
  it('the fetch wait is a spinner with the loading label and no other content', async () => {
    const view = render(createElement(FactEntryTabContent, { tab: entryTab() as never, workspaceId: 'ws-1' }))
    const loading = await waitFor(() => view.getByTestId('browser-area-file-entry-loading'))
    expect(loading.getAttribute('aria-label')).toBe('common.loading')
    expect(view.getByTestId('browser-area-file-entry').textContent).toMatch(/^\s*$/)
    expect(screen.queryByTestId('browser-area-file-entry-failure')).toBeNull()
  })
})
