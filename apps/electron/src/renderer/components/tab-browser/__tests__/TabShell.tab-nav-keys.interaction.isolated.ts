/** POO-392 U3+U4: the TabShell keyboard layer.
 *
 * U3 (定案：点「当前页签」=回该页签起点): ⌘1-9 and ⌘⇧[ ] resolve their
 * target through the pure mapping; when the target IS the current tab the
 * shell REACTIVATES it instead of re-focusing — Home truncates the
 * ClientPage route stack to its root, the settings tab resets its subpage
 * atom, a project tab broadcasts `polo-ai-tab-reactivated`, a webapp is a
 * no-op.
 *
 * U4: ⌘T no longer activates Home — it mirrors ⌘N by executing
 * `app.newChat` through the action registry.
 *
 * The chain is real end-to-end: ClientPageProvider → TabShellProvider (tab
 * atoms + hydration) → real TabShell/TopBar, real action registry; only the
 * tab BODIES are stubbed (the interaction contract lives one level above).
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { getDefaultStore } from 'jotai'
import { I18nextProvider } from 'react-i18next'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import {
  activeTabIdAtom,
  openTabsAtom,
  settingsTabSubpageAtom,
} from '@/atoms/tab-browser'
import {
  HOME_TAB_ID,
  POLO_TAB,
  POLO_TAB_ID,
  SETTINGS_TAB,
  SETTINGS_TAB_ID,
  projectTabId,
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
// POO-392 复查 B1: the settings tab body's import moved into TabShell
// (renderSettings injection), so the REAL TabShell here pulls the whole
// settings-pages graph. The bodies stay stubbed per this harness's contract
// above — the settings body is no exception.
mock.module('../SettingsTabContent', () => ({
  SettingsTabContent: () => createElement('div', { 'data-testid': 'settings-tab-body-stub' }),
}))
mock.module('../TabContent', () => ({
  TabContent: ({ renderPolo }: { renderPolo: () => ReactNode }) =>
    createElement('div', { 'data-testid': 'tab-content-stub', children: renderPolo() }),
}))

const WEBAPP_TAB: TabInstance = {
  id: 'webapp-2f7a4c3b-1111-4b3a-9c2d-7e5a1b2c3d4e',
  appId: 'gen-ui-app-app-webapp-2',
  type: 'webapp',
  title: 'Web App',
  isLoading: false,
}

const PROJECT_TAB: TabInstance = {
  id: projectTabId('poo392-proj'),
  appId: projectTabId('poo392-proj'),
  type: 'project',
  title: 'Alpha',
  project: {
    projectId: 'poo392-proj',
    name: 'Alpha',
    organizationEnterpriseId: 'ent-1',
    organizationProductSpaceId: 'space-a',
    myRole: 'owner',
  },
}

const newChatFired: string[] = []
const projectEvents: Array<{ tabId?: string }> = []

const { ActionRegistryProvider, useAction } = await import('@/actions')

const { AppShellProvider } = await import('@/context/AppShellContext')
const { ClientPageProvider, useClientPage } = await import('@/context/ClientPageContext')
const { TabShellProvider, useTabShell } = await import('@/context/TabShellContext')
const { TabShell } = await import('../TabShell')
const { TooltipProvider } = await import('@polo-ai/ui')
const { render, screen, cleanup, act } = await import('@testing-library/react')

/** The assistant surface: registers `app.newChat` exactly like AppShell and
 * records executions; also exposes a reactivateTab probe through the shell. */
function AssistantSurfaceHost() {
  useAction('app.newChat', () => { newChatFired.push('newChat') })
  return createElement('div', { 'data-testid': 'assistant-surface' })
}

/** Sibling probe INSIDE ClientPageProvider but OUTSIDE TabShellProvider —
 * reads the client page route + a reactivateTab handle from the shell. */
let page!: ReturnType<typeof useClientPage>
let shellReactivate: ((tabId: string) => void) | null = null
function Probe() {
  page = useClientPage()
  const { reactivateTab } = useTabShell()
  shellReactivate = reactivateTab
  return null
}

function Host() {
  return createElement(ClientPageProvider, {
    scope: { accountId: 'account-a', productSpaceId: null, epoch: 1 },
    children: createElement(I18nextProvider, { i18n, children: createElement(ActionRegistryProvider, {
      children: createElement(TooltipProvider, {
        delayDuration: 0,
        children: createElement(AppShellProvider, {
          value: { currentAdminUser: { username: 'member' } } as never,
          children: createElement(TabShellProvider, {
            workspaceId: 'tab-nav-keys',
            // The probe rides INSIDE TabShellProvider (useTabShell throws
            // outside it) as a sibling of the shell.
            children: [
              createElement(TabShell, {
                key: 'shell',
                renderPolo: () => createElement(AssistantSurfaceHost),
              }),
              createElement(Probe, { key: 'route-probe' }),
            ],
          }),
        }),
      }),
    }) }),
  })
}

/** Mount, wait for shell hydration (it RESETS the tab atoms from the
 * persistence store), THEN install the strip under test. */
async function mountShell(tabs: TabInstance[] = [POLO_TAB]) {
  render(createElement(Host))
  await screen.findByTestId('app-topbar')
  await act(async () => {
    getDefaultStore().set(openTabsAtom, tabs)
    getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
    getDefaultStore().set(settingsTabSubpageAtom, 'appearance')
  })
}

/** Dispatches a window keydown inside act() so the triggered React updates
 * AND the keyboard-effect re-registration (the listener closes over
 * activeTabId/openTabs) settle before the next assertion or keypress. */
async function fireKey(init: { key: string; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean }) {
  let event!: KeyboardEvent
  await act(async () => {
    event = new KeyboardEvent('keydown', {
      key: init.key,
      code: init.key,
      metaKey: init.metaKey ?? false,
      ctrlKey: init.ctrlKey ?? false,
      shiftKey: init.shiftKey ?? false,
      bubbles: true,
      cancelable: true,
    })
    window.dispatchEvent(event)
  })
  return event
}

async function setTabState(tabs: TabInstance[], activeTabId: string) {
  await act(async () => {
    getDefaultStore().set(openTabsAtom, tabs)
    getDefaultStore().set(activeTabIdAtom, activeTabId)
  })
}

beforeEach(async () => {
  localStorage.clear()
  getDefaultStore().set(openTabsAtom, [POLO_TAB])
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  getDefaultStore().set(settingsTabSubpageAtom, 'app')
  newChatFired.length = 0
  projectEvents.length = 0
  page = undefined as unknown as ReturnType<typeof useClientPage>
  shellReactivate = null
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

describe('⌘T (POO-392 U4)', () => {
  it('executes app.newChat through the registry and does NOT activate Home', async () => {
    await mountShell()
    await setTabState([POLO_TAB, WEBAPP_TAB], WEBAPP_TAB.id)

    const event = await fireKey({ key: 't', metaKey: true })

    expect(newChatFired).toEqual(['newChat'])
    expect(event.defaultPrevented).toBe(true)
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(WEBAPP_TAB.id)
  })
})

describe('⌘1 (POO-392 U3)', () => {
  it('with Home ACTIVE and the ClientPage stack deep, ⌘1 truncates the stack to its home root', async () => {
    await mountShell()
    await act(async () => {
      page.navigate({ kind: 'circles' })
      page.navigate({ kind: 'circle-detail', circleId: 'c1', section: 'content' })
    })
    expect(page.route.kind).toBe('circle-detail')
    expect(page.canGoBack).toBe(true)

    await fireKey({ key: '1', metaKey: true })

    expect(getDefaultStore().get(activeTabIdAtom)).toBe(HOME_TAB_ID)
    expect(page.route.kind).toBe('home')
    expect(page.canGoBack).toBe(false)
  })

  it('with a non-home tab active, ⌘1 activates Home AND lands on its root', async () => {
    await mountShell()
    await setTabState([POLO_TAB], POLO_TAB_ID)
    await act(async () => {
      page.navigate({ kind: 'circles' })
      page.navigate({ kind: 'circle-detail', circleId: 'c1', section: 'content' })
    })

    await fireKey({ key: '1', metaKey: true })

    expect(getDefaultStore().get(activeTabIdAtom)).toBe(HOME_TAB_ID)
    expect(page.route.kind).toBe('home')
    expect(page.canGoBack).toBe(false)
  })
})

describe('⌘2…⌘9 (POO-392 U3 + U1 model)', () => {
  it('⌘2 activates the first strip tab — including the singleton settings tab', async () => {
    await mountShell([SETTINGS_TAB, WEBAPP_TAB])

    await fireKey({ key: '2', metaKey: true })

    expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)
    // Activation alone never resets the user's category — only a
    // REACTIVATION does.
    expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('appearance')
  })

  it('⌘2 with the settings tab ALREADY active resets the subpage to the default category', async () => {
    await mountShell([SETTINGS_TAB, WEBAPP_TAB])
    await setTabState([SETTINGS_TAB, WEBAPP_TAB], SETTINGS_TAB_ID)
    expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('appearance')

    await fireKey({ key: '2', metaKey: true })

    expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)
    // POO-391: the default category is the first Polo category,「个人信息」.
    expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('profile')
  })

  it('⌘3 walks the second strip tab', async () => {
    await mountShell([SETTINGS_TAB, WEBAPP_TAB])

    await fireKey({ key: '3', metaKey: true })

    expect(getDefaultStore().get(activeTabIdAtom)).toBe(WEBAPP_TAB.id)
  })
})

describe('⌘⇧[ / ⌘⇧] cycle (POO-392 U3, settings in the strip)', () => {
  it('the cycle walks Polo → settings → webapp → Home and re-enters through the cycle', async () => {
    await mountShell([POLO_TAB, SETTINGS_TAB, WEBAPP_TAB])
    await setTabState([POLO_TAB, SETTINGS_TAB, WEBAPP_TAB], POLO_TAB_ID)

    await fireKey({ key: ']', metaKey: true, shiftKey: true })
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)

    await fireKey({ key: ']', metaKey: true, shiftKey: true })
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(WEBAPP_TAB.id)

    await fireKey({ key: '[', metaKey: true, shiftKey: true })
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)

    // Wrap Home-ward: Home ← Polo ← webapp… and Home → first tab again.
    await fireKey({ key: '[', metaKey: true, shiftKey: true })
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(POLO_TAB_ID)
    await fireKey({ key: '[', metaKey: true, shiftKey: true })
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(HOME_TAB_ID)
    await fireKey({ key: '[', metaKey: true, shiftKey: true })
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(WEBAPP_TAB.id)
  })
})

describe('reactivateTab context contract (POO-392 U3)', () => {
  it('a project tab reactivation broadcasts polo-ai-tab-reactivated with its tab id', async () => {
    await mountShell([PROJECT_TAB])
    await setTabState([PROJECT_TAB], PROJECT_TAB.id)
    const listener = (event: Event) => {
      projectEvents.push({ tabId: (event as CustomEvent<{ tabId?: string }>).detail?.tabId })
    }
    window.addEventListener('polo-ai-tab-reactivated', listener)

    await act(async () => { shellReactivate?.(PROJECT_TAB.id) })

    window.removeEventListener('polo-ai-tab-reactivated', listener)
    expect(projectEvents).toEqual([{ tabId: PROJECT_TAB.id }])
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(PROJECT_TAB.id)
  })

  it('a webapp reactivation is a plain no-op (no broadcast)', async () => {
    await mountShell([WEBAPP_TAB])
    await setTabState([WEBAPP_TAB], WEBAPP_TAB.id)
    const listener = () => { projectEvents.push({}) }
    window.addEventListener('polo-ai-tab-reactivated', listener)

    await act(async () => { shellReactivate?.(WEBAPP_TAB.id) })

    window.removeEventListener('polo-ai-tab-reactivated', listener)
    expect(projectEvents).toEqual([])
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(WEBAPP_TAB.id)
  })

  it('a settings reactivation resets the subpage atom without touching the strip', async () => {
    await mountShell([POLO_TAB, SETTINGS_TAB])
    await setTabState([POLO_TAB, SETTINGS_TAB], SETTINGS_TAB_ID)
    await act(async () => {
      getDefaultStore().set(settingsTabSubpageAtom, 'shortcuts')
    })

    await act(async () => { shellReactivate?.(SETTINGS_TAB_ID) })

    // POO-391: the reactivation default is the first Polo category.
    expect(getDefaultStore().get(settingsTabSubpageAtom)).toBe('profile')
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)
    expect(getDefaultStore().get(openTabsAtom).map((tab) => tab.id)).toEqual([POLO_TAB.id, SETTINGS_TAB_ID])
  })

  it('a Home reactivation truncates the ClientPage stack (the ⌘1-at-home path through the same API)', async () => {
    await mountShell()
    await act(async () => {
      page.navigate({ kind: 'circles' })
    })
    expect(page.canGoBack).toBe(true)

    await act(async () => { shellReactivate?.(HOME_TAB_ID) })

    expect(page.route.kind).toBe('home')
    expect(page.canGoBack).toBe(false)
  })
})
