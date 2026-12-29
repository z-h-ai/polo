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

const webAppTab: TabInstance = {
  id: 'webapp-kb',
  appId: 'organization:org-1:app-1',
  type: 'webapp',
  title: 'Knowledge base',
  isLoading: false,
}

const secondWebAppTab: TabInstance = {
  id: 'webapp-docs',
  appId: 'organization:org-1:app-2',
  type: 'webapp',
  title: 'Docs',
  isLoading: false,
}

// The shell starts with the assistant active; tests flip the active tab by
// reassigning these objects before a fresh render.
let shellTabs: TabInstance[] = [POLO_TAB, webAppTab]
let shellActiveTabId = POLO_TAB.id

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

// navigate() dispatches a window event; record calls instead. The real routes
// table stays intact so assertions use production route strings.
const navigateMock = mock(() => {})
const { routes } = await import('../../../../shared/routes')
mock.module('@/lib/navigate', () => ({ navigate: navigateMock, routes, NAVIGATE_EVENT: 'polo-ai-navigate', TAB_REACTIVATED_EVENT: 'polo-ai-tab-reactivated' }))

// The avatar menu has its own coverage elsewhere; stub it so its electronAPI
// probes stay out of this file's scope.
mock.module('@/components/app-menu/WorkbenchAccountMenu', () => ({
  WorkbenchAccountMenu: () => createElement('div', { 'data-testid': 'topbar-account-menu' }),
}))

Object.defineProperty(window, 'electronAPI', { configurable: true, value: {} })

const { render, screen, cleanup } = await import('@testing-library/react')
const { ActionRegistryProvider } = await import('@/actions')
const { TopBar } = await import('../TopBar')

function tree() {
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(ActionRegistryProvider, null, createElement(TopBar)),
  )
}

function tabContainerFor(title: string): HTMLElement {
  const label = screen.getByText(title)
  return label.parentElement!
}

// The assistant tab renders its LOCALIZED name (localizedTabTitle →
// t('tabName.poloAssistant')), not the persisted 'Polo 助手' literal — look it
// up the way production renders it so the test is locale-independent.
function poloTabContainer(): HTMLElement {
  const label = screen.getByText(i18n.t('tabName.poloAssistant'))
  return label.parentElement!
}

function closeButtonFor(tab: TabInstance): HTMLElement {
  const label = i18n.t('topbar.tabs.close', { title: tab.title })
  return screen.getByLabelText(label)
}

afterEach(() => {
  cleanup()
  closeTabSpy.mockClear()
  activateTabSpy.mockClear()
  activateHomeSpy.mockClear()
  reorderTabsSpy.mockClear()
  navigateMock.mockClear()
  shellTabs = [POLO_TAB, webAppTab]
  shellActiveTabId = POLO_TAB.id
})

describe('TopBar close control hover reveal (POO-221 D4)', () => {
  it('P221-D4: an inactive tab carries the hover/focus reveal classes on ×, no always-on opacity', () => {
    render(tree())

    const closeButton = closeButtonFor(webAppTab)
    // Hidden by default; on desktop (≥768) revealed by hovering the named
    // group or focusing the button itself — and crucially no standalone
    // `opacity-100` token that would keep it permanently visible.
    expect(closeButton.classList.contains('opacity-0')).toBe(true)
    expect(closeButton.classList.contains('md:group-hover/tab:opacity-100')).toBe(true)
    expect(closeButton.classList.contains('md:focus-visible:opacity-100')).toBe(true)
    expect(closeButton.classList.contains('opacity-100')).toBe(false)
  })

  it('FX3 (P2-4): below md an inactive tab × stays visible (max-md:opacity-100) — no hover to reveal it there', () => {
    render(tree())

    const closeButton = closeButtonFor(webAppTab)
    expect(closeButton.classList.contains('max-md:opacity-100')).toBe(true)
  })

  it('P221-D4: the ACTIVE tab keeps its close button always visible', () => {
    shellTabs = [POLO_TAB, webAppTab, secondWebAppTab]
    shellActiveTabId = webAppTab.id
    render(tree())

    const activeCloseButton = closeButtonFor(webAppTab)
    expect(activeCloseButton.classList.contains('opacity-0')).toBe(false)
    expect(activeCloseButton.classList.contains('group-hover/tab:opacity-100')).toBe(false)
    expect(activeCloseButton.classList.contains('focus-visible:opacity-100')).toBe(false)

    // The non-active sibling in the same tree still hides its ×.
    const inactiveCloseButton = closeButtonFor(secondWebAppTab)
    expect(inactiveCloseButton.classList.contains('opacity-0')).toBe(true)
  })

  it('P221-D4: every web tab container carries the `group/tab` hover group', () => {
    shellTabs = [POLO_TAB, webAppTab, secondWebAppTab]
    shellActiveTabId = webAppTab.id
    render(tree())

    // The reveal targets the container group, so inactive and active tab
    // containers alike must be named hover groups.
    expect(tabContainerFor(webAppTab.title).classList.contains('group/tab')).toBe(true)
    expect(tabContainerFor(secondWebAppTab.title).classList.contains('group/tab')).toBe(true)
  })

  it('P221-D4: the assistant tab still has no close control (POO-104 unchanged)', () => {
    render(tree())

    const assistantTab = poloTabContainer()
    expect(assistantTab.tagName).toBe('DIV')
    expect(assistantTab.querySelectorAll('button')).toHaveLength(0)
  })
})
