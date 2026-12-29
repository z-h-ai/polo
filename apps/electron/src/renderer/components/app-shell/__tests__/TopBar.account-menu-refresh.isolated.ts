/** POO-326 U4 (rule 08): opening the account menu is an automatic-read
 * trigger. The TopBar hands the call to the context's silent
 * onRefreshProductSpacesIfStale (throttle/fence/silence live in the hook) —
 * this file asserts the wiring only: fired on open, NOT on close, never
 * required (the member is optional).
 */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ProductSpaceSummary } from '@polo-ai/shared/product-spaces'

GlobalRegistrator.register()
setupI18n()

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => ({ resolvedMode: 'light', setMode: () => {} }) }))
mock.module('@/atoms/sessions', () => ({ sessionMetaMapAtom: {} }))
// POO-586 review fix: the bar holds the jotai store for the badge restore
// (never driven in this suite — a stub keeps the mount honest).
mock.module('jotai', () => ({ useAtomValue: () => new Map(), atom: () => ({}), useStore: () => ({ get: () => [], set: () => undefined }) }))
mock.module('@/context/AppShellContext', () => ({ useOptionalAppShellContext: () => ({
  currentAdminUser: { displayName: '本账号', username: 'member' },
  workspaces: [{ id: 'local-project', name: '本地项目目录' }], activeWorkspaceId: 'local-project',
  onOpenSettings: () => {},
}) }))
mock.module('@/context/ClientPageContext', () => ({ useOptionalClientPage: () => ({ isHeaderLineVisible: false }) }))
mock.module('@/context/TabShellContext', () => ({ useTabShell: () => ({
  activeTab: { type: 'home' }, activeTabId: 'home', openTabs: [], activateHome: () => {},
  activateTab: () => {}, closeTab: () => {}, reorderTabs: () => {},
}) }))
// Hotkey labels need the App-level action registry provider this reduced
// tree omits — stub the reads (same pattern as TopBar.product-space-menu).
mock.module('@/actions', () => ({
  useActionLabel: () => ({ label: '', hotkey: null }),
  useOptionalActionRegistry: () => null,
}))

const { render, screen, cleanup } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { ProductSpaceProvider } = await import('@/context/ProductSpaceContext')
const { TopBar } = await import('../TopBar')

const personal = {
  id: 'personal', kind: 'personal', name: '我的空间', accessMode: 'active', payer: { kind: 'account' },
} as unknown as ProductSpaceSummary

const refreshIfStale = mock(async () => null)

function tree(withAutoRefresh = true) {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    isDebugMode: async () => false,
  } })
  return createElement(I18nextProvider, { i18n }, createElement(ProductSpaceProvider, {
    children: createElement(TopBar),
    value: {
      accountId: 'account-a', membershipListVerified: true, activeProductSpaceId: personal.id, activeProductSpace: personal,
      personalProductSpaceId: personal.id, productSpaces: [personal], allProductSpaces: [personal],
      productSpaceContextKey: JSON.stringify(['product-space', 1, 'account-a', personal.id]), contextVersion: 1,
      pendingSwitch: null, onSelectProductSpace: () => {}, onRequestSwitch: async () => {},
      ...(withAutoRefresh ? { onRefreshProductSpacesIfStale: refreshIfStale } : {}),
      onConfirmStopAndSwitch: () => {}, onRetryFailedStops: () => {}, onCancelSwitch: () => {},
      onStopSwitchExecution: () => {}, onRetryTargetLoad: () => {}, onDismissTargetAccessLost: () => {},
    },
  }))
}

afterEach(() => {
  cleanup()
  refreshIfStale.mockClear()
})

describe('TopBar account-menu auto refresh trigger (POO-326 U4)', () => {
  it('opening the account menu fires the silent stale read; closing it does not', async () => {
    const user = userEvent.setup()
    render(tree())
    await user.click(screen.getByTestId('topbar-account'))
    await screen.findByTestId('topbar-account-settings')
    expect(refreshIfStale).toHaveBeenCalledTimes(1)

    // Close (Escape) — the close transition must not fire a second read.
    await user.keyboard('{Escape}')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(refreshIfStale).toHaveBeenCalledTimes(1)
  })

  it('the member is optional: no host-provided callback stays a no-op', async () => {
    const user = userEvent.setup()
    render(tree(false))
    await user.click(screen.getByTestId('topbar-account'))
    await screen.findByTestId('topbar-account-settings')
    expect(refreshIfStale).not.toHaveBeenCalled()
  })
})
