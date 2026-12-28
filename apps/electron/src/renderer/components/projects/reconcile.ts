import type { Store } from 'jotai/vanilla/store'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import type { TabInstance } from '../../../shared/tab-browser-types'
import { projectTabId } from '../../../shared/tab-browser-types'
import { closeTabAtom, openTabsAtom } from '@/atoms/tab-browser'
import { i18n } from '@polo-ai/shared/i18n'
import { toast } from 'sonner'
import * as storage from '@/lib/local-storage'
import {
  clearLastActiveProjectIfLost,
  getLastActiveProjectFor,
} from '@/components/projects/projects-bus'

/**
 * POO-205 C9 (R12): project-tab RECONCILIATION — the renderer-side closing
 * move when a project leaves the user's visible directory.
 *
 * The project list read (home directory load, enterprise new-session routing)
 * is the authority: a project tab whose project is no longer in the list is
 * closed with one toast, regardless of WHY (the project was deleted, or the
 * user is no longer a member — the two are not distinguished). Being removed
 * while the tab is ACTIVE lands Home through closeTabAtom's existing
 * active-project-tab rule; background tabs close silently in place.
 *
 * The pure resolver answers WHAT to close and how to say it; the reactor
 * performs the writes (tab close, the project-scoped last-selected cleanup,
 * the toast) so the reads stay testable without a store.
 */

/** The toast payload for one reconciliation hit. */
export interface ProjectTabRemovalToast {
  key: string
  values: { name: string }
}

/** One project the reconciliation decides to close. A projectId appears at
 * most once even if several tabs could carry it (projectTabId is
 * deterministic, but the dedup keeps the invariant local). */
export interface ProjectTabRemoval {
  projectId: string
  /** The title the CLOSING tab carried — the name the toast quotes. */
  tabTitle: string
  toast: ProjectTabRemovalToast
}

/** The toast copy for a reconciliation close. One key, project name
 * interpolated. */
export const PROJECT_TAB_REMOVAL_TOAST_KEY = 'home.projects.noLongerMember'

/** One open project tab whose carried archive stamp must flip (POO-537,
 * HOME5-A-08): another manager archived (or restored) a project THIS device
 * keeps open — the tab stays usable (A2-b: 归档后照常能用) and its「已归档」
 * badge follows the wire. `archivedAt: null` clears an existing badge. */
export interface ProjectTabBadgeUpdate {
  projectId: string
  archivedAt: string | null
}

/** Pure: which open PROJECT tabs carry a project the visible directory no
 * longer lists. Everything else — personal Polo tab, webapp tabs, project
 * tabs still in the list — passes through untouched. The visible set is
 * 「默认列表 ∪ 已归档列表」(POO-537, A-08): the r4 default list EXCLUDES
 * archived projects, and an archived project's open tab must NOT be closed —
 * it stays usable with the badge. An EMPTY visible list is NOT an all-clear
 * signal for reconciliation callers (a failed load never reaches this
 * function; callers gate on a successful read). */
export function reconcileProjectTabRemovals(input: {
  /** The projects the successful directory read lists (the r4 default list —
   * archived rows excluded by the backend; rows may carry the stamp for the
   * badge flip). */
  visibleProjects: ReadonlyArray<{ id: string; archivedAt?: string | null }>
  /** POO-537: the archived partition (pm:listArchivedProjects rows). An open
   * tab whose project sits here stays open (and carries the badge). */
  archivedProjects?: ReadonlyArray<{ id: string; archivedAt?: string }>
  /** The full open-tab list (the atom, not the space-visible projection). */
  openTabs: ReadonlyArray<TabInstance>
  /** POO-537 追修 (E2E Bug3, A-08 硬要求「不关活页签」): keep-first for tabs
   * whose project sits in NEITHER list. When the archived partition is not
   * proven fresh for THIS read (its re-read still in flight, or its last read
   * failed), a project missing from both lists may be JUST-ARCHIVED — the r4
   * default list already dropped the row while the stale archived partition
   * doesn't hold it yet, and closing on that unproven pair is exactly the
   * j1-16 race. Callers pass true to keep those tabs (the fresh partition's
   * follow-up reconcile decides later); the default (false) is the
   * proven-pair semantics every pre-existing caller keeps. */
  keepUnlistedProjectTabs?: boolean
}): ProjectTabRemoval[] {
  const visible = new Set(input.visibleProjects.map(project => project.id))
  for (const archived of input.archivedProjects ?? []) visible.add(archived.id)
  const seen = new Set<string>()
  const removals: ProjectTabRemoval[] = []
  for (const tab of input.openTabs) {
    if (tab.type !== 'project' || !tab.project?.projectId) continue
    if (visible.has(tab.project.projectId)) continue
    if (input.keepUnlistedProjectTabs === true) continue
    if (seen.has(tab.project.projectId)) continue
    seen.add(tab.project.projectId)
    const tabTitle = tab.title
    removals.push({
      projectId: tab.project.projectId,
      tabTitle,
      toast: { key: PROJECT_TAB_REMOVAL_TOAST_KEY, values: { name: tabTitle } },
    })
  }
  return removals
}

/** Pure: the「已归档」badge flips for open project tabs whose carried stamp
 * disagrees with the wire (an archived row = the stamp; a default-list row =
 * cleared). Tabs already in agreement pass through untouched. */
export function reconcileProjectTabBadges(input: {
  /** The default-list rows (archivedAt absent/null = unarchived). */
  visibleProjects: ReadonlyArray<{ id: string; archivedAt?: string | null }>
  /** The archived partition rows (pm:listArchivedProjects). */
  archivedProjects?: ReadonlyArray<{ id: string; archivedAt: string }>
  /** The full open-tab list (the atom, not the space-visible projection). */
  openTabs: ReadonlyArray<TabInstance>
}): ProjectTabBadgeUpdate[] {
  const stampById = new Map<string, string | null>()
  for (const project of input.visibleProjects) {
    stampById.set(project.id, typeof project.archivedAt === 'string' ? project.archivedAt : null)
  }
  for (const archived of input.archivedProjects ?? []) {
    stampById.set(archived.id, archived.archivedAt)
  }
  const updates: ProjectTabBadgeUpdate[] = []
  for (const tab of input.openTabs) {
    if (tab.type !== 'project' || !tab.project?.projectId) continue
    if (!stampById.has(tab.project.projectId)) continue
    const stamp = stampById.get(tab.project.projectId) ?? null
    if ((tab.project.archivedAt ?? null) === stamp) continue
    updates.push({ projectId: tab.project.projectId, archivedAt: stamp })
  }
  return updates
}

/** Perform the closes for one successful directory read, then flip the
 * 「已归档」 badges of the surviving open tabs (POO-537, HOME5-A-08: 别人归档
 * 了我正开着的项目——页签不用刷新就长出小标，页签照常能用). Returns the
 * removals applied (callers log / test against it). Idempotent: a second run
 * over the same state finds nothing. A FAILED list load must not reach here
 * — only successful reads reconcile. */
export function reconcileOpenProjectTabs(
  store: Store,
  input: {
    visibleProjects: ReadonlyArray<{ id: string; archivedAt?: string | null }>
    /** POO-537: the archived partition (pm:listArchivedProjects rows); an
     * open tab of one of these projects stays open with the badge. */
    archivedProjects?: ReadonlyArray<{ id: string; archivedAt: string }>
    /** The workspace scope for the per-project last-selected cleanup. */
    workspaceId?: string | null
    /** POO-537 追修 (E2E Bug3): keep-first for unproven pairs — see
     * reconcileProjectTabRemovals. The fresh partition's follow-up reconcile
     * (the archived read's settle) runs with this OFF and owns the close. */
    keepUnlistedProjectTabs?: boolean
    /** POO-562 S1 (复查): the account + committed space the directory read
     * ran under — the scope fence for the last-active memory check. When
     * both are provided, the remembered project (getLastActiveProjectFor)
     * that NEITHER list (visible ∪ archived) carries leaves the memory with
     * it (clear-only — no `removed` event, the tab closes below/above already
     * own that move and the TabShell bridge's removed branch must not re-run
     * it). Absent scope = no memory check (test callers without a memory
     * concern pass nothing). */
    accountId?: string | null
    organizationProductSpaceId?: string | null
  },
): ProjectTabRemoval[] {
  const removals = reconcileProjectTabRemovals({
    visibleProjects: input.visibleProjects,
    archivedProjects: input.archivedProjects,
    openTabs: store.get<ReadonlyArray<TabInstance>>(openTabsAtom),
    keepUnlistedProjectTabs: input.keepUnlistedProjectTabs,
  })
  for (const removal of removals) {
    // The ACTIVE project tab closes too — closeTabAtom returns Home for it
    // (its sessions keep running; only the tab closes).
    store.set(closeTabAtom, projectTabId(removal.projectId))
    // The project's stored last selection is dead with the tab — the next
    // entry must not resume a conversation of a project the user left.
    if (input.workspaceId) {
      storage.remove(storage.KEYS.lastSelectedSessionId, `${input.workspaceId}:project:${removal.projectId}`)
    }
    toast.error(i18n.t(removal.toast.key, { name: removal.toast.values.name }))
  }
  // POO-562 S1 (复查): the directory read is the authority for the
  // last-active memory too — a remembered project (this account + space)
  // that NEITHER list carries left the user's directory, so the memory
  // clears with it. POO-582: the brain library view (the「当前项目」group
  // this clear used to surface through) is retired — the clear currently has
  // no observer, kept until the mechanism's retirement card. Clear-only: no
  // `removed` event — the closes above own
  // the tab/toast move and the bridge's removed branch stays out. The
  // unproven-pair pass defers exactly like the tab closes: absence is not
  // proven yet (the just-archived project's tab is kept), and the fresh
  // partition's follow-up reconcile owns the real decision.
  if (input.accountId && input.organizationProductSpaceId && input.keepUnlistedProjectTabs !== true) {
    const remembered = getLastActiveProjectFor(input.accountId, input.organizationProductSpaceId)
    if (remembered) {
      const directoryIds = new Set<string>(input.visibleProjects.map(project => project.id))
      for (const archived of input.archivedProjects ?? []) directoryIds.add(archived.id)
      if (!directoryIds.has(remembered.projectId)) {
        clearLastActiveProjectIfLost(remembered.projectId)
      }
    }
  }
  // The badge flips ride the SAME successful read (zero extra wire calls):
  // an archived row stamps the tab, a default-list row clears it.
  const badgeUpdates = reconcileProjectTabBadges({
    visibleProjects: input.visibleProjects,
    archivedProjects: input.archivedProjects,
    openTabs: store.get<ReadonlyArray<TabInstance>>(openTabsAtom),
  })
  if (badgeUpdates.length > 0) {
    const tabs = store.get<ReadonlyArray<TabInstance>>(openTabsAtom).map(tab => {
      if (tab.type !== 'project' || !tab.project?.projectId) return tab
      const update = badgeUpdates.find(candidate => candidate.projectId === tab.project?.projectId)
      if (!update) return tab
      return {
        ...tab,
        project: { ...tab.project, archivedAt: update.archivedAt },
      }
    })
    store.set(openTabsAtom, tabs)
  }
  return removals
}

/** The prj_not_found closing move (C9 adjudication 3): the server refused a
 * create/send because the caller is no longer a member of the bound project.
 * Closes THAT project's tab (when open) with the same copy and cleanup as the
 * list reconciliation, and drops the matching last-active memory (POO-562
 * S1 复查 — clear-only, no `removed` event). Answers whether the code was
 * handled so callers keep their own error faces for everything else. */
export function closeProjectTabForLostProject(
  store: Store,
  input: {
    projectId: string | null | undefined
    workspaceId?: string | null
  },
): boolean {
  if (!input.projectId) return false
  // POO-562 S1 (复查): the lost project leaves the last-active memory with
  // it — clear-only, no `removed` event (the TabShell bridge's removed branch
  // must not re-run this closing move behind the event). The prj_not_found
  // refusal and the lost-project entry path both mean the project is gone
  // from this wire regardless of tab state, so the clear does not wait for
  // an open tab; handleCodedProjectLoss rides the same move through here.
  clearLastActiveProjectIfLost(input.projectId)
  const tabId = projectTabId(input.projectId)
  const tabs = store.get<ReadonlyArray<TabInstance>>(openTabsAtom)
  const tab = tabs.find(candidate => candidate.id === tabId)
  if (!tab) return false
  store.set(closeTabAtom, tabId)
  if (input.workspaceId) {
    storage.remove(storage.KEYS.lastSelectedSessionId, `${input.workspaceId}:project:${input.projectId}`)
  }
  toast.error(i18n.t(PROJECT_TAB_REMOVAL_TOAST_KEY, { name: tab.title }))
  return true
}

/** The coded refusal entry (C9 adjudication 3): CREATE/SEND can fail with
 * the C7a `prj_not_found` when the caller is no longer a member of the
 * project the request was bound to. ONLY that code closes anything — every
 * other failure keeps the caller's own error face. Personal spaces never
 * receive the code. Answers whether the project loss was handled. */
export function handleCodedProjectLoss(
  store: Store,
  input: {
    error: unknown
    projectId: string | null | undefined
    workspaceId?: string | null
  },
): boolean {
  if (readRpcErrorCode(input.error) !== 'prj_not_found') return false
  return closeProjectTabForLostProject(store, {
    projectId: input.projectId,
    workspaceId: input.workspaceId,
  })
}
