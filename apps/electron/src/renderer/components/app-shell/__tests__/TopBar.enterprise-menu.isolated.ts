import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type { AdminEntries } from '@polo-ai/shared/admin/types'
import type { AdminStatusResult } from '../../../../shared/types'

GlobalRegistrator.register()
setupI18n()
let themeMode: 'light' | 'dark' = 'light'
// POO-326 U7: rule 16's WebUI fallback is under test — the platform flag is
// mutable per test.
let webUIActive = false
function setWebUI(active: boolean) {
  webUIActive = active
  mock.module('@/lib/platform', () => ({
    isWebUI: active,
    isMac: false,
    isWindows: false,
    isLinux: false,
    PATH_SEP: '/',
    getFileManagerName: () => 'Finder',
    getPathBasename: (path: string) => path.split('/').pop() || path,
  }))
}
setWebUI(false)
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => ({ resolvedMode: themeMode, setMode: () => {} }) }))
mock.module('@/atoms/sessions', () => ({ sessionMetaMapAtom: {} }))
// POO-586 review fix: the bar holds the jotai store for the badge restore
// (never driven in this suite — a stub keeps the mount honest).
mock.module('jotai', () => ({ useAtomValue: () => new Map(), atom: () => ({}), useStore: () => ({ get: () => [], set: () => undefined }) }))
const selectLocalWorkspace = mock(() => {})
// POO-326 U7: the entries gates and the tab flow live on AppShellContext —
// the mock reads a mutable state object so each test shapes its own gates.
const appShellState: {
  adminEntries: AdminEntries | null
  openAdminConsoleTab?: (scope: { accountId: string; kind: string }) => void
} = { adminEntries: null, openAdminConsoleTab: undefined }
mock.module('@/context/AppShellContext', () => ({ useOptionalAppShellContext: () => ({
  currentAdminUser: { displayName: '本账号', username: 'owner' },
  workspaces: [{ id: 'local-project', name: '本地项目目录' }], activeWorkspaceId: 'local-project',
  onSelectWorkspace: selectLocalWorkspace, onOpenSettings: () => {},
  get adminEntries() { return appShellState.adminEntries },
  get openAdminConsoleTab() { return appShellState.openAdminConsoleTab },
}) }))
mock.module('@/context/ClientPageContext', () => ({ useOptionalClientPage: () => ({ isHeaderLineVisible: false }) }))
mock.module('@/context/TabShellContext', () => ({ useTabShell: () => ({
  activeTab: { type: 'home' }, activeTabId: 'home', openTabs: [], activateHome: () => {},
  activateTab: () => {}, closeTab: () => {}, reorderTabs: () => {},
}) }))
mock.module('@/actions', () => ({
  useActionLabel: () => ({ label: '', hotkey: null }),
  useOptionalActionRegistry: () => null,
}))
// POO-119: collect the fail-closed toast instead of letting it leak into output.
const toastError = mock((_message: string, _options?: unknown) => {})
mock.module('sonner', () => ({ toast: { error: toastError, success: () => {} } }))

const { render, screen, cleanup, waitFor, fireEvent } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { ProductSpaceProvider } = await import('@/context/ProductSpaceContext')
const { TopBar } = await import('../TopBar')

const personal = { id: 'personal', kind: 'personal', name: '我的空间', accessMode: 'active', payer: { kind: 'account' } } as ProductSpaceSummary
const member = { id: 'enterprise', kind: 'enterprise', enterpriseId: 'org-a', name: '成员企业', accessMode: 'active', role: 'member', payer: { kind: 'enterprise', enterpriseId: 'org-a' } } as ProductSpaceSummary
const owner = { ...member, id: 'owned', name: '我的企业', role: 'owner' } as ProductSpaceSummary
const manager = { ...member, id: 'managed', name: '受管企业', role: 'manager' } as ProductSpaceSummary

// The admin console is trusted-origin only: the handoff always targets the
// origin reported by the main process, never a renderer-provided host.
const openUrl = mock(async (_url: string) => {})
// Full AdminStatusResult fixture (types.ts:497): adminUrl is optional string —
// a logged-out main process simply omits it, it is never null.
const adminStatus = (partial: Partial<AdminStatusResult> = {}): AdminStatusResult => ({
  adminUrl: 'https://admin.example.com',
  loggedIn: true,
  userId: 'account-a',
  username: null,
  displayName: null,
  avatarUrl: null,
  ...partial,
})
const adminGetStatus = mock(async () => adminStatus())
const openAdminConsoleTab = mock((_scope: { accountId: string; kind: string }) => {})

const entriesPayload = (partial: {
  enterprise?: Partial<AdminEntries['enterprise']>
  creator?: Partial<AdminEntries['creator']>
  consoleHandoff?: unknown
} = {}): AdminEntries => ({
  enterprise: { visible: true, entry: '/enterprise/org-a/members', canCreate: false, ...partial.enterprise },
  creator: { visible: false, entry: '/creator-center', ...partial.creator },
  ...('consoleHandoff' in partial
    ? { consoleHandoff: partial.consoleHandoff }
    : { consoleHandoff: { landing: '/console/handoff', targets: ['enterprise', 'creator'] } }),
})

function tree(active: ProductSpaceSummary, productSpaces = [personal, member, owner]) {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    productSpaceListActiveExecutions: async () => ({ success: true, executions: [] }),
    adminGetStatus, openUrl, isDebugMode: async () => false,
  } })
  return createElement(I18nextProvider, { i18n }, createElement(ProductSpaceProvider, {
    children: createElement(TopBar),
    value: {
      accountId: 'account-a', membershipListVerified: true, activeProductSpaceId: active.id, activeProductSpace: active,
      personalProductSpaceId: personal.id, productSpaces, allProductSpaces: productSpaces,
      productSpaceContextKey: JSON.stringify(['product-space', 1, 'account-a', active.id]), contextVersion: 1,
      pendingSwitch: null, onSelectProductSpace: () => {}, onRequestSwitch: async () => {},
      onConfirmStopAndSwitch: () => {}, onRetryFailedStops: () => {}, onCancelSwitch: () => {},
      onStopSwitchExecution: () => {}, onRetryTargetLoad: () => {}, onDismissTargetAccessLost: () => {},
    },
  }))
}

afterEach(() => {
  cleanup()
  selectLocalWorkspace.mockClear()
  themeMode = 'light'
  openUrl.mockClear()
  adminGetStatus.mockClear()
  openAdminConsoleTab.mockClear()
  toastError.mockClear()
  appShellState.adminEntries = null
  appShellState.openAdminConsoleTab = undefined
  setWebUI(false)
})

async function openAccountMenu() {
  const user = userEvent.setup()
  await user.click(screen.getByTestId('topbar-account'))
  return user
}

describe('POO-326 U7 enterprise admin entry (independent gate 1)', () => {
  it('opens the embedded enterprise console tab when the backend supports it (AMN-07)', async () => {
    await i18n.changeLanguage('zh-Hans')
    appShellState.adminEntries = entriesPayload()
    appShellState.openAdminConsoleTab = openAdminConsoleTab
    render(tree(owner))
    const user = await openAccountMenu()
    expect(screen.getByTestId('topbar-enterprise-admin')).toBeTruthy()
    await user.click(screen.getByTestId('topbar-enterprise-admin'))
    await waitFor(() => expect(openAdminConsoleTab).toHaveBeenCalledWith({ accountId: 'account-a', kind: 'enterprise-console' }))
    expect(openUrl).not.toHaveBeenCalled()
    expect(adminGetStatus).toHaveBeenCalledTimes(1)
  })

  it('falls back to the system browser members route without the embedded capability (AMN-19)', async () => {
    appShellState.adminEntries = entriesPayload({ consoleHandoff: undefined })
    appShellState.openAdminConsoleTab = openAdminConsoleTab
    render(tree(owner))
    const user = await openAccountMenu()
    await user.click(screen.getByTestId('topbar-enterprise-admin'))
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith('https://admin.example.com/enterprise/org-a/members'))
    expect(openAdminConsoleTab).not.toHaveBeenCalled()
  })

  it('falls back to the system browser in the WebUI even with the capability (rule 16)', async () => {
    setWebUI(true)
    appShellState.adminEntries = entriesPayload()
    appShellState.openAdminConsoleTab = openAdminConsoleTab
    render(tree(owner))
    const user = await openAccountMenu()
    await user.click(screen.getByTestId('topbar-enterprise-admin'))
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith('https://admin.example.com/enterprise/org-a/members'))
    expect(openAdminConsoleTab).not.toHaveBeenCalled()
  })

  it('keeps the manager on the gate and the owner entry closed to members and personal spaces (ENTMENU-01/03/04)', async () => {
    render(tree(manager))
    let user = await openAccountMenu()
    expect(screen.getByTestId('topbar-enterprise-admin')).toBeTruthy()
    await user.keyboard('{Escape}')
    cleanup()
    const memberView = render(tree(member))
    user = await openAccountMenu()
    expect(screen.queryByTestId('topbar-enterprise-admin')).toBeNull()
    await user.keyboard('{Escape}')
    memberView.unmount()
    render(tree(personal))
    await openAccountMenu()
    expect(screen.queryByTestId('topbar-enterprise-admin')).toBeNull()
  })

  it('refuses the handoff when the admin session is gone (ENTMENU-05)', async () => {
    adminGetStatus.mockImplementationOnce(async () => adminStatus({ loggedIn: false, adminUrl: undefined, userId: null }))
    render(tree(owner))
    const user = await openAccountMenu()
    await user.click(screen.getByTestId('topbar-enterprise-admin'))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    expect(openUrl).not.toHaveBeenCalled()
    expect(openAdminConsoleTab).not.toHaveBeenCalled()
  })

  it('drops the handoff when the visible space changed between click and admin check (ENTMENU-05)', async () => {
    let releaseStatus!: (value: AdminStatusResult) => void
    adminGetStatus.mockImplementationOnce(() => new Promise(resolve => { releaseStatus = resolve }))
    const view = render(tree(owner))
    const user = await openAccountMenu()
    await user.click(screen.getByTestId('topbar-enterprise-admin'))
    await waitFor(() => expect(releaseStatus).toBeDefined())
    view.rerender(tree(personal))
    releaseStatus(adminStatus())
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(openUrl).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalled()
  })
})

describe('POO-326 U7 creator center entry (independent gate 2)', () => {
  it('shows the creator center in the personal space when qualified and opens the embedded tab (AMN-06)', async () => {
    appShellState.adminEntries = entriesPayload({ creator: { visible: true, entry: '/creator-center' } })
    appShellState.openAdminConsoleTab = openAdminConsoleTab
    render(tree(personal))
    const user = await openAccountMenu()
    expect(screen.getByTestId('topbar-creator-center')).toBeTruthy()
    expect(screen.queryByTestId('topbar-enterprise-admin')).toBeNull()
    await user.click(screen.getByTestId('topbar-creator-center'))
    await waitFor(() => expect(openAdminConsoleTab).toHaveBeenCalledWith({ accountId: 'account-a', kind: 'creator-center' }))
    expect(openUrl).not.toHaveBeenCalled()
  })

  it('hides the creator center without the qualification even for an enterprise owner (AMN-04)', async () => {
    appShellState.adminEntries = entriesPayload({ creator: { visible: false } })
    render(tree(owner))
    await openAccountMenu()
    expect(screen.queryByTestId('topbar-creator-center')).toBeNull()
  })

  it('hides the entries gates when the host has no entries cache (fail closed)', async () => {
    appShellState.adminEntries = null
    render(tree(owner))
    await openAccountMenu()
    expect(screen.queryByTestId('topbar-creator-center')).toBeNull()
  })

  it('falls back to the server-advertised creator entry in the system browser (AMN-19)', async () => {
    appShellState.adminEntries = entriesPayload({ creator: { visible: true, entry: '/creator-workbench/login' }, consoleHandoff: undefined })
    appShellState.openAdminConsoleTab = openAdminConsoleTab
    render(tree(personal))
    const user = await openAccountMenu()
    await user.click(screen.getByTestId('topbar-creator-center'))
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith('https://admin.example.com/creator-workbench/login'))
  })

  it('does not open anything when the server entry is not a single-slash in-site path', async () => {
    appShellState.adminEntries = entriesPayload({ creator: { visible: true, entry: 'https://evil.example.com' }, consoleHandoff: undefined })
    appShellState.openAdminConsoleTab = openAdminConsoleTab
    render(tree(personal))
    const user = await openAccountMenu()
    await user.click(screen.getByTestId('topbar-creator-center'))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    expect(openUrl).not.toHaveBeenCalled()
    expect(openAdminConsoleTab).not.toHaveBeenCalled()
  })

  it('refuses the creator handoff when the admin session belongs to another account', async () => {
    adminGetStatus.mockImplementationOnce(async () => adminStatus({ userId: 'account-b' }))
    appShellState.adminEntries = entriesPayload({ creator: { visible: true } })
    render(tree(personal))
    const user = await openAccountMenu()
    await user.click(screen.getByTestId('topbar-creator-center'))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    expect(openUrl).not.toHaveBeenCalled()
  })
})

describe('POO-326 U7 create-enterprise entry (independent gate 3)', () => {
  it('opens the embedded create-enterprise tab when canCreate is true (AMN-08 entry)', async () => {
    appShellState.adminEntries = entriesPayload({ enterprise: { canCreate: true } })
    appShellState.openAdminConsoleTab = openAdminConsoleTab
    render(tree(personal))
    const user = await openAccountMenu()
    await user.click(screen.getByTestId('product-space-switcher'))
    const item = await screen.findByTestId('product-space-create-enterprise')
    fireEvent.click(item)
    await waitFor(() => expect(openAdminConsoleTab).toHaveBeenCalledWith({ accountId: 'account-a', kind: 'create-enterprise' }))
    expect(openUrl).not.toHaveBeenCalled()
  })

  it('falls back to the system browser create page without the capability', async () => {
    appShellState.adminEntries = entriesPayload({ enterprise: { canCreate: true }, consoleHandoff: undefined })
    appShellState.openAdminConsoleTab = openAdminConsoleTab
    render(tree(personal))
    const user = await openAccountMenu()
    await user.click(screen.getByTestId('product-space-switcher'))
    fireEvent.click(await screen.findByTestId('product-space-create-enterprise'))
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith('https://admin.example.com/enterprise/create'))
  })

  it('renders no create entry when canCreate is false (AMN-04 owner)', async () => {
    appShellState.adminEntries = entriesPayload({ enterprise: { canCreate: false } })
    render(tree(owner))
    const user = await openAccountMenu()
    await user.click(screen.getByTestId('product-space-switcher'))
    await waitFor(() => expect(screen.getAllByTestId('product-space-item').length).toBeGreaterThan(0))
    expect(screen.queryByTestId('product-space-create-enterprise')).toBeNull()
    expect(screen.queryAllByTestId('product-space-item').length).toBeGreaterThan(0)
  })
})
