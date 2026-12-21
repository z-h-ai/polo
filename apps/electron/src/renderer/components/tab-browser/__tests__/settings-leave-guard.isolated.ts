/** POO-391 U0: the settings leave-guard seam.
 *
 * Three leave paths must consult `settingsLeaveGuardAtom`:
 * - SettingsTabContent handleSelect (kind 'subpage', subpage = target category)
 * - SettingsTabContent compact 返回 arrow (kind 'back', subpage = page being left)
 * - TabShellContext closeTab(settings) (kind 'close', subpage = page being left)
 *
 * Guard null → every path behaves exactly as before POO-391 (category
 * switches, un-drill, tab close). Guard set → the leave is HELD and the guard
 * receives the intent; the guard owns the replay (this file asserts the
 * interception contract, not the replay policy — that is the U5 unit's).
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, useLayoutEffect, type ReactNode } from 'react'
import { getDefaultStore } from 'jotai'
import { I18nextProvider } from 'react-i18next'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import {
  activeTabIdAtom,
  committedSpaceKindAtom,
  openTabsAtom,
  settingsTabSubpageAtom,
} from '@/atoms/tab-browser'
import { settingsLeaveGuardAtom, settingsTabDrilledAtom } from '@/atoms/settings-navigation'
import { DEFAULT_SETTINGS_SUBPAGE } from '../../../../shared/settings-registry'
import {
  HOME_TAB_ID,
  POLO_TAB,
  SETTINGS_TAB,
  SETTINGS_TAB_ID,
} from '../../../../shared/tab-browser-types'

GlobalRegistrator.register()
setupI18n()

// Same stubs the sibling harnesses carry: a deterministic navigator (row
// clicks drive handleSelect directly) and a page registry that stays out of
// the heavy settings-pages graph.
mock.module('@/pages/settings/SettingsNavigator', () => ({
  default: ({ onSelectSubpage }: { onSelectSubpage: (next: string) => void }) =>
    createElement('div', { 'data-testid': 'navigator-stub' },
      createElement('button', { 'data-testid': 'nav-polo-row', onClick: () => onSelectSubpage('appearance') }, 'polo row'),
    ),
}))
mock.module('@/pages/settings/settings-pages', () => ({
  getSettingsPageComponent: () => () => createElement('div', { 'data-testid': 'page-stub' }),
}))
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

const { TooltipProvider } = await import('@polo-ai/ui')
const { AppShellProvider } = await import('@/context/AppShellContext')
type AppShellContextType = import('@/context/AppShellContext').AppShellContextType
const { TabShellProvider, useTabShell } = await import('@/context/TabShellContext')
const { SettingsTabContent } = await import('../SettingsTabContent')
const { render, screen, cleanup, fireEvent, act } = await import('@testing-library/react')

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

/** Probe inside TabShellProvider exposing the REAL closeTab. */
let shellClose: ((tabId: string) => void) | null = null
function CloseProbe() {
  const { closeTab } = useTabShell()
  shellClose = closeTab
  return null
}

/**
 * First-paint probe: reads the drill atom in its own useLayoutEffect. React
 * runs layout effects tree-order, so as the LAST sibling this runs AFTER
 * SettingsTabContentInner's layout effect — pre-paint by contract. With the
 * useLayoutEffect seeding the atom is already seeded here; a passive-effect
 * seeding (the list-flash bug) would still read `false` at this point.
 */
let firstPaintDrilled: boolean | null = null
function FirstPaintProbe() {
  useLayoutEffect(() => {
    firstPaintDrilled = getDefaultStore().get(settingsTabDrilledAtom)
  }, [])
  return null
}

function Host(): ReactNode {
  return createElement(I18nextProvider, {
    i18n,
    children: createElement(TooltipProvider, {
      delayDuration: 0,
      children: createElement(AppShellProvider, {
        value: shellValue,
        children: createElement(TabShellProvider, {
          workspaceId: 'leave-guard',
          children: [
            createElement(SettingsTabContent, { key: 'settings-body' }),
            createElement(CloseProbe, { key: 'close-probe' }),
            createElement(FirstPaintProbe, { key: 'first-paint-probe' }),
          ],
        }),
      }),
    }),
  })
}

/** Recorded guard calls: one entry per intercepted leave. */
type GuardCall = { kind: string; subpage?: string }
let guardCalls: GuardCall[] = []

function installGuard(): void {
  guardCalls = []
  getDefaultStore().set(settingsLeaveGuardAtom, (leave: GuardCall) => {
    guardCalls.push({ kind: leave.kind, subpage: leave.subpage })
  })
}

/** POO-391 review-A M2: a guard that records the intent, then blows up. */
function installThrowingGuard(): void {
  guardCalls = []
  getDefaultStore().set(settingsLeaveGuardAtom, (leave: GuardCall) => {
    guardCalls.push({ kind: leave.kind, subpage: leave.subpage })
    throw new Error('guard exploded')
  })
}

async function mountSettingsBody(): Promise<void> {
  render(createElement(Host))
  // TabShellProvider hydration resets the tab atoms — wait for it, then
  // install the settings tab as open AND active (the body's production state).
  // The starting category is deliberately NOT the row's target ('appearance')
  // so a held switch is distinguishable from a performed one.
  await screen.findByTestId(compactViewport ? 'page-stub' : 'navigator-stub')
  await act(async () => {
    getDefaultStore().set(openTabsAtom, [POLO_TAB, SETTINGS_TAB])
    getDefaultStore().set(activeTabIdAtom, SETTINGS_TAB_ID)
    getDefaultStore().set(settingsTabSubpageAtom, 'shortcuts')
  })
  await screen.findByTestId('page-stub')
}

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

beforeEach(async () => {
  localStorage.clear()
  const store = getDefaultStore()
  store.set(committedSpaceKindAtom, null)
  store.set(settingsTabSubpageAtom, DEFAULT_SETTINGS_SUBPAGE)
  store.set(settingsTabDrilledAtom, false)
  store.set(settingsLeaveGuardAtom, null)
  store.set(openTabsAtom, [POLO_TAB, SETTINGS_TAB])
  store.set(activeTabIdAtom, SETTINGS_TAB_ID)
  guardCalls = []
  firstPaintDrilled = null
  compactViewport = false
  installMatchMedia()
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getTabBrowserApps: async () => [],
      onMenuCloseTab: () => () => {},
      onDeepLinkNavigate: () => () => {},
      isDebugMode: async () => false,
    },
  })
  await i18n.changeLanguage('en')
})

afterEach(() => {
  cleanup()
  getDefaultStore().set(settingsLeaveGuardAtom, null)
  window.matchMedia = originalMatchMedia
})

describe('settings leave guard: no guard registered (behaviour unchanged)', () => {
  it('a polo-scope row switches the category as before', async () => {
    await mountSettingsBody()

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-polo-row'))
    })

    expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('appearance')
    expect(guardCalls).toEqual([])
  })

  it('compact 返回 un-drills to the list as before', async () => {
    compactViewport = true
    installMatchMedia()
    await mountSettingsBody()

    expect(screen.queryByTestId('navigator-stub')).toBeNull()
    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-tab-back'))
    })

    expect(screen.queryByTestId('navigator-stub')).toBeTruthy()
    expect(guardCalls).toEqual([])
  })

  it('closeTab(settings) closes the tab as before', async () => {
    await mountSettingsBody()

    await act(async () => {
      shellClose?.(SETTINGS_TAB_ID)
    })

    expect(getDefaultStore().get(openTabsAtom).some((tab) => tab.id === SETTINGS_TAB_ID)).toBe(false)
    expect(getDefaultStore().get(activeTabIdAtom)).not.toBe(SETTINGS_TAB_ID)
    expect(guardCalls).toEqual([])
  })
})

describe('settings leave guard: guard registered (leave held, intent forwarded)', () => {
  it('a category switch is held with kind "subpage" and the target id', async () => {
    installGuard()
    await mountSettingsBody()

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-polo-row'))
    })

    expect(guardCalls).toEqual([{ kind: 'subpage', subpage: 'appearance' }])
    // Nothing moved: the category atom keeps the page being left.
    expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('shortcuts')
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)
  })

  it('compact 返回 is held with kind "back" and the page being left', async () => {
    compactViewport = true
    installMatchMedia()
    installGuard()
    await mountSettingsBody()

    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-tab-back'))
    })

    expect(guardCalls).toEqual([{ kind: 'back', subpage: 'shortcuts' }])
    // Still drilled in — the list did not take over.
    expect(screen.queryByTestId('page-stub')).toBeTruthy()
    expect(screen.queryByTestId('navigator-stub')).toBeNull()
  })

  it('closeTab(settings) is held with kind "close" and the tab stays open', async () => {
    installGuard()
    await mountSettingsBody()

    await act(async () => {
      shellClose?.(SETTINGS_TAB_ID)
    })

    expect(guardCalls).toEqual([{ kind: 'close', subpage: 'shortcuts' }])
    expect(getDefaultStore().get(openTabsAtom).some((tab) => tab.id === SETTINGS_TAB_ID)).toBe(true)
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)

    // The guard-owned replay: once the guard clears itself, the same close
    // call goes through untouched.
    await act(async () => {
      getDefaultStore().set(settingsLeaveGuardAtom, null)
      shellClose?.(SETTINGS_TAB_ID)
    })
    expect(getDefaultStore().get(openTabsAtom).some((tab) => tab.id === SETTINGS_TAB_ID)).toBe(false)
    expect(getDefaultStore().get(activeTabIdAtom)).not.toBe(SETTINGS_TAB_ID)
  })

  it('closeTab of a NON-settings tab ignores the guard entirely', async () => {
    installGuard()
    const webappTab = { id: 'webapp-guard', appId: 'app-guard', type: 'webapp' as const, title: 'App', url: 'https://example.invalid' }
    await mountSettingsBody()
    await act(async () => {
      getDefaultStore().set(openTabsAtom, [POLO_TAB, SETTINGS_TAB, webappTab])
      getDefaultStore().set(activeTabIdAtom, webappTab.id)
    })

    await act(async () => {
      shellClose?.(webappTab.id)
    })

    expect(guardCalls).toEqual([])
    expect(getDefaultStore().get(openTabsAtom).some((tab) => tab.id === webappTab.id)).toBe(false)
    expect(getDefaultStore().get(openTabsAtom).some((tab) => tab.id === SETTINGS_TAB_ID)).toBe(true)
  })
})

describe('POO-391 review-A M2: host-side backstop when the guard throws', () => {
  it('a throwing guard on a category switch is dropped and the switch proceeds', async () => {
    installThrowingGuard()
    await mountSettingsBody()

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-polo-row'))
    })

    // The leave went through as if unheld, and the wedge is gone.
    expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('appearance')
    expect(getDefaultStore().get(settingsLeaveGuardAtom)).toBeNull()
    expect(guardCalls).toEqual([{ kind: 'subpage', subpage: 'appearance' }])
  })

  it('a throwing guard on compact 返回 is dropped and the list takes over', async () => {
    compactViewport = true
    installMatchMedia()
    installThrowingGuard()
    await mountSettingsBody()

    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-tab-back'))
    })

    expect(screen.queryByTestId('navigator-stub')).toBeTruthy()
    expect(getDefaultStore().get(settingsLeaveGuardAtom)).toBeNull()
    expect(guardCalls).toEqual([{ kind: 'back', subpage: 'shortcuts' }])
  })

  it('a throwing guard on closeTab(settings) is dropped and the tab closes', async () => {
    installThrowingGuard()
    await mountSettingsBody()

    await act(async () => {
      shellClose?.(SETTINGS_TAB_ID)
    })

    expect(getDefaultStore().get(openTabsAtom).some((tab) => tab.id === SETTINGS_TAB_ID)).toBe(false)
    expect(getDefaultStore().get(activeTabIdAtom)).not.toBe(SETTINGS_TAB_ID)
    expect(getDefaultStore().get(settingsLeaveGuardAtom)).toBeNull()
    expect(guardCalls).toEqual([{ kind: 'close', subpage: 'shortcuts' }])
  })

  it('unmounting the settings tab leaves no dangling guard', async () => {
    installGuard()
    await mountSettingsBody()
    expect(getDefaultStore().get(settingsLeaveGuardAtom)).not.toBeNull()

    cleanup()
    expect(getDefaultStore().get(settingsLeaveGuardAtom)).toBeNull()
  })
})

describe('settings compact first paint (POO-391 U0 fix)', () => {
  it('a compact mount seeds the drill state pre-paint — detail page from the FIRST committed frame', async () => {
    compactViewport = true
    installMatchMedia()
    render(createElement(Host))
    await screen.findByTestId('page-stub')

    // The probe (later sibling, useLayoutEffect) runs pre-paint, after the
    // seeding effect: the atom must ALREADY be seeded true, i.e. the compact
    // surface flips to the detail page before anything can paint — no
    // category-list flash. A passive (useEffect) seeding still reads false
    // here, so this pins the fix.
    expect(firstPaintDrilled).toBe(true)
    expect(screen.queryByTestId('page-stub')).toBeTruthy()
    expect(screen.queryByTestId('navigator-stub')).toBeNull()
  })

  it('a desktop mount keeps the two-column layout (list AND page), un-drilled', async () => {
    await mountSettingsBody()

    // Desktop never drills: the probe must have seeded false pre-paint.
    expect(firstPaintDrilled).toBe(false)
    expect(screen.queryByTestId('page-stub')).toBeTruthy()
    expect(screen.queryByTestId('navigator-stub')).toBeTruthy()
  })
})
