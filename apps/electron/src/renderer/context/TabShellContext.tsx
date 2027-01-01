import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom, useStore } from 'jotai'
import {
  activeTabAtom,
  activeTabIdAtom,
  activateTabAtom,
  closeTabAtom,
  committedSpaceKindAtom,
  installedAppsAtom,
  openAppTabAtom,
  openTabsAtom,
  reorderTabsAtom,
  setInstalledAppsAtom,
  settingsTabSubpageAtom,
  updateProjectTabSnapshotAtom,
  updateTabInfoAtom,
  visibleTabsAtom,
} from '@/atoms/tab-browser'
import { KEYS, get as getLocalStorage, set as setLocalStorage } from '@/lib/local-storage'
import { DEFAULT_SETTINGS_SUBPAGE } from '../../shared/settings-registry'
import { settingsLeaveGuardAtom } from '@/atoms/settings-navigation'
import {
  BUILTIN_APP_IDS,
  CONNECTOR_TAB_ID,
  MEMORY_TAB_ID,
  HOME_TAB_ID,
  PAYMENT_CENTER_TAB_ID,
  POLO_TAB,
  POLO_TAB_ID,
  SETTINGS_TAB_ID,
  normalizeInstalledApps,
  type AppDefinition,
  type TabInstance,
} from '../../shared/tab-browser-types'
import { useOptionalAppShellContext } from '@/context/AppShellContext'
import { useOptionalClientPage } from '@/context/ClientPageContext'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import { ProductSpaceAppLaunchBridge } from '@/components/tab-browser/ProductSpaceAppLaunchBridge'
import { GenUiAppPinBridge } from '@/components/tab-browser/GenUiAppPinBridge'
import { GenUiAppPublishBridge } from '@/components/tab-browser/GenUiAppPublishBridge'
import { GenUiAppSpaceSyncBridge } from '@/components/tab-browser/GenUiAppSpaceSyncBridge'
import { GenUiCardRegistryBridge } from '@/components/tab-browser/GenUiCardRegistryBridge'
import { GenUiCanvasBridge } from '@/components/tab-browser/GenUiCanvasBridge'
import { GENUI_PINNED_APP_ID_PREFIX } from '../../shared/types'
import { adminConsolePartitionForAccount, paymentCenterPartitionForScope, tabAppPartitionForScope } from '../../shared/tab-browser-partition'
import {
  activeProjectRefOf,
  clearActiveProjectIfStale,
  getActiveProjectRaw,
  publishProjectUpdated,
  setActiveProject,
  subscribeProjectDirectory,
} from '@/components/projects/projects-bus'
import { toLightweightProjectInput } from '@/components/projects/projects-api'
import { closeProjectTabForLostProject } from '@/components/projects/reconcile'
import { TAB_REACTIVATED_EVENT } from '@/lib/navigate'

export interface WebAppNavigationControls {
  canGoBack: boolean
  canGoForward: boolean
  isLoading: boolean
  goBack: () => void
  goForward: () => void
  reloadOrStop: () => void
}

interface TabShellContextValue {
  installedApps: AppDefinition[]
  openTabs: TabInstance[]
  /** Mounted App guests hidden by an explicit background choice. */
  backgroundTabs?: TabInstance[]
  activeTab: TabInstance
  activeTabId: string
  isReady: boolean
  activeWebAppNavigation: WebAppNavigationControls | null
  /**
   * Session partition for tab webapps, scoped to the account+ProductSpace so
   * webapp cookies/storage from one space never surface in another. Null
   * keeps the shared legacy partition (local-account windows).
   */
  webAppPartition: string | null
  /**
   * POO-259: the dedicated payment-center partition for this scope — the
   * SAME name Main re-derives from trusted state to gate the guest at
   * `will-attach-webview`. Deliberately disjoint from `webAppPartition` so
   * the admin-origin `organization_session` cookie is never shared with a
   * third-party webapp tab. Null when the scope is incomplete (the guest
   * cannot be mounted without it). Optional so existing context mocks
   * compile untouched.
   */
  paymentCenterPartition?: string | null
  /**
   * POO-326 U5: the embedded admin console partitions for this scope, per
   * side (`create-enterprise` rides the enterprise side). Derived from the
   * LIVE scope account — the SAME name Main re-derives from its trusted
   * account at `will-attach-webview`, so a tab whose `adminConsole.accountId`
   * drifted away from the live account can never mount a guest that would
   * pass the gate. Null when the scope is incomplete (the console view then
   * renders its placeholder, never the generic webapp view). Optional so
   * existing context mocks compile untouched.
   */
  adminConsolePartitionScope?: { accountId: string; enterprise: string; creator: string } | null
  activateHome: () => void
  activateTab: (tabId: string) => void
  /**
   * POO-392 U3: re-invoking the ALREADY-ACTIVE tab returns it to its own
   * starting point. Call ONLY for the current tab (the callers — TopBar's
   * strip and TabShell's ⌘-digit / ⌘⇧[ ] handlers — both guard on
   * `tabId === activeTabId`; a foreign id here is a plain activation no-op
   * per-type):
   * - `home`    → truncate the ClientPage route stack back to its home root
   *               (navigate({kind:'home'}) — the stack is reset, not popped);
   * - `settings`→ the subpage atom resets to the default category;
   * - `project` → the tab's own workspace broadcasts
   *               TAB_REACTIVATED_EVENT (`polo-ai-tab-reactivated`, detail
   *               `{ tabId }`) — the
   *               project surface owns its own "back to start" reaction (a
   *               later card wires the listener; this contract (event name +
   *               detail) is frozen here);
   * - `webapp`  → no-op (a webapp's "start" lives inside the webview).
   */
  reactivateTab: (tabId: string) => void
  openApp: (app: AppDefinition) => void
  /** Install (or update) an app in the launcher and persist it. */
  installApp: (app: AppDefinition) => Promise<void>
  closeTab: (tabId: string) => void
  registerProductSpaceTabClose?: (handler: ((tabId: string) => boolean) | null) => void
  reorderTabs: (draggedTabId: string, targetTabId: string) => void
  removeApp: (appId: string) => Promise<void>
  updateTabInfo: (update: { id: string } & Partial<Omit<TabInstance, 'id'>>) => void
  registerWebAppNavigation: (tabId: string, controls: WebAppNavigationControls | null) => void
}

/** Exported for the component playground, which mocks the context value directly. */
export const TabShellContext = createContext<TabShellContextValue | null>(null)
export type { TabShellContextValue }

interface TabShellProviderProps {
  workspaceId?: string | null
  /**
   * Verified ProductSpace scope (account + space ids). Tab and installed-app
   * persistence is partitioned by this scope: the same local Workspace
   * entered from a different ProductSpace never restores the other space's
   * tabs, URLs or app launchers. Null only for the legacy local-account
   * window, which keeps the global store.
   */
  productSpaceScope?: { accountId: string; productSpaceId: string } | null
  children: React.ReactNode
}

/**
 * POO-259 PAY-TAB-06: the payment-center tab carries NO navigable state —
 * its /pay URL and any handoff ticket are view-local only. Strip the
 * ephemeral webapp fields on BOTH boundaries (restore and persist) so a
 * ticket can never reach localStorage and a stale URL can never pre-empt
 * the entry resolution. No-op for every other tab (their `url`/`isLoading`
 * are the ordinary restoreable strip state).
 *
 * POO-326 U5: an embedded admin console tab is under the same rule (its
 * handoff landing URL carries the `#ticket` fragment) — url/isLoading are
 * stripped on BOTH boundaries too.
 *
 * POO-486 U0: the connector market tab is under the same rule —
 * `polo://connector` is a marker URL, never a real location, so the
 * ephemeral webapp fields are stripped on both boundaries too.
 */
function stripEmbeddedTabEphemeralState(tab: TabInstance): TabInstance {
  if (tab.id !== PAYMENT_CENTER_TAB_ID && tab.id !== CONNECTOR_TAB_ID && tab.id !== MEMORY_TAB_ID && !tab.adminConsole) return tab
  const { url: _url, isLoading: _isLoading, ...rest } = tab
  return rest
}

/**
 * POO-326 U5 (rule 11): 「企业管理后台」 and 「创作者中心」 tabs survive a
 * restart; the 「新建企业空间」 tab NEVER persists (a stale create flow must
 * not resurrect). The restore side drops any persisted create-enterprise tab
 * from an older snapshot; the persist side filters it before the write.
 *
 * POO-326 review fix: renamed from `isPersistedAdminConsoleTab` — the check
 * also answers TRUE for every non-admin tab (which both callers want: the
 * restore side guards it behind `tab.adminConsole`, and the persist side
 * keeps every ordinary restorable tab), so the old name claimed a narrower
 * contract than the function implements.
 */
function isRestorableTab(tab: TabInstance): boolean {
  return tab.adminConsole?.kind !== 'create-enterprise'
}

/**
 * POO-392: snapshot → restored strip. Exported pure so the settings-tab drop
 * rule below is unit-testable without mounting the provider.
 */
export function restoreTabs(rawTabs: TabInstance[], apps: AppDefinition[]): TabInstance[] {
  const appIds = new Set(apps.map((app) => app.id))
  // POO-205: the retired KB tab type fails the `webapp` check and
  // is silently dropped, so legacy persisted snapshots never restore it.
  const restored = rawTabs.filter((tab) => {
    // POO-392: the settings tab is a single-instance, non-persisted tab —
    // a legacy snapshot (or a hand-edited localStorage) must never resurrect
    // it. Both the type and the constant id are matched so a pre-POO-392
    // snapshot that carried either shape is dropped.
    if (tab.type === 'settings' || tab.id === SETTINGS_TAB_ID) return false
    if (tab.id === POLO_TAB_ID || tab.type === 'polo') return true
    // POO-205 §10: project tabs persist (title refreshes from the projects
    // list when the user re-enters; a stale title for a DELETED project is
    // harmless — the tab just sits until closed).
    if (tab.type === 'project' && tab.project?.projectId) return true
    // POO-259: the payment-center tab is a built-in singleton — it has no
    // installed-app entry, so the appId membership check below would drop
    // it. It keeps across restarts (the tab itself survives; the entry
    // resolution runs fresh on first activation).
    if (tab.id === PAYMENT_CENTER_TAB_ID) return true
    // POO-486 U0: the connector market tab is the same shape of built-in
    // singleton (constant id, marker URL) — it keeps across restarts too.
    if (tab.id === CONNECTOR_TAB_ID) return true
    // POO-260 U-C11: the memory manage page tab rides the same built-in
    // singleton shape (constant id, marker URL) — keeps across restarts.
    if (tab.id === MEMORY_TAB_ID) return true
    // POO-582 (HB-02): the brain library UI retired — a brain-library tab
    // persisted by a pre-POO-582 snapshot is dropped SILENTLY on restore
    // (upgrade cleanup; no error, no empty view). Every other tab keeps.
    if (tab.appId === 'brain-library' || tab.id === 'brain-library') return false
    // POO-326 U5 (rule 11): the two resident console tabs restore; the
    // create-enterprise tab never does.
    if (tab.adminConsole) return isRestorableTab(tab)
    if (tab.type !== 'webapp') return false
    return appIds.has(tab.appId)
  }).map(stripEmbeddedTabEphemeralState)

  const hasPolo = restored.some((tab) => tab.id === POLO_TAB_ID || tab.type === 'polo')
  return hasPolo ? restored : [POLO_TAB, ...restored]
}

export function TabShellProvider({ workspaceId, productSpaceScope, children }: TabShellProviderProps) {
  const shellContext = useOptionalAppShellContext()
  const isProductSpaceWindow = Boolean(productSpaceScope)
  const liveProductSpace = useOptionalProductSpaceContext()
  const [installedApps, setInstalledAppsState] = useAtom(installedAppsAtom)
  const [openTabs, setOpenTabs] = useAtom(openTabsAtom)
  const [activeTabId, setActiveTabId] = useAtom(activeTabIdAtom)
  const activeTab = useAtomValue(activeTabAtom)
  // POO-205 C4: the committed-space kind feeds visibleTabsAtom (the single
  // source every visible-tab consumer reads) — see CommittedSpaceKindBridge.
  const setCommittedSpaceKind = useSetAtom(committedSpaceKindAtom)
  const setInstalledApps = useSetAtom(setInstalledAppsAtom)
  const openAppTab = useSetAtom(openAppTabAtom)
  const closeTabWrite = useSetAtom(closeTabAtom)
  const activateTabWrite = useSetAtom(activateTabAtom)
  const reorderTabsWrite = useSetAtom(reorderTabsAtom)
  const updateTabInfo = useSetAtom(updateTabInfoAtom)
  const setSettingsTabSubpage = useSetAtom(settingsTabSubpageAtom)
  const [isReady, setIsReady] = useState(false)
  const [webAppNavigation, setWebAppNavigation] = useState<Record<string, WebAppNavigationControls>>({})
  const hydratedRef = useRef(false)
  const managedCloseRef = useRef<((tabId: string) => boolean) | null>(null)
  const registerProductSpaceTabClose = useCallback((handler: ((tabId: string) => boolean) | null) => { managedCloseRef.current = handler }, [])
  // POO-391 U5 seam: a registered settings leave guard intercepts the close
  // of the settings tab first — the guard owns the replay (clear itself +
  // re-invoke this closeTab) after the user confirms. Null guard → the close
  // proceeds exactly as before.
  const store = useStore()
  const closeTab = useCallback((tabId: string) => {
    if (tabId === SETTINGS_TAB_ID) {
      const guard = store.get(settingsLeaveGuardAtom)
      if (guard) {
        // Host-side backstop (POO-391 review-A M2): a throwing guard must not
        // wedge the tab close — drop the guard and proceed exactly as if it
        // had declined to hold the leave.
        try {
          guard({ kind: 'close', subpage: store.get(settingsTabSubpageAtom) })
          return
        } catch {
          store.set(settingsLeaveGuardAtom, null)
        }
      }
    }
    if (!managedCloseRef.current?.(tabId)) closeTabWrite(tabId)
  }, [closeTabWrite, store])
  // The persistence scope: account+ProductSpace first, workspace second.
  // Storage keys (tabs) and the webview partition are both derived from this
  // scope, so a space switch can never rehydrate the other space's tab
  // strip, webapp URLs or WebView state.
  const storageScope = productSpaceScope
    ? `${tabAppPartitionForScope({
        accountId: productSpaceScope.accountId,
        productSpaceId: productSpaceScope.productSpaceId,
        workspaceId: workspaceId || 'default',
      })}::${workspaceId || 'default'}`
    : (workspaceId || 'default')
  // Deterministic, Electron-safe session partition for the ProductSpace
  // scope — identical to what Main re-derives to install the webview
  // permission policy.
  const webAppPartition = productSpaceScope
    ? tabAppPartitionForScope({
        accountId: productSpaceScope.accountId,
        productSpaceId: productSpaceScope.productSpaceId,
        workspaceId: workspaceId || 'default',
      })
    : null
  // POO-259: the payment guest's dedicated partition — identical derivation
  // shape and input tuple as `webAppPartition`, disjoint prefix namespace.
  // Main re-derives the same name from its own trusted state and enforces
  // the equality at `will-attach-webview`. Null without a committed scope:
  // without it the guest can neither be mounted nor gated.
  const paymentCenterPartition = productSpaceScope
    ? paymentCenterPartitionForScope({
        accountId: productSpaceScope.accountId,
        productSpaceId: productSpaceScope.productSpaceId,
        workspaceId: workspaceId || 'default',
      })
    : null
  // POO-326 U5: the embedded admin console partitions (one per side), keyed
  // to the LIVE scope account — identical derivation Main re-does from its
  // trusted account at the gate. Null without a committed scope.
  // POO-326 review fix: memoized on the account id — the per-render object
  // literal sat in the context value's useMemo deps, so every Provider
  // render re-notified every consumer without any state change.
  const adminConsoleAccountId = productSpaceScope?.accountId ?? null
  const adminConsolePartitionScope = useMemo(() => (
    adminConsoleAccountId
      ? {
        accountId: adminConsoleAccountId,
        enterprise: adminConsolePartitionForAccount(adminConsoleAccountId, 'enterprise'),
        creator: adminConsolePartitionForAccount(adminConsoleAccountId, 'creator'),
      }
      : null
  ), [adminConsoleAccountId])

  useEffect(() => {
    let cancelled = false

    async function hydrate() {
      // The Main side derives the installed-apps partition from trusted
      // state (account + fence + window workspace) — the renderer never
      // names the scope.
      // ProductSpace member windows never hydrate the legacy External App
      // sideload store. Keeping the old records on disk is migration-safe,
      // but they cannot restore a launcher or tab and bypass the Catalog.
      // POO-154: the pinned canvas apps (gen-ui-app-*) are the one exception
      // — they are session-local artifacts the user pinned themselves, not
      // sideloaded works, and their Home entry must survive a restart or the
      // pinned tab becomes permanently unreachable after it is closed.
      const persistedApps = await window.electronAPI.getTabBrowserApps().catch(() => [])
      const apps = normalizeInstalledApps(
        isProductSpaceWindow
          ? persistedApps.filter((app) => app.id.startsWith(GENUI_PINNED_APP_ID_PREFIX))
          : persistedApps,
      )
      if (cancelled) return

      const rawTabs = getLocalStorage<TabInstance[]>(KEYS.tabs, [POLO_TAB], storageScope)
      const tabs = restoreTabs(rawTabs, apps)
      setInstalledApps(apps)
      setOpenTabs(tabs)
      // POO-392 复查 A4: the settings category is session state of ONE scope —
      // a fresh hydrate (account/ProductSpace remount) resets it to the
      // default, so the new scope never inherits the previous scope's
      // category. Matches restoreTabs dropping the settings tab itself.
      setSettingsTabSubpage(DEFAULT_SETTINGS_SUBPAGE)
      setActiveTabId(HOME_TAB_ID)
      hydratedRef.current = true
      setIsReady(true)
    }

    void hydrate()
    return () => {
      cancelled = true
    }
  }, [isProductSpaceWindow, setActiveTabId, setInstalledApps, setOpenTabs, setSettingsTabSubpage, storageScope])

  useEffect(() => {
    if (!hydratedRef.current) return
    const timer = window.setTimeout(() => {
      setLocalStorage(
        KEYS.tabs,
        openTabs
          .filter(tab => !tab.productSpaceApp)
          // POO-326 U5 (rule 11): the create-enterprise console tab is never
          // written — any failure mid-write can never park it on disk.
          .filter(isRestorableTab)
          // POO-392: the settings tab is a single-instance, non-persisted tab
          // (its whole state is the settingsTabSubpageAtom) — it is never
          // written, so a restart always lands without it.
          .filter(tab => tab.type !== 'settings')
          .map(stripEmbeddedTabEphemeralState),
        storageScope,
      )
    }, 150)
    return () => window.clearTimeout(timer)
  }, [openTabs, storageScope])

  // POO-205 C4 (A): the committed space kind is an ATOM input, not a prop —
  // TopBar/TabShell/NavigationContext and the tab atoms themselves all read
  // the same single source (visibleTabsAtom), the same way
  // ProjectTabActiveProjectBridge publishes the active project. Null outside
  // a committed space → every kind-gated behavior fails open to the
  // uncommitted layout (the Polo assistant tab stays available).
  const committedSpaceKind = liveProductSpace?.activeProductSpace?.kind ?? null
  useEffect(() => {
    setCommittedSpaceKind(committedSpaceKind)
    return () => { setCommittedSpaceKind(null) }
  }, [committedSpaceKind, setCommittedSpaceKind])

  // POO-205 C4 (A) guard, POO-269 D9: in ANY committed space the Polo tab
  // must never be the active tab — it is hidden from the strip, so "active"
  // would mean an invisible surface with a home-scope route. This is the
  // catch-all for any entry the visible-tab rewire below cannot see (stray
  // deep links, a stale snapshot restore); legit entries no longer produce
  // this state. Only an uncommitted space (null) keeps the Polo tab.
  useEffect(() => {
    if (committedSpaceKind !== null && activeTabId === POLO_TAB_ID) {
      setActiveTabId(HOME_TAB_ID)
    }
  }, [committedSpaceKind, activeTabId, setActiveTabId])

  const persistApps = useCallback(async (apps: AppDefinition[]) => {
    const normalized = normalizeInstalledApps(apps)
    setInstalledAppsState(normalized)
    await window.electronAPI.saveTabBrowserApps(
      normalized.filter((app) => !BUILTIN_APP_IDS.has(app.id)),
    )
  }, [setInstalledAppsState])

  const removeApp = useCallback(async (appId: string) => {
    if (BUILTIN_APP_IDS.has(appId)) return
    await persistApps(installedApps.filter((app) => app.id !== appId))
    setOpenTabs((tabs) => tabs.filter((tab) => tab.appId !== appId))
    if (openTabs.some((tab) => tab.appId === appId && tab.id === activeTabId)) {
      setActiveTabId(HOME_TAB_ID)
    }
  }, [activeTabId, installedApps, openTabs, persistApps, setActiveTabId, setOpenTabs])

  // Install a new launcher app or update one with the same id in place (a
  // re-pinned canvas app at a newer version rewrites its entry).
  const installApp = useCallback(async (app: AppDefinition) => {
    const existing = installedApps.some((candidate) => candidate.id === app.id)
    await persistApps(
      existing
        ? installedApps.map((candidate) => (candidate.id === app.id ? app : candidate))
        : [...installedApps, app],
    )
  }, [installedApps, persistApps])

  const registerWebAppNavigation = useCallback((tabId: string, controls: WebAppNavigationControls | null) => {
    setWebAppNavigation((current) => {
      if (!controls) {
        if (!current[tabId]) return current
        const next = { ...current }
        delete next[tabId]
        return next
      }
      if (current[tabId] === controls) return current
      return { ...current, [tabId]: controls }
    })
  }, [])

  // POO-392 U3: the ClientPage navigate is read through a ref so the shell's
  // memoized context value never depends on the client-page VALUE (which
  // changes on every home-route navigation and would re-render every context
  // consumer). Provider order guarantees the context exists here
  // (ClientPageProvider wraps TabShellProvider in App.tsx); isolated test
  // mounts without it degrade to null → no truncation.
  const clientPage = useOptionalClientPage()
  const clientPageNavigateRef = useRef(clientPage?.navigate ?? null)
  // POO-392 fix2 (C2): the ref used to be synced during RENDER (a render-phase
  // side effect); it now syncs in an effect so the mutation stays after commit.
  useEffect(() => {
    clientPageNavigateRef.current = clientPage?.navigate ?? null
  })

  /**
   * POO-392 U3: see the interface contract above. Plain `activateTab` for any
   * id this function has no reactivate semantics for (defensive — the
   * callers only ever pass the current tab).
   */
  const reactivateTab = useCallback((tabId: string) => {
    if (tabId === HOME_TAB_ID) {
      activateTabWrite(HOME_TAB_ID)
      // navigate({kind:'home'}) truncates the route stack to its root — the
      // tab's own starting point — and is a no-op when already at the root.
      clientPageNavigateRef.current?.({ kind: 'home' })
      return
    }
    const tabType = openTabs.find((tab) => tab.id === tabId)?.type
    if (tabType === 'settings') {
      activateTabWrite(tabId)
      setSettingsTabSubpage(DEFAULT_SETTINGS_SUBPAGE)
      return
    }
    if (tabType === 'project') {
      activateTabWrite(tabId)
      // Contract (frozen, consumed by a later card): the project workspace
      // listens on TAB_REACTIVATED_EVENT and returns its own surface to
      // its starting point. The tab id rides the detail so a multi-project
      // listener can ignore foreign reactivations.
      window.dispatchEvent(new CustomEvent(TAB_REACTIVATED_EVENT, { detail: { tabId } }))
      return
    }
    // `webapp` (and anything unknown): a webapp's starting point lives inside
    // the webview — re-clicking its tab is just an activation.
    activateTabWrite(tabId)
  }, [activateTabWrite, openTabs, setSettingsTabSubpage])

  // Generation-bound runtime tabs never surface during a context transition,
  // even before passive hydration or while a late start is settling.
  const tabIsCurrent = (tab: TabInstance) => !tab.productSpaceApp || Boolean(liveProductSpace
    && tab.productSpaceApp.accountId === liveProductSpace.accountId
    && tab.productSpaceApp.productSpaceId === liveProductSpace.activeProductSpaceId
    && tab.productSpaceApp.contextVersion === liveProductSpace.contextVersion)
  const currentTabs = useMemo(() => openTabs.filter(tabIsCurrent), [openTabs, liveProductSpace])
  const visibleTabs = useMemo(() => currentTabs.filter(tab => !tab.background), [currentTabs])
  const backgroundTabs = useMemo(() => currentTabs.filter(tab => tab.background), [currentTabs])
  // POO-205 C4 (A), POO-269 D9: the context's openTabs is the SPACE-VISIBLE
  // list — the retired Polo tab drops out in ANY committed space (personal
  // and enterprise alike), so the strip, ⌘-digit / ⌘⇧[ ] mapping and
  // drag-reorder all read one consistent surface. (The TabContent mounting
  // and persistence keep reading the atoms directly.) Only an uncommitted
  // space (null) keeps the full list.
  const spaceVisibleTabs = useMemo(
    () => (committedSpaceKind !== null ? visibleTabs.filter(tab => tab.type !== 'polo') : visibleTabs),
    [visibleTabs, committedSpaceKind],
  )
  const visibleActiveTab = activeTab && tabIsCurrent(activeTab) && !activeTab.background ? activeTab : null
  // While the guard effect snaps the active id back to Home, context readers
  // already see Home — one render of an invisible-active Polo tab is too many.
  const poloActiveInCommittedSpace = committedSpaceKind !== null && activeTabId === POLO_TAB_ID
  const contextActiveTab = poloActiveInCommittedSpace
    ? { id: HOME_TAB_ID, appId: HOME_TAB_ID, type: 'home' as const, title: 'Home' }
    : (visibleActiveTab ?? { id: HOME_TAB_ID, appId: HOME_TAB_ID, type: 'home' as const, title: 'Home' })
  const contextActiveTabId = poloActiveInCommittedSpace
    ? HOME_TAB_ID
    : (visibleActiveTab ? activeTabId : HOME_TAB_ID)
  const activeWebAppNavigation =
    visibleActiveTab?.type === 'webapp'
      ? webAppNavigation[visibleActiveTab.id] ?? null
      : null

  const value = useMemo<TabShellContextValue>(() => ({
    installedApps,
    openTabs: spaceVisibleTabs,
    backgroundTabs,
    activeTab: contextActiveTab,
    activeTabId: contextActiveTabId,
    isReady,
    activeWebAppNavigation,
    webAppPartition,
    paymentCenterPartition,
    adminConsolePartitionScope,
    activateHome: () => {
      // POO-392 U3: activating Home is ALSO a return to Home's starting
      // point — the ClientPage route stack truncates back to its root, so
      // ⌘1 / ⌘⇧[ ] and the TopBar home-tab click all land on the same
      // "home from the top" surface a click on the already-active Home tab
      // gives. (POO-393 U2: the POO-301 project corner 返回首页 button that
      // once rode this list is retired.)
      activateTabWrite(HOME_TAB_ID)
      clientPageNavigateRef.current?.({ kind: 'home' })
    },
    activateTab: activateTabWrite,
    reactivateTab,
    openApp: openAppTab,
    installApp,
    closeTab,
    registerProductSpaceTabClose,
    reorderTabs: (draggedTabId, targetTabId) => {
      if (draggedTabId === targetTabId || targetTabId === POLO_TAB_ID) return
      const draggedIndex = openTabs.findIndex((tab) => tab.id === draggedTabId)
      const targetIndex = openTabs.findIndex((tab) => tab.id === targetTabId)
      if (draggedIndex < 0 || targetIndex < 0) return
      const nextTabs = [...openTabs]
      const [dragged] = nextTabs.splice(draggedIndex, 1)
      nextTabs.splice(targetIndex, 0, dragged)
      reorderTabsWrite(nextTabs)
    },
    removeApp,
    updateTabInfo,
    registerWebAppNavigation,
  }), [
    contextActiveTab,
    contextActiveTabId,
    spaceVisibleTabs,
    backgroundTabs,
    activeTabId,
    activeWebAppNavigation,
    activateTabWrite,
    reactivateTab,
    closeTab,
    installApp,
    registerProductSpaceTabClose,
    installedApps,
    isReady,
    openAppTab,
    openTabs,
    reorderTabsWrite,
    removeApp,
    registerWebAppNavigation,
    updateTabInfo,
    webAppPartition,
    paymentCenterPartition,
    adminConsolePartitionScope,
  ])

  return (
    <TabShellContext.Provider value={value}>
      {liveProductSpace && <ProductSpaceAppLaunchBridge />}
      {liveProductSpace && <ProjectTabActiveProjectBridge scope={{ accountId: liveProductSpace.accountId, productSpaceId: liveProductSpace.activeProductSpaceId }} />}
      {/* POO-670 C3 (r2.1): the tab-sync bridge's directory re-read needs the
          org envelope — the enterprise id rides the mount point scope. */}
      {liveProductSpace && <ProjectDirectoryTabSyncBridge scope={{
        accountId: liveProductSpace.accountId,
        productSpaceId: liveProductSpace.activeProductSpaceId,
        ...(liveProductSpace.activeProductSpace?.kind === 'enterprise' && liveProductSpace.activeProductSpace.enterpriseId
          ? { organizationEnterpriseId: liveProductSpace.activeProductSpace.enterpriseId }
          : {}),
      }} />}
      <GenUiAppPinBridge />
      <GenUiAppPublishBridge />
      <GenUiAppSpaceSyncBridge />
      <GenUiCardRegistryBridge />
      <GenUiCanvasBridge onPresented={shellContext?.onHideFilePreview} />
      {children}
    </TabShellContext.Provider>
  )
}

/**
 * POO-205 Spec §10: the ACTIVE TAB drives the renderer-wide active project.
 * Activating a `project` tab publishes its project (the conversation layout
 * and zero-write first sends bind to it); activating any other tab clears
 * the binding, so "新建会话" can never attach a project the user navigated
 * away from. The host hygiene (clearActiveProjectIfStale) stays as the
 * scope-drift backstop.
 */
function ProjectTabActiveProjectBridge({ scope }: { scope: { accountId: string; productSpaceId: string } }) {
  const activeTab = useAtomValue(activeTabAtom)
  useEffect(() => {
    if (activeTab?.type === 'project' && activeTab.project) {
      const project = activeTab.project
      setActiveProject({
        accountId: scope.accountId,
        organizationProductSpaceId: scope.productSpaceId,
        // POO-269 D11: a personal project's tab payload carries no enterprise
        // id — the ref omits the key rather than writing a fake value.
        ...(project.organizationEnterpriseId !== undefined
          ? { organizationEnterpriseId: project.organizationEnterpriseId }
          : {}),
        projectId: project.projectId,
        name: project.name,
        ...(project.purpose ? { purpose: project.purpose } : {}),
        ...(project.instructions ? { instructions: project.instructions } : {}),
        // POL-379 (POO-358): the tab payload's policy (可空) reaches the ref —
        // without this, the tab-driven republication erased the key that
        // enterProjectLightweight had just published, and the settings view
        // fell back to its unknown-policy posture on every tab activation.
        ...(project.fileEditPolicy !== undefined
          ? { fileEditPolicy: project.fileEditPolicy }
          : {}),
        myRole: project.myRole,
      })
      return
    }
    // Non-project tab: clear only what a project tab set (same scope) —
    // enterProjectLightweight's eager pre-navigation binding is replaced by
    // this authoritative tab-driven value.
    if (getActiveProjectRaw()) setActiveProject(null)
    else clearActiveProjectIfStale(scope.accountId, scope.productSpaceId)
  }, [activeTab, scope.accountId, scope.productSpaceId])
  return null
}

/**
 * POO-205 C9 (R12): a project DIRECTORY event keeps the open project tabs
 * and the active-project ref consistent with the freshest directory facts.
 *
 * - `updated` (a settings save landed): every ALREADY-OPEN tab carrying that
 *   project refreshes its snapshot + strip title (updateProjectTabSnapshot —
 *   never opens a tab, never moves focus). When the project is also the
 *   ACTIVE project, the bus ref is swapped for the fresh one so the C8
 *   sidebar header re-renders without a tab switch.
 * - `removed`: the lost-project closing move (close + toast + last-selected
 *   cleanup). The list reconciliation closes tabs itself; this branch backs
 *   any direct publisher of the event.
 * - POO-670 C3 (patch 34 + r2.1): `directory_changed` (a server-side
 *   projectMembers:changed mutation, CLI/chat driven) names projectIds —
 *   ONE pmListProjects re-read, then a `publishProjectUpdated` per id HIT,
 *   so already-open tab titles / purposes / policies follow a CLI rename.
 *   The read needs the org envelope (r2.1: this bridge's scope carries
 *   organizationEnterpriseId from the mount point); a failed read is silent
 *   — the home grid's own re-read stays the directory authority.
 *
 * Scope-stamped like ProjectTabActiveProjectBridge: the swap publishes under
 * THIS account + committed space only.
 */
function ProjectDirectoryTabSyncBridge({ scope }: { scope: { accountId: string; productSpaceId: string; organizationEnterpriseId?: string } }) {
  const store = useStore()
  useEffect(() => subscribeProjectDirectory((event) => {
    if (event.type === 'updated') {
      const fresh = event.project
      const changed = store.set(updateProjectTabSnapshotAtom, {
        projectId: fresh.id,
        name: fresh.name,
        ...(fresh.purpose !== undefined ? { purpose: fresh.purpose } : {}),
        ...(fresh.instructions !== undefined ? { instructions: fresh.instructions } : {}),
        // POO-269 D11: absent for a personal project — never written as a
        // fake/empty value.
        ...(fresh.organizationEnterpriseId !== undefined
          ? { organizationEnterpriseId: fresh.organizationEnterpriseId }
          : {}),
        // POL-379 (POO-358): a settings save that changed ONLY the file edit
        // policy must still refresh the tab snapshot and the active ref.
        ...(fresh.fileEditPolicy !== undefined
          ? { fileEditPolicy: fresh.fileEditPolicy }
          : {}),
        organizationProductSpaceId: fresh.organizationProductSpaceId,
        myRole: fresh.myRole,
      })
      if (changed && getActiveProjectRaw()?.projectId === fresh.id) {
        setActiveProject(activeProjectRefOf(scope.accountId, fresh))
      }
      return
    }
    if (event.type === 'directory_changed') {
      // Nothing to reconcile without ids (a member-only push still named
      // rows; an empty id list has no tab to refresh) — the home grid's own
      // re-read covers the rest.
      if (event.projectIds.length === 0) return
      // POO-269 U7a: the strict wire union — the org branch MUST carry the
      // enterprise id and the personal branch must NOT carry the key. A
      // personal-space bridge has no enterprise id, so it reads the personal
      // branch; a member-roster push can only exist in an enterprise space,
      // so a personal read simply won't hit those rows.
      const listInput = 'organizationEnterpriseId' in scope && scope.organizationEnterpriseId
        ? { accountId: scope.accountId, productSpaceId: scope.productSpaceId, organizationEnterpriseId: scope.organizationEnterpriseId }
        : { accountId: scope.accountId, productSpaceId: scope.productSpaceId }
      const wanted = new Set(event.projectIds)
      window.electronAPI.pmListProjects(listInput)
        .then((response) => {
          for (const row of response.projects) {
            if (!wanted.has(row.id)) continue
            // publishProjectUpdated runs the same tab-snapshot + active-ref
            // swap as the `updated` branch above (re-entry through the bus).
            publishProjectUpdated(toLightweightProjectInput(row, scope.productSpaceId))
          }
        })
        .catch(() => {
          // The re-read failed — leave the tabs as they are; the next
          // directory event or remount re-reads.
        })
      return
    }
    closeProjectTabForLostProject(store, {
      projectId: event.projectId,
      // The last-selected cleanup is workspace-keyed and the event carries no
      // workspace; the list reconciliation (which knows the workspace) is the
      // path that normally fires. Tab close + toast stay correct here.
    })
  }), [store, scope.accountId, scope.productSpaceId, scope.organizationEnterpriseId])
  return null
}

export function useTabShell() {
  const value = useContext(TabShellContext)
  if (!value) {
    throw new Error('useTabShell must be used within TabShellProvider')
  }
  return value
}

/**
 * POO-249 PROJ-UI-05: the non-throwing reader for hosts that legitimately run
 * OUTSIDE a TabShellProvider (isolated component tests, embedded surfaces).
 * Returns `null` without a provider so consumers like PanelSlot degrade to
 * their plain behavior (close the panel) instead of crashing.
 */
export function useOptionalTabShell(): TabShellContextValue | null {
  return useContext(TabShellContext)
}
