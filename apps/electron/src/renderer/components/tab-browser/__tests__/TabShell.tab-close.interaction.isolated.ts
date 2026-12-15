/** POO-392 fix2: the tab-CLOSE keyboard + menu surface of TabShell.
 *
 * M1: the native menu Close Tab relay (`menu:closeTab` → onMenuCloseTab) is
 * handled INSIDE the shell (isReady-gated) and rides the context's
 * `closeTab` — with a managed-close hook registered
 * (registerProductSpaceTabClose) the menu path goes through it, without one
 * it writes the bare closeTabAtom.
 *
 * D2: ⌘W asks the modal registry first — a top modal (incl. legacy dialogs)
 * is closed and the tab kept; without a modal the tab closes. This keeps the
 * "⌘W closes the dialog first" contracts of KeyboardShortcutsDialog /
 * ResetConfirmationDialog / rename-dialog true. fix3: ⌘W is exempt from the
 * editable-target early-return — input focus never swallows it (dev
 * accelerator parity).
 *
 * M2a: ⇧⌘W never closes a tab — it is the explicit Close WINDOW accelerator
 * (registered by the native menu).
 *
 * The chain is real: ClientPageProvider → TabShellProvider (tab atoms +
 * hydration + ModalProvider) → real TabShell/TopBar; only the tab BODIES are
 * stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, useState, type ReactNode } from 'react'
import { getDefaultStore } from 'jotai'
import { I18nextProvider } from 'react-i18next'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import {
  activeTabIdAtom,
  openTabsAtom,
} from '@/atoms/tab-browser'
import {
  HOME_TAB_ID,
  POLO_TAB,
  POLO_TAB_ID,
  projectTabId,
  type TabInstance,
} from '../../../../shared/tab-browser-types'

GlobalRegistrator.register()
setupI18n()
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))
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
  id: projectTabId('poo392-close-proj'),
  appId: projectTabId('poo392-close-proj'),
  type: 'project',
  title: 'Alpha',
  project: {
    projectId: 'poo392-close-proj',
    name: 'Alpha',
    organizationEnterpriseId: 'ent-1',
    organizationProductSpaceId: 'space-a',
    myRole: 'owner',
  },
}

// M1: the menu relay handler captured from the electronAPI stub (registered
// by TabShell once the shell hydrates).
let menuCloseRelay: (() => void) | null = null
// M1: the managed-close hook the test installs through the shell context.
const managedCloseCalls: string[] = []
let managedCloseHook: ((tabId: string) => boolean) | null = null
// D2: modal probe state (flipped through a ref so tests can drive it in act()).
const modalCloseCalls: number[] = []
let setModalOpen: ((open: boolean) => void) | null = null

const { ActionRegistryProvider, useAction } = await import('@/actions')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { ClientPageProvider } = await import('@/context/ClientPageContext')
const { ModalProvider, useOptionalModalRegistry, useRegisterModal } = await import('@/context/ModalContext')
const { TabShellProvider, useTabShell } = await import('@/context/TabShellContext')
const { TabShell } = await import('../TabShell')
const { TooltipProvider } = await import('@polo-ai/ui')
const { render, screen, cleanup, act } = await import('@testing-library/react')

function AssistantSurfaceHost() {
  useAction('app.newChat', () => {})
  return createElement('div', { 'data-testid': 'assistant-surface' })
}

let shellApi: ReturnType<typeof useTabShell> | null = null
function Probe() {
  shellApi = useTabShell()
  return null
}

/** Registers a top modal through the REAL ModalContext API; the open state
 * is drivable from tests. */
function ModalProbe() {
  const [open, setOpen] = useState(false)
  setModalOpen = setOpen
  useRegisterModal(open, () => { modalCloseCalls.push(1) })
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
          children: createElement(ModalProvider, {
            children: createElement(TabShellProvider, {
              workspaceId: 'tab-close-keys',
              children: [
                createElement(TabShell, {
                  key: 'shell',
                  renderPolo: () => createElement(AssistantSurfaceHost),
                }),
                createElement(Probe, { key: 'shell-probe' }),
                createElement(ModalProbe, { key: 'modal-probe' }),
              ],
            }),
          }),
        }),
      }),
    }) }),
  })
}

async function mountShell(tabs: TabInstance[] = [POLO_TAB, WEBAPP_TAB]) {
  render(createElement(Host))
  await screen.findByTestId('app-topbar')
  await act(async () => {
    getDefaultStore().set(openTabsAtom, tabs)
    getDefaultStore().set(activeTabIdAtom, WEBAPP_TAB.id)
  })
}

async function setTabState(tabs: TabInstance[], activeTabId: string) {
  await act(async () => {
    getDefaultStore().set(openTabsAtom, tabs)
    getDefaultStore().set(activeTabIdAtom, activeTabId)
  })
}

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

/** POO-392 fix3 (D2): fires the key from a FOCUSED <input> — the keydown is
 * dispatched ON the element (event.target is the editable input) and bubbles
 * up to the window listener, the same path a real keystroke takes. */
async function fireKeyOnFocusedInput(init: { key: string; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean }) {
  let event!: KeyboardEvent
  await act(async () => {
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    event = new KeyboardEvent('keydown', {
      key: init.key,
      code: init.key,
      metaKey: init.metaKey ?? false,
      ctrlKey: init.ctrlKey ?? false,
      shiftKey: init.shiftKey ?? false,
      bubbles: true,
      cancelable: true,
    })
    input.dispatchEvent(event)
    input.remove()
  })
  return event
}

/** A PROJECT tab whose close is owned by the managed hook (the shape
 * ProductSpaceAppLaunchBridge registers for runtime-backed app tabs). */
async function mountWithManagedProjectTab() {
  await mountShell([PROJECT_TAB])
  await act(async () => {
    getDefaultStore().set(activeTabIdAtom, PROJECT_TAB.id)
  })
  await act(async () => {
    managedCloseHook = (tabId: string) => {
      managedCloseCalls.push(tabId)
      return true
    }
    if (!shellApi) throw new Error('shell context probe not mounted')
    shellApi.registerProductSpaceTabClose?.(managedCloseHook)
  })
}

beforeEach(async () => {
  localStorage.clear()
  getDefaultStore().set(openTabsAtom, [POLO_TAB, WEBAPP_TAB])
  getDefaultStore().set(activeTabIdAtom, WEBAPP_TAB.id)
  menuCloseRelay = null
  managedCloseHook = null
  managedCloseCalls.length = 0
  modalCloseCalls.length = 0
  setModalOpen = null
  shellApi = null
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getTabBrowserApps: async () => [],
      onDeepLinkNavigate: () => () => {},
      isDebugMode: async () => false,
      onMenuCloseTab: (callback: () => void) => {
        menuCloseRelay = callback
        return () => { menuCloseRelay = null }
      },
    },
  })
  await i18n.changeLanguage('en')
})

afterEach(cleanup)

describe('M1: the menu Close Tab relay rides the managed closeTab', () => {
  it('the shell registers the relay after hydration', async () => {
    await mountShell()
    expect(menuCloseRelay).toBeTypeOf('function')
  })

  it('WITHOUT a managed hook the relay closes the active tab (bare closeTabAtom write)', async () => {
    await mountShell([POLO_TAB, WEBAPP_TAB])
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(WEBAPP_TAB.id)

    await act(async () => { menuCloseRelay?.() })

    expect(getDefaultStore().get(openTabsAtom).map(tab => tab.id)).toEqual([POLO_TAB.id])
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(POLO_TAB_ID)
  })

  it('WITH a managed hook the relay goes through it and the strip is untouched until the hook closes', async () => {
    await mountWithManagedProjectTab()

    await act(async () => { menuCloseRelay?.() })

    // The managed hook saw the ACTIVE tab id…
    expect(managedCloseCalls).toEqual([PROJECT_TAB.id])
    // …and consumed the request: the strip did NOT change (the hook owns the
    // close decision — the stop-and-close ask / in-flight swallow).
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(PROJECT_TAB.id)
    expect(getDefaultStore().get(openTabsAtom).map(tab => tab.id)).toEqual([PROJECT_TAB.id])
  })
})

describe('D2: ⌘W asks the modal registry before closing the tab', () => {
  it('a top modal is closed by ⌘W and the tab stays', async () => {
    await mountShell()
    await act(async () => { setModalOpen?.(true) })

    const event = await fireKey({ key: 'w', metaKey: true })

    expect(event.defaultPrevented).toBe(true)
    expect(modalCloseCalls).toHaveLength(1)
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(WEBAPP_TAB.id)
    expect(getDefaultStore().get(openTabsAtom).map(tab => tab.id)).toEqual([POLO_TAB.id, WEBAPP_TAB.id])
  })

  it('without a modal ⌘W closes the active tab', async () => {
    await mountShell()
    expect(modalCloseCalls).toHaveLength(0)

    const event = await fireKey({ key: 'w', metaKey: true })

    expect(event.defaultPrevented).toBe(true)
    expect(modalCloseCalls).toHaveLength(0)
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(POLO_TAB_ID)
    expect(getDefaultStore().get(openTabsAtom).map(tab => tab.id)).toEqual([POLO_TAB.id])
  })

  it('⌘W also honors the managed hook (modal closed, tab kept — same closeTab path)', async () => {
    await mountWithManagedProjectTab()

    const event = await fireKey({ key: 'w', metaKey: true })

    expect(event.defaultPrevented).toBe(true)
    expect(managedCloseCalls).toEqual([PROJECT_TAB.id])
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(PROJECT_TAB.id)
  })

  // POO-392 fix3 (D2): ⌘W is EXEMPT from the editable-target early-return —
  // on dev the main-process accelerator fires regardless of DOM focus, so a
  // focused input must not swallow the key.
  it('⌘W from a focused input still closes the top modal first (tab stays)', async () => {
    await mountShell()
    await act(async () => { setModalOpen?.(true) })

    const event = await fireKeyOnFocusedInput({ key: 'w', metaKey: true })

    expect(event.defaultPrevented).toBe(true)
    expect(modalCloseCalls).toHaveLength(1)
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(WEBAPP_TAB.id)
    expect(getDefaultStore().get(openTabsAtom).map(tab => tab.id)).toEqual([POLO_TAB.id, WEBAPP_TAB.id])
  })

  it('⌘W from a focused input still closes the active tab when no modal is open', async () => {
    await mountShell()
    expect(modalCloseCalls).toHaveLength(0)

    const event = await fireKeyOnFocusedInput({ key: 'w', metaKey: true })

    expect(event.defaultPrevented).toBe(true)
    expect(modalCloseCalls).toHaveLength(0)
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(POLO_TAB_ID)
    expect(getDefaultStore().get(openTabsAtom).map(tab => tab.id)).toEqual([POLO_TAB.id])
  })
})

describe('M2a: ⇧⌘W never closes a tab', () => {
  it('the shifted ⌘W falls through the shell (explicit Close WINDOW accelerator)', async () => {
    await mountShell()

    const event = await fireKey({ key: 'w', metaKey: true, shiftKey: true })

    // Not swallowed by the tab-close branch (the native menu's registered
    // accelerator owns the key)…
    expect(event.defaultPrevented).toBe(false)
    // …and the strip is untouched.
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(WEBAPP_TAB.id)
    expect(getDefaultStore().get(openTabsAtom).map(tab => tab.id)).toEqual([POLO_TAB.id, WEBAPP_TAB.id])
  })
})

/** Smoke: the optional modal hook degrades to null without a provider —
 * exported for parity with useOptionalActionRegistry. */
describe('useOptionalModalRegistry', () => {
  it('is exported alongside useModalRegistry (contract probe)', async () => {
    const mod = await import('@/context/ModalContext')
    expect(typeof mod.useOptionalModalRegistry).toBe('function')
    expect(useOptionalModalRegistry).toBe(mod.useOptionalModalRegistry)
  })
})

describe('Close semantics sanity', () => {
  it('the permanent assistant tab stays an idempotent no-op on the relay path', async () => {
    await mountShell([POLO_TAB])
    await setTabState([POLO_TAB], POLO_TAB_ID)

    await act(async () => { menuCloseRelay?.() })

    expect(getDefaultStore().get(openTabsAtom).map(tab => tab.id)).toEqual([POLO_TAB.id])
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(POLO_TAB_ID)
  })

  it('closing the last strip tab with the relay lands Home', async () => {
    await mountShell([WEBAPP_TAB])

    await act(async () => { menuCloseRelay?.() })

    expect(getDefaultStore().get(openTabsAtom)).toEqual([])
    expect(getDefaultStore().get(activeTabIdAtom)).toBe(HOME_TAB_ID)
  })
})
