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

// POO-425: the Polo-scope settings tab page「权限」must surface the persisted
// "don't ask again" grants (the account menu is the only settings entry an
// enterprise committed space has) through the SAME RememberedGrantsSection the
// assistant-scope permissions page mounts: list on load, delete through the
// RPC channel, refresh after the delete.

// Page shell stand-ins: keep the section under test real (SettingsSection /
// SettingsCard / Button come through unmocked, as in
// RememberedGrantsSection.isolated.ts).
const headerTitles: Array<string | undefined> = []
mock.module('@/components/app-shell/PanelHeader', () => ({
  PanelHeader: ({ title }: { title?: string }) => {
    headerTitles.push(title)
    return createElement('header', null, title)
  },
}))
mock.module('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
}))
mock.module('@/components/ui/HeaderMenu', () => ({
  HeaderMenu: () => null,
}))

const listMock = mock(async (): Promise<RememberedGrantGroup[]> => [])
const deleteMock = mock(async (_scopeKey: string, _kind: string, _pattern: string) => ({ removed: true }))
const toastErrorMock = mock((_message: string) => {})
const getSettingsMock = mock(async (_workspaceId: string) => ({
  permissionMode: 'ask' as const,
  cyclablePermissionModes: ['safe', 'ask', 'allow-all'] as const,
}))
const updateSettingMock = mock(async (_workspaceId: string, _key: string, _value: unknown) => {})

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
    getWorkspaceSettings: getSettingsMock,
    updateWorkspaceSetting: updateSettingMock,
  },
})

const { cleanup, render, screen, waitFor, within } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { AppShellProvider } = await import('@/context/AppShellContext')
type AppShellContextType = import('@/context/AppShellContext').AppShellContextType
const { default: PermissionGrantsSettingsPage } = await import('../PermissionGrantsSettingsPage')

const refreshDefaultsMock = mock(async () => {})

const shellValue = {
  workspaces: [{ id: 'ws-1', name: 'Demo', rootPath: '/tmp/demo' }],
  activeWorkspaceId: 'ws-1',
  refreshWorkspacePermissionDefaults: refreshDefaultsMock,
  pendingPermissions: new Map(),
  pendingCredentials: new Map(),
  pendingQuestions: new Map(),
  sessionOptions: {},
  onCreateSession: async () => 'session-1',
  onCreateEditPopoverSession: async () => 'session-1',
  onSendMessage: async () => {},
  onRespondToPermission: () => {},
  onRespondToCredential: () => {},
  onGetEditPopoverPendingQuestion: async () => null,
} as unknown as AppShellContextType

function renderPage() {
  return render(
    createElement(I18nextProvider, {
      i18n,
      children: createElement(AppShellProvider, {
        value: shellValue,
        children: createElement(PermissionGrantsSettingsPage),
      }),
    }),
  )
}

function deleteButtons() {
  return screen.getAllByRole('button', { name: 'Delete this remembered grant' })
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  headerTitles.length = 0
  listMock.mockImplementation(async () => groupsFixture)
  deleteMock.mockImplementation(async () => ({ removed: true }))
  listMock.mockClear()
  deleteMock.mockClear()
  toastErrorMock.mockClear()
  getSettingsMock.mockClear()
  updateSettingMock.mockClear()
  refreshDefaultsMock.mockClear()
})

afterEach(() => {
  cleanup()
})

describe('PermissionGrantsSettingsPage (POO-425)', () => {
  it('renders the「权限」page over the shared remembered-grants section, grouped', async () => {
    renderPage()

    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(1))

    // The Polo-scope page header carries the new registry label.
    expect(screen.getByText('Permissions')).toBeTruthy()
    // The section is the shared one (same title/key as on the assistant
    // permissions page), not a re-implemented list.
    expect(screen.getByText('Remembered grants')).toBeTruthy()
    expect(screen.getByText('Project: My Project')).toBeTruthy()
    expect(screen.getByText('Workspace: Sandbox workspace')).toBeTruthy()

    const rows = screen.getAllByTestId('remembered-grant-row')
    expect(rows).toHaveLength(3)

    const wechatRow = rows[0]!
    expect(within(wechatRow).getByText('App data')).toBeTruthy()
    expect(within(wechatRow).getByText('WeChat')).toBeTruthy()
    expect(within(wechatRow).getByText('/Users/me/Library/Containers/com.tencent.xinWeChat')).toBeTruthy()
  })

  // POO-391 U7: the「AI 能自己做什么」defaults section mounts ABOVE the
  // remembered grants and reads the active workspace's saved defaults.
  it('mounts the permission-mode defaults section above the remembered grants', async () => {
    renderPage()

    const defaultsSection = await screen.findByTestId('permission-mode-default')
    expect(getSettingsMock).toHaveBeenCalledWith('ws-1')

    // Saved default「Ask」echoed by the radio cards (Explore / Ask / Execute).
    const radios = Array.from(defaultsSection.querySelectorAll('button[role="radio"]'))
    expect(radios).toHaveLength(3)
    expect(radios[1]!.getAttribute('aria-checked')).toBe('true')

    // Document order: the defaults section comes before「已记住的授权」.
    const grantsTitle = screen.getByText('Remembered grants')
    expect(
      defaultsSection.compareDocumentPosition(grantsTitle) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('revoking a grant calls the channel and refreshes the list', async () => {
    const user = userEvent.setup()
    let listCalls = 0
    listMock.mockImplementation(async () => {
      listCalls += 1
      return listCalls === 1 ? groupsFixture : groupsAfterDelete
    })

    renderPage()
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

    // The revoked grant is gone after the refresh; the rest remain.
    await waitFor(() => expect(screen.getAllByTestId('remembered-grant-row')).toHaveLength(2))
    expect(screen.queryByText('WeChat')).toBeNull()
    expect(screen.getByText('report.docx')).toBeTruthy()
  })
})
