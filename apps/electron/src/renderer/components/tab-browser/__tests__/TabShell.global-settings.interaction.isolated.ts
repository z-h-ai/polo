import { afterEach, beforeEach, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { getDefaultStore } from 'jotai'
import { I18nextProvider } from 'react-i18next'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { activeTabIdAtom, openTabsAtom } from '@/atoms/tab-browser'
import { HOME_TAB_ID, POLO_TAB, POLO_TAB_ID } from '../../../../shared/tab-browser-types'

GlobalRegistrator.register()
setupI18n()
// The home branch (TabContent → ClientHomeRouter) lazily pulls the pdf worker;
// the plain bun runner has no Vite asset pipeline for its `?url` import.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))
// Keep the interaction test on TabShell wiring: the details column is stubbed
// (the real pages are covered by their own suites).
mock.module('@/pages/settings/settings-pages', () => ({
  getSettingsPageComponent: () => {
    const Stub = () => createElement('div', { 'data-testid': 'settings-page-stub' })
    return Stub
  },
}))
// Tab content (home branch pulls MemberCatalog + the whole home tree) is not
// under test here — only the shell, the tab atoms and the settings surface.
mock.module('../TabContent', () => ({
  TabContent: ({ renderPolo }: { renderPolo: () => ReactNode }) =>
    createElement('div', { 'data-testid': 'tab-content-stub', children: renderPolo() }),
}))

const { TabShell } = await import('../TabShell')
const { TabShellProvider } = await import('@/context/TabShellContext')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { TooltipProvider } = await import('@polo-ai/ui')
const { openGlobalSettings, GLOBAL_SETTINGS_EVENT, navigate } = await import('@/lib/navigate')
const { rightPaneProjectOverlaySuspendAtom, rightPaneGlobalSettingsSuspendAtom, rightPaneSuspendedAtom, rightPaneSurfaceFoldedAtom } = await import('@/atoms/right-pane-suspension')
const { render, screen, cleanup, waitFor, act } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default

function Host() {
  return createElement(TooltipProvider, {
    delayDuration: 0,
    children: createElement(AppShellProvider, {
      value: { currentAdminUser: { username: 'member' } } as any,
      children: createElement(TabShellProvider, {
        workspaceId: 'global-settings-surface',
        children: createElement(TabShell, {
          renderPolo: () => createElement('div', { 'data-testid': 'polo-surface', children: 'polo' }),
        }),
      }),
    }),
  })
}

async function openMenuEvent(subpage: unknown) {
  await act(async () => {
    window.dispatchEvent(new CustomEvent(GLOBAL_SETTINGS_EVENT, { detail: { subpage } }))
  })
}

beforeEach(async () => {
  localStorage.clear()
  getDefaultStore().set(openTabsAtom, [POLO_TAB])
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getTabBrowserApps: async () => [],
      onDeepLinkNavigate: () => () => {},
      isDebugMode: async () => false,
    },
  })
  await i18n.changeLanguage('en')
})
afterEach(() => {
  cleanup()
  getDefaultStore().set(rightPaneProjectOverlaySuspendAtom, false)
  getDefaultStore().set(rightPaneGlobalSettingsSuspendAtom, false)
})

it('POO-125: openGlobalSettings shows the shell surface over the active tab without switching tabs', async () => {
  render(createElement(I18nextProvider, { i18n, children: createElement(Host) }))
  await screen.findByTestId('app-topbar')
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(HOME_TAB_ID)

  await openMenuEvent('app')

  const surface = await screen.findByTestId('global-settings-surface')
  expect(surface).toBeTruthy()
  // Polo scope navigator rows render inside the surface…
  expect(screen.getByTestId('settings-item-app')).toBeTruthy()
  expect(screen.getByTestId('settings-item-shortcuts')).toBeTruthy()
  // …while the assistant assistant shortcut hands off (row present) and the
  // active tab is still Home — the global entry never yanks the user into the
  // assistant tab.
  expect(screen.getByTestId('settings-item-assistant-shortcut')).toBeTruthy()
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(HOME_TAB_ID)
})

it('POO-125: 返回 closes the surface and the previous surface is unchanged', async () => {
  render(createElement(I18nextProvider, { i18n, children: createElement(Host) }))
  await screen.findByTestId('app-topbar')
  await openMenuEvent('shortcuts')
  await screen.findByTestId('global-settings-surface')

  const user = userEvent.setup()
  await user.click(screen.getByTestId('global-settings-back'))

  await waitFor(() => expect(screen.queryByTestId('global-settings-surface')).toBeNull())
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(HOME_TAB_ID)
})

it('POO-368 U2 复查 (P2-4): the global settings face lifts its suspension source while open and resets it on 返回', async () => {
  render(createElement(I18nextProvider, { i18n, children: createElement(Host) }))
  await screen.findByTestId('app-topbar')
  expect(getDefaultStore().get(rightPaneGlobalSettingsSuspendAtom)).toBe(false)
  expect(getDefaultStore().get(rightPaneSuspendedAtom)).toBe(false)

  await openMenuEvent('app')
  await screen.findByTestId('global-settings-surface')
  // The face covers the tab content like any project sub-view overlay — the
  // right pane must suspend (and fold) through ITS OWN source-C′ atom for as
  // long as it is up (FIX3 复查 P1-5: TabShell no longer writes AppShell's
  // overlay atom).
  expect(getDefaultStore().get(rightPaneGlobalSettingsSuspendAtom)).toBe(true)
  expect(getDefaultStore().get(rightPaneSuspendedAtom)).toBe(true)
  expect(getDefaultStore().get(rightPaneSurfaceFoldedAtom)).toBe(true)

  const user = userEvent.setup()
  await user.click(screen.getByTestId('global-settings-back'))
  await waitFor(() => expect(screen.queryByTestId('global-settings-surface')).toBeNull())
  expect(getDefaultStore().get(rightPaneGlobalSettingsSuspendAtom)).toBe(false)
  expect(getDefaultStore().get(rightPaneSuspendedAtom)).toBe(false)
})

it('FIX3 复查 (P1-5): with the skills overlay held up, opening and leaving the global settings face keeps the pane folded (双写入者同挂)', async () => {
  // The scenario the shared atom broke: AppShell's bridge holds source C up
  // (skills view open — simulated by the same fact shape the bridge writes),
  // the user opens the global settings face and returns to the skills view.
  // TabShell's reset used to write `false` over the OTHER writer's fact and
  // the pane unfolded under the still-open skills view.
  getDefaultStore().set(rightPaneProjectOverlaySuspendAtom, true)
  render(createElement(I18nextProvider, { i18n, children: createElement(Host) }))
  await screen.findByTestId('app-topbar')
  expect(getDefaultStore().get(rightPaneSuspendedAtom)).toBe(true)
  expect(getDefaultStore().get(rightPaneSurfaceFoldedAtom)).toBe(true)

  await openMenuEvent('app')
  await screen.findByTestId('global-settings-surface')
  // Both writers' facts are up TOGETHER — still suspended.
  expect(getDefaultStore().get(rightPaneGlobalSettingsSuspendAtom)).toBe(true)
  expect(getDefaultStore().get(rightPaneProjectOverlaySuspendAtom)).toBe(true)
  expect(getDefaultStore().get(rightPaneSuspendedAtom)).toBe(true)

  const user = userEvent.setup()
  await user.click(screen.getByTestId('global-settings-back'))
  await waitFor(() => expect(screen.queryByTestId('global-settings-surface')).toBeNull())
  // 返回: the settings face's OWN atom drops — the skills view's fact is
  // untouched and the pane STAYS folded/suspended (the P1-5 fix).
  expect(getDefaultStore().get(rightPaneGlobalSettingsSuspendAtom)).toBe(false)
  expect(getDefaultStore().get(rightPaneProjectOverlaySuspendAtom)).toBe(true)
  expect(getDefaultStore().get(rightPaneSuspendedAtom)).toBe(true)
  expect(getDefaultStore().get(rightPaneSurfaceFoldedAtom)).toBe(true)

  // The skills view closing (the bridge's own reset) is what lifts it.
  getDefaultStore().set(rightPaneProjectOverlaySuspendAtom, false)
  expect(getDefaultStore().get(rightPaneSuspendedAtom)).toBe(false)
})

it('POO-125: selecting another Polo-scope row switches the subpage inside the surface', async () => {
  render(createElement(I18nextProvider, { i18n, children: createElement(Host) }))
  await screen.findByTestId('app-topbar')
  await openMenuEvent('app')
  await screen.findByTestId('global-settings-surface')

  const user = userEvent.setup()
  await user.click(screen.getByTestId('settings-item-shortcuts'))
  // Re-requesting the open subpage (Cmd+, toggle path) closes the surface…
  await openMenuEvent('shortcuts')
  await waitFor(() => expect(screen.queryByTestId('global-settings-surface')).toBeNull())
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(HOME_TAB_ID)
})

it('POO-125: a stray Polo-scope settings route still surfaces the global surface (fail-closed)', async () => {
  render(createElement(I18nextProvider, { i18n, children: createElement(Host) }))
  await screen.findByTestId('app-topbar')

  await act(async () => { navigate('settings/appearance') })

  await screen.findByTestId('global-settings-surface')
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(HOME_TAB_ID)
})

it('POO-125: an assistant-scope settings route keeps surfacing the assistant tab', async () => {
  render(createElement(I18nextProvider, { i18n, children: createElement(Host) }))
  await screen.findByTestId('app-topbar')

  await act(async () => { navigate('settings/preferences') })

  await waitFor(() => expect(getDefaultStore().get(activeTabIdAtom)).toBe(POLO_TAB_ID))
  expect(screen.queryByTestId('global-settings-surface')).toBeNull()
})
