import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import { PAYMENT_CENTER_TAB_ID, type TabInstance } from '../../../../shared/tab-browser-types'

GlobalRegistrator.register()
setupI18n()
let themeMode: 'light' | 'dark' = 'light'
// POO-259 PAY-TAB-12: the WebUI browser-flow tests flip this flag per case.
// bun's mock.module SNAPSHOTS the factory result (getters never re-evaluate),
// so flipping the branch RE-REGISTERS the mock via setWebUI() — re-calling
// mock.module updates both new and existing importers.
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
// POO-259: the tab-flow seam — App now offers `openPaymentCenter` through
// this context; the hook picks it whenever the bundle is the Electron
// renderer and the shell provides it.
const openPaymentCenterTab = mock((_scope: { accountId: string; productSpaceId: string; workspaceId: string }) => {})
mock.module('@/context/AppShellContext', () => ({ useOptionalAppShellContext: () => ({
  currentAdminUser: { displayName: '本账号', username: 'member' },
  workspaces: [{ id: 'local-project', name: '本地项目目录' }], activeWorkspaceId: 'local-project',
  openPaymentCenter: openPaymentCenterTab,
  onSelectWorkspace: selectLocalWorkspace, onOpenSettings: () => {},
}) }))
mock.module('@/context/ClientPageContext', () => ({ useOptionalClientPage: () => ({ isHeaderLineVisible: false }) }))
// POO-259: the strip is mutable so the payment-tab icon tests can mount the
// payment tab (favicon present / absent) without a full TabShellProvider.
let shellTabs: TabInstance[] = []
mock.module('@/context/TabShellContext', () => ({ useTabShell: () => ({
  activeTab: { type: 'home' }, activeTabId: 'home', openTabs: shellTabs, activateHome: () => {},
  activateTab: () => {}, closeTab: () => {}, reorderTabs: () => {},
}) }))
// POO-117: the account menu is the real WorkbenchAccountMenu (the payment and
// ProductSpace entries under test now live inside it). Hotkey labels come from
// the action registry, which needs the App-level provider this reduced tree
// omits — stub the reads instead of growing the fixture.
mock.module('@/actions', () => ({
  useActionLabel: () => ({ label: '', hotkey: null }),
  useOptionalActionRegistry: () => null,
}))
const { render, screen, cleanup, waitFor } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { ProductSpaceProvider } = await import('@/context/ProductSpaceContext')
const { TopBar } = await import('../TopBar')

const personal = { id: 'personal', kind: 'personal', name: '我的空间', accessMode: 'active', payer: { kind: 'account' } } as ProductSpaceSummary
const enterprise = { id: 'enterprise', kind: 'enterprise', enterpriseId: 'org-a', name: '合法企业', accessMode: 'active', role: 'member', payer: { kind: 'enterprise', enterpriseId: 'org-a' } } as ProductSpaceSummary
const restricted = { ...enterprise, id: 'restricted', enterpriseId: 'org-b', name: '受限企业', accessMode: 'read_only', restrictionCode: 'billing_restricted' } as ProductSpaceSummary
const select = mock(() => {})
// POO-112: the handoff now opens the static /pay/handoff landing route with
// the single-use ticket in the URL fragment — never the gated consumption
// page that used to demand a browser login.
const handoffUrl = 'https://admin.example.com/pay/handoff#ticket=' + 'A'.repeat(43)
const paymentHandoff = mock(async () => ({ success: true, accountId: 'account-a', productSpaceId: 'personal', url: handoffUrl }))
const openPaymentUrl = mock(async (_url: string) => {})
function tree(active: ProductSpaceSummary, productSpaces = [personal, enterprise, restricted]) {
  // All execution reads stay on the real current account/space tuple.
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    productSpaceListActiveExecutions: async () => ({ success: true, executions: [] }),
    adminPaymentHandoff: paymentHandoff, openUrl: openPaymentUrl,
    isDebugMode: async () => false,
  } })
  return createElement(I18nextProvider, { i18n }, createElement(ProductSpaceProvider, {
    children: createElement(TopBar),
    value: {
      accountId: 'account-a', membershipListVerified: true, activeProductSpaceId: active.id, activeProductSpace: active,
      personalProductSpaceId: personal.id, productSpaces, allProductSpaces: productSpaces,
      productSpaceContextKey: JSON.stringify(['product-space', 1, 'account-a', active.id]), contextVersion: 1,
      pendingSwitch: null, onSelectProductSpace: select, onRequestSwitch: async () => {},
      onConfirmStopAndSwitch: () => {}, onRetryFailedStops: () => {}, onCancelSwitch: () => {},
      onStopSwitchExecution: () => {}, onRetryTargetLoad: () => {}, onDismissTargetAccessLost: () => {},
    },
  }))
}
afterEach(() => {
  cleanup(); select.mockClear(); selectLocalWorkspace.mockClear(); themeMode = 'light'
  paymentHandoff.mockClear(); openPaymentUrl.mockClear(); openPaymentCenterTab.mockClear()
  setWebUI(false); shellTabs = []
})

async function openSpaces() {
  const user = userEvent.setup()
  await user.click(screen.getByTestId('topbar-account'))
  await user.click(await screen.findByTestId('product-space-switcher'))
  await waitFor(() => expect(screen.getAllByTestId('product-space-item')).toHaveLength(3))
  return user
}

describe('TopBar real account-menu ProductSpace entry', () => {
  it('shows static current identity and only the avatar submenu switches real ProductSpaces', async () => {
    await i18n.changeLanguage('zh-Hans')
    render(tree(personal))
    const label = screen.getByTestId('product-space-current-label')
    expect(label.textContent).toBe('我的空间')
    expect(label.tagName).toBe('DIV')
    expect(label.querySelector('button')).toBeNull()
    expect(screen.queryByTestId('product-space-switcher')).toBeNull()
    const user = await openSpaces()
    expect(screen.queryByText('本地项目目录')).toBeNull()
    const rows = screen.getAllByTestId('product-space-item')
    expect(rows.map(row => row.getAttribute('data-space-kind'))).toEqual(['personal', 'enterprise', 'enterprise'])
    expect(rows[0]!.getAttribute('data-active')).toBe('true')
    expect(rows[0]!.getAttribute('data-disabled')).not.toBeNull()
    expect(rows[2]!.getAttribute('data-restricted')).toBe('true')
    expect(rows[2]!.textContent).toContain('受限')
    const submenu = rows[0]!.closest('[role=menu]') as HTMLElement
    // POO-434 安静纸面: base colors are no longer published onto the host —
    // the submenu inherits the theme's --info instead of pinning a literal.
    expect(submenu.style.getPropertyValue('--info')).toBe('')
    // POO-434 复审 L3 + 第二轮复查修正: secondary text follows the theme too —
    // the host publishes NO --muted-foreground alias anymore, so the submenu
    // inherits the theme-derived token from the renderer root instead of the
    // retired §13.14 literal pin.
    expect(submenu.style.getPropertyValue('--muted-foreground')).toBe('')
    rows[1]!.focus()
    await user.keyboard('{Enter}')
    expect(select).toHaveBeenCalledWith('enterprise')
    expect(selectLocalWorkspace).not.toHaveBeenCalled()
  })

  it('reopening after a context change shows current active/restricted identity and fresh list', async () => {
    const view = render(tree(personal))
    const user = await openSpaces()
    await user.keyboard('{Escape}{Escape}')
    view.rerender(tree(restricted))
    expect(screen.getByTestId('product-space-current-label').textContent).toContain('受限企业')
    await openSpaces()
    const rows = screen.getAllByTestId('product-space-item')
    expect(rows[0]!.getAttribute('data-disabled')).toBeNull()
    expect(rows[2]!.getAttribute('data-active')).toBe('true')
    await user.click(rows[0]!)
    expect(select).toHaveBeenCalledWith('personal')
    expect(selectLocalWorkspace).not.toHaveBeenCalled()
  })
  it('leaves dark renderer tokens intact on header and owned portal roots', async () => {
    themeMode = 'dark'
    render(tree(personal))
    expect(screen.getByTestId('app-topbar').style.getPropertyValue('--background')).toBe('')
    await openSpaces()
    const menu = screen.getAllByTestId('product-space-item')[0]!.closest('[role=menu]') as HTMLElement
    expect(menu.style.getPropertyValue('--accent')).toBe('')
    expect(menu.style.getPropertyValue('--font-sans')).toBe('')
  })

})


describe('Account payment entry — Electron opens the embedded tab (POO-259 PAY-TAB-01)', () => {
  it('opens the payment-center tab with the visible scope and never mints a handoff ticket', async () => {
    render(tree(personal))
    const user = userEvent.setup()
    await user.click(screen.getByTestId('topbar-account'))
    expect(openPaymentCenterTab).not.toHaveBeenCalled()
    expect(paymentHandoff).not.toHaveBeenCalled()
    await user.click(screen.getByTestId('topbar-payment'))
    await waitFor(() => expect(openPaymentCenterTab).toHaveBeenCalledTimes(1))
    expect(openPaymentCenterTab).toHaveBeenCalledWith({ accountId: 'account-a', productSpaceId: 'personal', workspaceId: 'local-project' })
    // The tab flow REPLACES the browser handoff entirely.
    expect(paymentHandoff).not.toHaveBeenCalled()
    expect(openPaymentUrl).not.toHaveBeenCalled()
  })
  it('hides financial entry from enterprise members even if another enterprise is owned', async () => {
    const owner = { ...enterprise, id: 'other', role: 'owner' } as ProductSpaceSummary
    render(tree(enterprise, [personal, enterprise, owner]))
    await userEvent.setup().click(screen.getByTestId('topbar-account'))
    expect(screen.queryByTestId('topbar-payment')).toBeNull()
    expect(paymentHandoff).not.toHaveBeenCalled()
    expect(openPaymentCenterTab).not.toHaveBeenCalled()
  })
  it('renders the payment tab favicon as a text-colour mask and tags the strip element', async () => {
    shellTabs = [{ id: PAYMENT_CENTER_TAB_ID, appId: PAYMENT_CENTER_TAB_ID, type: 'webapp', title: '积分与用量', favicon: 'https://admin.example.com/icon.svg' }]
    render(tree(personal))
    const tabEl = screen.getByTestId('topbar-tab-payment-center')
    expect(tabEl.textContent).toContain('积分与用量')
    // Mask variant: a coloured span (inherits the tab text colour), NOT an img.
    const icon = tabEl.querySelector('span[aria-hidden="true"]')
    expect(icon).not.toBeNull()
    const styleText = [
      (icon as HTMLElement).style.webkitMask ?? '',
      (icon as HTMLElement).style.mask ?? '',
      (icon as HTMLElement).getAttribute('style') ?? '',
    ].join(' ')
    expect(styleText).toContain('https://admin.example.com/icon.svg')
    expect(styleText).toContain('contain')
    expect(tabEl.querySelector('img')).toBeNull()
  })
  it('falls back to the client Coins icon while the payment tab has no favicon yet — never an empty icon', async () => {
    shellTabs = [{ id: PAYMENT_CENTER_TAB_ID, appId: PAYMENT_CENTER_TAB_ID, type: 'webapp', title: '积分与用量' }]
    render(tree(personal))
    const tabEl = screen.getByTestId('topbar-tab-payment-center')
    expect(tabEl.querySelector('span[aria-hidden="true"]')).toBeNull()
    expect(tabEl.querySelector('img')).toBeNull()
    // The same lucide mark as the「积分与用量」account-menu entry.
    const icon = tabEl.querySelector('svg')
    expect(icon).not.toBeNull()
    expect(icon!.getAttribute('class')).toContain('lucide-coins')
  })
  it('payment tab favicons over http: fall back to Coins (production img-src has no http:)', () => {
    // Review F10: an http: favicon would be silently blocked by the
    // production CSP as a mask image — it must render the Coins mark instead
    // of a blank box. (data: favicons take the same mask branch as https:
    // ones; a rendered data: mask cannot be asserted here — happy-dom's
    // resource loader never settles on it — so the https: mask test above
    // pins the mask branch.)
    shellTabs = [{ id: PAYMENT_CENTER_TAB_ID, appId: PAYMENT_CENTER_TAB_ID, type: 'webapp', title: '积分与用量', favicon: 'http://admin.example.com/icon.svg' }]
    render(tree(personal))
    const tabEl = screen.getByTestId('topbar-tab-payment-center')
    expect(tabEl.querySelector('span[aria-hidden="true"]')).toBeNull()
    expect(tabEl.querySelector('img')).toBeNull()
    expect(tabEl.querySelector('svg')!.getAttribute('class')).toContain('lucide-coins')
  })
  it('regular webapp tabs keep the plain favicon img (payment mask styling does not leak)', () => {
    shellTabs = [{ id: 'tab-web-regular', appId: 'app-regular', type: 'webapp', title: 'Regular app', favicon: 'https://app.example.com/icon.png' }]
    render(tree(personal))
    expect(screen.queryByTestId('topbar-tab-payment-center')).toBeNull()
    expect(document.querySelector('img[src="https://app.example.com/icon.png"]')).not.toBeNull()
  })
})


describe('Account payment entry — WebUI keeps the browser handoff (POO-259 PAY-TAB-12)', () => {
  beforeEach(() => { setWebUI(true) })

  it('opens the main-authorized personal payment page only after a click', async () => {
    render(tree(personal))
    const user = userEvent.setup()
    await user.click(screen.getByTestId('topbar-account'))
    expect(paymentHandoff).not.toHaveBeenCalled()
    await user.click(screen.getByTestId('topbar-payment'))
    await waitFor(() => expect(openPaymentUrl).toHaveBeenCalledWith(handoffUrl))
    expect(openPaymentCenterTab).not.toHaveBeenCalled()
  })
  it('mints at most one handoff while a click is still in flight', async () => {
    // A second click during the first handoff must not mint a competing
    // ticket: issuance supersedes the outstanding ticket for the same
    // session+space, which would break the handoff the user already has.
    let releaseHandoff!: (value: { success: boolean, accountId: string, productSpaceId: string, url: string }) => void
    paymentHandoff.mockImplementationOnce(() => new Promise(resolve => { releaseHandoff = resolve }))
    render(tree(personal))
    const user = userEvent.setup()
    await user.click(screen.getByTestId('topbar-account'))
    await user.click(screen.getByTestId('topbar-payment'))
    // The first click closes the account menu; the impatient second click
    // re-opens it and fires again while the first handoff is still in flight.
    await user.click(screen.getByTestId('topbar-account'))
    await user.click(await screen.findByTestId('topbar-payment'))
    await waitFor(() => expect(releaseHandoff).toBeDefined())
    expect(paymentHandoff).toHaveBeenCalledTimes(1)
    releaseHandoff({ success: true, accountId: 'account-a', productSpaceId: 'personal', url: handoffUrl })
    await waitFor(() => expect(openPaymentUrl).toHaveBeenCalledWith(handoffUrl))
    expect(openPaymentUrl).toHaveBeenCalledTimes(1)
  })
  it('drops a delayed browser handoff when the visible account space changes', async () => {
    let resolveHandoff!: (value: any) => void
    paymentHandoff.mockImplementationOnce(() => new Promise(resolve => { resolveHandoff = resolve }))
    const view = render(tree(personal))
    const user = userEvent.setup()
    await user.click(screen.getByTestId('topbar-account'))
    await user.click(screen.getByTestId('topbar-payment'))
    await waitFor(() => expect(resolveHandoff).toBeDefined())
    view.rerender(tree(enterprise))
    resolveHandoff({ success: true, accountId: 'account-a', productSpaceId: personal.id, url: handoffUrl })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(openPaymentUrl).not.toHaveBeenCalled()
  })
})
