import type { ProjectFileEditPolicy, ProjectRole } from '@polo-ai/shared/protocol'

/**
 * POO-205 — the renderer-wide "active project" store and the project-page
 * view bus (module-level, one renderer lifecycle).
 *
 * Spec Q1-Q3/Q8: a project is a LIGHTWEIGHT entity inside one organization —
 * entering it is lightweight navigation, never a space-switch transaction.
 * This module carries the two facts every consumer needs without a context
 * prop chain:
 *
 * - `activeProject`: the project the user last ENTERED on this account. It
 *   is what "新建会话 in a project" attaches (App.handleCreateSession reads
 *   it at creation time), and what the org-space conversation empty state
 *   binds its first send to. It is scope-stamped
 *   (accountId + organizationProductSpaceId): the host effect clears it the
 *   moment the committed space or account stops matching, so a session can
 *   never be created into a project of a space the user has left. Memory
 *   only — nothing here persists, and an account switch invalidates it.
 *
 * Spec §10 (project-tab interaction): the active project is DRIVEN BY THE
 * ACTIVE TAB — activating a `project` tab publishes it, activating any other
 * tab clears it. The store stays module-level so AppShell (session list
 * filter), ChatPage (composer binding) and App (creation) read one source.
 */

/** The project-scoped fact one consumer attaches to a created session. */
export interface ActiveProjectRef {
  accountId: string
  /** The committed ProductSpace the project lives in (scope stamp). */
  organizationProductSpaceId: string
  /** POO-269 D11: the owning organization, when the project is an ENTERPRISE
   * one. A personal project (owner = the account, scope = the committed
   * personal space) has none — the key is ABSENT (read back as `undefined`,
   * never an empty string), so enterprise-only consumers gate on it. */
  organizationEnterpriseId?: string
  projectId: string
  name: string
  purpose?: string
  instructions?: string
  /** POL-379 (POO-358): the project's file edit policy when the last wire
   * read spoke r3. `null`/absent = unknown (an r1 answer, or a personal
   * project which never carries the key) — consumers treat unknown as
   * "old backend" and keep the everyone-editable posture. */
  fileEditPolicy?: ProjectFileEditPolicy | null
  myRole: ProjectRole
}

/** The structural minimum the lightweight entry needs (a full ProjectSummary
 * satisfies it; directory cards pass their projection). */
export type LightweightProjectInput = {
  id: string
  /** POO-269 D11: present for enterprise projects only (see ActiveProjectRef). */
  organizationEnterpriseId?: string
  organizationProductSpaceId: string
  name: string
  purpose?: string
  instructions?: string
  /** POL-379 (POO-358): see ActiveProjectRef.fileEditPolicy. */
  fileEditPolicy?: ProjectFileEditPolicy | null
  myRole: ProjectRole
  /** POO-537 (POL-397): the archive moment the tab badge renders; absent =
   * unarchived (an r1/r3 row, or the r4 row's null normalized away). */
  archivedAt?: string
}

export function activeProjectRefOf(accountId: string, project: LightweightProjectInput): ActiveProjectRef {
  return {
    accountId,
    organizationProductSpaceId: project.organizationProductSpaceId,
    ...(project.organizationEnterpriseId !== undefined
      ? { organizationEnterpriseId: project.organizationEnterpriseId }
      : {}),
    projectId: project.id,
    name: project.name,
    ...(project.purpose ? { purpose: project.purpose } : {}),
    ...(project.instructions ? { instructions: project.instructions } : {}),
    ...(project.fileEditPolicy !== undefined
      ? { fileEditPolicy: project.fileEditPolicy }
      : {}),
    myRole: project.myRole,
  }
}

let activeProject: ActiveProjectRef | null = null
const activeProjectListeners = new Set<() => void>()

/** Read the active project ONLY for this exact account + committed org space.
 * A mismatch is a stale read (space switched, account switched) and answers
 * null — callers never see a foreign scope's project. */
export function getActiveProjectFor(accountId: string, organizationProductSpaceId: string): ActiveProjectRef | null {
  if (!activeProject) return null
  if (activeProject.accountId !== accountId) return null
  if (activeProject.organizationProductSpaceId !== organizationProductSpaceId) return null
  return activeProject
}

/** Subscribe to active-project changes (useSyncExternalStore host). */
export function subscribeActiveProject(listener: () => void): () => void {
  activeProjectListeners.add(listener)
  return () => { activeProjectListeners.delete(listener) }
}

/** The snapshot getter for useSyncExternalStore — same scope fencing. */
export function getActiveProjectSnapshot(accountId: string, organizationProductSpaceId: string): ActiveProjectRef | null {
  return getActiveProjectFor(accountId, organizationProductSpaceId)
}

/** The UNFENCED snapshot (AppShell session-list filter). The value was
 * scope-stamped at write time and hygiene-cleared on scope drift, so a raw
 * read is safe; per-scope reads keep using getActiveProjectFor. */
export function getActiveProjectRaw(): ActiveProjectRef | null {
  return activeProject
}

/**
 * POO-562 (脑库卡 G): the LAST project the user was in, kept across tab
 * switches. The live binding above is DRIVEN BY THE ACTIVE TAB — activating
 * any non-project tab clears it, so a management surface mounted on a
 * non-project tab can never see it. This memory records every non-null write
 * and survives the clearing, so「当前项目」(the project the user was last
 * working in) stays available. POO-582: the brain library view — this
 * memory's only reader — is retired, so the memory is currently write-only,
 * kept until its retirement card retires the mechanism. Memory only — never
 * persisted, reset by nothing except an app restart. Consumers MUST
 * scope-check against the current account + committed space before use
 * (getLastActiveProjectFor) — the memory can outlive the scope.
 */
let lastActiveProject: ActiveProjectRef | null = null

export function getLastActiveProject(): ActiveProjectRef | null {
  return lastActiveProject
}

/** The last-active project, fenced to this exact account + committed org
 * space (same fencing posture as getActiveProjectFor): a mismatch (space or
 * account switched after the memory was written) answers null. */
export function getLastActiveProjectFor(accountId: string, organizationProductSpaceId: string): ActiveProjectRef | null {
  if (!lastActiveProject) return null
  if (lastActiveProject.accountId !== accountId) return null
  if (lastActiveProject.organizationProductSpaceId !== organizationProductSpaceId) return null
  return lastActiveProject
}

/** Test-only: clear the memory (the production lifecycle never resets it —
 * it survives tab switches by design; isolated tests reset it between tests
 * like the other module-level renderer stores). */
export function __resetLastActiveProjectForTests(): void {
  lastActiveProject = null
}

export function setActiveProject(ref: ActiveProjectRef | null): void {
  activeProject = ref
  // The memory records every REAL project write; the clearing writes (null)
  // leave it untouched — that is the whole point (see getLastActiveProject).
  if (ref) lastActiveProject = ref
  for (const listener of activeProjectListeners) listener()
}

function notifyActiveProjectListeners(): void {
  for (const listener of activeProjectListeners) listener()
}

// ---------------------------------------------------------------------------
// POO-205 C9 (R12): project DIRECTORY events.
//
// The active-project ref above is driven by the ACTIVE TAB, so it only knows
// about the project the user is looking at. The directory facts (a project
// was renamed in settings; a project left the user's visible list) need to
// reach the OTHER holders of a project identity: the already-open project
// TABS (carried snapshots + strip titles) and this bus's own ref. Events
// carry the projectId plus the freshest project summary — never a full
// directory list. Same Set/listener style as subscribeActiveProject.
// ---------------------------------------------------------------------------

export type ProjectDirectoryEvent =
  | { type: 'updated'; project: LightweightProjectInput }
  | { type: 'removed'; projectId: string }
  | { type: 'directory_changed'; reason: ProjectDirectoryChangeReason; projectIds: readonly string[] }

/**
 * POO-670 C3 (patch 32/34): why the directory changed — the server's
 * `projectMembers:changed` push reason verbatim. Carried so consumers can
 * keep their existing behavior per reason (e.g. an `archive` still rides the
 * active-list re-read + the mount-time tab reconciliation).
 */
export type ProjectDirectoryChangeReason =
  | 'create' | 'update' | 'archive' | 'restore'
  | 'member_add' | 'member_update_role' | 'member_remove'

const projectDirectoryListeners = new Set<(event: ProjectDirectoryEvent) => void>()

/** Subscribe to project directory events (updated / removed / directory_changed). */
export function subscribeProjectDirectory(listener: (event: ProjectDirectoryEvent) => void): () => void {
  projectDirectoryListeners.add(listener)
  return () => { projectDirectoryListeners.delete(listener) }
}

/** A settings save (or any directory refresh) landed a newer snapshot of a
 * project that may already be open in a tab. Failure paths never publish.
 *
 * POO-562 S1 (复查): the last-active memory rides the same directory facts —
 * when the event names the remembered project, the memory swaps to the fresh
 * ref and the listeners fire so a mounted consumer re-reads immediately.
 * POO-582: the brain library view (the only consumer — its「当前项目」group
 * title was what followed the rename) is retired, so the refresh currently
 * has no reader, kept until the mechanism's retirement card. Guarded by
 * id AND space stamp: an event for a same-id project of another space never
 * touches this scope's memory. */
export function publishProjectUpdated(project: LightweightProjectInput): void {
  if (
    lastActiveProject
    && lastActiveProject.projectId === project.id
    && lastActiveProject.organizationProductSpaceId === project.organizationProductSpaceId
  ) {
    lastActiveProject = activeProjectRefOf(lastActiveProject.accountId, project)
    notifyActiveProjectListeners()
  }
  const event: ProjectDirectoryEvent = { type: 'updated', project }
  for (const listener of projectDirectoryListeners) listener(event)
}

/** A project left the visible directory (removed, or the user is no longer
 * a member — reconciliation does not distinguish). POO-562 S1: the matching
 * last-active memory is cleared with it — a remembered project that no
 * longer exists must not keep feeding a 「当前项目」 group. */
export function publishProjectRemoved(projectId: string): void {
  if (lastActiveProject?.projectId === projectId) {
    lastActiveProject = null
    notifyActiveProjectListeners()
  }
  const event: ProjectDirectoryEvent = { type: 'removed', projectId }
  for (const listener of projectDirectoryListeners) listener(event)
}

/** POO-670 C3 (patch 34): the directory itself went stale server-side — a
 * `projectMembers:changed` push landed (CLI-direct or chat mutation) and the
 * bridge (project-members-changed-bridge.tsx) fans it out here. Carries NO
 * fresh snapshot (unlike `updated`): each holder re-reads what it owns —
 * the home grid re-reads both lists, the tab-sync bridge re-reads the named
 * project rows, the TopBar bell drops its per-space directory cache. */
export function publishProjectDirectoryChanged(
  reason: ProjectDirectoryChangeReason,
  projectIds: readonly string[],
): void {
  const event: ProjectDirectoryEvent = { type: 'directory_changed', reason, projectIds }
  for (const listener of projectDirectoryListeners) listener(event)
}

/** POO-562 S1 (复查): the production loss paths — reconcileOpenProjectTabs
 * (the directory read is the authority) and closeProjectTabForLostProject
 * (the prj_not_found closing move) — already own their tab closes and
 * toasts, so this clears the matching last-active memory WITHOUT publishing
 * a `removed` directory event: the TabShell bridge's removed branch must not
 * re-run the closing move behind them (clear-only, 关页签逻辑保持现状).
 * A remembered project that left the directory must not keep feeding a
 * 「当前项目」 group; the listeners fire so a mounted consumer re-reads. */
export function clearLastActiveProjectIfLost(projectId: string): void {
  if (lastActiveProject?.projectId === projectId) {
    lastActiveProject = null
    notifyActiveProjectListeners()
  }
}

// ---------------------------------------------------------------------------
// POO-586 review fix (P0-1): the archive INTENT channel is GONE. The badge's
// 「取消归档」 used to publish an intent here for HomePage (the directory
// owner) to execute — but HomePage only mounts on the home tab, so every
// click from any other tab was a silent no-op. The TopBar now executes the
// restore itself (requestProjectUnarchive + the single-row reconcile + the
// `updated` broadcast above); this bus carries no archive-intent events.
// ---------------------------------------------------------------------------

/** Host-effect hygiene: drop the active project the moment its scope stamp
 * stops matching the committed account + organization space. Callers pass
 * their CURRENT live scope; a mismatch (or absence) is normalized to null. */
export function clearActiveProjectIfStale(accountId: string, organizationProductSpaceId: string | null): void {
  if (!activeProject) return
  if (
    activeProject.accountId === accountId
    && organizationProductSpaceId !== null
    && activeProject.organizationProductSpaceId === organizationProductSpaceId
  ) return
  activeProject = null
  for (const listener of activeProjectListeners) listener()
}
