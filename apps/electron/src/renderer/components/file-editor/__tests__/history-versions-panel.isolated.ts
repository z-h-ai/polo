/**
 * POO-450 (U11) — the file area's 「历史版本」 panel:
 * one version per save with the SOURCE label per entry (自己保存 / 助手改的 /
 * 撤销 / 回到这一版 / 合并), the 「当前」 marker, 「回到这一版」 through the
 * SAME write pipeline (`file:edit history restore`) gated by the dirty-file
 * confirm, >25MB rows disabled with the explanation, and the 裁决 3 guard —
 * a PROJECT tab renders nothing and never reads local history.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/history-versions-panel.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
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

const stubT = (key: string, opts?: Record<string, unknown>) => (opts ? `${key} ${JSON.stringify(opts)}` : key)

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT, i18n: { resolvedLanguage: 'zh-Hans' } }),
  Trans: ({ children }: any) => children ?? null,
}))

const toastCalls: Array<{ type: string; message: string }> = []
mock.module('sonner', () => {
  const toast = Object.assign((message: string) => {
    toastCalls.push({ type: 'success', message })
    return message
  }, {
    success: (message: string) => { toastCalls.push({ type: 'success', message }); return message },
    error: (message: string) => { toastCalls.push({ type: 'error', message }); return message },
  })
  return { toast, Toaster: () => null }
})

const historyRequests: unknown[] = []
let historyResponse: unknown = null
let restoreResult: unknown = null

function entry(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    savedAt: Date.parse('2026-01-01T00:00:00Z') + Number(id) * 1000,
    reason: 'self-save',
    sizeBytes: 100,
    ...overrides,
  }
}

function installElectronApi() {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      fileEdit: async (request: Record<string, unknown>) => {
        historyRequests.push(request)
        if (request.op === 'history' && request.action === 'list') {
          if (historyResponse) return historyResponse
          return {
            op: 'history',
            result: {
              entries: [entry('1', { reason: 'self-save' }), entry('2', { reason: 'ai-edit' }), entry('3', { reason: 'undo' })],
              currentId: '3',
            },
          }
        }
        if (request.op === 'history' && request.action === 'restore') {
          return { op: 'history', result: restoreResult ?? { status: 'written', rev: '2'.repeat(64), sizeBytes: 10, historyId: '9' } }
        }
        if (request.op === 'readText') {
          return { op: 'readText', result: { status: 'ok', realPath: PATH, content: '# restored\n', rev: '2'.repeat(64), sizeBytes: 11, mtimeMs: 0, eol: 'lf', bom: false } }
        }
        throw new Error(`unexpected request ${JSON.stringify(request)}`)
      },
    },
  })
}

const { cleanup, fireEvent, render, screen, waitFor, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { HistoryVersionsPanel, FILE_HISTORY_LARGE_ENTRY_BYTES, historyPanelPathFor } = await import('../HistoryVersionsPanel')
import * as registry from '../fileEditorRegistry'

const PATH = '/tmp/sess/notes.md'

function tabFixture(partial: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'tab-1',
    kind: 'file-html',
    role: 'user',
    title: 'notes.md',
    url: PATH,
    ...partial,
  }
}

function renderPanel(tab: Record<string, unknown> = tabFixture()) {
  return render(createElement(
    HistoryVersionsPanel as unknown as (props: Record<string, unknown>) => React.ReactElement,
    { tab: tab as never, onClose: () => {} },
  ))
}

const settleMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  installElectronApi()
  historyRequests.length = 0
  historyResponse = null
  restoreResult = null
  registry.__resetForTests()
  toastCalls.length = 0
})

afterEach(() => {
  cleanup()
  registry.__resetForTests()
  return settleMicrotasks()
})

describe('POO-450 U11 HistoryVersionsPanel: the list and the source labels', () => {
  it('lists one version per save, NEWEST first, with the source label and the 「当前」 marker', async () => {
    const view = renderPanel()
    await waitFor(() => expect(screen.getByTestId('file-history-row-3')).toBeTruthy())
    // The list call rides file:edit history list on the tab's decoded path.
    expect(historyRequests).toEqual([{ op: 'history', action: 'list', path: PATH }])

    const labels = Array.from(document.querySelectorAll('[data-testid^="file-history-row-"]'))
      .map((row) => (row as HTMLElement).textContent ?? '')
    // Store order is oldest-first; the panel reverses (newest first).
    expect(labels[0]).toContain('fileEditor.history.source.undo')
    expect(labels[1]).toContain('fileEditor.history.source.aiEdit')
    expect(labels[2]).toContain('fileEditor.history.source.selfSave')
    // The current entry carries the 「当前」 marker and NO restore button;
    // older entries carry 「回到这一版」.
    expect(screen.getByTestId('file-history-current-marker').textContent).toBe('fileEditor.history.current')
    expect(screen.queryByTestId('file-history-restore-3')).toBeNull()
    expect(screen.getByTestId('file-history-restore-2')).toBeTruthy()
    expect(screen.getByTestId('file-history-restore-1')).toBeTruthy()
    void view
  })

  it('covers every history reason with a source label (自己保存 / 撤销 / 回到这一版 / 合并 / 还原 included)', async () => {
    historyResponse = {
      op: 'history',
      result: {
        entries: [
          entry('1', { reason: 'self-save' }),
          entry('2', { reason: 'ai-edit' }),
          entry('3', { reason: 'undo' }),
          entry('4', { reason: 'restore' }),
          entry('5', { reason: 'merge' }),
          entry('6', { reason: 'revert' }),
        ],
        currentId: '6',
      },
    }
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('file-history-row-1')).toBeTruthy())
    for (const [id, key] of [
      ['1', 'fileEditor.history.source.selfSave'],
      ['2', 'fileEditor.history.source.aiEdit'],
      ['3', 'fileEditor.history.source.undo'],
      ['4', 'fileEditor.history.source.restore'],
      ['5', 'fileEditor.history.source.merge'],
      ['6', 'fileEditor.history.source.revert'],
    ] as const) {
      expect(screen.getByTestId(`file-history-row-${id}`).textContent).toContain(key)
    }
  })

  it('decodes a rendered-document tab URL to the absolute path for the list call', async () => {
    renderPanel(tabFixture({ url: 'polo-file://local/tmp/sess/a%20b.html', title: 'a b.html' }))
    await waitFor(() => expect(historyRequests.length).toBe(1))
    expect(historyRequests[0]).toEqual({ op: 'history', action: 'list', path: '/tmp/sess/a b.html' })
  })
})

describe('POO-450 U11 HistoryVersionsPanel: 回到这一版', () => {
  it('a clean file restores IMMEDIATELY through file:edit history restore (no dialog)', async () => {
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('file-history-row-1')).toBeTruthy())
    await act(async () => { fireEvent.click(screen.getByTestId('file-history-restore-1')) })
    await waitFor(() => expect(historyRequests.some((r) => (r as Record<string, unknown>).action === 'restore')).toBe(true))
    expect(historyRequests.find((r) => (r as Record<string, unknown>).action === 'restore')).toEqual({
      op: 'history', action: 'restore', path: PATH, id: '1',
    })
    expect(screen.queryByTestId('file-history-restore-confirm')).toBeNull()
    // Success toast + list refresh.
    await waitFor(() => expect(toastCalls.some((c) => c.type === 'success' && c.message.startsWith('fileEditor.history.restoredToast'))).toBe(true))
    expect(historyRequests.filter((r) => (r as Record<string, unknown>).action === 'list').length).toBe(2)
  })

  it('with unwritten editor changes the confirm dialog comes FIRST; 取消 never writes, 确认 restores', async () => {
    registry.markLoaded(PATH, {
      content: '# base\n',
      rev: '1'.repeat(64),
      eol: 'lf',
      bom: false,
      describe: null,
    })
    registry.setPendingContent(PATH, '# base edited\n')
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('file-history-row-1')).toBeTruthy())

    await act(async () => { fireEvent.click(screen.getByTestId('file-history-restore-1')) })
    // The dirty-file confirm is up; no restore has fired yet.
    await waitFor(() => expect(screen.getByTestId('file-history-restore-confirm')).toBeTruthy())
    expect(historyRequests.some((r) => (r as Record<string, unknown>).action === 'restore')).toBe(false)

    await act(async () => { fireEvent.click(screen.getByTestId('confirm-dialog-cancel')) })
    await settleMicrotasks()
    expect(historyRequests.some((r) => (r as Record<string, unknown>).action === 'restore')).toBe(false)

    await act(async () => { fireEvent.click(screen.getByTestId('file-history-restore-1')) })
    await waitFor(() => expect(screen.getByTestId('file-history-restore-confirm')).toBeTruthy())
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-dialog-action')) })
    await waitFor(() => expect(historyRequests.some((r) => (r as Record<string, unknown>).action === 'restore')).toBe(true))
    // P2 (review): the restore rides the registry's current disk rev as its
    // CAS baseRev — an external change since the last write answers conflict.
    expect(historyRequests.find((r) => (r as Record<string, unknown>).action === 'restore')).toEqual({
      op: 'history', action: 'restore', path: PATH, id: '1', baseRev: '1'.repeat(64),
    })
  })

  it('a >25MB entry is DISABLED with the explanation up front', async () => {
    historyResponse = {
      op: 'history',
      result: {
        entries: [entry('1', { sizeBytes: FILE_HISTORY_LARGE_ENTRY_BYTES + 1 }), entry('2')],
        currentId: '2',
      },
    }
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('file-history-row-1')).toBeTruthy())
    const restore = screen.getByTestId('file-history-restore-1') as HTMLButtonElement
    expect(restore.disabled).toBe(true)
    expect(restore.title).toContain('fileEditor.history.refusedTooLarge')
    // The panel states the large-entry explanation once.
    expect(screen.getByTestId('file-history-large-hint').textContent).toContain('fileEditor.history.largeEntryHint')
  })

  it('a non-UTF-8 blob refused by the pipeline explains itself (disabled-style copy, no write)', async () => {
    restoreResult = { status: 'refused', reason: 'not-utf8' }
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('file-history-row-1')).toBeTruthy())
    await act(async () => { fireEvent.click(screen.getByTestId('file-history-restore-1')) })
    await waitFor(() => expect(toastCalls.some((c) => c.type === 'error' && c.message === 'fileEditor.history.refusedNotUtf8')).toBe(true))
    expect(toastCalls.some((c) => c.type === 'success')).toBe(false)
  })
})

describe('POO-450 U11 HistoryVersionsPanel: 裁决 3 — project tabs never show LOCAL history', () => {
  it('a project tab renders NOTHING and never reads local history', async () => {
    const view = renderPanel(tabFixture({
      url: '/Users/me/Polo/项目文件/space/需求说明.md',
      title: '需求说明.md',
      file: { state: 'project', assetId: 'as-1', productSpaceId: 'ps-1', projectId: 'p-1', version: 3, refVersion: 1 },
    }))
    await settleMicrotasks()
    expect(view.container.querySelector('[data-testid="file-history-panel"]')).toBeNull()
    expect(historyRequests).toEqual([])
    expect(historyPanelPathFor({ ...tabFixture(), file: { state: 'project', assetId: 'a', version: 1, refVersion: 1 } } as never)).toBeNull()
    expect(historyPanelPathFor({ ...tabFixture(), url: 'polo-ref://project/as-1', file: { state: 'project', assetId: 'as-1', version: null, refVersion: null } } as never)).toBeNull()
    expect(historyPanelPathFor({ ...tabFixture(), file: { state: 'missing', requestedPath: PATH, candidates: [], sessionDir: '/tmp' } } as never)).toBeNull()
    // A source-only tab IS a local file — its menu offers the item, the panel serves it.
    expect(historyPanelPathFor({ ...tabFixture(), file: { state: 'source-only' } } as never)).toBe(PATH)
    expect(historyPanelPathFor(tabFixture() as never)).toBe(PATH)
  })
})

describe('POO-450 review B: history restore CAS, resync, office disable, the initial label', () => {
  it('P3 (轮 A initial): the file\'s FIRST snapshot shows the 「初始」 source label', async () => {
    historyResponse = {
      op: 'history',
      result: { entries: [entry('1', { initial: true })], currentId: null },
    }
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('file-history-row-1')).toBeTruthy())
    expect(screen.getByTestId('file-history-row-1').textContent).toContain('fileEditor.history.source.initial')
    // The restore button stays available for the initial snapshot.
    expect(screen.getByTestId('file-history-restore-1')).toBeTruthy()
  })

  it('P2: the restore carries baseRev (the registry\'s current disk rev) and ADOPTS the restored bytes', async () => {
    registry.register(PATH)
    registry.markLoaded(PATH, { content: 'old editor bytes\n', rev: 'a'.repeat(64), eol: 'lf', bom: false, describe: null })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('file-history-restore-1')).toBeTruthy())
    await act(async () => { fireEvent.click(screen.getByTestId('file-history-restore-1')) })
    await waitFor(() => expect(historyRequests.some((r) => (r as Record<string, unknown>).action === 'restore')).toBe(true))
    expect(historyRequests.find((r) => (r as Record<string, unknown>).action === 'restore')).toEqual({
      op: 'history', action: 'restore', path: PATH, id: '1', baseRev: 'a'.repeat(64),
    })
    // Success resyncs the registry baseline so the editor face re-seeds from
    // the RESTORED content (the discarded content never resurrects).
    await waitFor(() => expect(registry.getWrittenBaseline(PATH)?.content).toBe('# restored\n'))
    expect(registry.getWrittenBaseline(PATH)?.rev).toBe('2'.repeat(64))
    expect(registry.getSnapshot(PATH)?.contentRevision).toBeGreaterThanOrEqual(1)
  })

  it('P2: a conflict restore surfaces the three-option state instead of silently overwriting', async () => {
    registry.register(PATH)
    registry.markLoaded(PATH, { content: 'editor bytes\n', rev: 'a'.repeat(64), eol: 'lf', bom: false, describe: null })
    restoreResult = { status: 'conflict', currentRev: 'f'.repeat(64) }
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('file-history-restore-1')).toBeTruthy())
    await act(async () => { fireEvent.click(screen.getByTestId('file-history-restore-1')) })
    await waitFor(() => expect(toastCalls.some((c) => c.type === 'error' && c.message.startsWith('fileEditor.history.restoreConflict'))).toBe(true))
    // The conflict reaches the registry (the mount's card layer consumes it).
    expect(registry.getSnapshot(PATH)?.conflict?.currentRev).toBe('f'.repeat(64))
  })

  it('P2 (确认): office entries are disabled up front with the not-utf8 explanation', async () => {
    const docxTab = tabFixture({ url: '/tmp/sess/report.docx', title: 'report.docx' })
    renderPanel(docxTab)
    await waitFor(() => expect(screen.getByTestId('file-history-row-1')).toBeTruthy())
    const button = screen.getByTestId('file-history-restore-1') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.title).toBe('fileEditor.history.refusedNotUtf8')
  })
})
