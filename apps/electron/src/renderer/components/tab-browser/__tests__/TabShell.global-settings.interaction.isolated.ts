import { afterEach, beforeEach, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { getDefaultStore } from 'jotai'
import { I18nextProvider } from 'react-i18next'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import {
  activeTabIdAtom,
  closeTabAtom,
  lastNonSettingsTabIdAtom,
  openTabsAtom,
  settingsTabSubpageAtom,
} from '@/atoms/tab-browser'
import {
  HOME_TAB_ID,
  POLO_TAB,
  POLO_TAB_ID,
  SETTINGS_TAB,
  SETTINGS_TAB_ID,
  type TabInstance,
} from '../../../../shared/tab-browser-types'

GlobalRegistrator.register()
setupI18n()
// The home branch (TabContent → ClientHomeRouter) lazily pulls the pdf worker;
// the plain bun runner has no Vite asset pipeline for its `?url` import.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))
// Keep the interaction test on TabShell wiring: the settings TAB BODY is
// covered by the sibling SettingsTabContent.appearance-edit-popover.isolated.ts
// (POO-392 复查 B2 — moved here from app-shell/__tests__ where the surface
// still lived under its old GlobalSettingsSurface name) and the settings
// pages' own suites — this file asserts the tab MODEL (strip, atoms, event
// routing).
mock.module('../TabContent', () => ({
  TabContent: ({ renderPolo }: { renderPolo: () => ReactNode }) =>
    createElement('div', { 'data-testid': 'tab-content-stub', children: renderPolo() }),
}))
// POO-392 复查 B1 follow-on: TabShell now hosts the settings tab body's
// import (renderSettings injection), so mounting the REAL TabShell pulls the
// whole settings-pages graph. This file asserts the tab MODEL (strip, atoms,
// event routing) — the BODY is the sibling suite's subject — so the body is
// stubbed here like TabContent above.
mock.module('../SettingsTabContent', () => ({
  SettingsTabContent: () => createElement('div', { 'data-testid': 'settings-tab-body-stub' }),
}))

const { TabShell } = await import('../TabShell')
const { TabShellProvider, restoreTabs } = await import('@/context/TabShellContext')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { TooltipProvider } = await import('@polo-ai/ui')
const { GLOBAL_SETTINGS_EVENT, NAVIGATE_EVENT, navigate } = await import('@/lib/navigate')
const { render, screen, cleanup, waitFor, act } = await import('@testing-library/react')

function Host() {
  return createElement(TooltipProvider, {
    delayDuration: 0,
    children: createElement(AppShellProvider, {
      value: { currentAdminUser: { username: 'member' } } as any,
      children: createElement(TabShellProvider, {
        workspaceId: 'global-settings-tab',
        children: createElement(TabShell, {
          renderPolo: () => createElement('div', { 'data-testid': 'polo-surface', children: 'polo' }),
        }),
      }),
    }),
  })
}

/** Mount, wait for the shell hydration to finish (it RESETS the tab atoms
 * from the persistence store — anything preset before mount is wiped), THEN
 * install the tab strip under test. */
async function mountShell(tabs: TabInstance[] = [POLO_TAB]) {
  render(createElement(I18nextProvider, { i18n, children: createElement(Host) }))
  await screen.findByTestId('app-topbar')
  await act(async () => {
    getDefaultStore().set(openTabsAtom, tabs)
    getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  })
}

async function dispatchGlobalSettings(detail: { subpage?: unknown; intent?: 'open' | 'toggle' }) {
  await act(async () => {
    window.dispatchEvent(new CustomEvent(GLOBAL_SETTINGS_EVENT, { detail }))
  })
}

const settingsIn = (tabs: TabInstance[]) => tabs.some((tab) => tab.id === SETTINGS_TAB_ID)

beforeEach(async () => {
  localStorage.clear()
  getDefaultStore().set(openTabsAtom, [POLO_TAB])
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  getDefaultStore().set(settingsTabSubpageAtom, 'app')
  getDefaultStore().set(lastNonSettingsTabIdAtom, HOME_TAB_ID)
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getTabBrowserApps: async () => [],
      // POO-392 fix2 (M1): TabShell now owns the menu Close Tab relay.
      onMenuCloseTab: () => () => {},
      onDeepLinkNavigate: () => () => {},
      isDebugMode: async () => false,
    },
  })
  await i18n.changeLanguage('en')
})
afterEach(cleanup)

it('POO-392 (a): GLOBAL_SETTINGS_EVENT(open) activates the settings tab and keeps the previous tabs untouched', async () => {
  await mountShell()

  await dispatchGlobalSettings({ subpage: 'appearance' })

  // The singleton tab opened (appended after the existing tabs) and is active.
  const tabs = getDefaultStore().get(openTabsAtom)
  expect(settingsIn(tabs)).toBe(true)
  expect(tabs.filter((tab) => tab.id === SETTINGS_TAB_ID)).toHaveLength(1)
  expect(tabs[0]).toEqual(POLO_TAB)
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)
  // The requested subpage landed in the atom (NOT in the tab model).
  expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('appearance')
  // The strip shows the settings tab highlighted, titled via i18n.
  const stripTab = document.querySelector('[data-tab-id="settings"]')
  expect(stripTab).toBeTruthy()
  expect(stripTab?.getAttribute('data-active')).toBe('true')
  expect(stripTab?.getAttribute('data-tab-type')).toBe('settings')
  expect(stripTab?.textContent).toContain(i18n.t('sidebar.settings'))
})

it('POO-392 (b): toggle intent with the settings tab active hands focus back to the remembered non-settings tab', async () => {
  await mountShell()

  // home → polo → settings: the toggle memory must survive the sequence.
  await act(async () => {
    getDefaultStore().set(activeTabIdAtom, POLO_TAB_ID)
  })
  // Toggle intent with settings NOT active → opens/focuses the settings tab.
  await dispatchGlobalSettings({ subpage: null, intent: 'toggle' })
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)

  // Toggle again (⌘, semantics) → back to the Polo tab, NOT Home.
  // 复查 A3: the toggle must ride ONLY the GLOBAL_SETTINGS_EVENT — the Polo
  // tab's route system (NAVIGATE_EVENT) must stay untouched (the AppShell
  // handback used to swallow the toggle through it; the shell-side dispatch
  // must never do the same).
  let navigateEvents = 0
  const navigateSpy = () => { navigateEvents += 1 }
  window.addEventListener(NAVIGATE_EVENT, navigateSpy)
  await dispatchGlobalSettings({ intent: 'toggle' })
  window.removeEventListener(NAVIGATE_EVENT, navigateSpy)
  expect(navigateEvents).toBe(0)
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(POLO_TAB_ID)
  // The settings tab itself stays open in the strip.
  expect(settingsIn(getDefaultStore().get(openTabsAtom))).toBe(true)
})

it('POO-392 (b2): toggle with the remembered tab CLOSED in the meantime lands Home — no dangling activeTabId', async () => {
  await mountShell()

  // Open + activate a project tab — the toggle memory becomes its id…
  const projectTab: TabInstance = {
    id: 'project-p1',
    appId: 'project-p1',
    type: 'project',
    title: 'P1',
    project: {
      projectId: 'p1',
      name: 'P1',
      organizationProductSpaceId: 'org-1',
      myRole: 'owner',
    },
  }
  await act(async () => {
    getDefaultStore().set(openTabsAtom, [POLO_TAB, projectTab])
    getDefaultStore().set(activeTabIdAtom, projectTab.id)
  })

  // …toggle to the settings tab (the memory keeps the project tab)…
  await dispatchGlobalSettings({ intent: 'toggle' })
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)

  // …close the project tab while the settings tab is active…
  await act(async () => {
    getDefaultStore().set(closeTabAtom, projectTab.id)
  })
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)

  // …and toggle back: the remembered id no longer exists, so the shell must
  // land on the always-valid Home instead of activating a closed tab.
  await dispatchGlobalSettings({ intent: 'toggle' })
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(HOME_TAB_ID)
  // Sanity: the fallback activated a REAL surface (Home), the settings tab
  // itself stays open in the strip.
  expect(settingsIn(getDefaultStore().get(openTabsAtom))).toBe(true)
})

it('POO-392 (c): open intent with the settings tab active only re-points the subpage — it never retreats', async () => {
  await mountShell()

  await dispatchGlobalSettings({ subpage: 'appearance' })
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)

  // A second open entry (account menu) with another category re-points the
  // subpage and keeps the tab active.
  await dispatchGlobalSettings({ subpage: 'shortcuts' })
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)
  expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('shortcuts')

  // A bare open entry (error-message action) keeps the current category.
  await dispatchGlobalSettings({ subpage: null })
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)
  expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('shortcuts')
})

it('POO-392 (d): the selected subpage survives a round-trip through another tab', async () => {
  await mountShell()

  await dispatchGlobalSettings({ subpage: 'appearance' })
  expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('appearance')

  // Leave to Home…
  await act(async () => {
    getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  })
  expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('appearance')

  // …and come back — the settings tab reopens on the SAME category (a bare
  // open must not reset the user's place).
  await dispatchGlobalSettings({ subpage: null })
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)
  expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('appearance')
})

it('POO-392 (e): closeTabAtom removes the settings tab and the neighbor becomes active', async () => {
  await mountShell()

  await dispatchGlobalSettings({ subpage: 'appearance' })
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)

  await act(async () => {
    getDefaultStore().set(closeTabAtom, SETTINGS_TAB_ID)
  })

  expect(settingsIn(getDefaultStore().get(openTabsAtom))).toBe(false)
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(POLO_TAB_ID)
})

it('POO-392 (f): restoreTabs drops settings tabs from a snapshot (type OR legacy id match)', async () => {
  const webApp = {
    id: 'webapp-legacy',
    appId: 'organization:org-1:app-9',
    type: 'webapp' as const,
    title: 'Legacy Web App',
    isLoading: false,
  }
  const appDef = {
    id: 'organization:org-1:app-9',
    name: 'Legacy Web App',
    url: 'https://legacy.example',
    type: 'webapp' as const,
    createdAt: 0,
    order: 1,
  }

  const restored = restoreTabs([{ ...SETTINGS_TAB }, webApp, POLO_TAB], [appDef])
  expect(settingsIn(restored)).toBe(false)
  expect(restored.some((tab) => tab.id === POLO_TAB_ID)).toBe(true)
  expect(restored.some((tab) => tab.id === webApp.id)).toBe(true)

  // A hand-edited snapshot carrying only the constant id (stale type) is
  // dropped too.
  const restoredById = restoreTabs(
    [{ ...SETTINGS_TAB, type: 'webapp' as const }],
    [],
  )
  expect(settingsIn(restoredById)).toBe(false)
})

it('POO-392: a stray Polo-scope settings route opens the settings tab (fail-closed)', async () => {
  await mountShell()

  await act(async () => { navigate('settings/appearance') })

  await waitFor(() => expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID))
  expect(settingsIn(getDefaultStore().get(openTabsAtom))).toBe(true)
})

it('POO-392: an assistant-scope settings route keeps surfacing the assistant tab', async () => {
  await mountShell()

  await act(async () => { navigate('settings/preferences') })

  await waitFor(() => expect(getDefaultStore().get(activeTabIdAtom)).toBe(POLO_TAB_ID))
  expect(settingsIn(getDefaultStore().get(openTabsAtom))).toBe(false)
})

it('POO-392 复查 D: the persist write never contains the settings tab (write-side filter, symmetric to restoreTabs)', async () => {
  await mountShell()

  await dispatchGlobalSettings({ subpage: 'appearance' })
  // The strip DOES carry the settings tab in memory…
  expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)
  expect(settingsIn(getDefaultStore().get(openTabsAtom))).toBe(true)

  // …but the persist effect (150ms debounce after the openTabs change) must
  // never write it: the whole state is settingsTabSubpageAtom, so a restart
  // always lands without the tab (restoreTabs drops it too — this pins the
  // WRITE side of that symmetry).
  await waitFor(() => {
    // eslint-disable-next-line polo-ai/no-localstorage -- asserting the tab-strip persistence boundary IS this test's subject
    const raw = window.localStorage.getItem('craft-tabs:global-settings-tab')
    if (!raw) throw new Error('tabs not persisted yet')
    const stored = JSON.parse(raw) as TabInstance[]
    expect(settingsIn(stored)).toBe(false)
    // Sanity: a REAL tab did land in the same write (the filter is not just
    // an empty write).
    expect(stored.some((tab) => tab.id === POLO_TAB_ID)).toBe(true)
  })
})
