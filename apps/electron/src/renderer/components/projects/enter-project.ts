import { useStore } from 'jotai'

type JotaiStore = ReturnType<typeof useStore>
import { useCallback } from 'react'
import { openProjectTabAtom } from '@/atoms/tab-browser'
import { recordProjectVisit } from '@/lib/project-directory'
import { activeProjectRefOf, setActiveProject, type ActiveProjectRef, type LightweightProjectInput } from './projects-bus'

export type { LightweightProjectInput }

/**
 * POO-205 — LIGHTWEIGHT project entry (Spec Q8/Q10 adjudication).
 *
 * Entering a project of the ALREADY-COMMITTED organization is a navigation,
 * never a space-switch transaction: open/activate the project tab, publish
 * the active project (NavigationProvider's project-landing invariant then
 * lands the conversation on the project's stored selection → most recent
 * real conversation → the editable empty state) and record the device-local
 * visit order. Zero-write except the visit record: entering must not create
 * sessions.
 *
 * The space-switch path (committed space ≠ the project's organization) keeps
 * using the existing useProjectEntry transaction — this module never calls
 * onRequestSwitch. In practice the renderer only lists the CURRENT committed
 * organization's projects, so the lightweight path is the only project-entry
 * path; the transaction path remains for the general space switcher.
 */

/** Most recent REAL conversation bound to THIS project (sessions carry the
 * POO-205 immutable `projectId` binding). Mirrors selectProjectSession's
 * history discipline: an empty session (never messaged) is not history. */
export function selectProjectSessionByProjectId(
  sessions: ReadonlyArray<{
    id: string
    projectId?: string | null
    productSpaceId?: string | null
    hidden?: boolean | null
    isArchived?: boolean | null
    preview?: string | null
    name?: string | null
    lastFinalMessageId?: string | null
    lastMessageAt?: number | null
    createdAt?: number | null
  }>,
  projectId: string,
): { kind: 'recent'; sessionId: string } | { kind: 'empty' } {
  const candidates = sessions.filter(session => {
    if (session.projectId !== projectId) return false
    if (session.hidden) return false
    if (session.isArchived) return false
    return (typeof session.preview === 'string' && session.preview.length > 0)
      || (typeof session.name === 'string' && session.name.length > 0)
      || (session.lastFinalMessageId ?? null) !== null
  })
  if (candidates.length === 0) return { kind: 'empty' }
  const decorated = candidates.map(session => ({
    session,
    last: session.lastMessageAt ?? 0,
    created: session.createdAt ?? 0,
  }))
  decorated.sort((left, right) => {
    if (left.last !== right.last) return right.last - left.last
    if (left.created !== right.created) return right.created - left.created
    return left.session.id < right.session.id ? -1 : left.session.id > right.session.id ? 1 : 0
  })
  return { kind: 'recent', sessionId: decorated[0]!.session.id }
}

export type ProjectLanding =
  | { kind: 'session'; sessionId: string; source: 'stored' | 'recent' }
  | { kind: 'empty' }

/** POO-205 §10 (C3): the three-level PROJECT LANDING for sessions navigation
 * while a project tab is active — the pure resolver behind
 * NavigationProvider's invariant (the ONLY enforcement point). Order:
 * the project's stored last selection (still present, not hidden/archived,
 * THIS project) → the project's most recent real conversation (an empty
 * session is not history) → the project empty state. Sessions of OTHER
 * projects never land. */
export function resolveProjectLanding(
  metas: Parameters<typeof selectProjectSessionByProjectId>[0],
  projectId: string,
  storedId: string | null,
): ProjectLanding {
  if (storedId) {
    const stored = metas.find(meta =>
      meta.id === storedId
      && meta.projectId === projectId
      && !meta.hidden
      && meta.isArchived !== true
    )
    if (stored) return { kind: 'session', sessionId: storedId, source: 'stored' }
  }
  const recent = selectProjectSessionByProjectId(metas, projectId)
  if (recent.kind === 'recent') return { kind: 'session', sessionId: recent.sessionId, source: 'recent' }
  return { kind: 'empty' }
}

/** The focused session projected against the active project (NavigationProvider
 * feeds this from the meta map). `unknown` = details exist but the session's
 * meta has not landed in the map yet — a fresh creation or a project switch
 * the meta cannot vouch for. */
export type ProjectFocusedSession =
  | 'none'      // no details selected
  | 'unknown'   // details set, meta not (yet) in the map
  | 'foreign'   // meta known, belongs to ANOTHER project
  | 'mine'      // meta known, belongs to the active project

/** POO-205 C3-fix: whether the project-landing invariant must act. Pure.
 *
 * - A PROJECT TRANSITION (entering, tab A⇄B, restart restore) lands the
 *   project conversation NO MATTER which navigator the panel is showing —
 *   the only pass is a focused session that is already provably the new
 *   project's. `unknown` is NOT a pass: a just-switched project cannot be
 *   vouched for by a meta that is not in the map.
 * - WITHIN the same project the invariant stays surgical (C3 behavior): it
 *   only corrects a foreign session in the sessions navigator; sources/
 *   skills/settings pages the user opened inside the project are never
 *   yanked back, an unknown meta is left alone, and details=null over an
 *   empty project IS the correct landing.
 * - C4 (R3): an EXPLICIT empty-state request (「新建会话」 in a project tab)
 *   must NOT be yanked back to the most recent conversation. While the
 *   empty-intent flag for THIS project is set, details=null is accepted as
 *   the landing even when the project has landable sessions. The intent is
 *   project-bound: a tab switch invalidates it (and the transition branch
 *   never consults it).
 */
export function shouldLandProject(input: {
  /** activeProjectId differs from the last project this effect landed. */
  transition: boolean
  /** The focused panel currently shows the sessions navigator. */
  isSessions: boolean
  details: ProjectFocusedSession
  /** resolveProjectLanding answers a session (not the empty state). */
  hasLandingSession: boolean
  /** The user explicitly requested THIS project's empty state (C4 R3). */
  emptyIntent?: boolean
  /** The panel stack is empty (e.g. compact `<` back-to-list closed the panel). */
  panelStackEmpty?: boolean
}): boolean {
  if (input.transition) {
    return input.details !== 'mine'
  }
  if (!input.isSessions) return false
  switch (input.details) {
    case 'foreign':
      return true
    case 'unknown':
    case 'mine':
      return false
    case 'none':
      return (input.emptyIntent || input.panelStackEmpty) ? false : input.hasLandingSession
  }
}

/** POO-205 C4 (R4), opened by POO-269 D10: where a "new chat" request lands
 * in a COMMITTED space (enterprise or personal alike — entry consistency).
 * Pure — the caller performs the tab/navigation side effects.
 *
 * - Inside a project tab: the project's OWN empty state (zero-write; R3).
 * - On any other tab: the most recently VISITED project that is still in the
 *   visible directory (visit order first, a project that has become
 *   invisible is skipped, not fatal) — opened as a tab and landed on its
 *   empty state.
 * - No accessible project at all: home + the「先创建或进入一个项目」hint.
 *
 * Only an UN-COMMITTED window (`spaceKind === null` — pre-hydration or a
 * local-account window) keeps the legacy assistant default. The old
 * `personal-default` variant was renamed `legacy-default` by D10: it never
 * meant "the personal space's default" — a committed personal space routes
 * projects exactly like an enterprise one.
 */
export type ChatEntryTarget =
  | { kind: 'legacy-default' }
  | { kind: 'project'; projectId: string }
  | { kind: 'home-hint' }

export function resolveChatEntryTarget(input: {
  spaceKind: 'personal' | 'enterprise' | null
  /** The currently active tab instance, if any. */
  activeTab: { type: string; project?: { projectId: string } } | null
  /** Project ids, most recently visited first (readProjectVisitOrder). */
  recentProjectIds: ReadonlyArray<string>
  /** The projects the directory currently lists (visible + accessible). */
  visibleProjects: ReadonlyArray<{ id: string }>
}): ChatEntryTarget {
  if (input.spaceKind === null) return { kind: 'legacy-default' }
  if (input.activeTab?.type === 'project' && input.activeTab.project?.projectId) {
    return { kind: 'project', projectId: input.activeTab.project.projectId }
  }
  const visibleIds = new Set(input.visibleProjects.map(project => project.id))
  for (const projectId of input.recentProjectIds) {
    if (visibleIds.has(projectId)) return { kind: 'project', projectId }
  }
  return { kind: 'home-hint' }
}

/** The project payload the enterprise new-session entry passes through (a
 * full LightweightProjectInput satisfies it; directory entries match). */
export type EnterpriseChatEntryProject = LightweightProjectInput

/** POO-205 C4-fix + POO-240 U3 (m1): the KNOWN-project tail of the
 * enterprise entry sequence — arm the empty-state intent BEFORE the tab
 * activates, enter the project (open/activate the tab + publish the active
 * project), unarm the intent when the entry failed to publish, then land the
 * editable empty state. THE one implementation: both the C4 routing below
 * (resolved-target branch) and NavigationContext's first-entry
 * `enterKnownProjectEmptyState` delegate here, so the ordering discipline
 * exists exactly once. Returns whether the entry published the project. */
export async function enterProjectLandedEmptyState(ports: {
  project: EnterpriseChatEntryProject
  /** Arm the empty-state intent for THIS project (BEFORE enterProject). */
  recordEmptyStateIntent: (projectId: string) => void
  /** The entry failed to publish the project — unarm the intent. */
  discardEmptyStateIntent: () => void
  /** Open/activate the project tab and publish the active project. */
  enterProject: (project: EnterpriseChatEntryProject) => Promise<unknown>
  /** POO-253 F1: optional prefill text carried by `action/new-session?input=...`. */
  prefillInput?: string
  /** POO-253 F1: record one-shot prefill for the landed project's empty-state composer. */
  recordEmptyStatePrefill?: (projectId: string, input: string) => void
  /** Navigate to the (now or already active) project's empty state. */
  landEmptyState: (projectId?: string | null) => void
}): Promise<boolean> {
  ports.recordEmptyStateIntent(ports.project.id)
  const entered = await ports.enterProject(ports.project)
  if (!entered) {
    ports.discardEmptyStateIntent()
  } else if (ports.prefillInput) {
    ports.recordEmptyStatePrefill?.(ports.project.id, ports.prefillInput)
  }
  ports.landEmptyState(entered ? ports.project.id : null)
  return Boolean(entered)
}

/** POO-205 C4-fix: where the enterprise「新建会话」request ended up. */
export type EnterpriseChatEntryOutcome = 'in-project-empty' | 'project-empty' | 'home-hint'

/** POO-205 C4 (R4) + C4-fix; POO-269 D10: the ENTIRE new-session routing for
 * a COMMITTED space (enterprise — the historical caller — or a personal
 * space via the `spaceKind` port) as ONE injectable sequence —
 * NavigationContext only wires the ports. The ordering IS the fix: when the request targets a
 * project that is NOT already active (Home ⌘N with the tab closed, or open
 * but not focused), `recordEmptyStateIntent` arms the empty-state markers
 * BEFORE `enterProject` activates the tab. The project-landing invariant's
 * effect therefore always sees the project as already landed
 * (transition=false) with the intent armed — there is no interleave in which
 * its stored/recent-conversation landing can race the empty-state navigation
 * (the bug: reopening the most recent project landed its latest conversation
 * instead of the empty state). The already-active case is synchronous
 * (landEmptyState only): no window exists at all. An entry that fails to
 * publish the project discards the armed intent so a later NORMAL entry
 * keeps its full landing behavior. No path creates a session. */
export async function routeEnterpriseNewSessionToTarget(ports: {
  /** POO-269 D10: the committed space kind this request routes for — both
   * committed kinds route projects. An un-committed `null` window never
   * reaches this port (the callers' committed-kind gate stops it first);
   * omitting the port falls back to 'enterprise' so the pre-POO-269 callers
   * (and their tests) keep their exact behavior. */
  spaceKind?: 'personal' | 'enterprise'
  /** The active project at call time (null = Home / other tabs). */
  getActiveProjectId: () => string | null
  /** The active tab (resolveChatEntryTarget input). */
  getActiveTab: () => { type: string; project?: { projectId: string } } | null
  /** Project ids, most recently visited first (readProjectVisitOrder). */
  getRecentProjectIds: () => ReadonlyArray<string>
  /** The visible enterprise directory (the caller maps its list source). */
  listVisibleProjects: () => Promise<ReadonlyArray<EnterpriseChatEntryProject>>
  /** No accessible project: activate Home + surface the hint. */
  abortToHome: () => void
  /** Arm the empty-state intent for THIS project (BEFORE enterProject). */
  recordEmptyStateIntent: (projectId: string) => void
  /** The entry failed to publish the project — unarm the intent. */
  discardEmptyStateIntent: () => void
  /** Open/activate the project tab and publish the active project. */
  enterProject: (project: EnterpriseChatEntryProject) => Promise<unknown>
  /** POO-253 F1: optional prefill text carried by `action/new-session?input=...`. */
  prefillInput?: string
  /** POO-253 F1: record one-shot prefill for the landed project's empty-state composer. */
  recordEmptyStatePrefill?: (projectId: string, input: string) => void
  /** Navigate to the (now or already active) project's empty state. */
  landEmptyState: (projectId?: string | null) => void
}): Promise<EnterpriseChatEntryOutcome> {
  const activeProjectId = ports.getActiveProjectId()
  if (activeProjectId) {
    if (ports.prefillInput) {
      ports.recordEmptyStatePrefill?.(activeProjectId, ports.prefillInput)
    }
    ports.landEmptyState(activeProjectId)
    return 'in-project-empty'
  }
  const projects = await ports.listVisibleProjects()
  const target = resolveChatEntryTarget({
    spaceKind: ports.spaceKind ?? 'enterprise',
    activeTab: ports.getActiveTab(),
    recentProjectIds: ports.getRecentProjectIds(),
    visibleProjects: projects,
  })
  const project = target.kind === 'project'
    ? projects.find(candidate => candidate.id === target.projectId)
    : undefined
  if (!project) {
    ports.abortToHome()
    return 'home-hint'
  }
  await enterProjectLandedEmptyState({
    project,
    recordEmptyStateIntent: ports.recordEmptyStateIntent,
    discardEmptyStateIntent: ports.discardEmptyStateIntent,
    enterProject: ports.enterProject,
    prefillInput: ports.prefillInput,
    recordEmptyStatePrefill: ports.recordEmptyStatePrefill,
    landEmptyState: ports.landEmptyState,
  })
  return 'project-empty'
}

/** Enter a project of the committed organization (lightweight). Returns the
 * published ActiveProjectRef (or null when the caller's scope was incomplete
 * — the click is then a no-op, never a fake navigation).
 *
 * POO-205 C3: this function NO LONGER navigates. The conversation landing
 * (stored selection → recent real conversation → empty state) belongs to
 * NavigationProvider's project-landing invariant, keyed off the active
 * project THIS function publishes — one enforcement point instead of two
 * racing navigators (tab A ⇄ tab B switching never keeps the previous
 * project's conversation).
 *
 * POO-430 U2 (home continue card): `options.targetSessionId` FORCES that
 * landing to a specific conversation for ONE pass — the home「继续上次」
 * click must open the project's most recent real conversation, not the
 * stored selection. The target is parked in the one-shot map below and
 * consumed by the landing invariant's next pass (see
 * consumeProjectLandingTargetSession); every caller that omits the option
 * keeps the exact stored-selection semantics. */
export async function enterProjectLightweight(
  accountId: string,
  project: LightweightProjectInput,
  store?: JotaiStore,
  options?: { targetSessionId?: string },
): Promise<ActiveProjectRef | null> {
  if (!accountOk(accountId) || !project.id || !project.organizationProductSpaceId) return null
  const ref = activeProjectRefOf(accountId, project)
  // Spec §10: entering a project OPENS ITS TAB (title = project name). The
  // App-level effect on the active tab re-publishes the active project from
  // the tab payload; this eager setActiveProject flips the NavigationProvider
  // project-landing invariant immediately (tab A → tab B lands B's session,
  // not A's) and keeps the pre-navigation zero-write first send bound.
  // The caller's jotai store (useStore) — the app runs inside a Jotai
  // Provider, so getDefaultStore would be a DIFFERENT store the UI never reads.
  const jotai = store ?? (() => { throw new Error('project entry requires the jotai store') })()
  jotai.set(openProjectTabAtom, {
    projectId: project.id,
    name: project.name,
    ...(project.purpose !== undefined ? { purpose: project.purpose } : {}),
    ...(project.instructions !== undefined ? { instructions: project.instructions } : {}),
    // POO-269 D11: a personal project carries no enterprise id — the tab
    // payload omits the key (it reads back undefined, never an empty string).
    ...(project.organizationEnterpriseId !== undefined
      ? { organizationEnterpriseId: project.organizationEnterpriseId }
      : {}),
    // POL-379 (POO-358): the policy rides the tab payload (可空) — an r1 row's
    // `null` stays null (explicitly unknown), an absent key stays absent.
    ...(project.fileEditPolicy !== undefined
      ? { fileEditPolicy: project.fileEditPolicy }
      : {}),
    // POO-537 (POL-397): the archive stamp rides the payload — the tab badge
    // (「已归档」小标, HOME5-A-05) renders from it and the reconciliation
    // refresh flips it live (A-08). Absent = unarchived.
    ...(project.archivedAt !== undefined ? { archivedAt: project.archivedAt } : {}),
    organizationProductSpaceId: project.organizationProductSpaceId,
    myRole: project.myRole,
  })
  // POO-430 U2: park the forced landing target BEFORE the active project is
  // published — the landing invariant's effect reads it on the pass this
  // publish triggers. A failed publish (the early returns above) never
  // reaches this, so no stale target is left behind for a later entry.
  if (options?.targetSessionId) {
    setProjectLandingTargetSession(project.id, options.targetSessionId)
  }
  setActiveProject(ref)
  recordProjectVisit(accountId, project.id)
  return ref
}

function accountOk(accountId: string): boolean {
  return accountId.trim().length > 0
}

// ── POO-430 U2 — the one-shot forced landing target ──────────────────────────
// The home「继续上次」card enters a project AND lands its most recent real
// conversation — not the project's stored selection. The landing is owned by
// NavigationProvider's invariant (POO-205 C3), so the force cannot be a
// second navigator: the entering call parks the target here, and the
// invariant's NEXT pass consumes it (exactly once). A module-level map is the
// right scope — the invariant lives in a different module and the target is
// as ephemeral as the click; a renderer reload forgets it harmlessly (the
// card click itself is equally gone).

const pendingLandingTargetByProjectId = new Map<string, string>()

/** Parks the one-shot landing target for a project (overwrites any earlier
 * one — the LAST continue click wins). Only enterProjectLightweight writes. */
export function setProjectLandingTargetSession(projectId: string, sessionId: string): void {
  if (!projectId || !sessionId) return
  pendingLandingTargetByProjectId.set(projectId, sessionId)
}

/**
 * Consumes the parked target for a project — the read REMOVES it, so the
 * invariant's next pass is the only one that ever sees it (the stored
 * selection resumes from the following pass). Returns null when nothing is
 * parked.
 */
export function consumeProjectLandingTargetSession(projectId: string): string | null {
  const target = pendingLandingTargetByProjectId.get(projectId)
  if (target === undefined) return null
  pendingLandingTargetByProjectId.delete(projectId)
  return target
}

/** Test-only: drop every parked landing target. */
export function __resetProjectLandingTargetsForTests(): void {
  pendingLandingTargetByProjectId.clear()
}

/**
 * The React binding: the enter callback bound to the CALLER'S jotai store.
 * The HomePage cards share ONE instance through the module store, so the
 * capability stays live wherever this hook is mounted. (The historyFailed
 * toast retired with the entry's own history read — POO-205 C3 moved the
 * conversation landing into NavigationProvider's invariant, which owns its
 * own failure faces.)
 */
export function useProjectLightweightEntry() {
  // The caller's jotai store: the app runs inside a JotaiProvider, so the
  // project-tab write MUST ride the context store (getDefaultStore would be
  // a store the UI never reads).
  const store = useStore()
  const enter = useCallback((accountId: string, project: LightweightProjectInput): Promise<ActiveProjectRef | null> => {
    return enterProjectLightweight(accountId, project, store)
  }, [store])
  return { enterProject: enter }
}
