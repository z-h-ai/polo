import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

// Shared-process pattern (see TopBar.assistant-close.isolated.ts): register
// happy-dom only when no window exists and pin a macOS userAgent so
// `isMac`/`isWebUI` stay stable across files in the shared bun process.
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

// --- Controllable tab shell ---------------------------------------------------

import { POLO_TAB, type TabInstance } from '../../../../shared/tab-browser-types'

const closeTabSpy = mock((_tabId: string) => {})
const activateTabSpy = mock((_tabId: string) => {})
const activateHomeSpy = mock(() => {})
const reorderTabsSpy = mock(() => {})

// A tab made by the canvas app flow: the id is the launcher entry id
// (`gen-ui-app-<appId>`), which must survive as an attribute value verbatim.
const appTab: TabInstance = {
  id: 'gen-ui-app-app-mxkqim4f-225879c2',
  appId: 'gen-ui-app-app-mxkqim4f-225879c2',
  type: 'webapp',
  title: '加法计算器',
  isLoading: false,
}

const secondWebAppTab: TabInstance = {
  id: 'webapp-docs',
  appId: 'organization:org-1:app-2',
  type: 'webapp',
  title: 'Docs',
  isLoading: false,
}

let shellTabs: TabInstance[] = [POLO_TAB, appTab, secondWebAppTab]
let shellActiveTabId = POLO_TAB.id

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => ({ resolvedMode: 'light', setMode: () => {} }) }))
mock.module('@/atoms/sessions', () => ({ sessionMetaMapAtom: {} }))
mock.module('jotai', () => ({ useAtomValue: () => new Map(), atom: () => ({}) }))
mock.module('@/context/AppShellContext', () => ({ useOptionalAppShellContext: () => null }))
mock.module('@/context/ClientPageContext', () => ({ useOptionalClientPage: () => ({ isHeaderLineVisible: false }) }))
mock.module('@/context/ProductSpaceContext', () => ({ useOptionalProductSpaceContext: () => null }))
mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    activeTab: shellTabs.find(tab => tab.id === shellActiveTabId)
      ?? { id: 'home', appId: 'home', type: 'home', title: 'Home' },
    activeTabId: shellActiveTabId,
    openTabs: shellTabs,
    activateHome: activateHomeSpy,
    activateTab: activateTabSpy,
    closeTab: closeTabSpy,
    reorderTabs: reorderTabsSpy,
  }),
}))

const navigateMock = mock(() => {})
const { routes } = await import('../../../../shared/routes')
mock.module('@/lib/navigate', () => ({ navigate: navigateMock, routes, NAVIGATE_EVENT: 'polo-ai-navigate' }))

mock.module('@/components/app-menu/WorkbenchAccountMenu', () => ({
  WorkbenchAccountMenu: () => createElement('div', { 'data-testid': 'topbar-account-menu' }),
}))

Object.defineProperty(window, 'electronAPI', { configurable: true, value: {} })

const { render, cleanup } = await import('@testing-library/react')
const { ActionRegistryProvider } = await import('@/actions')
const { TopBar } = await import('../TopBar')

function tree() {
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(ActionRegistryProvider, null, createElement(TopBar)),
  )
}

/** Every element carrying the generic strip testid, in document order. */
function stripTabs(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-testid="topbar-tab"]'))
}

afterEach(() => {
  cleanup()
  closeTabSpy.mockClear()
  activateTabSpy.mockClear()
  activateHomeSpy.mockClear()
  reorderTabsSpy.mockClear()
  navigateMock.mockClear()
  shellTabs = [POLO_TAB, appTab, secondWebAppTab]
  shellActiveTabId = POLO_TAB.id
})

describe('TopBar strip tabs carry stable identifiers (POO-339)', () => {
  it('POO339: every regular strip tab exposes topbar-tab plus its id, type and active flag', () => {
    shellActiveTabId = appTab.id
    render(tree())

    const tabs = stripTabs()
    expect(tabs.map(tab => tab.getAttribute('data-tab-id'))).toEqual([POLO_TAB.id, appTab.id, secondWebAppTab.id])
    expect(tabs.map(tab => tab.getAttribute('data-tab-type'))).toEqual([POLO_TAB.type, 'webapp', 'webapp'])
    // Exactly one tab is active, and it is the one the shell says is active.
    expect(tabs.map(tab => tab.getAttribute('data-active'))).toEqual(['false', 'true', 'false'])
    // The canvas app id survives verbatim (colons and dashes included).
    expect(tabs[1]?.getAttribute('data-tab-id')).toBe('gen-ui-app-app-mxkqim4f-225879c2')
  })

  it('POO339: the active flag follows the shell when the active tab changes', () => {
    shellActiveTabId = appTab.id
    const { unmount } = render(tree())
    expect(stripTabs().find(tab => tab.getAttribute('data-active') === 'true')?.getAttribute('data-tab-id')).toBe(appTab.id)
    unmount()

    shellActiveTabId = secondWebAppTab.id
    render(tree())
    const active = stripTabs().filter(tab => tab.getAttribute('data-active') === 'true')
    expect(active).toHaveLength(1)
    expect(active[0]?.getAttribute('data-tab-id')).toBe(secondWebAppTab.id)
  })

  it('POO339: a tab opened later appears in the strip with its own identifier', () => {
    shellTabs = [POLO_TAB]
    const { unmount } = render(tree())
    expect(stripTabs().map(tab => tab.getAttribute('data-tab-id'))).toEqual([POLO_TAB.id])
    unmount()

    shellTabs = [POLO_TAB, appTab]
    shellActiveTabId = appTab.id
    render(tree())
    expect(stripTabs().map(tab => tab.getAttribute('data-tab-id'))).toEqual([POLO_TAB.id, appTab.id])
  })
})
