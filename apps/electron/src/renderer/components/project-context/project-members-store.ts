import type { PmProjectScopeInput, ProjectMember } from '@polo-ai/shared/protocol'
import { classifyProjectFailure } from '@polo-ai/shared/admin/failure-class'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import { clearProjectSigninRequired, markProjectSigninRequired, observeProjectScopeRead } from './project-signin-state'

/**
 * POO-383 U4 — the ONE shared project-members store (the capabilities store's
 * `acct::workspace::space::project` key form — review F6), shaped after the
 * capabilities store precedent (useProjectAssets.ts): a module-level external
 * store read through `useSyncExternalStore`, single-flight wire reads per
 * key, generation-gated completions, and a TTL on ADOPTION only.
 *
 * Contracts (POO-383 定案; POO-487 P1-1 修订):
 * - 页头 (useCollaborationRoster) and 面板 (useProjectMembers) consume ONE
 *   answer — `pm:listProjectMembers` fires at most once however many readers
 *   mount (PFR-47);
 * - POO-487 P1-1: a member command's response rides the FROZEN legacy r1
 *   shape (personal name, no avatar), so mutations NO LONGER write it
 *   through — a successful command calls `invalidateProjectMembers`, which
 *   drops the cached answer (fetchedAt = 0) and re-reads through the
 *   r4-negotiated `pm:listProjectMembers`. `writeProjectMembersSnapshot`
 *   remains the write-through primitive (it still bumps the key's generation
 *   so a pre-command in-flight read is discarded when it lands — review F7);
 * - failures are never cached as the answer (`fetchedAt` stays 0, so the next
 *   adopt-or-fetch re-reads); a forbidden read CLEARS the data (失权即清数据);
 * - the store is keyed by (account, workspace, space, project) — an account
 *   or scope switch can never adopt a previous scope's roster;
 * - a failure classifying to `signinRequired` marks the first-class
 *   sign-in state for THIS scope key; a success for the same scope clears it,
 *   and a read starting for another scope clears a standing verdict.
 */

/**
 * The renderer scope the members store keys on: the strict pm wire scope plus
 * the OPTIONAL workspace id. POO-383 review F6: the store key adopts the
 * capabilities store's `acct::workspace::space::project` form so BOTH stores
 * mark and clear the first-class sign-in verdict under ONE key per project —
 * the old `acct::space::enterprise::project` shape let a members success and a
 * capabilities mark disagree about which scope a verdict belonged to.
 * `workspaceId` never reaches the pm wire: every wire input is built
 * field-by-field (the `.strict()` pm schemas reject unknown keys).
 */
export type ProjectMembersScope = PmProjectScopeInput & { workspaceId?: string }

/** The shared roster cache TTL — one answer per project for this long. */
export const PROJECT_MEMBERS_CACHE_TTL_MS = 60_000

/**
 * The store's immutable per-key snapshot. Every write replaces the object
 * (stable reference between writes — the useSyncExternalStore contract) and
 * bumps `version`. A fetch START also writes (`fetching: true`) so a first
 * reader shows the loading face while a refresh keeps its previous answer.
 */
export interface ProjectMembersSnapshot {
  /** The last SUCCESSFUL answer; empty while loading or after a failure
   * (failures clear the rows — never a stale roster behind an error). */
  members: readonly ProjectMember[]
  /** The last fetch failure — never an adopted answer. */
  error: unknown | null
  fetching: boolean
  /** True once a SUCCESSFUL answer (wire read or mutation write-through) has
   * landed for this key — the projection distinguishes 「已加载的空名单」
   * from 「还没有数据」(count unknown) by this flag. */
  loaded: boolean
  version: number
}

interface StoreEntry {
  snapshot: ProjectMembersSnapshot
  /** Epoch ms of the snapshot's successful fetch; 0 = no adoptable answer
   * (a failure, an invalidation, or nothing yet). The TTL gates ADOPTION
   * only — a mounted reader keeps its last answer until a write lands. */
  fetchedAt: number
  listeners: Set<() => void>
}

const EMPTY_MEMBERS_SNAPSHOT: ProjectMembersSnapshot = {
  members: [],
  error: null,
  fetching: false,
  loaded: false,
  version: 0,
}

const membersStore = new Map<string, StoreEntry>()
const membersInflight = new Map<string, Promise<readonly ProjectMember[]>>()
/** Monotonic per-key generation: an invalidation bumps it so a wire read that
 * STARTED before the invalidation can never write its stale answer over the
 * fresh one. */
const membersGeneration = new Map<string, number>()

/** The value identity of a scope — the capabilities store's
 * `acct::workspace::space::project` form (review F6). A missing workspace id
 * reads as the '' bucket, exactly like the capabilities key's optional
 * account segment. */
export function projectMembersScopeKey(scope: ProjectMembersScope | null | undefined): string | null {
  return scope
    ? `${scope.accountId}::${scope.workspaceId ?? ''}::${scope.productSpaceId}::${scope.projectId}`
    : null
}

function storeEntryOf(key: string): StoreEntry {
  let entry = membersStore.get(key)
  if (!entry) {
    entry = { snapshot: EMPTY_MEMBERS_SNAPSHOT, fetchedAt: 0, listeners: new Set() }
    membersStore.set(key, entry)
  }
  return entry
}

/** Reads the CURRENT snapshot for one key (the useSyncExternalStore getter). */
export function readProjectMembersSnapshot(key: string | null): ProjectMembersSnapshot {
  if (!key) return EMPTY_MEMBERS_SNAPSHOT
  return membersStore.get(key)?.snapshot ?? EMPTY_MEMBERS_SNAPSHOT
}

/** Subscribes to one key's snapshot writes (the useSyncExternalStore
 * subscriber); a null key never fires. */
export function subscribeProjectMembersSnapshot(key: string | null, listener: () => void): () => void {
  if (!key) return () => {}
  const entry = storeEntryOf(key)
  entry.listeners.add(listener)
  return () => {
    const current = membersStore.get(key)
    if (!current) return
    current.listeners.delete(listener)
    // An never-written, not-inflight entry with no readers left is dead
    // weight — drop it. A written entry stays (the cache survives remounts).
    if (current.listeners.size === 0
      && current.snapshot.version === 0
      && !membersInflight.has(key)) {
      membersStore.delete(key)
    }
  }
}

function writeMembersSnapshot(
  key: string,
  next: (previous: ProjectMembersSnapshot) => ProjectMembersSnapshot,
): void {
  const entry = storeEntryOf(key)
  entry.snapshot = next(entry.snapshot)
  // Write-through: EVERY same-key subscriber (the header count, the panel,
  // …) re-renders with the new answer. One throwing subscriber must never
  // escape the write — an escaped throw would abort the fetch body before
  // its finally could clear the in-flight entry.
  for (const listener of [...entry.listeners]) {
    try {
      listener()
    } catch {
      // Subscriber errors stay subscriber-local; the store keeps serving.
    }
  }
}

/**
 * The ONE wire read behind every consumer. `adopt-or-fetch` adopts a fresh
 * success answer without a wire call; `force` always rides (or starts) a
 * read. Single-flight per key: concurrent readers share one call, and a
 * completion writes through to every subscriber — unless a generation bump
 * happened after this read started, in which case the pre-invalidation
 * answer is discarded. Rejects with the wire failure (every awaiting hook
 * classifies it for its own face); the snapshot carries it too.
 */
export async function requestProjectMembers(
  scope: ProjectMembersScope,
  mode: 'adopt-or-fetch' | 'force',
): Promise<readonly ProjectMember[]> {
  const key = projectMembersScopeKey(scope)
  if (!key) throw new Error('project members scope is unavailable')
  // 切 scope 即清除 a standing signin verdict that belonged to another scope.
  observeProjectScopeRead(key)
  if (mode === 'adopt-or-fetch') {
    const entry = membersStore.get(key)
    const { members, error } = entry?.snapshot ?? EMPTY_MEMBERS_SNAPSHOT
    const fetchedAt = entry?.fetchedAt ?? 0
    if (!error && fetchedAt > 0 && Date.now() - fetchedAt < PROJECT_MEMBERS_CACHE_TTL_MS) {
      return members
    }
  }
  const inflight = membersInflight.get(key)
  if (inflight) return inflight
  const generation = membersGeneration.get(key) ?? 0
  // The in-flight slot holds THIS request; the completion deletes it only
  // while it still owns the slot (a superseded completion must never delete
  // a sibling's registration). The IIFE reaches its first await (the wire
  // call) with NO synchronous side effects before it, so the registration
  // below lands BEFORE the fetch-START write — any listener the START write
  // wakes re-enters and JOINS this slot instead of starting a second read
  // (the capabilities store's N2 concern, solved by ordering, not yielding).
  const own: { request?: Promise<readonly ProjectMember[]> } = {}
  const request = (async () => {
    try {
      const response = await window.electronAPI.pmListProjectMembers({
        accountId: scope.accountId,
        productSpaceId: scope.productSpaceId,
        organizationEnterpriseId: scope.organizationEnterpriseId,
        projectId: scope.projectId,
      })
      if ((membersGeneration.get(key) ?? 0) !== generation) {
        return await latestMembersAnswer(key, own.request)
      }
      // ONLY a success is cached as the answer — and a success for THIS scope
      // clears a standing signin verdict FOR THIS SCOPE (review F6: the
      // scope-compared clear; another scope's verdict stands).
      clearProjectSigninRequired(key)
      storeEntryOf(key).fetchedAt = Date.now()
      writeMembersSnapshot(key, (previous) => ({
        members: response.members,
        error: null,
        fetching: false,
        loaded: true,
        version: previous.version + 1,
      }))
      return response.members
    } catch (error) {
      if ((membersGeneration.get(key) ?? 0) !== generation) {
        return await latestMembersAnswer(key, own.request)
      }
      // Failures are NOT cached as the answer: fetchedAt stays 0, so the
      // next adopt-or-fetch re-reads. The rows clear — never a stale roster
      // behind an error face. A 403 (forbidden) clears the data all the same
      // (失权即清数据).
      storeEntryOf(key).fetchedAt = 0
      writeMembersSnapshot(key, (previous) => ({
        members: [],
        error,
        fetching: false,
        loaded: false,
        version: previous.version + 1,
      }))
      // Q11: a signin-class failure is the first-class state.
      const verdict = classifyProjectFailure(error, 'pm', readRpcErrorCode(error))
      if (verdict.class === 'signinRequired') markProjectSigninRequired(key)
      throw error
    } finally {
      if (membersInflight.get(key) === own.request) membersInflight.delete(key)
    }
  })()
  own.request = request
  membersInflight.set(key, request)
  // The fetch START is itself a write, issued AFTER the slot registration:
  // with no rows in the snapshot the subscribers flip to the loading face;
  // with rows, they keep them (no flicker while the refresh runs). Same-tick
  // with the caller's effect — the loading face the previous hook painted.
  writeMembersSnapshot(key, (previous) => ({
    members: previous.members,
    error: previous.error,
    fetching: true,
    loaded: previous.loaded,
    version: previous.version + 1,
  }))
  return request
}

/** The answer of the CURRENT generation — the newest in-flight read's own
 * answer, or the store's current snapshot when no read is in flight anymore. */
function latestMembersAnswer(key: string, self?: Promise<readonly ProjectMember[]>): Promise<readonly ProjectMember[]> {
  const latest = membersInflight.get(key)
  if (latest && latest !== self) return latest
  return Promise.resolve(readProjectMembersSnapshot(key).members)
}

/**
 * Write-through primitive (PFR-48): the given roster is written through to
 * every subscriber with `fetchedAt` refreshed (a successful authoritative
 * read), no wire re-read, no single-flight bypass; the pending error retires
 * with the write. POO-487 P1-1: member commands no longer ride this path —
 * their answers are legacy-shaped, so the hooks invalidate + re-read
 * instead. The primitive stays for callers holding an authoritative,
 * r4-projected roster in hand.
 */
export function writeProjectMembersSnapshot(scope: ProjectMembersScope, members: readonly ProjectMember[]): void {
  const key = projectMembersScopeKey(scope)
  if (!key) return
  // A successful authoritative answer clears a standing signin verdict for
  // THIS scope too (review F6: scope-compared, never another scope's).
  clearProjectSigninRequired(key)
  // POO-383 review F7 (write-through generation): a member command's response
  // IS the freshest roster — bumping the key's generation discards any
  // pre-command in-flight read when it lands, so the stale wire page can
  // never overwrite the write-through (the capabilities store's N3 algebra).
  membersGeneration.set(key, (membersGeneration.get(key) ?? 0) + 1)
  storeEntryOf(key).fetchedAt = Date.now()
  writeMembersSnapshot(key, (previous) => ({
    members,
    error: null,
    fetching: false,
    loaded: true,
    version: previous.version + 1,
  }))
}

/**
 * Drop the shared roster answer for ONE scope and refetch immediately —
 * every same-key mounted instance converges onto the new answer, the
 * single-flight lives inside `requestProjectMembers`. The previous answer
 * STAYS in the snapshot until the fresh one lands (no flicker).
 */
export function invalidateProjectMembers(scope: ProjectMembersScope): void {
  const key = projectMembersScopeKey(scope)
  if (!key) return
  const entry = membersStore.get(key)
  // A version-0 entry (a subscription stub, nothing ever fetched) has no
  // cached verdict to drop and no reader of one.
  if (!entry || entry.snapshot.version === 0) return
  entry.fetchedAt = 0
  membersGeneration.set(key, (membersGeneration.get(key) ?? 0) + 1)
  membersInflight.delete(key)
  void requestProjectMembers(scope, 'adopt-or-fetch').catch(() => {
    // The refetch's own failure lands in the snapshot; nobody awaits here.
  })
}

/** Test seam: clear the whole shared store (per-file isolation). */
export function resetProjectMembersStoreForTests(): void {
  membersStore.clear()
  membersInflight.clear()
  membersGeneration.clear()
}
