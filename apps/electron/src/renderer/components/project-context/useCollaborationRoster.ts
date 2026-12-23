import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ProjectMember } from '@polo-ai/shared/protocol'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import { membersErrorKey } from './useProjectMembers'
import {
  projectMembersScopeKey,
  readProjectMembersSnapshot,
  requestProjectMembers,
  subscribeProjectMembersSnapshot,
  type ProjectMembersScope,
  type ProjectMembersSnapshot,
} from './project-members-store'

/**
 * POO-205 collaboration-roster state hook (rewritten from the POO-196 R3
 * roster; POO-383 U4: a READ-ONLY projection of the SHARED members store).
 * The safe all-roles projection of ONE project's members — the header count
 * and the management panel consume the SAME `pm:listProjectMembers` answer
 * through `project-members-store.ts`, so mounting both costs ONE wire read
 * (PFR-47). POO-487 P1-1: after a panel mutation the header follows the
 * INVALIDATION re-read (the legacy-shaped command answer is never adopted),
 * with `reload` forcing its own read that single-flight dedupes against it.
 *
 * The projection carries NO contact and NO governance fields. The member
 * count is the SERVER's full array length — `pm:listProjectMembers` answers
 * the complete list (no pagination), so the client counts exactly what the
 * server sent and never a fabricated 0; the viewer's role is derived from
 * the list's own row for the acting account. A forbidden read is a real
 * authority loss: the store cleared the data, so count and role fall back to
 * unknown — never a stale roster behind the error (失权即清数据).
 *
 * Name search is CLIENT-side over the loaded snapshot (the wire takes no `q`
 * on this channel). Every scope change (account / space / project) moves to
 * another store key; the projection resets with the empty snapshot. Nothing
 * here is persisted; the count a header shows dies with the scope.
 */

/** POO-383 review F6: the roster keys on the store's unified
 * `acct::workspace::space::project` form — callers hand the optional
 * `workspaceId` through (it never reaches the pm wire). */
export type CollaborationRosterScope = ProjectMembersScope

export interface CollaborationRosterMember {
  accountId: string
  displayName: string | null
  /** POO-487: account avatar (null → initials block). */
  avatarUrl: string | null
  role: 'owner' | 'manager' | 'member'
  isSelf: boolean
}

export type CollaborationRosterState = {
  members: CollaborationRosterMember[]
  /** The server snapshot's member count; `null` means unknown — the UI
   * keeps a "members" affordance instead of showing a fabricated 0. */
  totalActiveMembers: number | null
  viewerRole: CollaborationRosterMember['role'] | null
  nextCursor: string | null
  loading: boolean
  loadingMore: boolean
  /** i18n key of the load failure. */
  errorKey: string | null
}

function toRosterMembers(items: readonly ProjectMember[], accountId: string): CollaborationRosterMember[] {
  return items.map(member => ({
    accountId: member.accountId,
    displayName: member.displayName,
    avatarUrl: member.avatarUrl ?? null,
    role: member.role,
    isSelf: member.accountId === accountId,
  }))
}

const EMPTY_SNAPSHOT: ProjectMembersSnapshot = {
  members: [],
  error: null,
  fetching: false,
  loaded: false,
  version: 0,
}

function emptyRoster(): CollaborationRosterState {
  return {
    members: [],
    totalActiveMembers: null,
    viewerRole: null,
    nextCursor: null,
    loading: false,
    loadingMore: false,
    errorKey: null,
  }
}

export function useCollaborationRoster(scope: CollaborationRosterScope | null) {
  const scopeKey = scope
    ? `${scope.accountId}:${scope.productSpaceId}:${scope.organizationEnterpriseId}:${scope.projectId}`
    : null
  const storeKey = projectMembersScopeKey(scope)

  // POO-421 B2: callers build the scope object INLINE per render (ChatPage's
  // re-renders per streamed text delta), so keying the memos below on the
  // object identity re-created the whole projection — and the object returned
  // to the caller — on every render. The memo scope key covers the roster's
  // identity fields (account / space / org / project) but NOT workspaceId:
  // workspaceId partitions the DATA through `storeKey` (which includes it)
  // and rides `latestScopeRef` into the wire requests, so it never needs to
  // invalidate these memos directly. The latest object rides a ref for the
  // request callbacks and the projection read.
  const latestScopeRef = useRef(scope)
  latestScopeRef.current = scope

  const [query, setQuery] = useState('')

  const subscribe = useCallback(
    (listener: () => void) => subscribeProjectMembersSnapshot(storeKey, listener),
    [storeKey],
  )
  const getSnapshot = useCallback(() => {
    if (!storeKey) return EMPTY_SNAPSHOT
    return readProjectMembersSnapshot(storeKey)
  }, [storeKey])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  // The projection: the store key is scope-partitioned, so a scope change
  // reads the empty snapshot of the new key until ITS own write lands — the
  // previous scope's late writes are invisible here by construction.
  const projected = useMemo<CollaborationRosterState>(() => {
    const currentScope = latestScopeRef.current
    if (!currentScope || !scopeKey) return emptyRoster()
    const errorKey = snapshot.error != null
      ? membersErrorKey(readRpcErrorCode(snapshot.error))
      : null
    const members = toRosterMembers(snapshot.members, currentScope.accountId)
    const mine = members.find(member => member.isSelf)
    return {
      members,
      // `loaded` separates 「已加载的空名单」(0) from 「还没有数据」(null) —
      // the header keeps a members affordance instead of a fabricated 0.
      totalActiveMembers: snapshot.loaded ? members.length : null,
      viewerRole: mine?.role ?? null,
      nextCursor: null,
      loading: snapshot.fetching && snapshot.members.length === 0,
      loadingMore: false,
      errorKey,
    }
  }, [scopeKey, snapshot])

  // Scope change (account / space / project) clears the query and lets the
  // store's single-flight serve the new key.
  useEffect(() => {
    setQuery('')
    if (scope) void requestProjectMembers(scope, 'adopt-or-fetch').catch(() => {
      // The failure is already in the shared snapshot; the face reads it.
    })
  }, [scopeKey]) // eslint-disable-line react-hooks/exhaustive-deps -- `scope` follows `scopeKey`

  /** Client-side name search over the loaded snapshot: a new query filters
   * in place (no re-read — the wire channel has no `q`). The raw text is
   * stored verbatim (C10) — matching normalizes (trim/case) at filter time,
   * so "Al ice" still finds Alice and a whitespace-only query stays a
   * no-op filter instead of silently rewriting the input. */
  const search = useCallback((nextQuery: string) => {
    setQuery(nextQuery.slice(0, 128))
  }, [])

  /** The full snapshot's filtered view (query applied). Kept separate from
   * `members` so count surfaces can keep reading the UNFILTERED total. */
  const visibleMembers = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase()
    if (!normalized) return projected.members
    return projected.members.filter(member =>
      (member.displayName ?? '').toLocaleLowerCase().includes(normalized))
  }, [projected.members, query])

  const retry = useCallback(() => {
    const currentScope = latestScopeRef.current
    if (!currentScope) return
    if (!projected.errorKey) return
    // A failure was never cached as the answer, but force makes the intent
    // explicit: a fresh wire read that rides the single-flight.
    void requestProjectMembers(currentScope, 'force').catch(() => {})
  }, [projected.errorKey])

  return useMemo(() => ({
    scopeKey,
    query,
    members: visibleMembers,
    allMembers: projected.members,
    totalActiveMembers: projected.totalActiveMembers,
    viewerRole: projected.viewerRole,
    enterpriseName: null,
    nextCursor: null,
    loading: projected.loading,
    loadingMore: false,
    errorKey: projected.errorKey,
    search,
    loadMore: () => {},
    retry,
    /** Unconditional re-read (C10), POO-487 P1-1: the host wires this as the
     * panel's `onMembersChanged` — a member command's answer is legacy-shaped
     * and must never be adopted off the store, so the reload FORCES a fresh
     * `pm:listProjectMembers` read (the r4-negotiated wire). Single-flight
     * makes it free when the invalidation's own re-read is still in flight. */
    reload: () => {
      const currentScope = latestScopeRef.current
      if (!currentScope) return
      void requestProjectMembers(currentScope, 'force').catch(() => {})
    },
    // POO-421 B2: keyed per scope KEY (not the per-render scope object), so
    // the returned roster keeps ONE identity between real state changes —
    // the panel element in ChatPage can memo on it. `query` is a dep because
    // the raw text is returned verbatim (C10): even a whitespace-only edit
    // must reach the controlled search box (and thus rebuild the object).
  }), [projected.loading, projected.errorKey, projected.totalActiveMembers, projected.viewerRole, projected.members, query, retry, scopeKey, search, visibleMembers])
}
