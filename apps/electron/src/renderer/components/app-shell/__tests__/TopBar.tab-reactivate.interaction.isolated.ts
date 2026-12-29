/** POO-392 U3: the TopBar strip click semantics.
 *
 * Clicking a BACKGROUND tab activates it (unchanged); clicking the
 * ALREADY-ACTIVE tab (the home button included) must go through
 * `reactivateTab` — the shell then returns the tab to its own starting
 * point. The TabShell context is a controlled double so the assertion is on
 * the CLICK ROUTING itself (the reactivate semantics per tab type live in
 * the TabShellContext contract tests).
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

// Shared-process pattern: register happy-dom only when no window exists and
// pin a macOS userAgent so isMac stays stable across files in the shared bun
// process.
if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}
setupI18n()

import {
  HOME_TAB_ID,
  SETTINGS_TAB,
  SETTINGS_TAB_ID,
  projectTabId,
  type TabInstance,
} from '../../../../shared/tab-browser-types'

const PROJECT_TAB: TabInstance = {
  id: projectTabId('poo392-click-proj'),
  appId: projectTabId('poo392-click-proj'),
  type: 'project',
  title: 'Alpha',
  project: {
    projectId: 'poo392-click-proj',
    name: 'Alpha',
    organizationEnterpriseId: 'ent-1',
    organizationProductSpaceId: 'space-a',
    myRole: 'owner',
  },
}

const WEBAPP_TAB: TabInstance = {
  id: 'webapp-9f0c4b6e-9f4f-4b3a-9c2d-7e5a1b2c3d4e',
  appId: 'gen-ui-app-app-click-1',
  type: 'webapp',
  title: 'Calculator',
  isLoading: false,
}

const activateTabSpy = mock((_tabId: string) => {})
const activateHomeSpy = mock(() => {})
const reactivateTabSpy = mock((_tabId: string) => {})

let shellTabs: TabInstance[] = [PROJECT_TAB, WEBAPP_TAB, SETTINGS_TAB]
let shellActiveTabId: string = HOME_TAB_ID

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => ({ resolvedMode: 'light', setMode: () => {} }) }))
mock.module('@/atoms/sessions', () => ({ sessionMetaMapAtom: {} }))
// POO-586 review fix: the bar holds the jotai store for the badge restore
// (never driven in this suite — a stub keeps the mount honest).
mock.module('jotai', () => ({ useAtomValue: () => new Map(), atom: () => ({}), useStore: () => ({ get: () => [], set: () => undefined }) }))
mock.module('@/context/AppShellContext', () => ({ useOptionalAppShellContext: () => null }))
mock.module('@/context/ClientPageContext', () => ({ useOptionalClientPage: () => ({ isHeaderLineVisible: false }) }))
mock.module('@/context/ProductSpaceContext', () => ({ useOptionalProductSpaceContext: () => null }))
mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    activeTab: shellTabs.find((tab) => tab.id === shellActiveTabId)
      ?? { id: HOME_TAB_ID, appId: HOME_TAB_ID, type: 'home' as const, title: 'Home' },
    activeTabId: shellActiveTabId,
    openTabs: shellTabs,
    activateHome: activateHomeSpy,
    activateTab: activateTabSpy,
    reactivateTab: reactivateTabSpy,
    closeTab: () => {},
    reorderTabs: () => {},
  }),
}))

const { routes } = await import('../../../../shared/routes')
mock.module('@/lib/navigate', () => ({ navigate: mock(() => {}), routes, NAVIGATE_EVENT: 'polo-ai-navigate', TAB_REACTIVATED_EVENT: 'polo-ai-tab-reactivated' }))
mock.module('@/components/app-menu/WorkbenchAccountMenu', () => ({
  WorkbenchAccountMenu: () => createElement('div', { 'data-testid': 'topbar-account-menu' }),
}))

Object.defineProperty(window, 'electronAPI', { configurable: true, value: {} })

const { render, cleanup, fireEvent } = await import('@testing-library/react')
const { TopBar } = await import('../TopBar')

function tree() {
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(TopBar),
  )
}

function homeButton(): HTMLElement {
  return document.querySelector<HTMLElement>('[data-testid="topbar-home-tab"]')!
}

function stripTab(id: string): HTMLElement {
  return document.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)!
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  shellTabs = [PROJECT_TAB, WEBAPP_TAB, SETTINGS_TAB]
  shellActiveTabId = HOME_TAB_ID
})

afterEach(() => {
  cleanup()
  activateTabSpy.mockClear()
  activateHomeSpy.mockClear()
  reactivateTabSpy.mockClear()
})

describe('TopBar click routing (POO-392 U3)', () => {
  it('clicking the ACTIVE home button goes through reactivateTab, not activateHome', () => {
    shellActiveTabId = HOME_TAB_ID
    render(tree())

    fireEvent.click(homeButton())

    expect(reactivateTabSpy).toHaveBeenCalledTimes(1)
    expect(reactivateTabSpy).toHaveBeenCalledWith(HOME_TAB_ID)
    expect(activateHomeSpy).not.toHaveBeenCalled()
    expect(activateTabSpy).not.toHaveBeenCalled()
  })

  it('clicking the home button while another tab is active still activates Home', () => {
    shellActiveTabId = PROJECT_TAB.id
    render(tree())

    fireEvent.click(homeButton())

    expect(activateHomeSpy).toHaveBeenCalledTimes(1)
    expect(reactivateTabSpy).not.toHaveBeenCalled()
  })

  it('clicking the ACTIVE project tab goes through reactivateTab', () => {
    shellActiveTabId = PROJECT_TAB.id
    render(tree())

    fireEvent.click(stripTab(PROJECT_TAB.id))

    expect(reactivateTabSpy).toHaveBeenCalledWith(PROJECT_TAB.id)
    expect(activateTabSpy).not.toHaveBeenCalled()
  })

  it('clicking the ACTIVE settings tab goes through reactivateTab', () => {
    shellActiveTabId = SETTINGS_TAB_ID
    render(tree())

    fireEvent.click(stripTab(SETTINGS_TAB_ID))

    expect(reactivateTabSpy).toHaveBeenCalledWith(SETTINGS_TAB_ID)
    expect(activateTabSpy).not.toHaveBeenCalled()
  })

  it('clicking a BACKGROUND tab still plain-activates it (webapp)', () => {
    shellActiveTabId = SETTINGS_TAB_ID
    render(tree())

    fireEvent.click(stripTab(WEBAPP_TAB.id))

    expect(activateTabSpy).toHaveBeenCalledWith(WEBAPP_TAB.id)
    expect(reactivateTabSpy).not.toHaveBeenCalled()
  })

  it('aria and styling are untouched: the active tab keeps aria-current and the home button keeps its testid', () => {
    shellActiveTabId = HOME_TAB_ID
    render(tree())

    expect(homeButton().getAttribute('aria-current')).toBe('page')
    expect(stripTab(SETTINGS_TAB_ID)?.getAttribute('data-active')).toBe('false')
    shellActiveTabId = SETTINGS_TAB_ID
    cleanup()
    render(tree())
    expect(stripTab(SETTINGS_TAB_ID)?.getAttribute('data-active')).toBe('true')
    expect(homeButton().getAttribute('aria-current')).toBeNull()
  })
})
