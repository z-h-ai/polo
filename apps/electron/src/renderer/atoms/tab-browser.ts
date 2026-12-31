import { atom } from 'jotai'
import {
  adminConsoleTabId,
  CONNECTOR_APP_ID,
  CONNECTOR_TAB,
  CONNECTOR_TAB_ID,
  MEMORY_TAB,
  MEMORY_TAB_ID,
  createTabId,
  HOME_TAB_ID,
  normalizeInstalledApps,
  PAYMENT_CENTER_TAB_ID,
  POLO_APP_ID,
  POLO_TAB,
  POLO_TAB_ID,
  projectTabId,
  SETTINGS_TAB,
  SETTINGS_TAB_ID,
  type AdminConsoleTabKind,
  type AppDefinition,
  type TabInstance,
} from '../../shared/tab-browser-types'
import { DEFAULT_SETTINGS_SUBPAGE, type SettingsSubpage } from '../../shared/settings-registry'
import { resolveRenderableSettingsSubpage } from '../../shared/menu-schema'
import type { ConnectorId } from '@polo-ai/shared/connectors'
import { settingsRevealAtom } from './settings-navigation'

export const installedAppsAtom = atom<AppDefinition[]>(normalizeInstalledApps([]))

export const openTabsAtom = atom<TabInstance[]>([POLO_TAB])

/** POO-205 C4: the committed ProductSpace kind ('personal' | 'enterprise'),
 * published by TabShellProvider's bridge from the ProductSpaceContext. Null
 * outside a committed space (legacy local-account windows, pre-hydration):
 * every kind-gated behavior fails OPEN to the uncommitted layout. */
export const committedSpaceKindAtom = atom<'personal' | 'enterprise' | null>(null)

export const activeTabIdAtom = atom<string>(HOME_TAB_ID)

/**
 * POO-392: the selected Polo-scope category inside the singleton settings tab.
 * Lives OUTSIDE the tab model (which stays a bare SETTINGS_TAB) so the whole
 * settings state is this atom + the tab's presence in openTabsAtom. It
 * survives tab switches (going home and back keeps the category); it is
 * reset to the default on every scope (re)hydration — TabShellProvider's
 * hydrate() writes it back — so an account/ProductSpace switch never
 * inherits the previous scope's category.
 */
export const settingsTabSubpageAtom = atom<SettingsSubpage>(DEFAULT_SETTINGS_SUBPAGE)

/**
 * POO-392: the last active NON-settings tab id — the toggle memory. ⌘, with
 * the settings tab already active hands focus back here (open intent always
 * lands on the settings tab; only the explicit toggle intent retreats).
 */
export const lastNonSettingsTabIdAtom = atom<string>(HOME_TAB_ID)

/**
 * POO-205 C4 (R4): the SINGLE source of "which tabs exist" for the strip,
 * ⌘-digit / ⌘⇧[ ] cycling and close-tab fallbacks. In ANY committed space
 * (POO-269 D9: personal and enterprise alike) the Polo tab retires — chat
 * lives only inside project tabs. It stays in openTabsAtom (persistence,
 * TabContent mounting and the uncommitted null layout all still need it) but
 * every visible-tab consumer reads through this atom. Only an uncommitted
 * space (null: local-account windows, CLI, pre-hydration) keeps the full
 * list.
 */
export const visibleTabsAtom = atom<TabInstance[]>((get) => {
  const tabs = get(openTabsAtom)
  if (get(committedSpaceKindAtom) === null) return tabs
  return tabs.filter((tab) => tab.type !== 'polo')
})

export const activeTabAtom = atom<TabInstance | null>((get) => {
  const activeTabId = get(activeTabIdAtom)
  if (activeTabId === HOME_TAB_ID) {
    return {
      id: HOME_TAB_ID,
      appId: HOME_TAB_ID,
      type: 'home',
      title: 'Home',
    }
  }
  return get(openTabsAtom).find((tab) => tab.id === activeTabId) ?? null
})

export const setInstalledAppsAtom = atom(null, (_get, set, apps: AppDefinition[]) => {
  set(installedAppsAtom, normalizeInstalledApps(apps))
})

/** POO-205 Spec §10: open-or-focus the tab hosting ONE project. Entering a
 * project never routes the Polo tab and never opens a drawer — the tab itself
 * (title = project name) is the project's assistant workspace. Idempotent per
 * projectId; re-entering refreshes the carried identity (name/purpose may
 * have been edited) and focuses the existing tab. */
export const openProjectTabAtom = atom(
  null,
  (get, set, project: NonNullable<TabInstance['project']>) => {
    const tabId = projectTabId(project.projectId)
    const tabs = get(openTabsAtom)
    const existing = tabs.find((tab) => tab.id === tabId)
    if (existing) {
      if (existing.title !== project.name
        || existing.project?.purpose !== project.purpose
        || existing.project?.instructions !== project.instructions
        // POL-379 (POO-358): a policy-only re-enter (a directory refresh
        // between two entries) must still refresh the carried snapshot —
        // same discipline as updateProjectTabSnapshotAtom below.
        || existing.project?.fileEditPolicy !== project.fileEditPolicy) {
        set(openTabsAtom, tabs.map(tab => (
          tab.id === tabId ? { ...tab, title: project.name, project } : tab
        )))
      }
    } else {
      const tab: TabInstance = {
        id: tabId,
        appId: tabId,
        type: 'project',
        title: project.name,
        project,
      }
      // POO-205 C4 (R6): a new project tab APPENDS — the ⌘-digit mapping is
      // [Home, ...visible tabs], so inserting after the (committed-space
      // invisible, POO-269 D9) Polo tab would silently renumber the user's
      // tabs mid-session.
      set(openTabsAtom, [...tabs, tab])
    }
    set(activeTabIdAtom, tabId)
  },
)

/** POO-205 C9 (R12): refresh an ALREADY-OPEN project tab's carried snapshot
 * (title included) from a fresh directory read — the openProjectTabAtom
 * comparison, WITHOUT activation or creation: a closed project tab is never
 * reopened by a settings save, and the strip focus never moves. Answers
 * whether anything changed (no-op saves write nothing, so the persistence
 * effect and the strip stay quiet). */
export const updateProjectTabSnapshotAtom = atom(
  null,
  (get, set, project: NonNullable<TabInstance['project']>): boolean => {
    const tabId = projectTabId(project.projectId)
    const tabs = get(openTabsAtom)
    const existing = tabs.find((tab) => tab.id === tabId)
    if (!existing) return false
    if (existing.title === project.name
      && existing.project?.purpose === project.purpose
      && existing.project?.instructions === project.instructions
      // POL-379 (POO-358): a policy-only change still refreshes the tab.
      && existing.project?.fileEditPolicy === project.fileEditPolicy) return false
    set(openTabsAtom, tabs.map(tab => (
      tab.id === tabId ? { ...tab, title: project.name, project } : tab
    )))
    return true
  },
)

/**
 * POO-486 U0: open-or-focus the singleton connector market tab (「连接器」).
 * Same singleton pattern as the payment/settings tabs — the constant id
 * (`CONNECTOR_TAB_ID`) plus the scope-keyed TabShellProvider make the tab a
 * per-scope singleton: re-opening focuses the existing tab instead of
 * stacking a duplicate. The tab persists across restarts (restore keeps it,
 * 随 paymentCenter); its whole content state lives in the connectors
 * RPC/store, so the tab model carries nothing else.
 */
export const openConnectorTabAtom = atom(
  null,
  (get, set, options?: { focusConnectorId?: ConnectorId }) => {
    if (!get(openTabsAtom).some((tab) => tab.id === CONNECTOR_TAB_ID)) {
      // Append like every other tab (POO-205 C4 R6: the ⌘-digit mapping is
      // [Home, ...visible tabs] and must not renumber mid-session).
      set(openTabsAtom, [...get(openTabsAtom), CONNECTOR_TAB])
    }
    set(activeTabIdAtom, CONNECTOR_TAB_ID)
    // POO-512 U3 (PAGE-06 「去连接」): optionally steer the market view to
    // ONE connector card — it scrolls that card into view and moves keyboard
    // focus to it. No options → behavior is byte-identical to before.
    if (options?.focusConnectorId) {
      set(requestConnectorFocusAtom, options.focusConnectorId)
    }
  },
)

/**
 * POO-260 U-C11: the singleton memory manage page tab (constant id
 * `MEMORY_TAB_ID`; `polo://memory` is a marker URL, never a webview
 * location). Re-entering focuses the existing tab instead of stacking a
 * duplicate; the tab persists across restarts like the connector's.
 */
export const openMemoryTabAtom = atom(
  null,
  (get, set) => {
    if (!get(openTabsAtom).some((tab) => tab.id === MEMORY_TAB_ID)) {
      // Append like every other tab (the ⌘-digit mapping must not renumber
      // mid-session — same rule as the connector above).
      set(openTabsAtom, [...get(openTabsAtom), MEMORY_TAB])
    }
    set(activeTabIdAtom, MEMORY_TAB_ID)
  },
)

/**
 * POO-512 U2: focus ONE connector card on the connectors page. The signal
 * carries the target id plus a monotonic seq so re-focusing the SAME
 * connector still fires the view's scroll+focus effect (id alone would
 * compare equal and skip). Producers set it after opening the tab (U3 adds
 * the openConnectorTabAtom parameter); the market view reacts by scrolling
 * the card into view and moving keyboard focus to it.
 */
export interface ConnectorFocusSignal {
  connectorId: string
  seq: number
}
export const connectorFocusAtom = atom<ConnectorFocusSignal>({ connectorId: '', seq: 0 })
export const requestConnectorFocusAtom = atom(
  null,
  (get, set, connectorId: string) => {
    const current = get(connectorFocusAtom)
    set(connectorFocusAtom, { connectorId, seq: current.seq + 1 })
  },
)

export const openAppTabAtom = atom(
  null,
  (get, set, app: AppDefinition) => {
    if (app.id === POLO_APP_ID) {
      const tabs = get(openTabsAtom)
      if (!tabs.some((tab) => tab.id === POLO_TAB_ID)) {
        set(openTabsAtom, [POLO_TAB, ...tabs])
      }
      set(activeTabIdAtom, POLO_TAB_ID)
      return
    }

    // POO-486 U0: the connector market builtin must never ride the generic
    // webapp path — `polo://connector` is a marker URL, not a webview
    // location. Delegate to the singleton connector tab.
    if (app.id === CONNECTOR_APP_ID) {
      set(openConnectorTabAtom)
      return
    }

    // POO-582 (HB-03): the retired brain library built-in's old id/URL is an
    // upgrade no-op — a stale open request (a stale persisted app record
    // replayed through HomePage's openApp(localApp), or hand-edited storage;
    // the system-level `polo://brain-library` deep link fails closed in the
    // main process and never reaches this atom) must never ride the generic
    // webapp path and point a webview at the `polo://brain-library` marker.
    // Silently ignore; no tab, no error.
    if (app.id === 'brain-library' || app.url === 'polo://brain-library') return

    const existing = get(openTabsAtom).find((tab) => tab.appId === app.id)
    if (existing) {
      set(openTabsAtom, get(openTabsAtom).map(tab => (
        tab.id === existing.id
          ? {
              ...tab,
              title: app.name,
              favicon: app.iconUrl ?? tab.favicon,
              url: app.url,
            }
          : tab
      )))
      set(activeTabIdAtom, existing.id)
      return
    }

    const tab: TabInstance = {
      id: createTabId('webapp'),
      appId: app.id,
      type: 'webapp',
      title: app.name,
      favicon: app.iconUrl,
      url: app.url,
      isLoading: false,
    }
    set(openTabsAtom, [...get(openTabsAtom), tab])
    set(activeTabIdAtom, tab.id)
  },
)

/**
 * POO-259: open-or-focus the embedded payment center (「积分与用量」) as a
 * Polo tab. Same singleton pattern as openProjectTabAtom/openAppTabAtom —
 * the constant id (`PAYMENT_CENTER_TAB_ID`) plus the scope-keyed
 * TabShellProvider make the tab a per-scope singleton: re-opening focuses
 * the existing tab instead of stacking a duplicate.
 *
 * SECURITY: the /pay URL and any handoff ticket are NEVER written here.
 * The tab model carries only the non-secret scope identity
 * (`paymentCenter: { accountId, productSpaceId }`); the entry resolution
 * and the ticket stay view-local state (PaymentCenterView), so nothing
 * sensitive can reach persistence or logs through the tab model.
 */
export const openPaymentCenterTabAtom = atom(
  null,
  (get, set, scope: {
    accountId: string
    productSpaceId: string
    /** Accepted for call-site symmetry with the partition derivation; the
     * U2 tab contract carries only account+ProductSpace, so this field is
     * not written onto the tab. */
    workspaceId: string
    title: string
  }) => {
    const tabs = get(openTabsAtom)
    const existing = tabs.find((tab) => tab.id === PAYMENT_CENTER_TAB_ID)
    if (existing) {
      // Already open (for this provider scope): just activate. The carried
      // snapshot is left untouched — refresh is the view's business.
      set(activeTabIdAtom, PAYMENT_CENTER_TAB_ID)
      return
    }
    const tab: TabInstance = {
      id: PAYMENT_CENTER_TAB_ID,
      appId: PAYMENT_CENTER_TAB_ID,
      type: 'webapp',
      title: scope.title,
      isLoading: false,
      paymentCenter: {
        accountId: scope.accountId,
        productSpaceId: scope.productSpaceId,
      },
    }
    // Append like every other tab (POO-205 C4 R6: the ⌘-digit mapping is
    // [Home, ...visible tabs] and must not renumber mid-session).
    set(openTabsAtom, [...tabs, tab])
    set(activeTabIdAtom, PAYMENT_CENTER_TAB_ID)
  },
)

/**
 * POO-326 U5: open-or-focus an embedded admin console tab (「企业管理后台」 /
 * 「创作者中心」 / 「新建企业空间」). Same singleton pattern as the payment
 * tab: the constant per-kind id plus the scope-keyed TabShellProvider make
 * each kind a per-scope singleton — re-opening focuses the existing tab.
 *
 * SECURITY (contract §2): the tab model carries ONLY the non-secret account
 * identity and the kind. The handoff landing URL and its `#ticket` fragment
 * are view-local state — never an atom field, never localStorage, never a
 * log line. The visible entries and the entry resolution arrive with a later
 * POO-326 unit; nothing calls this atom yet.
 */
export const openAdminConsoleTabAtom = atom(
  null,
  (get, set, scope: {
    accountId: string
    kind: AdminConsoleTabKind
    /** Display title for the freshly created tab; restored tabs re-resolve
     * the title at render time (localizedTabTitle). */
    title: string
  }) => {
    const tabId = adminConsoleTabId(scope.kind)
    const tabs = get(openTabsAtom)
    const existing = tabs.find((tab) => tab.id === tabId)
    if (existing) {
      // Already open: just activate — never stack a duplicate, never refresh
      // the carried snapshot (the view owns entry resolution).
      set(activeTabIdAtom, tabId)
      return
    }
    const tab: TabInstance = {
      id: tabId,
      appId: tabId,
      type: 'webapp',
      title: scope.title,
      isLoading: false,
      adminConsole: {
        accountId: scope.accountId,
        kind: scope.kind,
      },
    }
    // Append like every other tab (POO-205 C4 R6: the ⌘-digit mapping is
    // [Home, ...visible tabs] and must not renumber mid-session).
    set(openTabsAtom, [...tabs, tab])
    set(activeTabIdAtom, tabId)
  },
)

/**
 * POO-392: open-or-focus the singleton settings tab (「设置」), optionally
 * re-pointing its category first. Same singleton pattern as
 * openProjectTabAtom/openAppTabAtom — the constant id (`SETTINGS_TAB_ID`)
 * makes re-opening focus the existing tab instead of stacking a duplicate.
 * An omitted/undefined subpage keeps the tab's current category (so a bare
 * ⌘, never resets the user's place); the tab never persists (see
 * SETTINGS_TAB), so no extra scope keying is needed.
 *
 * POO-391: an explicit `diagnostics` write is normalized to「关于与帮助」
 * (`about`) with a one-shot reveal intent for its diagnostics section — the
 * old `settings/diagnostics` deep links land there. Any other explicit
 * category clears a stale reveal.
 */
export const openSettingsTabAtom = atom(
  null,
  (get, set, subpage?: SettingsSubpage) => {
    if (subpage) {
      set(settingsTabSubpageAtom, resolveRenderableSettingsSubpage(subpage))
      if (subpage === 'diagnostics') {
        set(settingsRevealAtom, { subpage: 'about', section: 'diagnostics' })
      } else {
        set(settingsRevealAtom, null)
      }
    }
    if (!get(openTabsAtom).some((tab) => tab.id === SETTINGS_TAB_ID)) {
      // Append like every other tab (POO-205 C4 R6: the ⌘-digit mapping is
      // [Home, ...visible tabs] and must not renumber mid-session).
      set(openTabsAtom, [...get(openTabsAtom), SETTINGS_TAB])
    }
    set(activeTabIdAtom, SETTINGS_TAB_ID)
  },
)

export const closeTabAtom = atom(
  null,
  (get, set, tabId: string) => {
    if (tabId === HOME_TAB_ID) {
      set(activeTabIdAtom, HOME_TAB_ID)
      return
    }

    // POO-104: the assistant tab is a permanent entry. A close request must
    // be an idempotent no-op — it must never yank the active tab to Home
    // while another app is focused, and never remove the tab itself.
    if (tabId === POLO_TAB_ID) {
      return
    }

    const tabs = get(openTabsAtom)
    const closingTab = tabs.find((tab) => tab.id === tabId)
    const closingIndex = tabs.findIndex((tab) => tab.id === tabId)
    if (closingIndex === -1) return

    // The closed tab's slot in the PRE-close visible strip decides the
    // replacement — read BEFORE the removal below mutates the atom, or the
    // closing tab would already be gone from the derived list.
    const closingVisibleIndex = get(visibleTabsAtom).findIndex((tab) => tab.id === tabId)

    const nextTabs = tabs.filter((tab) => tab.id !== tabId)
    set(openTabsAtom, nextTabs)

    if (get(activeTabIdAtom) !== tabId) return

    // POO-205 C4 (R5): closing the ACTIVE project tab always returns Home —
    // never a neighbor's conversation, and never a stopped-project surprise.
    // (The project's running sessions keep running; only the tab closes.)
    if (closingTab?.type === 'project') {
      set(activeTabIdAtom, HOME_TAB_ID)
      return
    }

    // The neighbor fallback reads the VISIBLE strip (C4-A): in a committed
    // space (POO-269 D9: personal and enterprise alike) the retired Polo tab
    // is never the replacement, and closing the last visible tab lands Home.
    // An uncommitted space (null) keeps its exact previous behavior (the
    // strip equals the full list there — same slot arithmetic).
    if (closingVisibleIndex !== -1) {
      const visibleAfter = get(visibleTabsAtom)
      const replacement = visibleAfter[Math.min(closingVisibleIndex, visibleAfter.length - 1)]
      set(activeTabIdAtom, replacement?.id ?? HOME_TAB_ID)
      return
    }
    const replacement = nextTabs[Math.min(closingIndex, nextTabs.length - 1)]
    set(activeTabIdAtom, replacement?.id ?? HOME_TAB_ID)
  },
)

export const activateTabAtom = atom(null, (_get, set, tabId: string) => {
  set(activeTabIdAtom, tabId)
})

export const reorderTabsAtom = atom(null, (_get, set, tabs: TabInstance[]) => {
  const polo = tabs.find((tab) => tab.id === POLO_TAB_ID) ?? POLO_TAB
  const webTabs = tabs.filter((tab) => tab.id !== POLO_TAB_ID)
  set(openTabsAtom, [polo, ...webTabs])
})

export const updateTabInfoAtom = atom(
  null,
  (get, set, update: { id: string } & Partial<Omit<TabInstance, 'id'>>) => {
    set(
      openTabsAtom,
      get(openTabsAtom).map((tab) => (
        tab.id === update.id ? { ...tab, ...update } : tab
      )),
    )
  },
)
