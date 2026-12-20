import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { RememberedGrantGroup } from '@polo-ai/shared/agent/core/remembered-grants'

GlobalRegistrator.register()
setupI18n()

// POO-425 U9 (spec rule 08): the settings → permissions「已记住的授权」section
// must render persisted grants grouped by project/workspace, delete a row
// through the RPC channel and refresh, and degrade to explicit empty/error
// rows instead of a blank card.

const listMock = mock(async (): Promise<RememberedGrantGroup[]> => [])
const deleteMock = mock(async (_scopeKey: string, _kind: string, _pattern: string) => ({ removed: true }))
const toastErrorMock = mock((_message: string) => {})

mock.module('sonner', () => ({
  toast: { error: toastErrorMock, success: mock(() => {}) },
}))

const scopeKeyProject = JSON.stringify(['remembered-grant-scope', 1, 'project', 'space-1', 'proj-1'])
const scopeKeyWorkspace = JSON.stringify(['remembered-grant-scope', 1, 'workspace', 'ws-1'])

const groupsFixture = [
  {
    scopeKey: scopeKeyProject,
    scopeKind: 'project' as const,
    label: 'My Project',
    grants: [
      {
        kind: 'app_folder' as const,
        pattern: '/Users/me/Library/Containers/com.tencent.xinWeChat',
        label: 'WeChat',
        createdAt: new Date('2026-12-17T10:00:00').getTime(),
      },
      {
        kind: 'file' as const,
        pattern: '/Users/me/Desktop/report.docx',
        label: 'report.docx',
        createdAt: new Date('2026-12-16T09:00:00').getTime(),
      },
    ],
  },
  {
    scopeKey: scopeKeyWorkspace,
    scopeKind: 'workspace' as const,
    label: 'Sandbox workspace',
    grants: [
      {
        kind: 'command_prefix' as const,
        pattern: 'git status',
        label: 'Read-only git commands',
        createdAt: new Date('2026-12-15T08:00:00').getTime(),
      },
    ],
  },
]

const groupsAfterDelete = [
  {
    scopeKey: scopeKeyProject,
    scopeKind: 'project' as const,
    label: 'My Project',
    grants: [groupsFixture[0]!.grants[1]!],
  },
  groupsFixture[1]!,
]

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    listRememberedGrants: listMock,
    deleteRememberedGrant: deleteMock,
  },
})

const { cleanup, render, screen, waitFor, within } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { default: RememberedGrantsSection } = await import('../RememberedGrantsSection')

function renderSection() {
  return render(createElement(I18nextProvider, { i18n }, createElement(RememberedGrantsSection)))
}

function deleteButtons() {
  return screen.getAllByRole('button', { name: 'Delete this remembered grant' })
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  listMock.mockImplementation(async () => groupsFixture)
  deleteMock.mockImplementation(async () => ({ removed: true }))
  listMock.mockClear()
  deleteMock.mockClear()
  toastErrorMock.mockClear()
})

afterEach(() => {
  cleanup()
})

describe('RememberedGrantsSection', () => {
  it('renders grants grouped by project/workspace with kind, pattern and date', async () => {
    renderSection()

    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(1))

    expect(screen.getByText('Project: My Project')).toBeTruthy()
    expect(screen.getByText('Workspace: Sandbox workspace')).toBeTruthy()

    const rows = screen.getAllByTestId('remembered-grant-row')
    expect(rows).toHaveLength(3)

    const wechatRow = rows[0]!
    expect(within(wechatRow).getByText('App data')).toBeTruthy()
    expect(within(wechatRow).getByText('WeChat')).toBeTruthy()
    expect(within(wechatRow).getByText('/Users/me/Library/Containers/com.tencent.xinWeChat')).toBeTruthy()
    expect(within(wechatRow).getByText(/Allowed/)).toBeTruthy()

    expect(screen.getByText('Command')).toBeTruthy()
    expect(screen.getByText('Read-only git commands')).toBeTruthy()
  })

  it('clicking delete calls the channel with (scopeKey, kind, pattern) and refreshes', async () => {
    const user = userEvent.setup()
    let listCalls = 0
    listMock.mockImplementation(async () => {
      listCalls += 1
      return listCalls === 1 ? groupsFixture : groupsAfterDelete
    })

    renderSection()
    const buttons = await waitFor(() => deleteButtons())
    expect(listMock).toHaveBeenCalledTimes(1)

    await user.click(buttons[0]!)

    await waitFor(() =>
      expect(deleteMock).toHaveBeenCalledWith(
        scopeKeyProject,
        'app_folder',
        '/Users/me/Library/Containers/com.tencent.xinWeChat',
      ),
    )
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2))
    expect(toastErrorMock).not.toHaveBeenCalled()

    // The deleted row is gone after the refresh; the rest remain.
    await waitFor(() => expect(screen.getAllByTestId('remembered-grant-row')).toHaveLength(2))
    expect(screen.queryByText('WeChat')).toBeNull()
  })

  it('shows the empty state when there are no grants', async () => {
    listMock.mockImplementation(async () => [])
    renderSection()

    expect(
      await screen.findByText('No remembered grants yet. When you choose “Don’t ask again” on a permission prompt, it appears here.'),
    ).toBeTruthy()
    expect(screen.queryByTestId('remembered-grant-row')).toBeNull()
  })

  it('shows an error row instead of a blank card when loading fails', async () => {
    listMock.mockImplementation(async () => {
      throw new Error('transport down')
    })
    renderSection()

    expect(await screen.findByText('Couldn’t load remembered grants.')).toBeTruthy()
    expect(screen.queryByTestId('remembered-grant-row')).toBeNull()
  })

  it('toasts on delete failure and keeps the row', async () => {
    const user = userEvent.setup()
    deleteMock.mockImplementation(async () => {
      throw new Error('write failed')
    })

    renderSection()
    const buttons = await waitFor(() => deleteButtons())

    await user.click(buttons[0]!)

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Couldn’t remove this grant. Please try again.'),
    )
    // The failed delete still shows the list (initial load data intact).
    expect(screen.getAllByTestId('remembered-grant-row')).toHaveLength(3)
  })

  // POO-391 U7:「全部清除」— confirm first, then delete every grant in one
  // allSettled round; partial failure keeps the failed rows and counts them.
  it('clear-all asks first, and cancelling deletes nothing', async () => {
    const user = userEvent.setup()
    renderSection()
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(1))

    await user.click(screen.getByTestId('remembered-grants-clear-all'))

    expect(await screen.findByTestId('remembered-grants-clear-all-confirm')).toBeTruthy()
    expect(screen.getByText('Clear all remembered grants?')).toBeTruthy()

    await user.click(screen.getByTestId('confirm-dialog-cancel'))

    // No delete fired, the dialog closed, all rows remain.
    expect(deleteMock).not.toHaveBeenCalled()
    expect(screen.queryByTestId('remembered-grants-clear-all-confirm')).toBeNull()
    expect(screen.getAllByTestId('remembered-grant-row')).toHaveLength(3)
  })

  it('clear-all deletes every grant after confirmation and shows the empty state', async () => {
    const user = userEvent.setup()
    renderSection()
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(1))

    await user.click(screen.getByTestId('remembered-grants-clear-all'))
    await user.click(await screen.findByTestId('confirm-dialog-action'))

    // One parallel round over all three grants (no serial per-row waits).
    await waitFor(() => expect(deleteMock).toHaveBeenCalledTimes(3))
    expect(deleteMock).toHaveBeenCalledWith(scopeKeyProject, 'app_folder', '/Users/me/Library/Containers/com.tencent.xinWeChat')
    expect(deleteMock).toHaveBeenCalledWith(scopeKeyProject, 'file', '/Users/me/Desktop/report.docx')
    expect(deleteMock).toHaveBeenCalledWith(scopeKeyWorkspace, 'command_prefix', 'git status')

    expect(
      await screen.findByText('No remembered grants yet. When you choose “Don’t ask again” on a permission prompt, it appears here.'),
    ).toBeTruthy()
    expect(screen.queryByTestId('remembered-grant-row')).toBeNull()
  })

  it('clear-all keeps the failed grants and reports the failed count', async () => {
    const user = userEvent.setup()
    deleteMock.mockImplementation(async (_scopeKey, _kind, pattern) => {
      if (pattern === '/Users/me/Desktop/report.docx') throw new Error('locked')
      return { removed: true }
    })

    renderSection()
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(1))

    await user.click(screen.getByTestId('remembered-grants-clear-all'))
    await user.click(await screen.findByTestId('confirm-dialog-action'))

    expect(await screen.findByTestId('remembered-grants-clear-failed')).toBeTruthy()
    expect(screen.getByText("1 grant couldn't be cleared. Try again.")).toBeTruthy()

    // The succeeded rows are gone; the failed row stays.
    const rows = screen.getAllByTestId('remembered-grant-row')
    expect(rows).toHaveLength(1)
    expect(within(rows[0]!).getByText('report.docx')).toBeTruthy()
    // Button re-enabled once the round finished (a retry can run).
    await waitFor(() =>
      expect(screen.getByTestId('remembered-grants-clear-all').hasAttribute('disabled')).toBe(false),
    )
  })
})
