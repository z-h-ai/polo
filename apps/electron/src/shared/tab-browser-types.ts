export type AppDefinitionType = 'builtin' | 'webapp'
// POO-205 Spec §10: a project tab IS the project's assistant workspace —
// its title is the project name, so the user always knows which project
// they are talking in. One open project = one tab; several projects coexist.
export type TabInstanceType = 'home' | 'polo' | 'webapp' | 'project' | 'settings'

/**
 * POO-326 U5: the embedded admin console tab kinds. `create-enterprise`
 * rides the ENTERPRISE console side (same session partition); it alone never
 * persists. Entry resolution, capability gating and the visible menu entries
 * are later units of POO-326 — this base carries none of them.
 */
export type AdminConsoleTabKind = 'enterprise-console' | 'creator-center' | 'create-enterprise'

/**
 * Non-secret, immutable identity handed to the POO-47 Runtime boundary.
 * Delivery credentials deliberately stay out of persisted tab state.
 */
export interface ProductSpaceAppLaunchContext {
  accountId: string
  productSpaceId: string
  catalogEntryId: string
  artifactInstanceId: string
  versionId: string
  version: string
  deliveryKind: 'web_url' | 'bundle'
  resolvedAt: string
  expiresAt: string
}

export interface AppDefinition {
  id: string
  name: string
  url: string
  iconUrl?: string
  /**
   * POO-538 (Q13-A): the fixed-library icon spec a self-made app picked at
   * save time ({glyph, palette} — the MyAppIconSpec shape). POO-539 writes it
   * when the device-local entry is created; an absent or out-of-library spec
   * renders the letter fallback tile, so old rows keep their look.
   */
  icon?: { glyph: string; palette: number }
  /**
   * POO-539 (Q9-A/M16): the save idempotency source key that ties this
   * device-local entry to its SPACE row (`genui:<sessionId>:<appId>` — the
   * `member_apps.sourceKey` the admin wire returns on MyAppSummary). Written
   * at save time by the unified save flow (and backfilled by the legacy
   * migration); absent on pre-POO-539 rows, which merge only through the
   * migration. The home merge rule: one sourceKey renders ONE row — the
   * space row wins and carries the local copy's openability.
   */
  sourceKey?: string
  type: AppDefinitionType
  createdAt: number
  order: number
}

export interface TabInstance {
  id: string
  appId: string
  type: TabInstanceType
  title: string
  favicon?: string
  isLoading?: boolean
  url?: string
  /** Ephemeral ProductSpace App tab. Its local UI URL must never be persisted/restored. */
  productSpaceApp?: { accountId: string; productSpaceId: string; contextVersion: number }
  /**
   * POO-259: present exactly when this tab hosts the embedded payment center
   * (`id === PAYMENT_CENTER_TAB_ID`, `type` stays `'webapp'`). The scope marks
   * which account+ProductSpace the tab was opened for; the /pay URL and any
   * handoff ticket must never be written here — they stay view-local state.
   */
  paymentCenter?: { accountId: string; productSpaceId: string }
  /**
   * POO-326 U5: present exactly when this tab hosts an embedded ADMIN console
   * (`type` stays `'webapp'`, `id` is one of the three constants below). The
   * model carries only the non-secret account identity and the kind; the
   * handoff landing URL and its `#ticket` fragment are view-local state and
   * never reach persistence or logs through the tab model. One tab per kind
   * (re-opening focuses); `enterprise-console` and `creator-center` survive a
   * restart, `create-enterprise` never persists.
   */
  adminConsole?: { accountId: string; kind: AdminConsoleTabKind }
  /** POO-205 §10: the project this tab hosts. Present exactly when
   * type === 'project'; the tab title mirrors `name` and refreshes with it.
   * POO-269 D11: a PERSONAL project (committed personal space, owner = the
   * account) carries NO organizationEnterpriseId — the key is absent, and
   * enterprise-only consumers gate on its presence. */
  project?: {
    projectId: string
    name: string
    purpose?: string
    instructions?: string
    organizationEnterpriseId?: string
    organizationProductSpaceId: string
    /** POL-379 (POO-358): the r3 file edit policy when the last read spoke
     * r3; `null`/absent = unknown (r1 answer / personal project). */
    fileEditPolicy?: import('@polo-ai/shared/protocol').ProjectFileEditPolicy | null
    myRole: 'owner' | 'manager' | 'member'
    /** POO-537 (POL-397 archive slice): the project's archive moment — the
     * 「已归档」 tab badge rides it (HOME5-A-05). Absent/null = unarchived;
     * the reconciliation refresh (A-08) flips the badge live when another
     * manager archives a project this device keeps open. */
    archivedAt?: string | null
  }
  runtimeError?: string
  /** Explicit background choice hides the tab while retaining its guest. */
  background?: boolean
}

export const HOME_TAB_ID = 'home'
export const POLO_APP_ID = 'polo-ai'
export const POLO_TAB_ID = 'polo-ai-tab'

/**
 * POO-486 U0: stable singleton id of the connector market tab (「连接器」).
 * Like the payment tab, the tab `type` stays `'webapp'` and the constant id
 * plus the scope-keyed TabShellProvider make it a per-scope singleton —
 * re-opening focuses the existing tab instead of stacking a duplicate. The
 * surface is a pure React view (no guest webview, no partition); its whole
 * state lives in the connectors RPC/store, so the tab model carries nothing
 * beyond its presence.
 */
export const CONNECTOR_APP_ID = 'connector'
export const CONNECTOR_TAB_ID = CONNECTOR_APP_ID

/**
 * POO-562 (脑库卡 G): stable singleton id of the brain library tab (「脑库」),
 * the management plane for the named sub-agent library (built-ins + deposited
 * entries). Like the connector market, the tab `type` stays `'webapp'`, the
 * `url` (`polo://brain-library`) is a marker — never a webview location — and
 * the constant id plus the scope-keyed TabShellProvider make it a per-scope
 * singleton: re-opening focuses the existing tab. A pure React view (no
 * guest, no partition); its state lives in the brain-library RPC responses.
 */
export const BRAIN_LIBRARY_APP_ID = 'brain-library'
export const BRAIN_LIBRARY_TAB_ID = BRAIN_LIBRARY_APP_ID

/**
 * POO-259: stable singleton id of the embedded payment center tab
 * (「积分与用量」). The tab `type` stays `'webapp'`; combined with the
 * scope-keyed provider this constant makes the tab a per-scope singleton —
 * opening again focuses the existing tab instead of stacking a duplicate.
 */
export const PAYMENT_CENTER_TAB_ID = 'payment-center'

/**
 * POO-326 U5: stable singleton ids of the three embedded admin console tabs.
 * One tab per kind — re-opening focuses the existing tab; the
 * scope-keyed TabShellProvider scopes them per account+ProductSpace provider
 * instance like the payment tab.
 */
export const ADMIN_CONSOLE_ENTERPRISE_TAB_ID = 'admin-console-enterprise'
export const ADMIN_CONSOLE_CREATOR_TAB_ID = 'admin-console-creator'
export const ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID = 'admin-console-create-enterprise'

/** Tab id for an admin console kind. */
export function adminConsoleTabId(kind: AdminConsoleTabKind): string {
  switch (kind) {
    case 'enterprise-console': return ADMIN_CONSOLE_ENTERPRISE_TAB_ID
    case 'creator-center': return ADMIN_CONSOLE_CREATOR_TAB_ID
    case 'create-enterprise': return ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID
  }
}

/** The console session side a kind rides: create-enterprise shares the
 * enterprise console's end, session and partition. */
export function adminConsoleSideForKind(kind: AdminConsoleTabKind): 'enterprise' | 'creator' {
  return kind === 'creator-center' ? 'creator' : 'enterprise'
}

export const POLO_APP_DEFINITION: AppDefinition = {
  id: POLO_APP_ID,
  name: 'Polo 助手',
  url: 'poloai://app',
  type: 'builtin',
  createdAt: 0,
  order: 0,
}

// POO-205 (Spec Q5/Q6): chat is a base capability, not a catalog app. The
// enterprise knowledge base built-in app/tab retired — knowledge now flows
// through the project shared-file area. POO-486 U0 adds the second built-in:
// the connector market (「连接器」tab), opened through the singleton
// openConnectorTabAtom (its url is a marker, never a webview location).
export const CONNECTOR_APP_DEFINITION: AppDefinition = {
  id: CONNECTOR_APP_ID,
  name: '连接器',
  url: 'polo://connector',
  type: 'builtin',
  createdAt: 0,
  order: 1,
}

// POO-562 (脑库卡 G): the third built-in — the sub-agent brain library
// management plane. Third position after the connector (Plan §3); the same
// marker-URL discipline as the connector (the url is never a webview
// location). The persisted zh-Hans name is only a persistence-debugging
// fallback — localizedTabTitle/localizedAppName resolve `brainLibrary.tabTitle`
// at render time.
export const BRAIN_LIBRARY_APP_DEFINITION: AppDefinition = {
  id: BRAIN_LIBRARY_APP_ID,
  name: '脑库',
  url: 'polo://brain-library',
  type: 'builtin',
  createdAt: 0,
  order: 2,
}

export const BUILTIN_APP_DEFINITIONS: AppDefinition[] = [
  POLO_APP_DEFINITION,
  CONNECTOR_APP_DEFINITION,
  BRAIN_LIBRARY_APP_DEFINITION,
]

export const BUILTIN_APP_IDS = new Set(BUILTIN_APP_DEFINITIONS.map((a) => a.id))

export const HOME_TAB: TabInstance = {
  id: HOME_TAB_ID,
  appId: HOME_TAB_ID,
  type: 'home',
  title: 'Home',
}

export const POLO_TAB: TabInstance = {
  id: POLO_TAB_ID,
  appId: POLO_APP_ID,
  type: 'polo',
  title: 'Polo 助手',
}

/**
 * POO-392: stable singleton id and instance of the global settings tab
 * (「设置」). ONE tab for the whole window — opening again focuses the
 * existing tab and only re-points its subpage. The tab NEVER persists: its
 * whole state is the selected subpage (an atom), so restore drops it and the
 * persistence write filters it out.
 */
export const SETTINGS_TAB_ID = 'settings'

export const SETTINGS_TAB: TabInstance = {
  id: SETTINGS_TAB_ID,
  appId: SETTINGS_TAB_ID,
  type: 'settings',
  title: '设置',
}

/**
 * POO-486 U0: the singleton connector market tab (「连接器」). Like the
 * settings tab, the stored zh-Hans title is only a persistence-debugging
 * fallback — localizedTabTitle resolves the title at render time
 * (`connector.tabTitle`), so a restored tab displays in the CURRENT
 * language. It persists (restore keeps it, 随 paymentCenter).
 */
export const CONNECTOR_TAB: TabInstance = {
  id: CONNECTOR_TAB_ID,
  appId: CONNECTOR_APP_ID,
  type: 'webapp',
  title: '连接器',
}

/**
 * POO-562 (脑库卡 G): the singleton brain library tab (「脑库」). Like the
 * connector tab, the stored zh-Hans title is only a persistence-debugging
 * fallback — localizedTabTitle resolves the title at render time
 * (`brainLibrary.tabTitle`), so a restored tab displays in the CURRENT
 * language. It persists (restore keeps it, 随 connector).
 */
export const BRAIN_LIBRARY_TAB: TabInstance = {
  id: BRAIN_LIBRARY_TAB_ID,
  appId: BRAIN_LIBRARY_APP_ID,
  type: 'webapp',
  title: '脑库',
}

/** Stable tab id for a project tab — re-entering the same project focuses
 * the existing tab instead of stacking a duplicate. */
export function projectTabId(projectId: string): string {
  return `project-${projectId}`
}

export function createTabId(prefix = 'tab'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function normalizeInstalledApps(apps: AppDefinition[] | undefined | null): AppDefinition[] {
  const webApps = (Array.isArray(apps) ? apps : [])
    .filter((app) => app && !BUILTIN_APP_IDS.has(app.id) && app.type === 'webapp')
    .map((app, index) => ({
      ...app,
      order: Number.isFinite(app.order) ? app.order : index + BUILTIN_APP_DEFINITIONS.length,
    }))
    .sort((a, b) => a.order - b.order)

  return [...BUILTIN_APP_DEFINITIONS, ...webApps]
}

// ── POO-205 C4 (R6): keyboard tab navigation over VISIBLE tabs ──────────────
// Pure helpers so the ⌘-digit and ⌘⇧[ ] mappings are unit-testable. Both take
// the VISIBLE tab list (visibleTabsAtom — the Polo tab already filtered out in
// an enterprise space), never the raw persisted list.

export type TabShortcutTarget =
  | { kind: 'home' }
  | { kind: 'tab'; tabId: string }
  | { kind: 'none' }

/**
 * ⌘1 = Home; ⌘2…⌘9 = the 1st…8th visible tab, in strip order. A digit beyond
 * the strip (and ⌘1's Home is always available) answers 'none' — the shell
 * keeps the previous tab rather than guessing.
 */
export function resolveTabShortcutTarget(digit: number, visibleTabs: ReadonlyArray<Pick<TabInstance, 'id'>>): TabShortcutTarget {
  if (digit === 1) return { kind: 'home' }
  const tab = visibleTabs[digit - 2]
  return tab ? { kind: 'tab', tabId: tab.id } : { kind: 'none' }
}

/**
 * ⌘⇧[ / ⌘⇧] cycles Home ⇄ the visible tabs, in strip order, wrapping at both
 * ends. Unknown active ids (a tab closed between keypress and handler) ride
 * as index 0 — the cycle simply starts over from Home.
 */
export function cycleVisibleTab(activeTabId: string, visibleTabs: ReadonlyArray<Pick<TabInstance, 'id'>>, direction: 1 | -1): TabShortcutTarget {
  const sequence = [HOME_TAB_ID, ...visibleTabs.map((tab) => tab.id)]
  const currentIndex = Math.max(0, sequence.indexOf(activeTabId))
  const nextIndex = (currentIndex + direction + sequence.length) % sequence.length
  const nextId = sequence[nextIndex]!
  return nextId === HOME_TAB_ID ? { kind: 'home' } : { kind: 'tab', tabId: nextId }
}
