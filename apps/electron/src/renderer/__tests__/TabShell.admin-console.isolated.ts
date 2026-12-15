import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { getDefaultStore } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { I18nextProvider } from 'react-i18next'
import {
  activeTabIdAtom,
  openAdminConsoleTabAtom,
  openTabsAtom,
} from '@/atoms/tab-browser'
import {
  ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID,
  ADMIN_CONSOLE_CREATOR_TAB_ID,
  ADMIN_CONSOLE_ENTERPRISE_TAB_ID,
  HOME_TAB_ID,
  POLO_TAB,
  type TabInstance,
} from '../../shared/tab-browser-types'
import {
  ADMIN_CONSOLE_CREATOR_PARTITION_PREFIX,
  ADMIN_CONSOLE_ENTERPRISE_PARTITION_PREFIX,
  adminConsolePartitionForAccount,
  tabAppPartitionForScope,
} from '../../shared/tab-browser-partition'
import type { TabShellContextValue } from '../context/TabShellContext'

// Runs in its OWN bun process (isolated suite). Shared-process pattern from
// TabShell.payment-center.isolated.ts.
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

// POO-392: TabContent now statically hosts the settings tab body
// (SettingsTabContent → settings-pages → EditPopover → Markdown), which pulls
// the pdf worker — the plain bun runner has no Vite asset pipeline for its
// `?url` import. Same stub the other TabShell harnesses carry.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))

// The bridges TabShellProvider mounts are irrelevant here — stub them so the
// reduced tree never reaches their electronAPI surfaces.
mock.module('@/components/tab-browser/ProductSpaceAppLaunchBridge', () => ({
  ProductSpaceAppLaunchBridge: () => null,
}))
mock.module('@/components/tab-browser/GenUiAppPinBridge', () => ({
  GenUiAppPinBridge: () => null,
}))
mock.module('@/components/tab-browser/GenUiAppPublishBridge', () => ({
  GenUiAppPublishBridge: () => null,
}))
mock.module('@/components/tab-browser/GenUiCardRegistryBridge', () => ({
  GenUiCardRegistryBridge: () => null,
}))
mock.module('@/components/tab-browser/GenUiCanvasBridge', () => ({
  GenUiCanvasBridge: () => null,
}))
// POO-392: the settings tab body (statically hosted by TabContent) pulls the
// whole settings-pages graph, whose modules read MORE projects-bus exports
// than the reduced tree below. Spread the real (tiny, side-effect-free) bus
// and keep the harness's stubs on top, instead of hand-listing the export
// surface — a missing export here was a SyntaxError between tests.
const projectsBusActual = await import('@/components/projects/projects-bus')
mock.module('@/components/projects/projects-bus', () => ({
  ...projectsBusActual,
  activeProjectRefOf: () => null,
  clearActiveProjectIfStale: () => {},
  getActiveProjectRaw: () => null,
  setActiveProject: () => {},
  subscribeProjectDirectory: () => () => {},
}))
// Same treatment for the reconcile module: the settings-pages graph reads
// more exports than the reduced tree stubs.
const reconcileActual = await import('@/components/projects/reconcile')
mock.module('@/components/projects/reconcile', () => ({
  ...reconcileActual,
  closeProjectTabForLostProject: () => {},
}))

// The no-fallback assertion mounts the real TabContent: its heavy siblings
// are stubbed, and WebAppView becomes a marker — ANY marker in the DOM for an
// admin tab is the fallback regression this test exists to catch.
mock.module('../components/tab-browser/WebAppView', () => ({
  WebAppView: ({ tab }: { tab: TabInstance }) => createElement('div', { 'data-testid': 'webapp-view-marker', 'data-tab': tab.id }),
}))
mock.module('../components/circles/ClientHomeRouter', () => ({
  ClientHomeRouter: () => createElement('div', { 'data-testid': 'home-router-marker' }),
}))
mock.module('@/context/MemberCatalogContext', () => ({
  useOptionalMemberCatalog: () => null,
}))
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  // POO-392: the settings tab body statically pulls the settings pages
  // (AppearanceSettingsPage reads useTheme at import time). The pages never
  // render in this harness — only the export surface must exist.
  useTheme: () => null,
}))

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    getTabBrowserApps: async () => [],
    // POO-392: the settings-pages graph (statically pulled by TabContent's
    // settings tab body) probes the runtime env at render time. Never
    // rendered in this harness — a stable answer is enough.
    getRuntimeEnvironment: () => 'electron',
  },
})

const SCOPE = { accountId: 'acct-admin-fixture', productSpaceId: 'organization-admin' }
const WORKSPACE_ID = 'ws-admin'

const storageScopeFor = (scope: typeof SCOPE) =>
  `${tabAppPartitionForScope({
    accountId: scope.accountId,
    productSpaceId: scope.productSpaceId,
    workspaceId: WORKSPACE_ID,
  })}::${WORKSPACE_ID}`

const TABS_STORAGE_KEY = `craft-tabs:${storageScopeFor(SCOPE)}`

const TICKETED_ADMIN_TAB: TabInstance = {
  id: ADMIN_CONSOLE_ENTERPRISE_TAB_ID,
  appId: ADMIN_CONSOLE_ENTERPRISE_TAB_ID,
  type: 'webapp',
  title: '企业管理后台',
  isLoading: true,
  // The kind of entry persistence must NEVER produce: a navigable console
  // URL carrying the single-use handoff ticket in the fragment.
  url: 'https://admin.example.com/console/handoff#ticket=' + 'B'.repeat(43),
  adminConsole: { accountId: SCOPE.accountId, kind: 'enterprise-console' },
}

// Render-time probe: the LAST rendered context value of the real provider.
let captured: TabShellContextValue | null = null
let useTabShellHook!: () => TabShellContextValue
function Probe(): ReactNode {
  captured = useTabShellHook()
  return null
}

const { render, cleanup, waitFor, act, screen } = await import('@testing-library/react')
const { TabShellProvider, useTabShell } =
  await import('../context/TabShellContext') as typeof import('../context/TabShellContext')
useTabShellHook = useTabShell
const { TabContent } = await import('../components/tab-browser/TabContent')

function renderShell(scope: { accountId: string; productSpaceId: string } | null) {
  return render(createElement(I18nextProvider, { i18n }, createElement(TabShellProvider, {
    key: scope ? `${scope.accountId}:${scope.productSpaceId}` : 'legacy',
    workspaceId: WORKSPACE_ID,
    productSpaceScope: scope,
    children: createElement(Probe),
  })))
}

async function waitReady() {
  await waitFor(() => {
    if (!captured?.isReady) throw new Error('TabShellProvider not hydrated')
  })
}

beforeEach(() => {
  captured = null
  const store = getDefaultStore()
  store.set(openTabsAtom, [POLO_TAB])
  store.set(activeTabIdAtom, HOME_TAB_ID)
  // eslint-disable-next-line polo-ai/no-localstorage -- asserting the tab-strip persistence boundary IS this test's subject
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
})

describe('TabShell admin console partitions (POO-326 U5)', () => {
  it('derives per-side partitions from the SAME live account, in the disjoint admin namespaces', async () => {
    renderShell(SCOPE)
    await waitReady()

    const scope = captured!.adminConsolePartitionScope!
    expect(scope.accountId).toBe(SCOPE.accountId)
    expect(scope.enterprise).toBe(adminConsolePartitionForAccount(SCOPE.accountId, 'enterprise'))
    expect(scope.creator).toBe(adminConsolePartitionForAccount(SCOPE.accountId, 'creator'))
    expect(scope.enterprise.startsWith(ADMIN_CONSOLE_ENTERPRISE_PARTITION_PREFIX)).toBe(true)
    expect(scope.creator.startsWith(ADMIN_CONSOLE_CREATOR_PARTITION_PREFIX)).toBe(true)
    // Three disjoint namespaces: tab-app, payment, admin.
    expect(scope.enterprise).not.toBe(captured!.webAppPartition)
    expect(scope.enterprise).not.toBe(captured!.paymentCenterPartition)
    expect(scope.enterprise).not.toBe(scope.creator)
  })

  it('answers null without a committed scope — no scope, no admin partition', async () => {
    renderShell(null)
    await waitReady()
    expect(captured!.adminConsolePartitionScope).toBeNull()
  })

  it('context value identity survives an equivalent re-render (POO-326 review fix: partition scope memoized on the account)', async () => {
    // A fresh element per call: re-rendering with the SAME element object
    // lets React bail out entirely, which would prove nothing.
    const shellElement = () => createElement(I18nextProvider, { i18n }, createElement(TabShellProvider, {
      workspaceId: WORKSPACE_ID,
      productSpaceScope: SCOPE,
      children: createElement(Probe),
    }))
    const view = render(shellElement())
    await waitReady()

    // Hydration resets the atoms; a visible non-polo active tab keeps
    // contextActiveTab atom-stable so the ONLY per-render identity break
    // left is the admin partition scope object.
    const activeTab: TabInstance = {
      id: 'tab-fixture-webapp',
      appId: 'app-fixture',
      type: 'webapp',
      title: 'Fixture',
    }
    act(() => {
      const store = getDefaultStore()
      store.set(openTabsAtom, [POLO_TAB, activeTab])
      store.set(activeTabIdAtom, activeTab.id)
    })
    const before = captured
    expect(before).not.toBeNull()
    expect(before!.adminConsolePartitionScope).not.toBeNull()

    // An equivalent re-render (identical props, no state change) must not
    // re-notify consumers with a new context value.
    view.rerender(shellElement())

    expect(captured).toBe(before)
  })
})

describe('TabShell admin console restore (POO-326 U5, rule 11)', () => {
  it('restores the two resident console tabs and strips url/isLoading — a persisted ticket never rehydrates', async () => {
    // eslint-disable-next-line polo-ai/no-localstorage -- asserting the tab-strip persistence boundary IS this test's subject
    window.localStorage.setItem(TABS_STORAGE_KEY, JSON.stringify([
      POLO_TAB,
      TICKETED_ADMIN_TAB,
      {
        id: ADMIN_CONSOLE_CREATOR_TAB_ID,
        appId: ADMIN_CONSOLE_CREATOR_TAB_ID,
        type: 'webapp',
        title: '创作者中心',
        adminConsole: { accountId: SCOPE.accountId, kind: 'creator-center' },
      },
    ]))

    renderShell(SCOPE)
    await waitReady()

    const restored = captured!.openTabs.find(tab => tab.id === ADMIN_CONSOLE_ENTERPRISE_TAB_ID)
    expect(restored).toBeDefined()
    expect(restored!.adminConsole).toEqual({ accountId: SCOPE.accountId, kind: 'enterprise-console' })
    expect(restored!.url).toBeUndefined()
    expect(restored!.isLoading).toBeUndefined()
    expect(captured!.openTabs.some(tab => tab.id === ADMIN_CONSOLE_CREATOR_TAB_ID)).toBe(true)
    expect(JSON.stringify(captured!.openTabs)).not.toContain('ticket=')
  })

  it('never restores the create-enterprise tab (a stale create flow cannot resurrect)', async () => {
    // eslint-disable-next-line polo-ai/no-localstorage -- asserting the tab-strip persistence boundary IS this test's subject
    window.localStorage.setItem(TABS_STORAGE_KEY, JSON.stringify([
      POLO_TAB,
      TICKETED_ADMIN_TAB,
      {
        id: ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID,
        appId: ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID,
        type: 'webapp',
        title: '新建企业空间',
        adminConsole: { accountId: SCOPE.accountId, kind: 'create-enterprise' },
      },
    ]))

    renderShell(SCOPE)
    await waitReady()

    expect(captured!.openTabs.some(tab => tab.id === ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID)).toBe(false)
    expect(captured!.openTabs.some(tab => tab.id === ADMIN_CONSOLE_ENTERPRISE_TAB_ID)).toBe(true)
  })
})

describe('TabShell admin console persist + atom (POO-326 U5)', () => {
  it('openAdminConsoleTabAtom: open-or-focus per kind (one tab each, no url), and the create-enterprise tab never reaches storage', async () => {
    renderShell(SCOPE)
    await waitReady()
    const store = getDefaultStore()

    act(() => {
      store.set(openAdminConsoleTabAtom, { accountId: SCOPE.accountId, kind: 'enterprise-console', title: '企业管理后台' })
      store.set(openAdminConsoleTabAtom, { accountId: SCOPE.accountId, kind: 'creator-center', title: '创作者中心' })
      store.set(openAdminConsoleTabAtom, { accountId: SCOPE.accountId, kind: 'create-enterprise', title: '新建企业空间' })
    })

    for (const [tabId, kind] of [
      [ADMIN_CONSOLE_ENTERPRISE_TAB_ID, 'enterprise-console'],
      [ADMIN_CONSOLE_CREATOR_TAB_ID, 'creator-center'],
      [ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID, 'create-enterprise'],
    ] as const) {
      const tabs = captured!.openTabs.filter(tab => tab.id === tabId)
      expect(tabs).toHaveLength(1)
      expect(tabs[0]!.adminConsole).toEqual({ accountId: SCOPE.accountId, kind })
      expect(tabs[0]!.url).toBeUndefined()
    }
    // The last open focused its tab.
    expect(captured!.activeTabId).toBe(ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID)

    // Re-opening an existing kind focuses, never duplicates.
    act(() => {
      store.set(openAdminConsoleTabAtom, { accountId: SCOPE.accountId, kind: 'enterprise-console', title: '企业管理后台' })
    })
    expect(captured!.openTabs.filter(tab => tab.id === ADMIN_CONSOLE_ENTERPRISE_TAB_ID)).toHaveLength(1)
    expect(captured!.activeTabId).toBe(ADMIN_CONSOLE_ENTERPRISE_TAB_ID)

    // The persist effect debounces 150ms: the two resident tabs land in
    // storage (stripped), the create-enterprise tab NEVER does.
    act(() => {
      store.set(openTabsAtom, store.get(openTabsAtom).map(tab =>
        tab.adminConsole ? { ...tab, url: TICKETED_ADMIN_TAB.url, isLoading: true } : tab,
      ))
    })

    await waitFor(() => {
      // eslint-disable-next-line polo-ai/no-localstorage -- asserting the tab-strip persistence boundary IS this test's subject
      const raw = window.localStorage.getItem(TABS_STORAGE_KEY)
      if (!raw) throw new Error('tabs not persisted yet')
      const stored = JSON.parse(raw) as TabInstance[]
      const storedEnterprise = stored.find(tab => tab.id === ADMIN_CONSOLE_ENTERPRISE_TAB_ID)
      if (!storedEnterprise) throw new Error('enterprise console tab missing from persistence')
      expect(storedEnterprise.url).toBeUndefined()
      expect(storedEnterprise.isLoading).toBeUndefined()
      expect(stored.some(tab => tab.id === ADMIN_CONSOLE_CREATOR_TAB_ID)).toBe(true)
      expect(stored.some(tab => tab.id === ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID)).toBe(false)
      expect(raw).not.toContain('ticket=')
      expect(raw).not.toContain('admin.example.com')
    })
  })
})

describe('admin tab titles resolve at render time (POO-326 U5)', () => {
  it('localizedTabTitle maps each admin kind to its i18n string, ignoring the stored title', async () => {
    const { localizedTabTitle } = await import('../lib/tab-display-name')
    const t = i18n.t.bind(i18n)
    expect(localizedTabTitle({
      appId: ADMIN_CONSOLE_ENTERPRISE_TAB_ID,
      title: 'Whatever The Console Page Said',
      type: 'webapp',
      adminConsole: { accountId: SCOPE.accountId, kind: 'enterprise-console' },
    }, t)).toBe(t('topbar.account.enterpriseAdmin'))
    expect(localizedTabTitle({
      appId: ADMIN_CONSOLE_CREATOR_TAB_ID, title: 'x', type: 'webapp',
      adminConsole: { accountId: SCOPE.accountId, kind: 'creator-center' },
    }, t)).toBe(t('topbar.account.creatorCenter'))
    expect(localizedTabTitle({
      appId: ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID, title: 'x', type: 'webapp',
      adminConsole: { accountId: SCOPE.accountId, kind: 'create-enterprise' },
    }, t)).toBe(t('productSpace.switcher.createEnterprise'))
    // Payment/ordinary tabs keep the existing resolution.
    expect(localizedTabTitle({ appId: 'app-1', title: 'Third party', type: 'webapp' }, t)).toBe('Third party')
  })
})

describe('TabContent never falls back to WebAppView for an admin tab (POO-326 U5)', () => {
  it('an admin tab mounts the embedded console view; without a partition scope it is the placeholder, never the generic webapp view', async () => {
    const store = getDefaultStore()
    const adminTab: TabInstance = {
      id: ADMIN_CONSOLE_ENTERPRISE_TAB_ID,
      appId: ADMIN_CONSOLE_ENTERPRISE_TAB_ID,
      type: 'webapp',
      title: '企业管理后台',
      adminConsole: { accountId: SCOPE.accountId, kind: 'enterprise-console' },
    }
    store.set(openTabsAtom, [POLO_TAB, adminTab])
    store.set(activeTabIdAtom, ADMIN_CONSOLE_ENTERPRISE_TAB_ID)

    render(createElement(I18nextProvider, { i18n }, createElement(TabShellProvider, {
      key: 'admin-no-fallback',
      workspaceId: WORKSPACE_ID,
      productSpaceScope: null, // partition scope unavailable → placeholder path
      children: createElement(TabContent, { renderPolo: () => createElement('div', { 'data-testid': 'polo-marker' }) }),
    })))
    await waitFor(() => {
      if (!screen.queryByTestId('admin-console-placeholder')) throw new Error('placeholder not rendered yet')
    })

    // The generic webapp view (or its marker) never mounts for an admin tab.
    expect(screen.queryByTestId('webapp-view-marker')).toBeNull()
    // The Polo surface is still routed for the home/polo tabs.
    expect(screen.getByTestId('polo-marker')).toBeTruthy()
  })
})
