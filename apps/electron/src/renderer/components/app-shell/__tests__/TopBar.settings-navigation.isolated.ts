import { afterEach, beforeEach, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { getDefaultStore } from 'jotai'
import { I18nextProvider } from 'react-i18next'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { activeTabIdAtom, openTabsAtom } from '@/atoms/tab-browser'
import { HOME_TAB_ID, POLO_TAB, POLO_TAB_ID, SETTINGS_TAB_ID } from '../../../../shared/tab-browser-types'

GlobalRegistrator.register()
setupI18n()
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))
// Tab content is not under test here — only the TopBar account-menu →
// settings-tab wiring. (The specifier resolves to the same module TabShell
// imports as './TabContent'.)
mock.module('../../tab-browser/TabContent', () => ({
  TabContent: () => createElement('div', { 'data-testid': 'tab-content-stub' }),
}))
// POO-392 复查 B1: the settings tab body's import moved into TabShell, so
// the REAL TabShell above pulls the whole settings-pages graph. The tab
// bodies are not under test here — stub the settings body like TabContent
// (the body has its own suite).
mock.module('../../tab-browser/SettingsTabContent', () => ({
  SettingsTabContent: () => createElement('div', { 'data-testid': 'settings-tab-body-stub' }),
}))

const { TabShell } = await import('../../tab-browser/TabShell')
const { TabShellProvider } = await import('@/context/TabShellContext')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { ActionRegistryProvider } = await import('@/actions')
const { TooltipProvider } = await import('@polo-ai/ui')
const { render, screen, cleanup, waitFor, act } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { openGlobalSettings } = await import('@/lib/navigate')
const { DEFAULT_SETTINGS_SUBPAGE } = await import('../../../../shared/settings-registry')

const appTab = { id: 'app-tab', appId: 'app', type: 'webapp' as const, title: 'Example App', url: 'https://controlled.example' }

function Host() {
  // POO-125 / POO-392: onOpenSettings is a global entry with 'open' intent —
  // the App.tsx-injected handler opens the singleton settings tab; the host
  // mirrors exactly that handler and the real TabShell (with the
  // GLOBAL_SETTINGS_EVENT listener) turns it into the tab switch.
  return createElement(TooltipProvider, {
    delayDuration: 0,
    children: createElement(AppShellProvider, {
      value: { currentAdminUser: { username: 'member' }, onOpenSettings: () => openGlobalSettings(DEFAULT_SETTINGS_SUBPAGE) } as any,
      children: createElement(ActionRegistryProvider, null,
        createElement(TabShellProvider, {
          workspaceId: 'r8-settings',
          children: createElement(TabShell, {
            renderPolo: () => createElement('div', { 'data-testid': 'polo-surface', children: 'polo' }),
          }),
        })),
    }),
  })
}

beforeEach(async () => {
  localStorage.clear()
  getDefaultStore().set(openTabsAtom, [POLO_TAB])
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { getTabBrowserApps: async () => [], onDeepLinkNavigate: () => () => {}, isDebugMode: async () => false, onMenuCloseTab: () => () => {} } })
  await i18n.changeLanguage('en')
})
afterEach(cleanup)

/** Mount the real shell and wait for hydration (which resets the tab atoms),
 * THEN install the strip under test. */
async function mountShell() {
  render(createElement(I18nextProvider, { i18n, children: createElement(Host) }))
  await screen.findByTestId('app-topbar')
  await act(async () => {
    getDefaultStore().set(openTabsAtom, [POLO_TAB, appTab])
    getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  })
}

for (const from of ['home', 'app'] as const) {
  it(`POO-392 Settings from ${from} opens the singleton settings tab (open intent, never the assistant tab)`, async () => {
    await mountShell()
    if (from === 'app') {
      await act(async () => { getDefaultStore().set(activeTabIdAtom, appTab.id) })
    }

    const user = userEvent.setup()
    await user.click(screen.getByTestId('topbar-account'))
    // POO-391 §2.2: the account-menu entry uses menu.accountSettings (the
    // ellipsis-free label); the native app menu keeps menu.settings.
    await user.click(await screen.findByRole('menuitem', { name: i18n.t('menu.accountSettings') }))

    // The settings tab is active and highlighted in the strip; the entry is
    // global — it never surfaces the assistant tab.
    await waitFor(() => expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID))
    expect(getDefaultStore().get(openTabsAtom).some((tab) => tab.id === SETTINGS_TAB_ID)).toBe(true)
    expect(getDefaultStore().get(activeTabIdAtom)).not.toBe(POLO_TAB_ID)
    const stripTab = document.querySelector('[data-tab-id="settings"]')
    expect(stripTab).toBeTruthy()
    expect(stripTab?.getAttribute('data-active')).toBe('true')
  })
}
