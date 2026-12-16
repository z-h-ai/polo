/** POO-393 U1: the unified workbench bar is PERMANENT again — every tab,
 * the PROJECT tab included (desktop and compact alike), renders the TopBar.
 * The POO-249 frameless project workspace (hidden bar, `data-project-frameless`
 * marker, drag strip) is retired with it.
 *
 * Contracts under test:
 * - desktop project tab: TopBar visible, no frameless marker on the root;
 * - Home / Polo / WebApp tabs: TopBar stays (unchanged);
 * - ⌘, (GLOBAL_SETTINGS_EVENT → the singleton settings tab, POO-392) and the
 *   switch BACK to the project tab: the TopBar never leaves;
 * - compact (641–767px) project tab: TopBar visible too (<=640px still falls
 *   back to WindowWidthGuard).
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
import { HOME_TAB_ID, POLO_TAB, SETTINGS_TAB_ID, type TabInstance } from '../../../../shared/tab-browser-types'

const webAppTab: TabInstance = {
  id: 'webapp-topbar',
  appId: 'organization:org-1:app-9',
  type: 'webapp',
  title: 'Web App',
  isLoading: false,
}

const projectTab: TabInstance = {
  id: 'project-topbar',
  appId: 'project-topbar',
  type: 'project',
  title: '华东区资料库',
  project: {
    projectId: 'pj-topbar',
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
        workspaceId: 'project-topbar-shell',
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

async function activate(tab: TabInstance) {
  await act(async () => {
    getDefaultStore().set(openTabsAtom, [POLO_TAB, tab])
    getDefaultStore().set(activeTabIdAtom, tab.id)
  })
}

describe('POO-393 U1: the TopBar is permanent — the project tab keeps it too', () => {
  it('desktop project tab: TopBar visible, no data-project-frameless marker', async () => {
    const { container } = await mountShell()
    await activate(projectTab)

    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(container.querySelector('[data-project-frameless]')).toBeNull()
    // The retired POO-249 drag strip never comes back either.
    expect(screen.queryByTestId('project-frameless-top-drag-region')).toBeNull()
  })

  it('Home, Polo and WebApp tabs keep the TopBar', async () => {
    await mountShell()

    // Home (active by default).
    expect(screen.getByTestId('app-topbar')).toBeTruthy()

    await activate(POLO_TAB)
    expect(screen.getByTestId('app-topbar')).toBeTruthy()

    await activate(webAppTab)
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
  })

  it('⌘, (settings tab) and the switch back to the project tab never hide the TopBar', async () => {
    await mountShell()
    await activate(projectTab)
    expect(screen.getByTestId('app-topbar')).toBeTruthy()

    // POO-392: ⌘, (open intent) switches TO the singleton settings tab —
    // an ordinary tab. POO-393: both sides of the round-trip keep the bar.
    await act(async () => {
      window.dispatchEvent(new CustomEvent(GLOBAL_SETTINGS_EVENT, { detail: {} }))
    })
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)
    expect(screen.getByTestId('app-topbar')).toBeTruthy()

    // Switching back to the project tab → the bar stays (it never left).
    await act(async () => {
      getDefaultStore().set(activeTabIdAtom, projectTab.id)
    })
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    // The settings tab itself stays in the strip.
    expect(getDefaultStore().get(openTabsAtom).some((tab) => tab.id === SETTINGS_TAB_ID)).toBe(true)
  })

  it('compact (700px) viewport: the project tab keeps the TopBar too', async () => {
    viewportWidth = 700
    await mountShell()

    // Home keeps the TopBar in compact mode.
    expect(screen.getByTestId('app-topbar')).toBeTruthy()

    // Project tab keeps the TopBar (compact included).
    await activate(projectTab)
    expect(screen.getByTestId('app-topbar')).toBeTruthy()

    // Polo and WebApp keep TopBar in compact mode (unchanged).
    await activate(POLO_TAB)
    expect(screen.getByTestId('app-topbar')).toBeTruthy()

    await activate(webAppTab)
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
  })

  it('narrow (600px, <=640px) viewport: project tab still falls back to WindowWidthGuard', async () => {
    viewportWidth = 600
    render(createElement(I18nextProvider, { i18n, children: createElement(Host) }))
    await activate(projectTab)
    expect(screen.getByTestId('window-width-guard')).toBeTruthy()
  })
})
