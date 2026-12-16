/** POO-249 PROJ-UI-08: Focus Mode is retired client-wide. TabShell no longer
 * swaps the TopBar for a focus dragbar or sets `data-workbench-focus` on any
 * tab surface (Home, Polo, or WebApp). The real TopBar and TabShell are
 * mounted (mock set follows TabShell.global-settings.interaction.isolated.ts).
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { getDefaultStore } from 'jotai'
import { I18nextProvider } from 'react-i18next'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { activeTabIdAtom, openTabsAtom } from '@/atoms/tab-browser'
import * as workbenchViewAtoms from '@/atoms/workbench-view'
import { HOME_TAB_ID, POLO_TAB, type TabInstance } from '../../../../shared/tab-browser-types'

const webAppTab: TabInstance = {
  id: 'webapp-focus',
  appId: 'organization:org-1:app-9',
  type: 'webapp',
  title: 'Web App',
  isLoading: false,
}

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
// under test here — only the shell's bar/strip decision.
mock.module('../TabContent', () => ({
  TabContent: ({ renderPolo }: { renderPolo: () => ReactNode }) =>
    createElement('div', { 'data-testid': 'tab-content-stub', children: renderPolo() }),
}))

const { TabShell } = await import('../TabShell')
const { TabShellProvider } = await import('@/context/TabShellContext')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { TooltipProvider } = await import('@polo-ai/ui')
const { render, screen, cleanup, act } = await import('@testing-library/react')

// Controllable viewport-width fixture: `matches` is read live through the
// getter, so each test sets `viewportWidth` BEFORE mounting (the
// useSyncExternalStore snapshot has no change event to replay).
let viewportWidth = 1280

function matchesMediaQuery(query: string, width: number): boolean {
  const minMatch = query.match(/min-width:\s*(\d+)px/)
  if (minMatch && width < Number(minMatch[1])) return false
  const maxMatch = query.match(/max-width:\s*(\d+)px/)
  if (maxMatch && width > Number(maxMatch[1])) return false
  return Boolean(minMatch || maxMatch)
}

function installMatchMedia(): void {
  window.matchMedia = ((query: string) => ({
    get matches() {
      return matchesMediaQuery(query, viewportWidth)
    },
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
}

function Host() {
  return createElement(TooltipProvider, {
    delayDuration: 0,
    children: createElement(AppShellProvider, {
      value: { currentAdminUser: { username: 'member' } } as never,
      children: createElement(TabShellProvider, {
        workspaceId: 'workbench-focus-strip',
        children: createElement(TabShell, {
          renderPolo: () => createElement('div', { 'data-testid': 'polo-surface', children: 'polo' }),
        }),
      }),
    }),
  })
}

beforeEach(async () => {
  viewportWidth = 1280
  installMatchMedia()
  localStorage.clear()
  getDefaultStore().set(openTabsAtom, [POLO_TAB])
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getTabBrowserApps: async () => [],
      // POO-392 fix2 (M1): TabShell now owns the menu Close Tab relay.
      onMenuCloseTab: () => () => {},
      onDeepLinkNavigate: () => () => {},
      isDebugMode: async () => false,
      onMenuToggleSidebar: () => () => {},
    },
  })
  await i18n.changeLanguage('en')
})
afterEach(cleanup)

async function mountShell() {
  const view = render(createElement(I18nextProvider, { i18n, children: createElement(Host) }))
  await screen.findByTestId('app-topbar')
  return view
}

describe('POO-249 PROJ-UI-08: Focus Mode retired from TabShell', () => {
  it('workbenchFocusModeAtom is removed from workbench-view atoms', () => {
    expect('workbenchFocusModeAtom' in workbenchViewAtoms).toBe(false)
    expect('workbenchSidebarVisibleAtom' in workbenchViewAtoms).toBe(true)
  })

  it('POLO surface renders TopBar normally with no focus dragbar or data-workbench-focus', async () => {
    const { container } = await mountShell()
    await act(async () => {
      getDefaultStore().set(activeTabIdAtom, POLO_TAB.id)
    })

    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(screen.queryByTestId('workbench-focus-dragbar')).toBeNull()
    expect(container.querySelector('[data-workbench-focus]')).toBeNull()
  })

  it('Home and WebApp surfaces render TopBar normally with no focus dragbar or data-workbench-focus', async () => {
    const { container } = await mountShell()
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(screen.queryByTestId('workbench-focus-dragbar')).toBeNull()
    expect(container.querySelector('[data-workbench-focus]')).toBeNull()

    await act(async () => {
      getDefaultStore().set(openTabsAtom, [POLO_TAB, webAppTab])
      getDefaultStore().set(activeTabIdAtom, webAppTab.id)
    })

    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(screen.queryByTestId('workbench-focus-dragbar')).toBeNull()
    expect(container.querySelector('[data-workbench-focus]')).toBeNull()
  })

  it('compact (<768) viewport renders TopBar normally with no focus dragbar or data-workbench-focus', async () => {
    viewportWidth = 700
    const { container } = await mountShell()

    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(screen.queryByTestId('workbench-focus-dragbar')).toBeNull()
    expect(container.querySelector('[data-workbench-focus]')).toBeNull()
  })
})
