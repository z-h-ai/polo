/** POO-392 复查 B1 / fix2 (C5): the settings tab body is INJECTED by TabShell
 * (renderSettings={() => <SettingsTabContent />}, the import lives in
 * TabShell). This file pins the injection end to end: mounting the REAL
 * TabShell — with NO SettingsTabContent stub, unlike the sibling harnesses —
 * and activating the settings tab must surface the REAL
 * `settings-tab-surface` DOM. A broken injection (prop dropped between
 * TabShell → TabContent) would previously read as a silent white tab.
 */
import { afterEach, beforeEach, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { getDefaultStore } from 'jotai'
import { I18nextProvider } from 'react-i18next'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { activeTabIdAtom, openTabsAtom, settingsTabSubpageAtom } from '@/atoms/tab-browser'
import { HOME_TAB_ID, POLO_TAB, type TabInstance } from '../../../../shared/tab-browser-types'

GlobalRegistrator.register()
setupI18n()
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
// The settings-pages graph consumes the FULL ThemeContext shape (useTheme,
// not only useOptionalTheme). Same stub shape as
// SettingsTabContent.appearance-edit-popover.isolated.ts.
const themeState = {
  mode: 'system', setMode: () => {},
  colorTheme: 'default', setColorTheme: () => {},
  font: 'system', setFont: () => {},
  activeWorkspaceId: 'ws-1', setWorkspaceColorTheme: () => {},
  themeLoadError: null, themeResolvedFrom: 'none',
}
mock.module('@/context/ThemeContext', () => ({
  ThemeProvider: ({ children }: { children?: React.ReactNode }) => children ?? null,
  useTheme: () => themeState,
  useOptionalTheme: () => themeState,
}))
// The Radix scroll area needs layout APIs happy-dom lacks; AppSettingsPage's
// scroll body renders identically through a plain div here.
mock.module('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
}))
// The HOME branch's body is NOT this file's subject (its provider cascade —
// MemberCatalog/ProductSpace hand-off — is harness machinery, already covered
// by the HomePage suites). Stub ONLY the home body (TabContent's direct
// import); TabContent and SettingsTabContent stay production-real.
mock.module('@/components/circles/ClientHomeRouter', () => ({
  ClientHomeRouter: () => createElement('div', { 'data-testid': 'home-body-stub' }),
}))
// NOTE: deliberately NO '../SettingsTabContent' stub — the real injection
// chain is this file's subject.

const electronApiCalls: string[] = []
;(window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({
  getTabBrowserApps: async () => [],
  onDeepLinkNavigate: () => () => {},
  onMenuCloseTab: () => () => {},
  isDebugMode: async () => false,
  getRuntimeEnvironment: () => 'electron',
  getUpdateInfo: async () => ({ available: false, currentVersion: '0.0.0', latestVersion: null }),
  getDismissedUpdateVersion: async () => null,
  onUpdateAvailable: () => () => {},
  onUpdateDownloadProgress: () => () => {},
  checkForUpdates: async () => ({ available: false }),
  installUpdate: async () => {},
  dismissUpdate: async () => {},
  getNotificationsEnabled: async () => true,
  setNotificationsEnabled: async () => {},
  getKeepAwakeWhileRunning: async () => false,
  setKeepAwakeWhileRunning: async () => {},
  getNetworkProxySettings: async () => ({ mode: 'system' as const }),
  setNetworkProxySettings: async () => {},
  getWorkspaceSettings: async () => ({}),
  getToolIconMappings: async () => [],
  loadPresetThemes: async () => [],
  getAllWorkspaceThemes: async () => ({}) as Record<string, string | undefined>,
  getHomeDir: async () => '/Users/tester',
  readWorkspaceImage: async () => null,
} as Record<string, unknown>, {
  get(target, prop) {
    if (typeof prop === 'string') electronApiCalls.push(prop)
    return target[prop as string]
  },
})

const { TabShell } = await import('../TabShell')
const { TabShellProvider } = await import('@/context/TabShellContext')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { ModalProvider } = await import('@/context/ModalContext')
const { TooltipProvider } = await import('@polo-ai/ui')
const { GLOBAL_SETTINGS_EVENT } = await import('@/lib/navigate')
const { render, screen, cleanup, act } = await import('@testing-library/react')

function Host() {
  return createElement(I18nextProvider, {
    i18n,
    children: createElement(TooltipProvider, {
      delayDuration: 0,
      children: createElement(AppShellProvider, {
        value: { currentAdminUser: { username: 'member' } } as never,
        children: createElement(ModalProvider, {
          children: createElement(TabShellProvider, {
            workspaceId: 'render-settings-injection',
            children: createElement(TabShell, {
              renderPolo: () => createElement('div', { 'data-testid': 'polo-surface' }),
            }),
          }),
        }),
      }),
    }),
  })
}

beforeEach(async () => {
  localStorage.clear()
  getDefaultStore().set(openTabsAtom, [POLO_TAB])
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  getDefaultStore().set(settingsTabSubpageAtom, 'app')
  await i18n.changeLanguage('en')
})
afterEach(cleanup)

it('POO-392 fix2 (C5): activating the settings tab on a REAL TabShell mount renders the injected settings-tab-surface', async () => {
  render(createElement(Host))
  await screen.findByTestId('app-topbar')

  // The production open path (account menu / error actions): the shell opens
  // and activates the singleton settings tab.
  await act(async () => {
    window.dispatchEvent(new CustomEvent(GLOBAL_SETTINGS_EVENT, { detail: { subpage: 'app', intent: 'open' } }))
  })

  // THE injection assertion: TabShell passed renderSettings through TabContent
  // and the REAL body mounted — the strip alone is not enough here.
  const surface = await screen.findByTestId('settings-tab-surface')
  expect(surface).toBeTruthy()
  // The default category's real page rendered inside it (AppSettingsPage's
  // IPC reads ran — the body is not a stub).
  expect(electronApiCalls).toContain('getRuntimeEnvironment')
  // And the active tab model agrees.
  expect(getDefaultStore().get(activeTabIdAtom)).toBe('settings')
}, 30_000)
