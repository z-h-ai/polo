import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { RememberedGrantGroup } from '@polo-ai/shared/agent/core/remembered-grants'
import type { WebsiteGrantRecord } from '@polo-ai/shared/agent/core/remembered-grants-store'

GlobalRegistrator.register()
setupI18n()

// POO-425 U9 (spec rule 08): the settings → permissions「已记住的授权」section
// must render persisted grants grouped by project/workspace, delete a row
// through the RPC channel and refresh, and degrade to explicit empty/error
// rows instead of a blank card.
// POO-474 (+ review fix): the same card's「网站」group — the current account's
// website/localSite forever records via the dedicated channels, per-row
// revoke through deleteWebsiteGrant, and the section-level 全部清除 covering
// BOTH worlds (website rows ride the dedicated channel; there is no
// group-level 清空 entry). Row keys carry kind+origin+category so same-site
// records of different categories never collide — one key per row, per-row
// delete and clear-all failure sets match on it.

const listMock = mock(async (): Promise<RememberedGrantGroup[]> => [])
const deleteMock = mock(async (_scopeKey: string, _kind: string, _pattern: string) => ({ removed: true }))
const websiteListMock = mock(async (): Promise<WebsiteGrantRecord[]> => [])
const websiteDeleteMock = mock(async (_kind: string, _origin: string, _category?: string) => ({ removed: true }))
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
    listWebsiteGrants: websiteListMock,
    deleteWebsiteGrant: websiteDeleteMock,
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
  websiteListMock.mockImplementation(async () => [])
  websiteDeleteMock.mockImplementation(async () => ({ removed: true }))
  listMock.mockClear()
  deleteMock.mockClear()
  websiteListMock.mockClear()
  websiteDeleteMock.mockClear()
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
      await screen.findByText('No remembered grants yet. When you choose “Always Allow” on a permission prompt, it appears here.'),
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
      await screen.findByText('No remembered grants yet. When you choose “Always Allow” on a permission prompt, it appears here.'),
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

// ---------------------------------------------------------------------------
// POO-474: the「网站」group in the SAME card.
// ---------------------------------------------------------------------------

const websiteRowsFixture: WebsiteGrantRecord[] = [
  { kind: 'website', origin: 'https://www.feishu.cn', category: 'outbound', label: 'https://www.feishu.cn', createdAt: new Date('2026-12-21T09:41:00').getTime() },
  { kind: 'website', origin: 'https://docs.example.com', category: 'upload', label: 'https://docs.example.com', createdAt: new Date('2026-12-20T15:08:00').getTime() },
  { kind: 'localSite', origin: 'http://127.0.0.1:4173', label: 'http://127.0.0.1:4173', createdAt: new Date('2026-12-19T11:00:00').getTime() },
]

const otherAccountRows: WebsiteGrantRecord[] = [
  { kind: 'website', origin: 'https://other.example.org', category: 'script', label: 'https://other.example.org', createdAt: new Date('2026-12-18T08:00:00').getTime() },
]

describe('RememberedGrantsSection「网站」group (POO-474)', () => {
  it('renders website/localSite rows with category badges, origin and time, above the old groups', async () => {
    websiteListMock.mockImplementation(async () => websiteRowsFixture)
    renderSection()

    await waitFor(() => expect(websiteListMock).toHaveBeenCalledTimes(1))

    expect(screen.getByText('Website')).toBeTruthy()
    const rows = screen.getAllByTestId('remembered-grant-row')
    expect(rows).toHaveLength(6)

    // The「网站」group sits at the top of the card, before project groups.
    const groupHeaders = screen.getAllByTestId('remembered-grant-group')
    expect(groupHeaders[0]?.textContent).toContain('Website')
    expect(groupHeaders[1]?.textContent).toContain('Project: My Project')

    const outboundRow = rows[0]!
    expect(within(outboundRow).getByText('Send messages, post, comment')).toBeTruthy()
    expect(within(outboundRow).getByText('https://www.feishu.cn')).toBeTruthy()
    expect(within(outboundRow).getByText(/Allowed/)).toBeTruthy()
    expect(within(rows[1]!).getByText('Upload files')).toBeTruthy()
    // A category-less localSite row badges as 本机页面 (Local site).
    expect(within(rows[2]!).getByText('Local site')).toBeTruthy()
    // Old groups keep their kind badges below.
    expect(within(rows[3]!).getByText('App data')).toBeTruthy()
  })

  it('deleting a website row calls deleteWebsiteGrant with (kind, origin, category) and refreshes', async () => {
    const user = userEvent.setup()
    let listCalls = 0
    websiteListMock.mockImplementation(async () => {
      listCalls += 1
      return listCalls === 1 ? websiteRowsFixture : websiteRowsFixture.slice(1)
    })
    renderSection()
    const rows = await waitFor(() => screen.getAllByTestId('remembered-grant-row'))
    expect(rows).toHaveLength(6)

    await user.click(within(rows[0]!).getByRole('button', { name: 'Delete this remembered grant' }))

    await waitFor(() =>
      expect(websiteDeleteMock).toHaveBeenCalledWith('website', 'https://www.feishu.cn', 'outbound'),
    )
    await waitFor(() => expect(websiteListMock).toHaveBeenCalledTimes(2))
    expect(toastErrorMock).not.toHaveBeenCalled()
    expect(screen.queryByText('https://www.feishu.cn')).toBeNull()
    // The other rows stay.
    expect(screen.getAllByTestId('remembered-grant-row')).toHaveLength(5)
  })

  it('deletes a localSite row without a category', async () => {
    const user = userEvent.setup()
    websiteListMock.mockImplementation(async () => websiteRowsFixture)
    renderSection()
    const rows = await waitFor(() => screen.getAllByTestId('remembered-grant-row'))

    await user.click(within(rows[2]!).getByRole('button', { name: 'Delete this remembered grant' }))

    await waitFor(() =>
      expect(websiteDeleteMock).toHaveBeenCalledWith('localSite', 'http://127.0.0.1:4173', undefined),
    )
    expect(deleteMock).not.toHaveBeenCalled()
  })

  it('toasts and keeps the row when the website delete fails', async () => {
    const user = userEvent.setup()
    websiteListMock.mockImplementation(async () => websiteRowsFixture)
    websiteDeleteMock.mockImplementation(async () => {
      throw new Error('write failed')
    })

    renderSection()
    const rows = await waitFor(() => screen.getAllByTestId('remembered-grant-row'))

    await user.click(within(rows[0]!).getByRole('button', { name: 'Delete this remembered grant' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Couldn’t remove this grant. Please try again.'),
    )
    expect(screen.getAllByTestId('remembered-grant-row')).toHaveLength(6)
  })

  it('shows only the section empty state when there are no website rows either', async () => {
    listMock.mockImplementation(async () => [])
    renderSection()

    expect(
      await screen.findByText('No remembered grants yet. When you choose “Always Allow” on a permission prompt, it appears here.'),
    ).toBeTruthy()
    expect(screen.queryByTestId('remembered-grant-row')).toBeNull()
    expect(screen.queryByTestId('remembered-grants-website-clear')).toBeNull()
  })

  it('renders the website group alone when only website records exist', async () => {
    listMock.mockImplementation(async () => [])
    websiteListMock.mockImplementation(async () => websiteRowsFixture)
    renderSection()

    expect(await screen.findByText('Website')).toBeTruthy()
    expect(screen.getAllByTestId('remembered-grant-row')).toHaveLength(3)
    // No old-group headers next to the website group.
    const headers = screen.getAllByTestId('remembered-grant-group')
    expect(headers).toHaveLength(1)
    expect(screen.queryByText(/No remembered grants yet/)).toBeNull()
  })

  // POO-474 review fix: same site, two remembered categories — two rows, no
  // duplicate React key, and each row's delete revokes ITS OWN category.
  it('renders one row per same-site category (no duplicate keys) and revokes each row’s own category', async () => {
    const user = userEvent.setup()
    const consoleErrors: string[] = []
    const consoleErrorSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      consoleErrors.push(args.map(String).join(' '))
    })
    const sameSiteRows: WebsiteGrantRecord[] = [
      { kind: 'website', origin: 'https://app.example.test', category: 'outbound', label: 'https://app.example.test', createdAt: new Date('2026-12-21T10:00:00').getTime() },
      { kind: 'website', origin: 'https://app.example.test', category: 'script', label: 'https://app.example.test', createdAt: new Date('2026-12-21T10:05:00').getTime() },
    ]
    let listCalls = 0
    listMock.mockImplementation(async () => [])
    websiteListMock.mockImplementation(async () => {
      listCalls += 1
      return listCalls === 1 ? sameSiteRows : sameSiteRows.slice(1)
    })

    try {
      renderSection()
      const rows = await screen.findAllByTestId('remembered-grant-row')
      expect(rows).toHaveLength(2)
      expect(within(rows[0]!).getByText('Send messages, post, comment')).toBeTruthy()
      expect(within(rows[1]!).getByText('Run scripts')).toBeTruthy()
      // The old kind+origin key would collapse these two rows — React would
      // report duplicate keys through console.error.
      expect(consoleErrors.some((message) => message.includes('same key'))).toBe(false)

      // Per-row delete: the outbound row goes through its own category…
      await user.click(within(rows[0]!).getByRole('button', { name: 'Delete this remembered grant' }))
      await waitFor(() =>
        expect(websiteDeleteMock).toHaveBeenCalledWith('website', 'https://app.example.test', 'outbound'),
      )
      const remaining = await waitFor(() => screen.getAllByTestId('remembered-grant-row'))
      expect(remaining).toHaveLength(1)
      // …and the surviving script row still deletes through ITS category.
      await user.click(within(remaining[0]!).getByRole('button', { name: 'Delete this remembered grant' }))
      await waitFor(() =>
        expect(websiteDeleteMock).toHaveBeenCalledWith('website', 'https://app.example.test', 'script'),
      )
      expect(deleteMock).not.toHaveBeenCalled()
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  // POO-474 review fix (P2 verdict a): 全部清除 now means everything — the
  // website/localSite rows ride the dedicated channel, the project/workspace
  // location & command rows the generic one, in one confirmed round.
  it('clear-all covers website rows and project/workspace rows in one confirmed round', async () => {
    const user = userEvent.setup()
    websiteListMock.mockImplementation(async () => websiteRowsFixture)
    renderSection()
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(websiteListMock).toHaveBeenCalledTimes(1))
    expect(screen.getAllByTestId('remembered-grant-row')).toHaveLength(6)

    await user.click(screen.getByTestId('remembered-grants-clear-all'))
    expect(await screen.findByTestId('remembered-grants-clear-all-confirm')).toBeTruthy()
    expect(screen.getByText('Clear all remembered grants?')).toBeTruthy()

    await user.click(screen.getByTestId('confirm-dialog-action'))

    // One parallel round over BOTH channels — every row of the card.
    await waitFor(() => expect(deleteMock).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(websiteDeleteMock).toHaveBeenCalledTimes(3))
    expect(websiteDeleteMock).toHaveBeenCalledWith('website', 'https://www.feishu.cn', 'outbound')
    expect(websiteDeleteMock).toHaveBeenCalledWith('website', 'https://docs.example.com', 'upload')
    expect(websiteDeleteMock).toHaveBeenCalledWith('localSite', 'http://127.0.0.1:4173', undefined)
    expect(deleteMock).toHaveBeenCalledWith(scopeKeyWorkspace, 'command_prefix', 'git status')

    expect(
      await screen.findByText('No remembered grants yet. When you choose “Always Allow” on a permission prompt, it appears here.'),
    ).toBeTruthy()
    expect(screen.queryByTestId('remembered-grant-row')).toBeNull()
  })

  // Clear-all partial failure: failed rows stay and the count spans both
  // channels, with the failure set matched on kind+origin+category — the
  // succeeded outbound twin of the SAME failing origin must be gone.
  it('clear-all keeps failed rows on the kind+origin+category key and counts across both channels', async () => {
    const user = userEvent.setup()
    const sameSiteRows: WebsiteGrantRecord[] = [
      { kind: 'website', origin: 'https://app.example.test', category: 'outbound', label: 'https://app.example.test', createdAt: new Date('2026-12-21T10:00:00').getTime() },
      { kind: 'website', origin: 'https://app.example.test', category: 'script', label: 'https://app.example.test', createdAt: new Date('2026-12-21T10:05:00').getTime() },
    ]
    listMock.mockImplementation(async () => groupsFixture)
    websiteListMock.mockImplementation(async () => sameSiteRows)
    deleteMock.mockImplementation(async (_scopeKey, _kind, pattern) => {
      if (pattern === '/Users/me/Desktop/report.docx') throw new Error('locked')
      return { removed: true }
    })
    websiteDeleteMock.mockImplementation(async (_kind, _origin, category) => {
      if (category === 'script') throw new Error('locked')
      return { removed: true }
    })

    renderSection()
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(1))
    expect(screen.getAllByTestId('remembered-grant-row')).toHaveLength(5)

    await user.click(screen.getByTestId('remembered-grants-clear-all'))
    await user.click(await screen.findByTestId('confirm-dialog-action'))

    expect(await screen.findByTestId('remembered-grants-clear-failed')).toBeTruthy()
    expect(screen.getByText("2 grants couldn't be cleared. Try again.")).toBeTruthy()

    // Kept: the failed script website row and the failed old row. The
    // succeeded outbound row of the SAME origin is gone (new-key matching).
    const rows = screen.getAllByTestId('remembered-grant-row')
    expect(rows).toHaveLength(2)
    const failedWebsite = rows.filter((row) => row.textContent?.includes('https://app.example.test'))
    expect(failedWebsite).toHaveLength(1)
    expect(within(failedWebsite[0]!).getByText('Run scripts')).toBeTruthy()
    const failedOld = rows.filter((row) => row.textContent?.includes('/Users/me/Desktop/report.docx'))
    expect(failedOld).toHaveLength(1)

    // Button re-enabled once the round finished (a retry can run).
    await waitFor(() =>
      expect(screen.getByTestId('remembered-grants-clear-all').hasAttribute('disabled')).toBe(false),
    )
  })

  it('switching accounts re-fetches through the channel and shows only the new account’s rows', async () => {
    websiteListMock.mockImplementation(async () => websiteRowsFixture)
    renderSection()
    await waitFor(() => expect(screen.getByText('Website')).toBeTruthy())
    expect(screen.getByText('https://www.feishu.cn')).toBeTruthy()

    // The account resolves server-side per call: a fresh mount (the settings
    // page remounts on navigation) re-queries and answers the NEW account.
    cleanup()
    websiteListMock.mockImplementation(async () => otherAccountRows)
    renderSection()

    await waitFor(() => expect(screen.getByText('https://other.example.org')).toBeTruthy())
    expect(screen.queryByText('https://www.feishu.cn')).toBeNull()
    // Only the new account's website row (plus the account-independent old
    // fixture rows of the same card).
    const rows = screen.getAllByTestId('remembered-grant-row')
    expect(rows).toHaveLength(4)
    expect(within(rows[0]!).getByText('Run scripts')).toBeTruthy()
  })
})
