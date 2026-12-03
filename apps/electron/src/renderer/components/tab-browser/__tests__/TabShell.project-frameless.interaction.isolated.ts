/** POO-249 PROJ-UI-01: the desktop PROJECT tab runs frameless — TabShell
 * hides the TopBar entirely (pure modal workspace, no 32px drag strip) and
 * marks its root with `data-project-frameless="true"` (the document
 * stylesheet zeroes --content-top-offset on it).
 *
 * Contracts under test:
 * - desktop project tab: no TopBar, `data-project-frameless="true"`;
 * - Home / Polo / WebApp tabs: TopBar stays, no marker;
 * - ⌘, (GLOBAL_SETTINGS_EVENT → GlobalSettingsSurface): TopBar RESTORES and
 *   the marker drops — the settings header must never meet the traffic
 *   lights;
 * - compact (<768px) project tab: TopBar stays (compact owns its chrome).
 *
 * Harness pattern follows TabShell.workbench-focus.interaction.isolated.ts:
 * the real TabShell + TabShellProvider mount, TabContent is stubbed, and the
 * desktop viewport is a controllable matchMedia fixture.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { getDefaultStore } from 'jotai'
import { I18nextProvider } from 'react-i18next'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { GLOBAL_SETTINGS_EVENT } from '@/lib/navigate'
import { activeTabIdAtom, openTabsAtom } from '@/atoms/tab-browser'
import { HOME_TAB_ID, POLO_TAB, type TabInstance } from '../../../../shared/tab-browser-types'

const webAppTab: TabInstance = {
  id: 'webapp-frameless',
  appId: 'organization:org-1:app-9',
  type: 'webapp',
  title: 'Web App',
  isLoading: false,
}

const projectTab: TabInstance = {
  id: 'project-frameless',
  appId: 'project-frameless',
  type: 'project',
  title: '华东区资料库',
  project: {
    projectId: 'pj-frameless',
    name: '华东区资料库',
    organizationEnterpriseId: 'ent-1',
    organizationProductSpaceId: 'space-1',
    myRole: 'member',
  },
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
// under test here — only the shell's bar decision.
mock.module('../TabContent', () => ({
  TabContent: ({ renderPolo }: { renderPolo: () => ReactNode }) =>
    createElement('div', { 'data-testid': 'tab-content-stub', children: renderPolo() }),
}))

const { TabShell } = await import('../TabShell')
const { TabShellProvider } = await import('@/context/TabShellContext')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { TooltipProvider } = await import('@polo-ai/ui')
const { render, screen, cleanup, act, fireEvent } = await import('@testing-library/react')

// Controllable desktop-viewport fixture: `matches` is read live through the
// getter, so each test flips the flag BEFORE mounting (the useSyncExternalStore
// snapshot has no change event to replay).
let desktopViewportActive = true

function installMatchMedia(): void {
  window.matchMedia = ((query: string) => ({
    get matches() {
      return desktopViewportActive && query.includes('min-width: 768')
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
        workspaceId: 'project-frameless-shell',
        children: createElement(TabShell, {
          renderPolo: () => createElement('div', { 'data-testid': 'polo-surface', children: 'polo' }),
        }),
      }),
    }),
  })
}

beforeEach(async () => {
  desktopViewportActive = true
  installMatchMedia()
  localStorage.clear()
  getDefaultStore().set(openTabsAtom, [POLO_TAB])
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getTabBrowserApps: async () => [],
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

async function activate(tab: TabInstance) {
  await act(async () => {
    getDefaultStore().set(openTabsAtom, [POLO_TAB, tab])
    getDefaultStore().set(activeTabIdAtom, tab.id)
  })
}

describe('POO-249 PROJ-UI-01: frameless desktop project tab', () => {
  it('desktop project tab: TopBar hidden, root carries data-project-frameless, no drag strip', async () => {
    const { container } = await mountShell()
    await activate(projectTab)

    expect(screen.queryByTestId('app-topbar')).toBeNull()
    expect(container.querySelector('[data-project-frameless="true"]')).toBeTruthy()
    // Pure modal workspace: no 32px drag strip is rendered either.
    expect(screen.queryByTestId('workbench-focus-dragbar')).toBeNull()
  })

  it('Home, Polo and WebApp tabs keep the TopBar and never carry the marker', async () => {
    const { container } = await mountShell()

    // Home (active by default).
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(container.querySelector('[data-project-frameless]')).toBeNull()

    await activate(POLO_TAB)
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(container.querySelector('[data-project-frameless]')).toBeNull()

    await activate(webAppTab)
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(container.querySelector('[data-project-frameless]')).toBeNull()
  })

  it('⌘, (global settings surface) restores the TopBar and drops the frameless marker; closing it re-hides', async () => {
    const { container } = await mountShell()
    await activate(projectTab)
    expect(screen.queryByTestId('app-topbar')).toBeNull()
    expect(container.querySelector('[data-project-frameless="true"]')).toBeTruthy()

    // The shell-level global settings surface opens over the tab (⌘, route).
    await act(async () => {
      window.dispatchEvent(new CustomEvent(GLOBAL_SETTINGS_EVENT, { detail: {} }))
    })
    expect(screen.getByTestId('global-settings-surface')).toBeTruthy()
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(container.querySelector('[data-project-frameless]')).toBeNull()

    // 返回 closes the surface → the frameless workspace comes back.
    await act(async () => {
      fireEvent.click(screen.getByTestId('global-settings-back'))
    })
    expect(screen.queryByTestId('global-settings-surface')).toBeNull()
    expect(screen.queryByTestId('app-topbar')).toBeNull()
    expect(container.querySelector('[data-project-frameless="true"]')).toBeTruthy()
  })

  it('compact (<768px) viewport: project tab runs frameless too, while Home/Polo/WebApp and ⌘, keep the TopBar', async () => {
    desktopViewportActive = false
    const { container } = await mountShell()

    // Home keeps the TopBar in compact mode.
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(container.querySelector('[data-project-frameless]')).toBeNull()

    // Project tab hides TopBar and marks data-project-frameless="true".
    await activate(projectTab)
    expect(screen.queryByTestId('app-topbar')).toBeNull()
    expect(container.querySelector('[data-project-frameless="true"]')).toBeTruthy()

    // ⌘, GlobalSettings restores TopBar in compact mode.
    await act(async () => {
      window.dispatchEvent(new CustomEvent(GLOBAL_SETTINGS_EVENT, { detail: {} }))
    })
    expect(screen.getByTestId('global-settings-surface')).toBeTruthy()
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(container.querySelector('[data-project-frameless]')).toBeNull()

    // Closing GlobalSettings returns to frameless compact project tab.
    await act(async () => {
      fireEvent.click(screen.getByTestId('global-settings-back'))
    })
    expect(screen.queryByTestId('app-topbar')).toBeNull()
    expect(container.querySelector('[data-project-frameless="true"]')).toBeTruthy()

    // Polo and WebApp keep TopBar in compact mode.
    await activate(POLO_TAB)
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(container.querySelector('[data-project-frameless]')).toBeNull()

    await activate(webAppTab)
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(container.querySelector('[data-project-frameless]')).toBeNull()
  })
})
