import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { PmProjectScopeInput, ProjectAssignableRole, ProjectMember, ProjectRole } from '@polo-ai/shared/protocol'
import { classifyProjectFailure } from '@polo-ai/shared/admin/failure-class'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import { memberActionErrorKey } from '../projects/projects-api'
import {
  invalidateProjectMembers,
  projectMembersScopeKey,
  readProjectMembersSnapshot,
  requestProjectMembers,
  subscribeProjectMembersSnapshot,
  type ProjectMembersScope,
  type ProjectMembersSnapshot,
} from './project-members-store'
import { projectFailureMessageKey } from './project-failure-copy'

/**
 * POO-205 project-members state hook (Spec Q10: project members ⊆ the
 * organization roster; the targeted invitation flow is RETIRED).
 *
 * POO-383 U4: the list itself moved into the SHARED per-scope store
 * (`project-members-store.ts`) — the members header (useCollaborationRoster)
 * and this panel consume ONE wire answer, and failures are never cached as
 * the answer. POO-487 P1-1: a member command's response rides the FROZEN
 * legacy r1 shape (personal display name, no avatar) — adopting it would
 * paint a legacy page over the r4 projection and its refreshed fetchedAt
 * would suppress the re-read for the TTL. So a successful mutation instead
 * INVALIDATES the shared snapshot (`invalidateProjectMembers`), which
 * discards the cached answer and re-reads through `pm:listProjectMembers`
 * (the r4-negotiated wire): the panel and the header converge onto the
 * server's authoritative projection — the row keeps the space name + avatar.
 * Authority stays server-side: the hook renders WHAT the wire answered and
 * re-classifies the viewer from the member list itself. A forbidden read is
 * a real lost-access state: the store cleared the data, so the panel shows
 * the lost-access face (失权即清数据).
 *
 * Management commands (add / role change / remove) surface their own
 * per-command error keys; every scope change (account / space / project)
 * moves to a different store key, so nothing leaks across scopes. Nothing
 * here is persisted.
 */

/** The store's EMPTY constant shape for cheap comparisons. */
const EMPTY_SNAPSHOT: ProjectMembersSnapshot = {
  members: [],
  error: null,
  fetching: false,
  loaded: false,
  version: 0,
}

/**
 * Stable i18n key for a member-list load failure (POO-383 U5 thin wrapper):
 * the business-rule keys first (键与文案保留不动), then the failure
 * classifier's class copy.
 */
export function membersErrorKey(code: string | null): string {
  switch (code) {
    case 'prj_forbidden':
    case 'forbidden':
      return 'projectMembers.error.forbidden'
    case 'prj_not_found':
    case 'not_found':
      return 'projectMembers.error.notFound'
    case 'prj_space_mismatch':
    case 'pm_scope_changed':
      return 'projectMembers.error.scopeChanged'
    case 'pm_unavailable_in_personal':
      return 'projectMembers.error.spaceRequired'
  }
  return projectFailureMessageKey('pm', classifyProjectFailure({}, 'pm', code).class)
    ?? 'projectMembers.error.generic'
}

export type MemberListState = {
  items: ProjectMember[]
  loading: boolean
  mutating: boolean
  /** i18n key of the load failure (first read). */
  errorKey: string | null
}

function emptyList(): MemberListState {
  return { items: [], loading: false, mutating: false, errorKey: null }
}

export type MemberMutationOutcome =
  | { ok: true }
  | { ok: false; errorKey: string }

/** The 4 protocol scope keys, verbatim. The pm wire schemas are `.strict()`,
 * so any UI-only field that leaks into an RPC input (e.g. a viewerRoleHint
 * spread) is rejected server-side as an unknown key — the hint travels as
 * the hook's second argument instead, never inside the scope object. */
function wireScope(scope: PmProjectScopeInput): PmProjectScopeInput {
  return {
    accountId: scope.accountId,
    productSpaceId: scope.productSpaceId,
    organizationEnterpriseId: scope.organizationEnterpriseId,
    projectId: scope.projectId,
  }
}

export function useProjectMembers(scope: ProjectMembersScope | null, viewerRoleHint?: ProjectRole | null) {
  const scopeKey = scope
    ? `${scope.accountId}:${scope.productSpaceId}:${scope.organizationEnterpriseId}:${scope.projectId}`
    : null
  // The STORE key (×:: partitioning) — also the signin-state partition.
  const storeKey = projectMembersScopeKey(scope)

  // The list is the store's shared snapshot (POO-383 U4): mounted panel
  // instances converge onto ONE answer.
  const subscribe = useCallback(
    (listener: () => void) => subscribeProjectMembersSnapshot(storeKey, listener),
    [storeKey],
  )
  const getSnapshot = useCallback(() => {
    if (!storeKey) return EMPTY_SNAPSHOT
    return readProjectMembersSnapshot(storeKey)
  }, [storeKey])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const [mutating, setMutating] = useState(false)
  // The mutation epoch: a scope change rejects an in-flight command's UI
  // outcome (the write-through itself is scope-partitioned and harmless).
  const mutateGenerationRef = useRef(0)

  // The viewer's live role comes from THIS project's member list — the list
  // is the authority (Q10: membership is the admin wire's answer, never a
  // client-side guess). A forbidden read clears the list, so the role
  // degrades to the hint and every management affordance disappears.
  const loadErrorKey = snapshot.error != null
    ? membersErrorKey(readRpcErrorCode(snapshot.error))
    : null

  const viewerRole: ProjectRole | null = useMemo(() => {
    if (!scope) return null
    const mine = snapshot.members.find(member => member.accountId === scope.accountId)
    if (mine) return mine.role
    return loadErrorKey ? null : (viewerRoleHint ?? null)
  }, [scope, viewerRoleHint, loadErrorKey, snapshot.members])

  // POL-379 two-tier (POO-358): management authority is the manager tier.
  // The `owner` comparison stays as belt-and-braces for a legacy literal that
  // could still ride an old cached wire answer; the DISPLAYED vocabulary is
  // manager/member only (the panel's word list).
  const canManage = viewerRole === 'owner' || viewerRole === 'manager'
  const lostAccess = loadErrorKey === 'projectMembers.error.forbidden'

  const load = useCallback(async () => {
    if (!scope) return
    // Single-flight lives in the store; adopt-or-fetch costs nothing while a
    // fresh answer stands, and re-reads after a failure (failures are never
    // cached as the answer).
    try {
      await requestProjectMembers(scope, 'adopt-or-fetch')
    } catch {
      // The failure is already in the shared snapshot; the faces read it.
    }
  }, [scope])

  // Scope change (account / space / project) moves to another store key and
  // rejects the UI outcome of an in-flight command.
  useEffect(() => {
    mutateGenerationRef.current += 1
    setMutating(false)
    if (scope) void load()
  }, [scopeKey]) // eslint-disable-line react-hooks/exhaustive-deps -- `load` follows `scope`, captured by scopeKey

  /** pm:addProjectMembers — bulk pick from the organization roster. The
   * command's response is legacy-shaped (POO-487 P1-1), so it is NEVER
   * adopted: the success INVALIDATES the shared snapshot and the store
   * re-reads through the r4-negotiated `pm:listProjectMembers` — the panel
   * and the header converge onto the r4 projection. POL-379: the granted
   * role is the two-tier vocabulary (manager|member). */
  const addMembers = useCallback(async (accountIds: readonly string[], role: ProjectAssignableRole): Promise<MemberMutationOutcome> => {
    if (!scope || accountIds.length === 0) return { ok: false, errorKey: 'projectMembers.error.generic' }
    const generation = mutateGenerationRef.current
    setMutating(true)
    try {
      await window.electronAPI.pmAddProjectMembers({
        ...wireScope(scope),
        command: { accountIds: [...accountIds], role },
      })
      if (generation !== mutateGenerationRef.current) return { ok: false, errorKey: 'projectMembers.error.scopeChanged' }
      invalidateProjectMembers(scope)
      return { ok: true }
    } catch (error) {
      if (generation !== mutateGenerationRef.current) return { ok: false, errorKey: 'projectMembers.error.scopeChanged' }
      return { ok: false, errorKey: memberActionErrorKey(readRpcErrorCode(error)) }
    } finally {
      if (generation === mutateGenerationRef.current) setMutating(false)
    }
  }, [scope])

  /** pm:updateProjectMember — a role change (POL-379: the target role is
   * manager|member only). The command's answer row is legacy-shaped
   * (POO-487 P1-1), so the single-row swap into the snapshot is GONE: the
   * success INVALIDATES the shared snapshot and the store re-reads through
   * the r4-negotiated `pm:listProjectMembers` — the swapped-in row can never
   * paint a legacy page over the r4 projection. */
  const updateMemberRole = useCallback(async (targetAccountId: string, role: ProjectAssignableRole): Promise<MemberMutationOutcome> => {
    if (!scope) return { ok: false, errorKey: 'projectMembers.error.generic' }
    const generation = mutateGenerationRef.current
    setMutating(true)
    try {
      await window.electronAPI.pmUpdateProjectMember({
        ...wireScope(scope),
        targetAccountId,
        role,
      })
      if (generation !== mutateGenerationRef.current) return { ok: false, errorKey: 'projectMembers.error.scopeChanged' }
      invalidateProjectMembers(scope)
      return { ok: true }
    } catch (error) {
      if (generation !== mutateGenerationRef.current) return { ok: false, errorKey: 'projectMembers.error.scopeChanged' }
      return { ok: false, errorKey: memberActionErrorKey(readRpcErrorCode(error)) }
    } finally {
      if (generation === mutateGenerationRef.current) setMutating(false)
    }
  }, [scope])

  /** pm:removeProjectMember — leaves the project. The command's answer is
   * legacy-shaped (POO-487 P1-1) and is NEVER adopted: the success
   * INVALIDATES the shared snapshot and the store re-reads through the
   * r4-negotiated `pm:listProjectMembers` (one extra round-trip buys the
   * authoritative r4 projection — A1/C10's zero-read write-through is
   * retired for the identity client). */
  const removeMember = useCallback(async (targetAccountId: string): Promise<MemberMutationOutcome> => {
    if (!scope) return { ok: false, errorKey: 'projectMembers.error.generic' }
    const generation = mutateGenerationRef.current
    setMutating(true)
    try {
      await window.electronAPI.pmRemoveProjectMember({ ...wireScope(scope), targetAccountId })
      if (generation !== mutateGenerationRef.current) return { ok: false, errorKey: 'projectMembers.error.scopeChanged' }
      invalidateProjectMembers(scope)
      return { ok: true }
    } catch (error) {
      if (generation !== mutateGenerationRef.current) return { ok: false, errorKey: 'projectMembers.error.scopeChanged' }
      return { ok: false, errorKey: memberActionErrorKey(readRpcErrorCode(error)) }
    } finally {
      if (generation === mutateGenerationRef.current) setMutating(false)
    }
  }, [scope])

  const state: MemberListState = useMemo(() => ({
    items: [...snapshot.members],
    loading: snapshot.fetching && snapshot.members.length === 0,
    mutating,
    errorKey: loadErrorKey,
  }), [loadErrorKey, mutating, snapshot.fetching, snapshot.members])

  return useMemo(() => ({
    scopeKey,
    members: state.items,
    loading: state.loading,
    mutating: state.mutating,
    errorKey: state.errorKey,
    viewerRole,
    canManage,
    lostAccess,
    reload: load,
    addMembers,
    updateMemberRole,
    removeMember,
  }), [addMembers, canManage, load, loadErrorKey, lostAccess, removeMember, scopeKey, state, updateMemberRole, viewerRole])
}
