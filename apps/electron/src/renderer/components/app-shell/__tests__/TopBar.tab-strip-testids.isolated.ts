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

import { HOME_TAB_ID, POLO_TAB, type TabInstance } from '../../../../shared/tab-browser-types'

const closeTabSpy = mock((_tabId: string) => {})
const activateTabSpy = mock((_tabId: string) => {})
const activateHomeSpy = mock(() => {})
const reorderTabsSpy = mock(() => {})

// Shapes are the ones the product creates (NOT the launcher entry id):
// - a canvas app opened from Home / 「保存到本机」 goes through openAppTabAtom:
//   id = createTabId('webapp') → `webapp-<uuid>`, appId = the launcher entry
//   id `gen-ui-app-<appId>` (GENUI_PINNED_APP_ID_PREFIX);
// - a space-saved app opened from Home goes through ProductSpaceAppLaunchBridge:
//   id = createTabId('product-space-app'), appId = the artifact instance id.
const canvasAppTab: TabInstance = {
  id: 'webapp-1f0c4b6e-9f4f-4b3a-9c2d-7e5a1b2c3d4e',
  appId: 'gen-ui-app-app-mxkqim4f-225879c2',
  type: 'webapp',
  title: '加法计算器',
  isLoading: false,
}

const spaceAppTab: TabInstance = {
  id: 'product-space-app-5b2f8c1a-3d4e-4f60-8a7b-9c0d1e2f3a4b',
  appId: 'ed1951af-31e8-47f2-a638-797da3b15a70',
  type: 'webapp',
  title: 'BMI 计算器',
  isLoading: false,
}

let shellTabs: TabInstance[] = [POLO_TAB, canvasAppTab, spaceAppTab]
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

const navigateMock = mock(() => {})
const { routes } = await import('../../../../shared/routes')
mock.module('@/lib/navigate', () => ({ navigate: navigateMock, routes, NAVIGATE_EVENT: 'polo-ai-navigate', TAB_REACTIVATED_EVENT: 'polo-ai-tab-reactivated' }))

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

interface StripTab {
  id: string
  type: string
  appId: string
  active: boolean
}

/** Every element carrying the generic strip testid, in document order. */
function stripTabs(): StripTab[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-testid="topbar-tab"]')).map((el) => ({
    id: el.getAttribute('data-tab-id') ?? '',
    type: el.getAttribute('data-tab-type') ?? '',
    appId: el.getAttribute('data-app-id') ?? '',
    active: el.getAttribute('data-active') === 'true',
  }))
}

afterEach(() => {
  cleanup()
  closeTabSpy.mockClear()
  activateTabSpy.mockClear()
  activateHomeSpy.mockClear()
  reorderTabsSpy.mockClear()
  navigateMock.mockClear()
  shellTabs = [POLO_TAB, canvasAppTab, spaceAppTab]
  shellActiveTabId = POLO_TAB.id
})

describe('TopBar strip tabs carry stable identifiers (POO-339)', () => {
  it('POO339: every regular strip tab exposes topbar-tab plus its tab id, type, app id and active flag', () => {
    shellActiveTabId = canvasAppTab.id
    render(tree())

    const tabs = stripTabs()
    expect(tabs.map(tab => tab.id)).toEqual([POLO_TAB.id, canvasAppTab.id, spaceAppTab.id])
    expect(tabs.map(tab => tab.type)).toEqual([POLO_TAB.type, 'webapp', 'webapp'])
    expect(tabs.map(tab => tab.appId)).toEqual([POLO_TAB.appId, canvasAppTab.appId, spaceAppTab.appId])
    // Exactly one tab is active, and it is the one the shell says is active.
    expect(tabs.map(tab => tab.active)).toEqual([false, true, false])
  })

  it('POO-434 复审 H2: the ACTIVE tab (strip + home) carries the shadow-minimal hairline face; inactive tabs stay bare', () => {
    // Active tab sits on the same bg-background as the bar itself — without
    // the hairline face it disappears into the bar (the review's dark-home
    // screenshot finding). shadow-minimal IS the 1px hairline token since U1.
    shellActiveTabId = canvasAppTab.id
    render(tree())
    const activeStripTab = document.querySelector('[data-testid="topbar-tab"][data-active="true"]')!
    expect(activeStripTab.className).toContain('bg-background')
    expect(activeStripTab.className).toContain('shadow-minimal')
    for (const inactive of Array.from(document.querySelectorAll<HTMLElement>('[data-testid="topbar-tab"][data-active="false"]'))) {
      expect(inactive.className).not.toContain('shadow-minimal')
    }
    cleanup()

    shellActiveTabId = HOME_TAB_ID
    render(tree())
    const homeTab = document.querySelector('[data-testid="topbar-home-tab"]')!
    expect(homeTab.className).toContain('shadow-minimal')
    const activeStripAfterHome = document.querySelectorAll('[data-testid="topbar-tab"][data-active="true"]')
    expect(activeStripAfterHome.length).toBe(0)
  })

  it('POO339: the app id is exposed separately from the tab id (a canvas app tab id is NOT the app id)', () => {
    shellActiveTabId = canvasAppTab.id
    render(tree())

    const tabs = stripTabs()
    const canvas = tabs.find(tab => tab.appId === 'gen-ui-app-app-mxkqim4f-225879c2')
    expect(canvas).toBeDefined()
    expect(canvas?.active).toBe(true)
    // openAppTabAtom mints a fresh `webapp-<uuid>` tab id; the launcher entry
    // id only lives on appId, so it must have its own attribute.
    expect(canvas?.id.startsWith('webapp-')).toBe(true)
    expect(canvas?.id).not.toBe(canvas?.appId)

    const space = tabs.find(tab => tab.appId === 'ed1951af-31e8-47f2-a638-797da3b15a70')
    expect(space?.id.startsWith('product-space-app-')).toBe(true)
    expect(space?.active).toBe(false)
  })

  it('POO339: the active flag follows the shell when the active tab changes', () => {
    shellActiveTabId = canvasAppTab.id
    const { unmount } = render(tree())
    expect(stripTabs().filter(tab => tab.active).map(tab => tab.appId)).toEqual(['gen-ui-app-app-mxkqim4f-225879c2'])
    unmount()

    shellActiveTabId = spaceAppTab.id
    render(tree())
    const active = stripTabs().filter(tab => tab.active)
    expect(active).toHaveLength(1)
    expect(active[0]?.appId).toBe('ed1951af-31e8-47f2-a638-797da3b15a70')
  })

  it('POO339: a tab opened later appears in the strip with its own identifiers', () => {
    shellTabs = [POLO_TAB]
    const { unmount } = render(tree())
    expect(stripTabs().map(tab => tab.appId)).toEqual([POLO_TAB.appId])
    unmount()

    shellTabs = [POLO_TAB, canvasAppTab]
    shellActiveTabId = canvasAppTab.id
    render(tree())
    expect(stripTabs().map(tab => tab.appId)).toEqual([POLO_TAB.appId, canvasAppTab.appId])
  })
})
