import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { getDefaultStore } from 'jotai'
import {
  activeTabIdAtom,
  openPaymentCenterTabAtom,
  openTabsAtom,
} from '@/atoms/tab-browser'
import {
  HOME_TAB_ID,
  PAYMENT_CENTER_TAB_ID,
  POLO_TAB,
  type TabInstance,
} from '../../shared/tab-browser-types'
import {
  PAYMENT_CENTER_PARTITION_PREFIX,
  paymentCenterPartitionForScope,
  tabAppPartitionForScope,
} from '../../shared/tab-browser-partition'
import type { TabShellContextValue } from '../context/TabShellContext'

// Runs in its OWN bun process (isolated suite). Shared-process pattern from
// TabShell.scope-isolation.isolated.ts.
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

// The bridges TabShellProvider mounts are irrelevant to the tab-model
// contract under test — stub them out so the reduced tree stays minimal and
// the module graph never reaches their electronAPI surfaces. (All mocks
// register BEFORE the dynamic TabShellContext import below.)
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
mock.module('@/components/projects/projects-bus', () => ({
  activeProjectRefOf: () => null,
  clearActiveProjectIfStale: () => {},
  getActiveProjectRaw: () => null,
  setActiveProject: () => {},
  subscribeProjectDirectory: () => () => {},
  // POO-670 转派（基线红收敛 2027-01-01）：projects-bus 新增 publishProjectUpdated，partial mock 缺键＝import 绑定即崩
  publishProjectUpdated: () => {},
}))
mock.module('@/components/projects/reconcile', () => ({
  closeProjectTabForLostProject: () => {},
}))

// Fail-closed electronAPI: the reduced tree's hydration reads exactly one
// member; anything else is a fixture gap.
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    getTabBrowserApps: async () => [],
    // POO-392 fix2 (M1): TabShell now owns the menu Close Tab relay.
    onMenuCloseTab: () => () => {},
  },
})

const SCOPE = { accountId: 'acct-u4-fixture', productSpaceId: 'organization-u4' }
const WORKSPACE_ID = 'ws-u4'

// Mirror of TabShellProvider's storageScope derivation (partition + '::' +
// workspace). Kept local so a drift in the real derivation fails the tests
// loudly instead of silently reading a different key.
const storageScopeFor = (scope: typeof SCOPE) =>
  `${tabAppPartitionForScope({
    accountId: scope.accountId,
    productSpaceId: scope.productSpaceId,
    workspaceId: WORKSPACE_ID,
  })}::${WORKSPACE_ID}`

const TABS_STORAGE_KEY = `craft-tabs:${storageScopeFor(SCOPE)}`

const TICKETED_PAYMENT_TAB: TabInstance = {
  id: PAYMENT_CENTER_TAB_ID,
  appId: PAYMENT_CENTER_TAB_ID,
  type: 'webapp',
  title: '积分与用量',
  isLoading: true,
  // The kind of entry persistence must NEVER produce: a navigable /pay URL
  // with a single-use handoff ticket in the fragment.
  url: 'https://admin.example.com/pay/handoff#ticket=' + 'A'.repeat(43),
  paymentCenter: { accountId: SCOPE.accountId, productSpaceId: SCOPE.productSpaceId },
}

// Render-time probe: the LAST rendered context value of the real provider.
let captured: TabShellContextValue | null = null
let useTabShellHook!: () => TabShellContextValue
function Probe(): ReactNode {
  captured = useTabShellHook()
  return null
}

const { render, cleanup, waitFor, act } = await import('@testing-library/react')
const { TabShellProvider, useTabShell } =
  await import('../context/TabShellContext') as typeof import('../context/TabShellContext')
useTabShellHook = useTabShell

function renderShell(scope: { accountId: string; productSpaceId: string } | null) {
  return render(createElement(TabShellProvider, {
    key: scope ? `${scope.accountId}:${scope.productSpaceId}` : 'legacy',
    workspaceId: WORKSPACE_ID,
    productSpaceScope: scope,
    children: createElement(Probe),
  }))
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
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
})

describe('TabShell payment-center partition (POO-259)', () => {
  it('derives paymentCenterPartition from the SAME scope inputs as webAppPartition, in the disjoint payment namespace', async () => {
    renderShell(SCOPE)
    await waitReady()

    const expected = paymentCenterPartitionForScope({
      accountId: SCOPE.accountId,
      productSpaceId: SCOPE.productSpaceId,
      workspaceId: WORKSPACE_ID,
    })
    expect(captured!.paymentCenterPartition).toBe(expected)
    expect(captured!.paymentCenterPartition!.startsWith(PAYMENT_CENTER_PARTITION_PREFIX)).toBe(true)
    // Disjoint from the tab-app namespace by construction — the admin-origin
    // organization_session cookie must never share storage with a webapp tab.
    expect(captured!.paymentCenterPartition).not.toBe(captured!.webAppPartition)
  })

  it('answers null without a committed scope — no scope, no payment partition', async () => {
    renderShell(null)
    await waitReady()

    expect(captured!.paymentCenterPartition).toBeNull()
    expect(captured!.webAppPartition).toBeNull()
  })
})

describe('TabShell payment-center restore (POO-259 PAY-TAB-06)', () => {
  it('keeps the payment tab across restore but strips url/isLoading — a persisted ticket can never rehydrate', async () => {
    window.localStorage.setItem(TABS_STORAGE_KEY, JSON.stringify([POLO_TAB, TICKETED_PAYMENT_TAB]))

    renderShell(SCOPE)
    await waitReady()

    const restored = captured!.openTabs.find(tab => tab.id === PAYMENT_CENTER_TAB_ID)
    expect(restored).toBeDefined()
    expect(restored!.title).toBe('积分与用量')
    expect(restored!.paymentCenter).toEqual({
      accountId: SCOPE.accountId,
      productSpaceId: SCOPE.productSpaceId,
    })
    // The ephemeral/navigable state never survives the boundary.
    expect(restored!.url).toBeUndefined()
    expect(restored!.isLoading).toBeUndefined()
    expect(JSON.stringify(captured!.openTabs)).not.toContain('ticket=')
  })

  it('still drops an unknown webapp tab whose app is not installed (existing restore rule untouched)', async () => {
    window.localStorage.setItem(TABS_STORAGE_KEY, JSON.stringify([
      POLO_TAB,
      TICKETED_PAYMENT_TAB,
      { id: 'tab-web-old', appId: 'not-installed', type: 'webapp', title: '旧 App', url: 'https://old.example.com' },
    ]))

    renderShell(SCOPE)
    await waitReady()

    expect(captured!.openTabs.some(tab => tab.id === 'tab-web-old')).toBe(false)
    expect(captured!.openTabs.some(tab => tab.id === PAYMENT_CENTER_TAB_ID)).toBe(true)
  })
})

describe('TabShell payment-center persist (POO-259 PAY-TAB-06)', () => {
  it('singleton open/focus through the provider context, and persistence strips url/isLoading from the payment tab', async () => {
    renderShell(SCOPE)
    await waitReady()
    const store = getDefaultStore()

    const openScope = {
      accountId: SCOPE.accountId,
      productSpaceId: SCOPE.productSpaceId,
      workspaceId: WORKSPACE_ID,
      title: '积分与用量',
    }
    act(() => {
      store.set(openPaymentCenterTabAtom, openScope)
    })

    // Open-or-focus: exactly one payment tab, and it is the active route.
    expect(captured!.openTabs.filter(tab => tab.id === PAYMENT_CENTER_TAB_ID)).toHaveLength(1)
    expect(captured!.activeTabId).toBe(PAYMENT_CENTER_TAB_ID)
    expect(captured!.openTabs.find(tab => tab.id === PAYMENT_CENTER_TAB_ID)!.url).toBeUndefined()

    act(() => {
      // A second open must focus, not duplicate.
      store.set(openPaymentCenterTabAtom, openScope)
    })
    expect(captured!.openTabs.filter(tab => tab.id === PAYMENT_CENTER_TAB_ID)).toHaveLength(1)
    expect(captured!.activeTabId).toBe(PAYMENT_CENTER_TAB_ID)

    // A webview could have stamped navigable/loading state onto the tab while
    // it was open; persistence must strip it back off.
    act(() => {
      store.set(openTabsAtom, store.get(openTabsAtom).map(tab =>
        tab.id === PAYMENT_CENTER_TAB_ID ? { ...tab, url: TICKETED_PAYMENT_TAB.url, isLoading: true } : tab,
      ))
    })

    // The persist effect debounces 150ms.
    await waitFor(() => {
      const raw = window.localStorage.getItem(TABS_STORAGE_KEY)
      if (!raw) throw new Error('tabs not persisted yet')
      const stored = JSON.parse(raw) as TabInstance[]
      const storedPayment = stored.find(tab => tab.id === PAYMENT_CENTER_TAB_ID)
      if (!storedPayment) throw new Error('payment tab missing from persistence')
      expect(storedPayment.url).toBeUndefined()
      expect(storedPayment.isLoading).toBeUndefined()
      expect(storedPayment.paymentCenter).toEqual({
        accountId: SCOPE.accountId,
        productSpaceId: SCOPE.productSpaceId,
      })
      // The ticket never reaches storage in ANY shape.
      expect(raw).not.toContain('ticket=')
      expect(raw).not.toContain('admin.example.com')
    })
  })
})
