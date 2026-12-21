import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { getDefaultStore } from 'jotai'
import { I18nextProvider } from 'react-i18next'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import {
  activeTabIdAtom,
  committedSpaceKindAtom,
  openTabsAtom,
  settingsTabSubpageAtom,
} from '@/atoms/tab-browser'
import { settingsRevealAtom } from '@/atoms/settings-navigation'
import { DEFAULT_SETTINGS_SUBPAGE } from '../../../../shared/settings-registry'
import {
  HOME_TAB_ID,
  POLO_APP_DEFINITION,
  POLO_TAB,
  SETTINGS_TAB,
  SETTINGS_TAB_ID,
  type AppDefinition,
} from '../../../../shared/tab-browser-types'

GlobalRegistrator.register()
setupI18n()

// The navigator is stubbed so a row click is deterministic: handleSelect (the
// prop SettingsTabContent passes as onSelectSubpage) is the contract under
// test, not the real navigator's i18n-labeled rows. The details column's real
// page registry stays out of the graph for the same reason (EditPopover →
// Markdown pulls assets the plain bun runner cannot resolve).
mock.module('@/pages/settings/SettingsNavigator', () => ({
  default: ({ onSelectSubpage }: { onSelectSubpage: (next: string) => void }) =>
    createElement('div', { 'data-testid': 'navigator-stub' },
      createElement('button', { 'data-testid': 'nav-polo-row', onClick: () => onSelectSubpage('appearance') }, 'polo row'),
      createElement('button', { 'data-testid': 'nav-assistant-row', onClick: () => onSelectSubpage('preferences') }, 'assistant row'),
    ),
}))
mock.module('@/pages/settings/settings-pages', () => ({
  getSettingsPageComponent: () => () => createElement('div', { 'data-testid': 'page-stub' }),
}))
// The PanelHeader/panel-constants chain still pulls the pdf worker via
// @polo-ai/ui — the plain bun runner has no Vite asset pipeline for its
// `?url` import. Same stub the other harnesses in this directory carry.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

const { TooltipProvider } = await import('@polo-ai/ui')
const { AppShellProvider } = await import('@/context/AppShellContext')
type AppShellContextType = import('@/context/AppShellContext').AppShellContextType
const { TabShellContext } = await import('@/context/TabShellContext')
const { SettingsTabContent } = await import('../SettingsTabContent')
const { render, screen, cleanup, fireEvent, act } = await import('@testing-library/react')
const { NAVIGATE_EVENT, routes } = await import('@/lib/navigate')

const shellValue = {
  workspaces: [{ id: 'ws-1', name: 'Demo', rootPath: '/tmp/demo' }],
  activeWorkspaceId: 'ws-1',
  pendingPermissions: new Map(),
  pendingCredentials: new Map(),
  pendingQuestions: new Map(),
  sessionOptions: {},
  onCreateSession: async () => 'session-1',
  onCreateEditPopoverSession: async () => 'session-1',
  onSendMessage: async () => {},
  onRespondToPermission: () => {},
  onRespondToCredential: () => {},
  onRespondToQuestion: () => {},
  onGetEditPopoverPendingQuestion: async () => null,
} as unknown as AppShellContextType

const openAppSpy = mock((_app: AppDefinition) => {})

function Host(): ReactNode {
  return createElement(I18nextProvider, {
    i18n,
    children: createElement(TooltipProvider, {
      delayDuration: 0,
      children: createElement(AppShellProvider, {
        value: shellValue,
        children: createElement(TabShellContext.Provider, {
          value: { openApp: openAppSpy } as never,
          children: createElement(SettingsTabContent),
        }),
      }),
    }),
  })
}

// SettingsTabContent mounts the settings TAB BODY in production: the settings
// tab is open and active. Mirror that in the store (the atoms the body reads
// are process-global), and capture navigate() traffic through its event so
// the assistant hand-off branch is asserted on the REAL dispatcher.
let navigateEvents = 0
let lastNavigateRoute: unknown
const navigateSpy = (event: Event) => {
  navigateEvents += 1
  lastNavigateRoute = (event as CustomEvent<{ route?: unknown }>).detail?.route
}

beforeEach(() => {
  localStorage.clear()
  const store = getDefaultStore()
  store.set(committedSpaceKindAtom, null)
  store.set(settingsTabSubpageAtom, DEFAULT_SETTINGS_SUBPAGE)
  store.set(openTabsAtom, [POLO_TAB, SETTINGS_TAB])
  store.set(activeTabIdAtom, SETTINGS_TAB_ID)
  openAppSpy.mockClear()
  navigateEvents = 0
  lastNavigateRoute = undefined
  window.addEventListener(NAVIGATE_EVENT, navigateSpy)
})

afterEach(() => {
  cleanup()
  window.removeEventListener(NAVIGATE_EVENT, navigateSpy)
  window.matchMedia = originalMatchMedia
})

const originalMatchMedia = window.matchMedia.bind(window)
let compactViewport = false
function installMatchMedia(): void {
  window.matchMedia = ((query: string) => ({
    matches: compactViewport && query.includes('max-width: 767'),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
}

describe('SettingsTabContent handleSelect branches (POO-392 复查 D)', () => {
  it('review-B: a lingering reveal intent for「关于与帮助」is dropped once the selected subpage is no longer about', async () => {
    const store = getDefaultStore()
    // The first-entry race: the intent was written before the lazy「关于与帮助」
    // chunk mounted, and the user has since landed on another category.
    store.set(settingsRevealAtom, { subpage: 'about', section: 'diagnostics' })
    render(createElement(Host))
    await screen.findByTestId('navigator-stub')

    await act(async () => {})

    expect(store.get(settingsRevealAtom)).toBeNull()
  })

  it('review-B: the reveal intent is kept while「关于与帮助」is the selected subpage', async () => {
    const store = getDefaultStore()
    store.set(settingsTabSubpageAtom, 'about')
    store.set(settingsRevealAtom, { subpage: 'about', section: 'diagnostics' })
    render(createElement(Host))
    await screen.findByTestId('navigator-stub')

    await act(async () => {})

    expect(store.get(settingsRevealAtom)).toEqual({ subpage: 'about', section: 'diagnostics' })
  })

  it('a polo-scope row only writes settingsTabSubpageAtom — no hand-off, no route traffic', async () => {
    render(createElement(Host))
    await screen.findByTestId('navigator-stub')

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-polo-row'))
    })

    expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('appearance')
    expect(openAppSpy).not.toHaveBeenCalled()
    expect(navigateEvents).toBe(0)
    // Desktop layout: still the two-column navigator + details.
    expect(screen.queryByTestId('navigator-stub')).toBeTruthy()
    // The settings tab itself stays exactly as it was (the body never
    // mutates the tab model).
    expect(getDefaultStore().get(openTabsAtom).some((tab) => tab.id === SETTINGS_TAB_ID)).toBe(true)
  })

  it('an assistant-scope row (uncommitted space) hands off to the Polo tab and KEEPS the settings tab open', async () => {
    render(createElement(Host))
    await screen.findByTestId('navigator-stub')

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-assistant-row'))
    })

    // The assistant tab surfaces with the requested assistant-scope route.
    expect(openAppSpy).toHaveBeenCalledTimes(1)
    expect(openAppSpy.mock.calls[0]).toEqual([POLO_APP_DEFINITION])
    expect(lastNavigateRoute).toEqual(routes.view.settings('preferences'))
    // The settings tab's own category is untouched (the page lives in the
    // assistant surface now) and the settings tab STAYS open behind it.
    expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe(DEFAULT_SETTINGS_SUBPAGE)
    expect(getDefaultStore().get(openTabsAtom).some((tab) => tab.id === SETTINGS_TAB_ID)).toBe(true)
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)
  })

  it('an assistant-scope row in a committed space is ignored (the row cannot exist there)', async () => {
    getDefaultStore().set(committedSpaceKindAtom, 'personal')
    render(createElement(Host))
    await screen.findByTestId('navigator-stub')

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-assistant-row'))
    })

    expect(openAppSpy).not.toHaveBeenCalled()
    expect(navigateEvents).toBe(0)
    expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe(DEFAULT_SETTINGS_SUBPAGE)
  })
})

describe('SettingsTabContent compact drill (POO-392 复查 D)', () => {
  it('compact drills into the landing page; settings-tab-back returns to the list; a row click drills again', async () => {
    compactViewport = true
    installMatchMedia()
    render(createElement(Host))

    // Compact starts drilled into the landing subpage — no list column.
    await screen.findByTestId('page-stub')
    expect(screen.queryByTestId('navigator-stub')).toBeNull()

    // 复查 D: the compact back action (settings-tab-back) returns to the
    // navigator list.
    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-tab-back'))
    })
    expect(screen.queryByTestId('navigator-stub')).toBeTruthy()
    expect(screen.queryByTestId('page-stub')).toBeNull()

    // A polo-scope row click re-points the category AND drills back in.
    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-polo-row'))
    })
    expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('appearance')
    expect(screen.queryByTestId('page-stub')).toBeTruthy()
    expect(screen.queryByTestId('navigator-stub')).toBeNull()
    // The tab model stays untouched (⌘W / the strip own it).
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)
    expect(getDefaultStore().get(openTabsAtom).some((tab) => tab.id === HOME_TAB_ID)).toBe(false)
  })
})
