import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import * as React from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { PcAssetDto, PcAssetVersionHistoryItem } from '@polo-ai/shared/protocol'

/**
 * POO-261 C3 follow-up: the file version-history overlay (「版本记录」) —
 * the newest-first load, the per-version download riding the version
 * parameter (to ~/Downloads, no-clobber), and the two close paths (Esc and
 * the close button). Downloads never mutate the library.
 */

GlobalRegistrator.register()
setupI18n()

const toastCalls: Array<{ type: 'success' | 'error'; message: string }> = []
mock.module('sonner', () => {
  const push = (type: 'success' | 'error') => (message: string, options?: { action?: { onClick: () => void } }) => {
    toastCalls.push({ type, message })
    lastToastAction = options?.action ?? null
    return message
  }
  let lastToastAction: { onClick: () => void } | null = null
  const toast = Object.assign((message: string) => {
    toastCalls.push({ type: 'success', message })
    return message
  }, { success: push('success'), error: push('error'), __lastAction: () => lastToastAction })
  return { toast, Toaster: () => null }
})

// The overlay chain (Markdown/PDF preview blocks in @polo-ai/ui) uses Vite-style
// `?url` asset imports bun cannot load — stub them before the component import
// (POO-333 组B).
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@extend-ai/react-xlsx/duke_sheets_wasm_bg.wasm?url', () => ({
  default: 'data:application/wasm,',
}))

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { I18nextProvider } = await import('react-i18next')
const { AssetVersionsPopover } = await import('../AssetVersionsPopover')

const SCOPE = { workspaceId: 'ws-facts', productSpaceId: 'ps-1', projectId: 'pj-1' }

function assetFixture(): PcAssetDto {
  return {
    id: 'f-1',
    name: '需求说明.md',
    tags: [],
    uploaderUserId: 'user-a',
    uploaderDisplayName: 'Alice',
    source: { kind: 'file', note: null },
    status: 'active',
    currentVersion: 3,
    revision: 3,
    pinned: false,
    pinnedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-05T00:00:00.000Z',
    trashedAt: null,
    trashExpiresAt: null,
    deletedById: null,
    current: {
      version: 3,
      sizeBytes: 30,
      mime: 'text/markdown',
      checksumSha256: null,
      createdAt: '2026-01-05T00:00:00.000Z',
      createdById: 'user-b',
      processing: 'indexed',
      confirmedAt: null,
      confirmedByUserId: null,
    },
  } as PcAssetDto
}

function versionRow(version: number): PcAssetVersionHistoryItem {
  return {
    version,
    sizeBytes: version * 10,
    mime: 'text/markdown',
    createdAt: `2026-01-0${version}T00:00:00.000Z`,
    createdById: 'user-a',
    createdByName: 'Alice',
    processing: 'indexed',
    confirmedAt: null,
    confirmedByName: null,
  } as PcAssetVersionHistoryItem
}

interface VersionsHarness {
  versions: PcAssetVersionHistoryItem[]
  listRejects: boolean
  downloadRejects: boolean
  listCalls: Array<Record<string, unknown>>
  downloadCalls: Array<Record<string, unknown>>
  savedPath: string
}

function makeHarness(overrides: Partial<VersionsHarness> = {}) {
  const harness: VersionsHarness = {
    versions: [versionRow(3), versionRow(2), versionRow(1)],
    listRejects: false,
    downloadRejects: false,
    listCalls: [],
    downloadCalls: [],
    savedPath: '/home/user/Downloads/需求说明.md',
    ...overrides,
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getHomeDir: async () => '/home/user',
      showInFolder: async () => {},
      pcListAssetVersions: async (input: Record<string, unknown>) => {
        harness.listCalls.push(input)
        if (harness.listRejects) throw Object.assign(new Error('down'), { code: 'pc_service_unavailable' })
        return { currentVersion: 3, versions: harness.versions }
      },
      pcDownloadAsset: async (input: Record<string, unknown>) => {
        harness.downloadCalls.push(input)
        if (harness.downloadRejects) throw Object.assign(new Error('down'), { code: 'pc_download_failed' })
        return { savedPath: harness.savedPath }
      },
    },
  })
  return harness
}

function renderPopover(harness: VersionsHarness, onClose: () => void = () => {}) {
  return render(createElement(
    I18nextProvider,
    { i18n },
    createElement(AssetVersionsPopover as unknown as (props: Record<string, unknown>) => React.ReactElement, {
      scope: SCOPE,
      asset: assetFixture(),
      onClose,
    }),
  ))
}

beforeEach(async () => {
  toastCalls.length = 0
  await i18n.changeLanguage('zh-Hans')
})
afterEach(cleanup)

describe('AssetVersionsPopover (POO-261 C3 补测)', () => {
  it('loads newest-first with 谁 · 时间 · 大小 and the current version marked', async () => {
    const harness = makeHarness()
    renderPopover(harness)

    await screen.findByTestId('pc-versions-loading')
    await waitFor(() => expect(harness.listCalls.length).toBe(1))
    expect(harness.listCalls[0]).toMatchObject({ workspaceId: 'ws-facts', productSpaceId: 'ps-1', assetId: 'f-1' })

    await waitFor(() => expect(screen.getByTestId('pc-versions-list')).toBeTruthy())
    const rows = screen.getByTestId('pc-versions-list').querySelectorAll('[data-testid^="pc-versions-row-"]')
    expect(rows).toHaveLength(3)
    // The wire answers newest first; the overlay preserves it.
    expect(rows[0].getAttribute('data-testid')).toBe('pc-versions-row-3')
    expect(rows[0].getAttribute('data-current')).toBe('true')
    expect(rows[2].getAttribute('data-testid')).toBe('pc-versions-row-1')
    expect(rows[2].getAttribute('data-current')).toBe('false')
    // The only-rollback-is-a-reupload hint stays visible.
    expect(screen.getByTestId('pc-versions-hint').textContent).toContain('下载旧版')
  })

  it('downloading an old version rides the version parameter to ~/Downloads and offers reveal', async () => {
    const harness = makeHarness()
    renderPopover(harness)
    await waitFor(() => expect(screen.getByTestId('pc-versions-list')).toBeTruthy())

    fireEvent.click(screen.getByTestId('pc-versions-download-2'))
    await waitFor(() => expect(harness.downloadCalls.length).toBe(1))
    expect(harness.downloadCalls[0]).toMatchObject({
      workspaceId: 'ws-facts',
      assetId: 'f-1',
      version: 2,
      targetPath: '/home/user/Downloads/需求说明.md',
    })
    await waitFor(() => expect(toastCalls.some((call) => call.type === 'success')).toBe(true))
  })

  it('a failed download surfaces the pc_* mapped copy as an error toast', async () => {
    const harness = makeHarness({ downloadRejects: true })
    renderPopover(harness)
    await waitFor(() => expect(screen.getByTestId('pc-versions-list')).toBeTruthy())

    fireEvent.click(screen.getByTestId('pc-versions-download-1'))
    await waitFor(() => expect(toastCalls.some((call) => call.type === 'error')).toBe(true))
    expect(harness.downloadCalls[0]).toMatchObject({ version: 1 })
  })

  it('a failed load shows the retryable error face; Esc and the close button both close', async () => {
    const harness = makeHarness({ listRejects: true })
    const closes: number[] = []
    renderPopover(harness, () => closes.push(1))

    await waitFor(() => expect(screen.getByTestId('pc-versions-error')).toBeTruthy())
    expect(closes).toHaveLength(0)

    // Esc: the overlay's capture-phase listener owns it.
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(closes).toHaveLength(1)

    // Close button.
    fireEvent.click(screen.getByTestId('pc-versions-close'))
    expect(closes).toHaveLength(2)
  })
})
