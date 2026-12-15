import * as React from 'react'
import type {
  PcAssetDto,
  PcAssetListResponse,
  PcCapabilitiesCompat,
  PcListProcessingFilter,
} from '@polo-ai/shared/protocol'
import { PC_LIST_LIMIT_DEFAULT, PC_LIST_LIMIT_MAX } from '@polo-ai/shared/protocol'
import { classifyProjectFailure } from '@polo-ai/shared/admin/failure-class'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import { useResumeSignal } from '@/lib/use-resume-signal'
import {
  projectFailureCodeCopyOverride,
  projectFailureCopyKeys,
  projectFailureMessageKey,
} from './project-failure-copy'
import {
  clearProjectSigninRequired,
  isProjectSigninRequired,
  markProjectSigninRequired,
} from './project-signin-state'

/**
 * POO-196 renderer data hook for the project file surface (files / trash
 * views). Owns: capability discovery, the active + trash lists with their
 * filters (debounced query, fact-source toggle, processing status), cursor
 * pagination, a bounded poll for still-processing rows, and local
 * upsert/remove so a mutation never needs a full refetch to look right.
 * Error codes surface as i18n keys — the mapping below is the ONE place that
 * knows the `pc_*` → copy mapping.
 *
 * POO-368 U4 (rule 13): the filter dimension combinations (view × factSource
 * × processing × debounced q) are served through a module-level SWR cache —
 * a committed-key change that hits the cache adopts the cached page in the
 * same frame and revalidates quietly; a miss borrows the previous rows as a
 * degraded display instead of blanking the list. The twelve rule-13
 * contracts are marked ①…⑫ at their implementation points below.
 */

/** Search debounce (Apple HIG: instant feel without request storms). */
export const PC_SEARCH_DEBOUNCE_MS = 300

/** Bounded poll for processing rows (POO-384 U6a): the hook-level batch
 * tracker ticks 1s doubling to 8s — ONE `pcListAssets(processing)` per tick
 * regardless of how many rows are processing. */
export const PC_POLL_BASE_MS = 1_000
export const PC_POLL_MAX_MS = 8_000
/** POO-384 U6a: the per-asset processing deadline's grace — the advertised
 * parse budget plus this slack before a still-processing row reads 「超时」. */
export const PC_POLL_GRACE_MS = 15_000
/** The parse budget assumed when capabilities carry no `parsing` block
 * (older admin builds, POO-215's compat projection). */
export const PC_POLL_DEFAULT_PARSING_SECONDS = 300
/**
 * POO-384 U6a: the per-asset processing deadline (已定案 Q4) —
 * `createdAt + expectedParsingSeconds + 15s`. An expected budget the caller
 * cannot name falls back to the 300s default; an unparseable createdAt reads
 * as the epoch (fail-visible: the row shows 超时 with its recheck exit rather
 * than waiting forever). The ONE formula for both the hook's timed-out
 * marking and the AssetRow badge's per-asset countdown.
 */
export function prepDeadlineAt(createdAtIso: string, expectedParsingSeconds: number | null | undefined): number {
  const expected = typeof expectedParsingSeconds === 'number'
    && Number.isFinite(expectedParsingSeconds)
    && expectedParsingSeconds > 0
    ? expectedParsingSeconds
    : PC_POLL_DEFAULT_PARSING_SECONDS
  const createdAt = Date.parse(createdAtIso)
  return (Number.isFinite(createdAt) ? createdAt : 0) + expected * 1000 + PC_POLL_GRACE_MS
}
/** Poll terminal states. `published` is deliberately NOT one: a version can
 * publish while its index work is still running (adjudication D3.1.4). */
const PC_POLL_TERMINAL_STATES = new Set(['indexed', 'failed', 'unsupported'])

export type PcStatusFilter =
  | 'all'
  | 'available'
  | 'processing'
  | 'failed'
  | 'indexed'
  | 'unsupported'
export type PcViewMode = 'active' | 'trash'

/**
 * Capability gate (consensus S-08+E-3): resolved independently of the lists so
 * a list failure can never erase a feature-disabled state. A blocked state
 * replaces the whole pane with neutral guidance copy (no engine vocabulary,
 * R8a) — each state has its own i18n key pair under `projectContext.capability.*`.
 * Since POO-368 SX-15 the FIRST list call fires in parallel with capabilities;
 * a gate that did not pass still never lets that response through (⑩ below).
 */
export type PcCapabilityState =
  | 'idle'
  | 'loading'
  | 'ok'
  | 'not_configured'
  | 'storage_unavailable'
  | 'signed_out'
  | 'forbidden'
  | 'offline'
  | 'service_unavailable'

/**
 * The states that hide the library and show the neutral guidance instead.
 * `service_unavailable` is deliberately NOT blocking (consensus S-08 two-tier
 * degradation): a transient capabilities read failure keeps the pane and
 * surfaces as the retryable `pc-error` banner via the `capabilitiesErrorKey`
 * fallback, so a flaky read never erases an already-loaded list.
 */
export function isPcCapabilityBlocked(state: PcCapabilityState): boolean {
  return state === 'not_configured'
    || state === 'storage_unavailable'
    || state === 'signed_out'
    || state === 'forbidden'
}

/** True when the wire accepts this filter as the `processing` query param. */
function wireProcessingFilter(status: PcStatusFilter): PcListProcessingFilter | undefined {
  return status === 'all' ? undefined : status
}

/* ───────────────────────────────────────────────────────────────────────────
 * POO-368 U4 / rule 13 — the SWR list-cache engine (shared verbatim with
 * useProjectFacts, which imports these helpers).
 * ─────────────────────────────────────────────────────────────────────────── */

/** One cached list page: the page object + its fingerprint + bookkeeping. */
export interface ProjectListCacheEntry<P> {
  page: P
  /** Canonical fingerprint of (rows, cursor) — contract ① compares this. */
  fingerprint: string
  /** How many pages were folded into `page` (page 1 + N× 加载更多). A page-1
   * revalidation never truncates an entry the user paged into (F9). */
  pagesLoaded: number
  storedAt: number
  /** F-B c (FIX7): the entry's rows carry a poll write-back's fresh per-asset
   * verdict. A wire page that later replaces the entry may predate the poll
   * GET and would silently drop that verdict — replacing a touched entry
   * schedules ONE compensating revalidate. Cleared whenever a wire page
   * takes the entry over. */
  pollTouched?: boolean
}

/** F-A (FIX7): what one wire read is stamped with at request start. The apply
 * guards compare BOTH parts: a response from another generation (account
 * switch) is discarded whatever its key, and a response whose key has been
 * written or refreshed since (lower keyEpoch) is discarded for that key
 * only — other keys' reads are untouched. */
export interface ProjectReadStamp {
  generation: number
  keyEpoch: number
}

/** The module-level SWR cache for one list family (assets / facts / trash). */
export interface ProjectListCache<P> {
  entries: Map<string, ProjectListCacheEntry<P>>
  /** The `ws::ps` prefix whose entries currently own the map (contract ⑪). */
  scopePrefix: string | null
  /** F-A (FIX7): the family generation — bumped ONLY by the account reset
   * (resetProjectContextListCaches / resetProjectAssetListCaches). Every read
   * carries it; an older generation's response is discarded wholesale at
   * apply time. (FIX4's single family-wide mutationEpoch was F-A: refreshes
   * of DIFFERENT keys — two hook instances — invalidated each other's
   * in-flight reads.) */
  generation: number
  /** F-A (FIX7): the per-key mutation epoch (P0-1's algebra, per key): a
   * local write or a deliberate refresh bumps the ONE key it targets. A wire
   * response carrying a lower keyEpoch for that key is stale against
   * locally-mutated truth and is discarded at apply time; the dedup key
   * carries the stamp so a post-write reconcile never SHARES the pre-write
   * request. */
  keyEpochs: Map<string, number>
}

export function createProjectListCache<P>(): ProjectListCache<P> {
  return { entries: new Map(), scopePrefix: null, generation: 0, keyEpochs: new Map() }
}

/** The key's current mutation epoch (absent = 0) — half of a read's stamp. */
export function listKeyEpoch<P>(cache: ProjectListCache<P>, key: string): number {
  return cache.keyEpochs.get(key) ?? 0
}

/** F-A (FIX7): bumps ONE key's mutation epoch — only that key's in-flight
 * reads become stale. Returns the new epoch. */
export function bumpListKeyEpoch<P>(cache: ProjectListCache<P>, key: string): number {
  const next = listKeyEpoch(cache, key) + 1
  cache.keyEpochs.set(key, next)
  return next
}

/** F-A (FIX7): true when a settled read's stamp no longer matches the cache —
 * superseded by a same-key write/refresh (keyEpoch) or alienated by an
 * account reset (generation). Its page is discarded wholesale at apply time. */
export function readStampExpired<P>(cache: ProjectListCache<P>, key: string, stamp: ProjectReadStamp): boolean {
  return stamp.generation !== cache.generation || stamp.keyEpoch < listKeyEpoch(cache, key)
}

/** Contract ⑪: a workspace / product-space (or account) switch wipes the
 * WHOLE cache. Each hook observes its scope prefix; the first render that
 * sees a different prefix clears the map once. P2-6 (FIX8): the per-key
 * mutation epochs die with the scope too — they belonged to the wiped keys,
 * and keeping them would let a stale epoch leak into a revisited key across
 * the switch instead of restarting clean with the fresh scope. */
export function observeListCacheScope<P>(cache: ProjectListCache<P>, prefix: string | null): void {
  if (cache.scopePrefix === prefix) return
  cache.entries.clear()
  cache.keyEpochs.clear()
  cache.scopePrefix = prefix
}

/** Contract ① fingerprint: content-equality of (rows, cursor), independent of
 * object identity — the wire hands back fresh DTOs every call. */
export function listFingerprint(rows: ReadonlyArray<unknown>, cursor: string | null | undefined): string {
  return `${JSON.stringify(rows)}#${cursor ?? ''}`
}

/** P1-2 (FIX4): the value identity of a scope — `ws::ps::pj`. The guards
 * compare THIS string, not object references: the landing page legitimately
 * hands the hooks a fresh scope object on every parent re-render, and the
 * old identity compare stranded every in-flight response behind it (the
 * loading face latched until a manual refresh). A null scope never matches
 * a real one. */
export function pcScopeKey(scope: PcScope | null | undefined): string | null {
  return scope ? `${scope.workspaceId}::${scope.productSpaceId}::${scope.projectId}` : null
}

/** Contract ⑨: on replace, rows whose content did not change keep their
 * previous object reference — unchanged rows never re-render, and the row
 * identity the viewport needs stays continuous (contract ③'s hook-side half;
 * scroll handling itself belongs to the component). */
export function stableMergedRows<R>(oldRows: ReadonlyArray<R> | undefined, newRows: ReadonlyArray<R>, idOf: (row: R) => string): R[] {
  if (!oldRows || oldRows.length === 0) return [...newRows]
  const oldById = new Map(oldRows.map((row) => [idOf(row), row]))
  return newRows.map((row) => {
    const old = oldById.get(idOf(row))
    return old !== undefined && JSON.stringify(old) === JSON.stringify(row) ? old : row
  })
}

/** The outcome of one wire call — rejections are mapped to values so a shared
 * in-flight promise (contract ⑫) can be awaited by several callers safely.
 * `stamp` is the read's F-A (FIX7) stamp at request start: the apply-side
 * guard discards outcomes whose generation or key epoch has moved on. */
export type ProjectListOutcome<P> =
  | { scope: PcScope; ok: true; response: P; stamp: ProjectReadStamp }
  | { scope: PcScope; ok: false; error: unknown; stamp: ProjectReadStamp }

/** Contract ⑫: same-key in-flight requests share ONE promise. Rapid filter
 * toggling can never stack duplicate wire calls for the same combination —
 * and (P0-1, FIX4 / F-A, FIX7) the dedup key carries the full read stamp, so
 * a request issued AFTER a local write (or a deliberate refresh) never joins
 * the superseded read still in flight: the reconcile always gets its own
 * fresh wire answer. */
export function dedupListRequest<P>(
  inflight: Map<string, Promise<ProjectListOutcome<P>>>,
  inflightKey: string,
  call: () => Promise<P>,
  scope: PcScope,
  stamp: ProjectReadStamp,
): Promise<ProjectListOutcome<P>> {
  const stampKey = `${inflightKey}#g${stamp.generation}#e${stamp.keyEpoch}`
  const existing = inflight.get(stampKey)
  if (existing) return existing
  const promise = call().then(
    (response): ProjectListOutcome<P> => ({ scope, ok: true, response, stamp }),
    (error): ProjectListOutcome<P> => ({ scope, ok: false, error, stamp }),
  )
  inflight.set(stampKey, promise)
  void promise.then(() => {
    if (inflight.get(stampKey) === promise) inflight.delete(stampKey)
  })
  return promise
}

/** Writes a page into the cache entry for `key`, preserving pagination depth
 * (and bumping it when the caller just folded in a 加载更多 page).
 * `markPollTouched` (F-B c, FIX7) stamps a poll write-back's fold so a later
 * wire page that replaces the entry can schedule its compensating revalidate. */
export function writeListCacheEntry<P extends { nextCursor?: string | null }>(
  cache: ProjectListCache<P>,
  key: string,
  page: P,
  rowsOf: (page: P) => ReadonlyArray<unknown>,
  bumpPages = false,
  markPollTouched = false,
): void {
  const prev = cache.entries.get(key)
  cache.entries.set(key, {
    page,
    fingerprint: listFingerprint(rowsOf(page), page.nextCursor ?? null),
    pagesLoaded: (prev?.pagesLoaded ?? 1) + (bumpPages ? 1 : 0),
    storedAt: Date.now(),
    ...(markPollTouched ? { pollTouched: true } : {}),
  })
}

/* ───────────────────────────────────────────────────────────────────────────
 * POO-383 U5 — the ONE error → i18n-key mapping for the whole
 * project-context surface, as a THIN WRAPPER: the preserved business-rule
 * keys first (键与文案保留不动), then the shared classifier's class copy via
 * `project-failure-copy.ts` (with the code-specific stage overrides in
 * between). The old per-code PC_ERROR_KEYS table is gone — its remaining
 * specific sentences either survive as business keys or collapsed into the
 * four-class copy.
 * ─────────────────────────────────────────────────────────────────────────── */

/**
 * The ONE error-code → i18n-key mapping for the whole project-context surface.
 * A coded `pc_*` failure maps to its class copy; anything else (transport
 * loss recovered by the bridge, non-coded Error) lands on the class the
 * classifier picks — `unknown` renders the generic retryable text.
 */
export function projectContextErrorKey(error: unknown): string {
  const code = readRpcErrorCode(error)
  // Business-rule keys (preserved, 键与文案保留不动): 个人不可用, and the
  // forbidden family (the class keeps the established no-permission copy).
  if (code === 'pc_unavailable_in_personal') return 'projectContext.errors.unavailableInPersonal'
  if (code === 'pc_forbidden') return 'projectContext.errors.forbidden'
  // POO-383 copy-owner ruling: the CAS / trash-retention codes keep their
  // established business keys — never converged into the class copy (the
  // classifier deliberately has no conflict/trash class for them).
  if (code === 'pc_revision_conflict') return 'projectContext.errors.revisionConflict'
  if (code === 'pc_trash_expired') return 'projectContext.errors.trashExpired'
  // Code-specific recovery sentences (the five pc_stage_* keys, now alive).
  const override = projectFailureCodeCopyOverride(code)
  if (override) return override
  return projectFailureMessageKey('pc', classifyProjectFailure(error, 'pc', code).class)
    ?? 'projectContext.errors.generic'
}

/** True when the error carries the given `pc_*` code (bridge-carriable aware). */
export function isPcError(error: unknown, code: string): boolean {
  return readRpcErrorCode(error) === code
}

/** POO-205: the pc* wire scopes every call with the session's PROJECT
 * (Spec Q2: every enterprise session lives in exactly one project — the
 * shared library is the project's, not the space's).
 * POO-358 review fix (m1): the optional account id partitions the shared
 * capability store — present on every production scope (ChatPage /
 * ProjectConversationEmptyState), absent only in older callers and tests,
 * which read as the '' bucket and never mix with a named account. */
export interface PcScope {
  workspaceId: string
  productSpaceId: string
  projectId: string
  accountId?: string
}

/* ------------------------------------------------------------------ */
/* POO-358: the ONE shared capability store (account x workspace x     */
/* space x project) — a true module-level external store.              */
/* ------------------------------------------------------------------ */

/** The shared capability cache TTL (POO-358): the file page and the
 * conversation share one answer per project for this long; a policy switch
 * lands on the next TTL expiry, the next explicit refetch, or the next
 * invalidation — never a per-keystroke refetch. */
export const PC_CAPABILITIES_CACHE_TTL_MS = 60_000

/**
 * The store's immutable per-key snapshot. Every write replaces the object
 * (stable reference between writes — the useSyncExternalStore contract) and
 * bumps `version`. A fetch START also writes (`fetching: true`) so a first
 * reader shows the loading face while a refresh keeps its previous answer
 * in the snapshot — 刷新期间保留旧面不闪烁.
 */
interface SharedCapabilitiesSnapshot {
  /** The last SUCCESSFUL answer; null while loading or after a failure. */
  caps: PcCapabilitiesCompat | null
  /** The last fetch failure — never an adopted answer (failures are not
   * cached; the next mount re-reads). */
  error: unknown | null
  fetching: boolean
  version: number
}

interface StoreEntry {
  snapshot: SharedCapabilitiesSnapshot
  /** Epoch ms of the snapshot's successful fetch; 0 = no adoptable answer
   * (a failure, an invalidation, or nothing yet). The TTL gates ADOPTION
   * only — a mounted reader keeps its last answer until a write lands. */
  fetchedAt: number
  listeners: Set<() => void>
}

const EMPTY_CAPABILITIES_SNAPSHOT: SharedCapabilitiesSnapshot = {
  caps: null,
  error: null,
  fetching: false,
  version: 0,
}

const capabilitiesStore = new Map<string, StoreEntry>()
const capabilitiesInflight = new Map<string, Promise<boolean>>()
/**
 * POO-358 review round 2 (N3): monotonic per-key generation. An invalidation
 * bumps it, so a wire read that STARTED before the invalidation can never
 * write its (pre-switch) answer over the fresh one — its completion writes
 * are generation-gated below.
 */
const capabilitiesGeneration = new Map<string, number>()

function capabilitiesKeyOf(scope: PcScope): string {
  // POO-358 review fix (m1): the account id partitions the store — an
  // account switch inside one renderer can never adopt the previous
  // account's still-fresh verdict.
  return `${scope.accountId ?? ''}::${scope.workspaceId}::${scope.productSpaceId}::${scope.projectId}`
}

function storeEntryOf(key: string): StoreEntry {
  let entry = capabilitiesStore.get(key)
  if (!entry) {
    entry = { snapshot: EMPTY_CAPABILITIES_SNAPSHOT, fetchedAt: 0, listeners: new Set() }
    capabilitiesStore.set(key, entry)
  }
  return entry
}

function readCapabilitiesSnapshot(key: string | null): SharedCapabilitiesSnapshot {
  if (!key) return EMPTY_CAPABILITIES_SNAPSHOT
  return capabilitiesStore.get(key)?.snapshot ?? EMPTY_CAPABILITIES_SNAPSHOT
}

function subscribeCapabilities(key: string | null, listener: () => void): () => void {
  if (!key) return () => {}
  const entry = storeEntryOf(key)
  entry.listeners.add(listener)
  return () => {
    const current = capabilitiesStore.get(key)
    if (!current) return
    current.listeners.delete(listener)
    // An never-written, not-inflight entry with no readers left is dead
    // weight — drop it. A written entry stays (the cache survives remounts).
    if (current.listeners.size === 0
      && current.snapshot.version === 0
      && !capabilitiesInflight.has(key)) {
      capabilitiesStore.delete(key)
    }
  }
}

function writeCapabilitiesSnapshot(
  key: string,
  next: (previous: SharedCapabilitiesSnapshot) => SharedCapabilitiesSnapshot,
): void {
  const entry = storeEntryOf(key)
  entry.snapshot = next(entry.snapshot)
  // Write-through: EVERY same-key subscriber (the file page, the
  // conversation, …) re-renders with the new answer. POO-358 review round 2
  // (N2): one throwing subscriber must never escape the write — an escaped
  // throw used to abort the fetch body before its finally could clear the
  // in-flight entry, permanently wedging the key on a dead promise.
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
 * completion writes through to every subscriber — UNLESS a generation bump
 * (an invalidation) happened after this read started (review round 2, N3):
 * the pre-invalidation answer is then discarded instead of written.
 */
async function requestCapabilities(scope: PcScope, mode: 'adopt-or-fetch' | 'force'): Promise<boolean> {
  const key = capabilitiesKeyOf(scope)
  if (mode === 'adopt-or-fetch') {
    const entry = capabilitiesStore.get(key)
    const { caps, error } = entry?.snapshot ?? EMPTY_CAPABILITIES_SNAPSHOT
    const fetchedAt = entry?.fetchedAt ?? 0
    if (caps && !error && fetchedAt > 0 && Date.now() - fetchedAt < PC_CAPABILITIES_CACHE_TTL_MS) {
      return capabilityStateOf(caps, null) === 'ok'
    }
  }
  const inflight = capabilitiesInflight.get(key)
  if (inflight) return inflight
  const generation = capabilitiesGeneration.get(key) ?? 0
  // N2: the in-flight slot holds THIS request; the completion deletes it
  // only while it still owns the slot (a re-entrant or superseded
  // completion must never delete a sibling's registration).
  const own: { request?: Promise<boolean> } = {}
  const request = (async () => {
    // N2 residual: yield to the microtask queue BEFORE the fetch-START
    // write. The registration below is synchronous; without the yield, a
    // listener (or any re-entrant caller) woken by the START write could
    // start a SECOND read before the slot existed, racing this one.
    await Promise.resolve()
    // The fetch START is itself a write: with no answer in the snapshot the
    // subscribers flip to the loading face; with one, they keep it (no
    // flicker while the refresh runs).
    writeCapabilitiesSnapshot(key, (previous) => ({
      caps: previous.caps,
      error: previous.error,
      fetching: true,
      version: previous.version + 1,
    }))
    try {
      const caps = await window.electronAPI.pcListCapabilities({
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectId: scope.projectId,
      })
      if ((capabilitiesGeneration.get(key) ?? 0) !== generation) {
        // N3: superseded mid-flight (an invalidation fired after this read
        // started) — the post-invalidation refetch owns the answer now.
        // R2: do NOT answer from the superseded verdict — wait for the
        // newest read (whose own supersede logic chains further), or fall
        // back to the store's current (authoritative) answer when the
        // newest read already finished.
        return await latestCapabilitiesVerdict(key, own.request)
      }
      // ONLY a success is cached as the answer — a failed read must not pin
      // a stale verdict. POO-383: a successful project read clears the
      // first-class signin state FOR THIS SCOPE (review F6: scope-compared —
      // another scope's standing verdict is not ours to wipe).
      clearProjectSigninRequired(key)
      storeEntryOf(key).fetchedAt = Date.now()
      writeCapabilitiesSnapshot(key, (previous) => ({
        caps,
        error: null,
        fetching: false,
        version: previous.version + 1,
      }))
      return capabilityStateOf(caps, null) === 'ok'
    } catch (error) {
      if ((capabilitiesGeneration.get(key) ?? 0) !== generation) {
        return await latestCapabilitiesVerdict(key, own.request)
      }
      storeEntryOf(key).fetchedAt = 0
      writeCapabilitiesSnapshot(key, (previous) => ({
        caps: null,
        error,
        fetching: false,
        version: previous.version + 1,
      }))
      // POO-383: a signin-class failure marks the first-class state (Q11).
      if (classifyProjectFailure(error, 'pc', readRpcErrorCode(error)).class === 'signinRequired') {
        markProjectSigninRequired(key)
      }
      return false
    } finally {
      if (capabilitiesInflight.get(key) === own.request) capabilitiesInflight.delete(key)
    }
  })()
  own.request = request
  capabilitiesInflight.set(key, request)
  return request
}

/** R2: the verdict of the CURRENT generation — the newest in-flight read's
 * own answer (it chains through its own supersede checks), or, when no read
 * is in flight anymore (the newest one already finished), the store's
 * current snapshot. */
function latestCapabilitiesVerdict(key: string, self?: Promise<boolean>): Promise<boolean> {
  const latest = capabilitiesInflight.get(key)
  if (latest && latest !== self) return latest
  const snapshot = readCapabilitiesSnapshot(key)
  return Promise.resolve(snapshot.caps ? capabilityStateOf(snapshot.caps, null) === 'ok' : false)
}

/**
 * POO-358: drop the shared capability answer for ONE project and refetch it
 * immediately — 同键全部挂载实例同时收敛到新答案，单飞在 requestCapabilities
 * 内部. This is the PFC-09/PFC-10 convergence path: ANY pc_forbidden write
 * failure (the policy switched under us, in either direction) or any other
 * freshness need calls this instead of waiting out the TTL. The previous
 * answer STAYS in the snapshot until the fresh one lands (no flicker).
 */
export function invalidateProjectCapabilities(scope: PcScope): void {
  const key = capabilitiesKeyOf(scope)
  const entry = capabilitiesStore.get(key)
  // A version-0 entry (a subscription stub, nothing ever fetched) has no
  // cached verdict to drop and no reader of one — firing a wire read here
  // would only serve a surface that never asked (e.g. a disabled instance).
  if (!entry || entry.snapshot.version === 0) return
  entry.fetchedAt = 0
  // N3: bump the generation and drop the pre-invalidation in-flight read —
  // its completion is generation-gated anyway (never written), and dropping
  // the slot lets the refetch below start a FRESH wire read instead of
  // joining the very read this invalidation just declared stale.
  capabilitiesGeneration.set(key, (capabilitiesGeneration.get(key) ?? 0) + 1)
  capabilitiesInflight.delete(key)
  // The refetch START writes + notifies every subscriber; this call is the
  // single trigger — no per-instance timers, no double reads.
  void requestCapabilities(scope, 'adopt-or-fetch')
}

/**
 * POO-358 review round 2 (必改 2): invalidate AND await the refreshed
 * answer. Resolves with the store's capabilities AFTER the single-flight
 * refetch settles — null when the read failed. The refusal-copy classifier
 * uses this to judge the PRECISE policy copy off the NEW verdict instead of
 * guessing from the stale local snapshot.
 */
export async function refetchProjectCapabilities(scope: PcScope): Promise<PcCapabilitiesCompat | null> {
  const key = capabilitiesKeyOf(scope)
  const entry = capabilitiesStore.get(key)
  if (!entry || entry.snapshot.version === 0) {
    // Nothing cached and no readers yet: just fetch (nothing adoptable, so
    // this is always a wire read; no generation bump needed — nothing stale
    // is pinned).
    await requestCapabilities(scope, 'adopt-or-fetch')
    return capabilitiesStore.get(key)?.snapshot.caps ?? null
  }
  entry.fetchedAt = 0
  capabilitiesGeneration.set(key, (capabilitiesGeneration.get(key) ?? 0) + 1)
  capabilitiesInflight.delete(key)
  await requestCapabilities(scope, 'adopt-or-fetch')
  return capabilitiesStore.get(key)?.snapshot.caps ?? null
}

/**
 * POO-358 review round 2 (M1 残留, rule 20): converge ONE project's answer
 * BEFORE a conversation send — fire-and-forget from the send path. This is
 * adopt-or-fetch: a TTL-fresh answer costs NOTHING (no wire call), a stale
 * or invalidated one re-reads NOW, so「发送下一条消息即按新策略呈现」holds
 * without a per-send forced refresh.
 */
export function convergeProjectCapabilities(scope: PcScope): Promise<boolean> {
  return requestCapabilities(scope, 'adopt-or-fetch')
}

/** Test seam: clear the whole shared store (per-file isolation). */
export function resetProjectCapabilitiesCacheForTests(): void {
  capabilitiesStore.clear()
  capabilitiesInflight.clear()
  capabilitiesGeneration.clear()
}

export interface UseProjectCapabilitiesResult {
  capabilities: PcCapabilitiesCompat | null
  capabilityState: PcCapabilityState
  capabilitiesErrorKey: string | null
  /** Force a fresh wire read (bypasses the cache, writes through it). */
  refetchCapabilities: () => Promise<boolean>
}

/**
 * POO-358 (review fix B3): the project capability read, SHARED per
 * (account, workspace, space, project) through the module-level external
 * store. The file page, the conversation page and any future reader all
 * consume this one hook: a fresh cached answer is adopted without a wire
 * call and without the loading face, a stale/missing one rides a
 * single-flight fetch whose completion is written through to EVERY same-key
 * instance, failures are never cached as answers, and
 * `invalidateProjectCapabilities` refetches for all of them at once.
 */
export function useProjectCapabilities(input: {
  scope: PcScope | null
  /** False keeps the hook idle (no wire call, no state). */
  enabled: boolean
}): UseProjectCapabilitiesResult {
  const { scope, enabled } = input
  const scopeKey = scope ? capabilitiesKeyOf(scope) : null
  const scopeRef = React.useRef(scope)
  scopeRef.current = scope

  const subscribe = React.useCallback(
    (listener: () => void) => subscribeCapabilities(scopeKey, listener),
    [scopeKey],
  )
  const getSnapshot = React.useCallback(
    () => readCapabilitiesSnapshot(scopeKey),
    [scopeKey],
  )
  const snapshot = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const runFetch = React.useCallback(async (mode: 'adopt-or-fetch' | 'force'): Promise<boolean> => {
    const currentScope = scopeRef.current
    if (!currentScope || !enabled) return false
    return requestCapabilities(currentScope, mode)
  }, [enabled])

  React.useEffect(() => {
    if (!scope || !enabled) return
    void runFetch('adopt-or-fetch')
  }, [scopeKey, enabled, runFetch]) // eslint-disable-line react-hooks/exhaustive-deps -- scope identity churn is keyed by scopeKey

  const refetchCapabilities = React.useCallback(() => runFetch('force'), [runFetch])

  let capabilities: PcCapabilitiesCompat | null = null
  let capabilityState: PcCapabilityState = 'idle'
  let capabilitiesErrorKey: string | null = null
  if (!scope || !enabled) {
    // Idle: no wire call, no state — the disabled instance never reports a
    // verdict (not even a cached one).
  } else if (snapshot.caps) {
    capabilities = snapshot.caps
    capabilityState = capabilityStateOf(snapshot.caps, null)
  } else if (snapshot.error != null) {
    capabilityState = capabilityStateOf(null, snapshot.error)
    capabilitiesErrorKey = projectContextErrorKey(snapshot.error)
  } else {
    capabilityState = snapshot.fetching ? 'loading' : 'idle'
  }

  return { capabilities, capabilityState, capabilitiesErrorKey, refetchCapabilities }
}

export interface PcFilters {
  /** Raw search text; the debounced value is what reaches the wire. */
  q: string
  /** POO-261: "true" = only files whose CURRENT version is a fact source;
   * null = no fact-source filter (the wire treats "false" the same). */
  factSource: 'true' | null
  status: PcStatusFilter
}

interface UseProjectAssetsOptions {
  scope: PcScope | null
  /** False keeps the hook idle (personal sessions never issue pc calls). */
  enabled: boolean
  /** False pauses refresh + polling (pane hidden); re-activation re-syncs. */
  active?: boolean
}

export interface UseProjectAssetsResult {
  capabilities: PcCapabilitiesCompat | null
  /** The capability gate state machine — see PcCapabilityState. */
  capabilityState: PcCapabilityState
  /** i18n key describing why capabilities could not load, when they could not. */
  capabilitiesErrorKey: string | null
  /** POO-358: force a fresh capability read (bypasses the shared cache).
   * The PFC-09 path pairs this with invalidateProjectCapabilities. */
  refetchCapabilities: () => Promise<boolean>
  assets: PcAssetDto[]
  /** Every loaded page's rows (pre-filter) — the source for chip collections. */
  loadedAssets: PcAssetDto[]
  loading: boolean
  errorKey: string | null
  hasMore: boolean
  loadingMore: boolean
  filters: PcFilters
  /** Debounced query — the value the current list was fetched with. */
  debouncedQ: string
  setFilters: React.Dispatch<React.SetStateAction<PcFilters>>
  view: PcViewMode
  setView: (view: PcViewMode) => void
  trashAssets: PcAssetDto[]
  trashLoading: boolean
  trashErrorKey: string | null
  trashHasMore: boolean
  trashLoadingMore: boolean
  refresh: () => Promise<void>
  loadMore: () => Promise<void>
  /** Replace/add one asset in the local list (mutation responses carry the
   * DTO). `fromPoll` marks the bounded poll's write-back: it updates the
   * local rows + cache without scheduling an extra whole-list revalidate.
   * `replaceOnly` (F1 review fix, poll paths only) never INSERTS: a row the
   * displayed page does not carry is skipped — only its tracking state
   * updates — so a tick can never pollute the visible list of another
   * search / filter dimension. Write ops keep the insert semantics. */
  upsertAsset: (asset: PcAssetDto, opts?: { fromPoll?: boolean, replaceOnly?: boolean }) => void
  /** Drop one asset from the local active list. */
  removeAsset: (assetId: string) => void
  /**
   * Assets whose bounded prep poll ran out its budget and gave up — the row
   * stays processing server-side but the renderer stopped waiting. The badge
   * uses this to say 「准备超时」 instead of an eternal 「正在准备」.
   */
  timedOutIds: ReadonlySet<string>
  /** F4 review fix: per tracked row the FIRST-SEEN deadline floor (epoch ms)
   * the hook judges it against — the AssetRow countdown quotes the same
   * effective deadline (max(createdAt-based, floor)) so a locally-fast clock
   * cannot show a countdown that expired before the hook would ever mark it.
   * Absent = the row is untracked; the plain `prepDeadlineAt` formula rules. */
  prepDeadlineFloors: ReadonlyMap<string, number>
  /** The timeout exit: re-arm THIS asset's poll now and clear its flag. */
  recheckAsset: (assetId: string) => void
  refreshTrash: () => Promise<void>
  loadMoreTrash: () => Promise<void>
  upsertTrashAsset: (asset: PcAssetDto) => void
  removeTrashAsset: (assetId: string) => void
  /** POO-368 U4 contract ⑤: the committed key has no cache entry and the rows
   * on screen are the PREVIOUS key's, borrowed until the real answer lands. */
  isDegraded: boolean
  /** POO-368 U4 contract ④: a background reconciliation is in flight. */
  isValidating: boolean
  /** POO-368 U4 contract ④: epoch ms when the in-flight reconciliation started
   * (the >300ms progress-line decision belongs to the component). */
  validatingSince: number | null
  /** POO-368 U4 contract ⑦: the last reconciliation failed but rows are on
   * screen — 「列表可能不是最新 · 重试」 copy is the component's. */
  staleError: { retry: () => void } | null
}

function applyStatusFilter(assets: PcAssetDto[], status: PcStatusFilter): PcAssetDto[] {
  if (status === 'all') return assets
  // `available` = indexed + unsupported: a stored file that cannot be indexed
  // is still usable — never relabelled as full-text searchable (consensus S-09).
  if (status === 'available') {
    return assets.filter((asset) => asset.current.processing === 'indexed'
      || asset.current.processing === 'unsupported')
  }
  return assets.filter((asset) => asset.current.processing === status)
}

/**
 * Maps a gate state to its neutral title/hint i18n key pair. POO-383 U5: the
 * four FAILURE states (signed_out / forbidden / offline /
 * service_unavailable) point at the `projectContext.failure.*` class keys —
 * the same copy group the members panel and the file tab render — while the
 * two SETUP states keep their own neutral keys.
 */
export function pcCapabilityCopyKeys(state: PcCapabilityState): { titleKey: string; hintKey: string } | null {
  switch (state) {
    case 'not_configured':
      return { titleKey: 'projectContext.capability.notConfiguredTitle', hintKey: 'projectContext.capability.notConfiguredHint' }
    case 'storage_unavailable':
      return { titleKey: 'projectContext.capability.storageUnavailableTitle', hintKey: 'projectContext.capability.storageUnavailableHint' }
    case 'signed_out':
    case 'forbidden':
    case 'offline':
    case 'service_unavailable': {
      const failureClass = state === 'signed_out'
        ? 'signinRequired'
        : state === 'forbidden'
          ? 'forbidden'
          : state === 'offline'
            ? 'offline'
            : 'serviceUnavailable'
      const copy = projectFailureCopyKeys('pc', failureClass)
      return copy ? { titleKey: copy.titleKey, hintKey: copy.bodyKey } : null
    }
    default:
      return null
  }
}

/** Derives the gate state from the capabilities answer (or its failure).
 * Shared by the project panes so every tab reads the same capability face. */
export function capabilityStateOf(caps: PcCapabilitiesCompat | null, error: unknown): PcCapabilityState {
  if (caps) {
    if (!caps.featureEnabled) {
      return caps.disabledReason === 'storage_unavailable' ? 'storage_unavailable' : 'not_configured'
    }
    return 'ok'
  }
  const code = readRpcErrorCode(error)
  if (code === 'pc_signin_required') return 'signed_out'
  if (code === 'pc_forbidden') return 'forbidden'
  // The feature being switched off at the source is a persistent, neutral
  // state — same face as `featureEnabled=false`, not a transient outage.
  if (code === 'pc_feature_disabled') return 'not_configured'
  // POO-383 (PFR-49): a genuine transport loss is its own state — no longer
  // disguised as the 5xx/service face.
  if (classifyProjectFailure(error, 'pc', code).class === 'offline') return 'offline'
  return 'service_unavailable'
}

/* ── the module-level caches (one map for the whole assets family — active
 * and trash keys coexist; the facts hook owns its own instance) ── */

const ASSET_LIST_CACHE = createProjectListCache<PcAssetListResponse>()
const ASSET_LIST_INFLIGHT = new Map<string, Promise<ProjectListOutcome<PcAssetListResponse>>>()
/** P2-1 (FIX8): the filter dims each key's page-1 read last went out with.
 * The abandoned-key poll compensation re-reads the LANDED key and must
 * replay ITS dims — the live filter refs already hold the dims of the key
 * that replaced it. Recorded by requestActiveList on every launch. */
const ASSET_LIST_KEY_DIMS = new Map<string, { q: string; factSource: 'true' | null; status: PcStatusFilter }>()
const assetIdOf = (row: PcAssetDto) => row.id

/** Test seam: the module-level cache survives React unmounts by design (SWR
 * across pane remounts); isolated tests reset it between cases. The stamp
 * clocks restart at 0 — the seam promises a COLD cache, generation and key
 * epochs included. */
export function __resetProjectListCachesForTests(): void {
  ASSET_LIST_CACHE.entries.clear()
  ASSET_LIST_CACHE.scopePrefix = null
  ASSET_LIST_CACHE.generation = 0
  ASSET_LIST_CACHE.keyEpochs.clear()
  ASSET_LIST_INFLIGHT.clear()
  ASSET_LIST_KEY_DIMS.clear()
}

/** P1-1 (FIX4, contract ⑪'s account dimension) + F-A (FIX7): the production
 * reset for the assets family. Wipes every cached page and every in-flight
 * request and BUMPS the family GENERATION, so a list response that was
 * already in flight for the leaving account is discarded at apply time
 * (generation guard) instead of publishing the previous account's rows into
 * the next one. App's `resetAccountScopedClientState` calls the combined
 * entry point (facts included) on every account exit. */
export function resetProjectAssetListCaches(): void {
  ASSET_LIST_CACHE.entries.clear()
  ASSET_LIST_INFLIGHT.clear()
  ASSET_LIST_CACHE.generation += 1
  ASSET_LIST_CACHE.keyEpochs.clear()
  ASSET_LIST_KEY_DIMS.clear()
}

export function useProjectAssets({ scope, enabled, active = true }: UseProjectAssetsOptions): UseProjectAssetsResult {
  // POO-358: capabilities ride the SHARED per-project hook (60s cache,
  // failures not cached, invalidation-aware) — the file page and the
  // conversation read the same answer instead of racing two fetchers.
  const sharedCapabilities = useProjectCapabilities({ scope, enabled })
  const { capabilities, capabilityState, capabilitiesErrorKey } = sharedCapabilities
  // POO-384 U6a: the live parse budget for the per-asset deadline formula —
  // the poll chains read it through this ref, never through a render capture.
  const expectedParsingRef = React.useRef<number | null>(null)
  expectedParsingRef.current = capabilities?.parsing?.expectedParsingSeconds ?? null
  const [page, setPage] = React.useState<PcAssetListResponse | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [errorKey, setErrorKey] = React.useState<string | null>(null)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [filters, setFilters] = React.useState<PcFilters>({ q: '', factSource: null, status: 'all' })
  const [debouncedQ, setDebouncedQ] = React.useState('')
  const [view, setViewState] = React.useState<PcViewMode>('active')
  const [trash, setTrash] = React.useState<PcAssetListResponse | null>(null)
  const [trashLoading, setTrashLoading] = React.useState(false)
  const [trashErrorKey, setTrashErrorKey] = React.useState<string | null>(null)
  const [trashLoadingMore, setTrashLoadingMore] = React.useState(false)
  // POO-368 U4 contract ④/⑦ — the exposed SWR status of the ACTIVE slot (the
  // trash slot keeps its own legacy loading/error flags).
  const [isValidating, setIsValidating] = React.useState(false)
  const [validatingSince, setValidatingSince] = React.useState<number | null>(null)
  const [staleError, setStaleError] = React.useState<{ retry: () => void } | null>(null)

  const scopeKey = scope ? `${scope.workspaceId}::${scope.productSpaceId}` : null
  const isActive = Boolean(scope) && enabled && active
  // POO-384 U9 (Q12): a resume (window focus / tab visible, 15s throttled)
  // re-arms the activation effect below for one quiet background revalidate —
  // the interval polling is gone.
  const resumeSignal = useResumeSignal(isActive)
  const requestSeq = React.useRef(0)
  // Per-asset run tokens (review R-2): a single hook-wide counter made N
  // concurrently polling rows cancel EACH OTHER — the first response to land
  // was always judged stale by the second run's increment, so only the last
  // armed chain survived and the other rows stayed 处理中 until a manual
  // refresh. Each asset's chain is now judged against its own token only.
  const pollTokensRef = React.useRef<Map<string, number>>(new Map())
  // Poll-budget expiries (staged-feedback UX): a budgeted-out asset used to
  // just stop polling and keep its 处理中 badge forever. The id set drives the
  // explicit 「准备超时,点击重试」 badge + row-level recheck exit instead.
  const [timedOutIds, setTimedOutIds] = React.useState<ReadonlySet<string>>(() => new Set<string>())
  const markTimedOut = React.useCallback((assetId: string) => {
    setTimedOutIds((prev) => {
      if (prev.has(assetId)) return prev
      const next = new Set(prev)
      next.add(assetId)
      return next
    })
  }, [])
  const clearTimedOut = React.useCallback((assetId: string) => {
    setTimedOutIds((prev) => {
      if (!prev.has(assetId)) return prev
      const next = new Set(prev)
      next.delete(assetId)
      return next
    })
  }, [])

  // Latest-value holders: the poll chain and list calls stay stable per scope
  // and read the live values through refs instead of re-binding on every state
  // change (which would re-fire the mount effect on every keystroke). The
  // page/trash mirrors are written eagerly on every commit so a burst of
  // same-tick write ops (contract ⑧) chains onto the freshest rows.
  const scopeRef = React.useRef(scope)
  scopeRef.current = scope
  const activeRef = React.useRef(isActive)
  activeRef.current = isActive
  const filtersRef = React.useRef(filters)
  filtersRef.current = filters
  const debouncedQRef = React.useRef(debouncedQ)
  debouncedQRef.current = debouncedQ
  const pageRef = React.useRef<PcAssetListResponse | null>(page)
  pageRef.current = page
  const trashRef = React.useRef<PcAssetListResponse | null>(trash)
  trashRef.current = trash

  const commitPage = React.useCallback((next: PcAssetListResponse | null) => {
    pageRef.current = next
    setPage(next)
  }, [])
  const commitTrash = React.useCallback((next: PcAssetListResponse | null) => {
    trashRef.current = next
    setTrash(next)
  }, [])

  // The committed cache key of the ACTIVE slot: workspace × project × view ×
  // factSource × processing × debounced q (rule 13's composite key). Trash is
  // a dim-less key of the same cache family.
  const activeListKey = scope
    ? `${scope.workspaceId}::${scope.productSpaceId}::${scope.projectId}::assets::active::${filters.factSource ?? '-'}::${filters.status}::${debouncedQ}`
    : null
  const trashListKey = scope
    ? `${scope.workspaceId}::${scope.productSpaceId}::${scope.projectId}::assets::trash::-::all::`
    : null
  const currentKeyRef = React.useRef<string | null>(activeListKey)
  currentKeyRef.current = activeListKey
  /** Which key the `page` state currently represents. */
  const displayedKeyRef = React.useRef<string | null>(null)
  /** Contract ⑤: the key whose answer is pending while the previous rows are
   * borrowed for display. */
  const degradedKeyRef = React.useRef<string | null>(null)
  // F-D (FIX7): flips on the FIRST first-page landing (any key, ok or not);
  // the rule-13 key-change adoption below stays gated on it until then.
  const listReadyRef = React.useRef(false)
  // F-D (FIX7): property holder so a landing apply can run the committed-key
  // adoption directly (the adoption itself needs the fetch chains below —
  // the holder breaks the circular useCallback dependency).
  const adoptActiveRef = React.useRef<{ run: () => void }>({ run: () => {} })

  // F-H (FIX7): the validating face has an OWNER — the background read that
  // started it. A landing read clears the face only when it still owns it,
  // so a superseded read can never switch off a newer read's progress line.
  const validatingTokenRef = React.useRef(0)
  const validatingOwnerRef = React.useRef<number | null>(null)
  const beginValidating = React.useCallback(() => {
    validatingTokenRef.current += 1
    // P2-4 (FIX8): a compensation/refresh that JOINS an in-flight read (same
    // stamp → the dedup hands back the shared promise) re-owns the face but
    // must NOT reset its clock — validatingSince drives the >300ms
    // progress-line decision, and a reset here strobe-restarts a line the
    // user has already been watching for one continuous read.
    const continuing = validatingOwnerRef.current !== null
    validatingOwnerRef.current = validatingTokenRef.current
    setIsValidating(true)
    if (!continuing) setValidatingSince(Date.now())
    return validatingTokenRef.current
  }, [])
  const clearValidating = React.useCallback(() => {
    validatingOwnerRef.current = null
    setIsValidating(false)
    setValidatingSince(null)
  }, [])
  /** F-H (FIX7): owned variant — no-op unless `token` is the face's current
   * owner (null never clears: foreground reads own no face). */
  const clearValidatingOwned = React.useCallback((token: number | null) => {
    if (token === null || validatingOwnerRef.current !== token) return
    clearValidating()
  }, [clearValidating])

  // Debounce the query (300ms) before it reaches the wire.
  React.useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(filters.q.trim()), PC_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [filters.q])

  // Property holder breaking the apply → retry → revalidate → apply cycle.
  const revalidateActiveRef = React.useRef<{ run: (key: string) => void }>({ run: () => {} })
  // P2-1 (FIX8): holder for the ABANDONED-key poll compensation — it needs
  // the fetch chains below, so the holder breaks the circular useCallback
  // dependency the same way revalidateActiveRef does.
  const pollCompensateRef = React.useRef<{ run: (key: string) => void }>({ run: () => {} })

  const retryStaleList = React.useCallback(() => {
    const key = currentKeyRef.current
    if (!key || !activeRef.current) return
    revalidateActiveRef.current.run(key)
  }, [])

  /* ---------------- contract ⑧: write ops → local first + quiet revalidate ---------------- */

  const mutationTimerRef = React.useRef<number | null>(null)
  /** P2-3 (FIX8): compensation work (the discard self-heal, the poll-touched
   * re-read) can be scheduled by a read that lands AFTER unmount — a dead
   * component issues no wire and re-arms no polls. */
  const mountedRef = React.useRef(true)
  /** Coalesces same-tick write bursts (uploads, deletes, fact-source flips)
   * into ONE background revalidation of the CURRENT key. Never enters a
   * loading state — ⑧'s 失效只触发后台校对. Other keys (trash included) are
   * covered by their next cache hit, which always revalidates quietly.
   * F-B (FIX7) also rides this exit: a read discarded by a same-key write
   * schedules its compensated re-read here (timer coalescing + same-stamp
   * dedup keep it free when a reconcile is already in flight). */
  const scheduleMutationRevalidate = React.useCallback(() => {
    if (mutationTimerRef.current !== null) return
    mutationTimerRef.current = window.setTimeout(() => {
      mutationTimerRef.current = null
      // P2-3 (FIX8): a discard landing after unmount re-armed this timer —
      // dead components issue no wire.
      if (!mountedRef.current) return
      const key = currentKeyRef.current
      if (key && activeRef.current) revalidateActiveRef.current.run(key)
    }, 0)
  }, [])

  /* ---------------- processing poll (POO-384 U6a: batch tracker) ---------------- */

  /**
   * POO-384 U6a (已定案 Q12): the per-asset chains are gone for the common
   * case — ONE hook-level tracker follows every still-processing row and
   * each tick issues a single `pcListAssets({ view:'active',
   * processing:'processing', limit:100 })` whose rows fold back through
   * `upsertAsset(row, { fromPoll, replaceOnly })` (F1 review fix: replace in
   * place ONLY — off-page answer rows never enter the visible list or its
   * cache; the pollTouched compensation stamp is included). The tracked set
   * itself converges to the displayed page's processing rows on every list
   * landing (F1). Ids tracked but missing from the answer get ONE
   * `pcGetAsset` each (`pc_not_found` → removeAsset); when the answer
   * overflows (nextCursor — more than 100 processing rows), the ids beyond
   * the page keep the legacy per-asset chains (F2: signin/forbidden stop
   * them too, a transient failure retries within the deadline floor, and a
   * covered id never keeps a chain once the overflow lifts). F7 review fix:
   * the healthy tick cadence climbs 1s→2s→4s→8s and holds the ceiling (a
   * tracked-set change restarts it); a failed tick is observed, swallowed
   * (never a surfaced error) and backs off one step, unless it classifies
   * signinRequired/forbidden — either verdict stops the tracker.
   * The 「准备超时」 budget is each row's OWN deadline (`prepDeadlineAt`:
   * createdAt + expectedParsingSeconds + 15s), floored by the first-seen
   * instant (F4 review fix: a locally-fast clock never marks a freshly
   * tracked row 超时 on sight).
   */

  const pollTrackerRef = React.useRef<{ timer: number | null; attempts: number; token: number; inFlight: boolean; ids: Set<string> }>({
    timer: null,
    attempts: 0,
    token: 0,
    // F8 review fix (guard): true while a batch tick's wire call is in
    // flight — scheduleBatchTick must not arm a second tick (nor may the
    // folds' own scheduleBatchTick calls) until the run settles.
    inFlight: false,
    ids: new Set(),
  })
  /** Legacy per-asset chains: only the >100 overflow ids and poll continuations
   * ride them now (POO-196 R-2 per-asset tokens intact). */
  const pollersRef = React.useRef<Map<string, { timer: number; attempts: number }>>(new Map())
  /** recheckAsset's fresh grace per asset (Q4): an overdue row the user just
   * re-checked is not re-marked 超时 until the grace window runs out. */
  const recheckGraceRef = React.useRef<Map<string, number>>(new Map())
  /** F4 review fix (时钟偏移防护): the instant each row FIRST entered the
   * tracked set. The deadline a tracked row is judged against is
   * max(createdAt-based, firstSeen + budget + grace) — a local clock running
   * ahead of the server's must never read a freshly-tracked row as instantly
   * overdue, and a slow one only postpones the marking (harmless). */
  const firstSeenAtRef = React.useRef<Map<string, number>>(new Map())
  /** The display-side mirror of the first-seen floors (the AssetRow countdown
   * quotes the same effective deadline the hook judges by). State so the
   * badge re-renders when a floor first applies; copy-on-write like
   * timedOutIds. */
  const [prepDeadlineFloors, setPrepDeadlineFloors] = React.useState<ReadonlyMap<string, number>>(() => new Map<string, number>())
  /** F4: the first-seen deadline floor for one tracked id (null = never
   * tracked): `firstSeenAt + budget + grace` — the row can never be judged
   * (or displayed as) overdue BEFORE this instant, whatever the local clock
   * says about the server-stamped createdAt. */
  const firstSeenFloorAt = (assetId: string): number | null => {
    const firstSeen = firstSeenAtRef.current.get(assetId)
    if (firstSeen === undefined) return null
    const expected = typeof expectedParsingRef.current === 'number'
      && Number.isFinite(expectedParsingRef.current)
      && expectedParsingRef.current > 0
      ? expectedParsingRef.current
      : PC_POLL_DEFAULT_PARSING_SECONDS
    return firstSeen + expected * 1000 + PC_POLL_GRACE_MS
  }

  const stopPolling = React.useCallback((assetId: string) => {
    const entry = pollersRef.current.get(assetId)
    if (!entry) return
    window.clearTimeout(entry.timer)
    pollersRef.current.delete(assetId)
    // Invalidate an in-flight run for this asset: its token no longer matches.
    pollTokensRef.current.delete(assetId)
  }, [])

  /** Drops one id from every poll bookkeeping (tracker set, grace, first-seen
   * floor, legacy chain) and restarts the healthy-tick cadence (F7: a
   * tracked-set change restarts the ladder at 1s). */
  const untrackAsset = React.useCallback((assetId: string) => {
    pollTrackerRef.current.ids.delete(assetId)
    pollTrackerRef.current.attempts = 0
    recheckGraceRef.current.delete(assetId)
    if (firstSeenAtRef.current.delete(assetId)) {
      setPrepDeadlineFloors((prev) => {
        if (!prev.has(assetId)) return prev
        const next = new Map(prev)
        next.delete(assetId)
        return next
      })
    }
  }, [])

  const stopAllPolling = React.useCallback(() => {
    const tracker = pollTrackerRef.current
    if (tracker.timer !== null) {
      window.clearTimeout(tracker.timer)
      tracker.timer = null
    }
    // The token bump invalidates any in-flight batch tick / reconcile.
    tracker.token += 1
    tracker.attempts = 0
    tracker.inFlight = false
    tracker.ids.clear()
    for (const entry of pollersRef.current.values()) window.clearTimeout(entry.timer)
    pollersRef.current.clear()
    recheckGraceRef.current.clear()
    firstSeenAtRef.current.clear()
    pollTokensRef.current.clear()
    setPrepDeadlineFloors((prev) => (prev.size === 0 ? prev : new Map<string, number>()))
  }, [])

  /** F1/F4/F7: adds an id to the batch tracker. A NEWLY tracked id records
   * its first-seen instant (the deadline floor) and restarts the healthy-tick
   * cadence; an already-tracked id changes nothing — the steady-state folds
   * of a tick must not keep the ladder pinned at 1s. */
  const trackAsset = React.useCallback((assetId: string) => {
    const tracker = pollTrackerRef.current
    if (tracker.ids.has(assetId)) return
    tracker.ids.add(assetId)
    tracker.attempts = 0
    firstSeenAtRef.current.set(assetId, Date.now())
    const floor = firstSeenFloorAt(assetId)
    if (floor !== null) {
      setPrepDeadlineFloors((prev) => {
        const next = new Map(prev)
        next.set(assetId, floor)
        return next
      })
    }
  }, [])

  // Property holders so the poll bodies can recurse and reach the fetch
  // chains defined below without circular useCallback dependencies (and so
  // the closures always see the latest scope).
  const pollRunRef = React.useRef<{ run: (assetId: string, attempts: number) => Promise<void> }>({
    run: async () => {},
  })
  const batchTickRef = React.useRef<{ run: () => Promise<void> }>({ run: async () => {} })

  /** POO-384 U6a: past the row's own deadline, or an unspent recheck grace.
   * F4: for a TRACKED row the deadline also has the first-seen floor — a
   * locally-fast clock must not mark a freshly-tracked row 超时 on sight. An
   * UNTRACKED row (rejected at registration) has no floor, so the
   * seen-already-overdue semantics are unchanged. */
  const isAssetOverdue = React.useCallback((assetId: string, createdAtIso: string, now: number): boolean => {
    const grace = recheckGraceRef.current.get(assetId) ?? 0
    const floor = firstSeenFloorAt(assetId) ?? 0
    return now > Math.max(prepDeadlineAt(createdAtIso, expectedParsingRef.current), floor, grace)
  }, [])

  /** Arms the single batch tick (F7 review fix: the healthy tick cadence
   * climbs 1s→2s→4s→8s and STAYS at the 8s ceiling; each failed tick also
   * advances one step; a tracked-set change restarts the ladder at 1s).
   * F8 review fix (guard): never arms while a tick is in flight. */
  const scheduleBatchTick = React.useCallback(() => {
    const tracker = pollTrackerRef.current
    if (tracker.timer !== null || tracker.inFlight) return
    if (!activeRef.current || !scopeRef.current) return
    if (tracker.ids.size === 0) return
    const delay = Math.min(PC_POLL_BASE_MS * 2 ** Math.min(tracker.attempts, 4), PC_POLL_MAX_MS)
    tracker.timer = window.setTimeout(() => {
      tracker.timer = null
      void batchTickRef.current.run()
    }, delay)
  }, [])

  /** Arms (or re-arms) the legacy per-asset chain for one id. */
  const schedulePoll = React.useCallback((assetId: string, delay: number, attempts: number) => {
    stopPolling(assetId)
    if (!activeRef.current || !scopeRef.current) return
    const timer = window.setTimeout(() => {
      void pollRunRef.current.run(assetId, attempts)
    }, delay)
    pollersRef.current.set(assetId, { timer, attempts })
  }, [stopPolling])

  /** Tracks every still-processing row the lists just landed. A row already
   * past its per-asset deadline (Q4: 首次见到已超期) is marked 超时 straight
   * away and never polled; a row that left processing drops out entirely.
   * F1 review fix: after registering, the tracked set CONVERGES to the
   * currently displayed page's processing rows — an id the page no longer
   * shows (a search / filter dimension moved it out) leaves the set together
   * with its legacy chain and recheck grace, so a tick can never write a
   * verdict for an off-page row back into the visible list or its cache. */
  const ensurePolling = React.useCallback((assets: readonly PcAssetDto[]) => {
    if (!activeRef.current || !scopeRef.current) return
    const now = Date.now()
    const tracker = pollTrackerRef.current
    for (const asset of assets) {
      if (asset.current.processing !== 'processing') {
        untrackAsset(asset.id)
        stopPolling(asset.id)
        continue
      }
      if (isAssetOverdue(asset.id, asset.current.createdAt, now)) {
        markTimedOut(asset.id)
        untrackAsset(asset.id)
        stopPolling(asset.id)
        continue
      }
      trackAsset(asset.id)
    }
    const pageRows = pageRef.current?.assets
    if (pageRows) {
      const pageProcessingIds = new Set<string>()
      for (const row of pageRows) {
        if (row.current.processing === 'processing') pageProcessingIds.add(row.id)
      }
      for (const id of [...tracker.ids]) {
        if (!pageProcessingIds.has(id)) {
          untrackAsset(id)
          stopPolling(id)
        }
      }
    }
    scheduleBatchTick()
  }, [isAssetOverdue, markTimedOut, scheduleBatchTick, stopPolling, trackAsset, untrackAsset])

  /** The tracker bookkeeping a poll verdict ALWAYS runs (whatever the display
   * path does with the row): a terminal verdict leaves the tracker and clears
   * its timeout face, an overdue one is marked 超时 straight away and never
   * polled, a still-processing one joins the batch tracker's next tick.
   * F1 review fix: this is the ONLY effect an off-page row's fold has — no
   * display write, no cache write. */
  const absorbPollTracking = React.useCallback((asset: PcAssetDto) => {
    if (asset.current.processing !== 'processing') {
      clearTimedOut(asset.id)
      untrackAsset(asset.id)
      stopPolling(asset.id)
      return
    }
    if (isAssetOverdue(asset.id, asset.current.createdAt, Date.now())) {
      stopPolling(asset.id)
      untrackAsset(asset.id)
      markTimedOut(asset.id)
      return
    }
    trackAsset(asset.id)
    scheduleBatchTick()
  }, [clearTimedOut, untrackAsset, stopPolling, isAssetOverdue, markTimedOut, trackAsset, scheduleBatchTick])

  /* ---------------- fetch chains ---------------- */

  const listPage = React.useCallback(async (options: {
    q?: string
    factSource: 'true' | null
    status: PcStatusFilter
    cursor?: string
  }): Promise<PcAssetListResponse> => {
    const currentScope = scopeRef.current
    if (!currentScope) throw new Error('project context scope is unavailable')
    return window.electronAPI.pcListAssets({
      workspaceId: currentScope.workspaceId,
      productSpaceId: currentScope.productSpaceId,
      projectId: currentScope.projectId,
      view: 'active',
      q: options.q || undefined,
      factSource: options.factSource ?? undefined,
      // Pushed to the admin list so filtering happens BEFORE pagination
      // (consensus X10); the local filter below stays as the safety net for
      // rows inserted locally after the fetch.
      processing: wireProcessingFilter(options.status),
      limit: PC_LIST_LIMIT_DEFAULT,
      cursor: options.cursor,
    })
  }, [])

  /** Contract ⑫: page-1 requests for the same key share one in-flight promise
   * (per F-A stamp — a post-write reconcile never shares a superseded read).
   * P2-1 (FIX8): `dimsOverride` lets the abandoned-key poll compensation
   * replay the LANDED key's own dims; the launch is recorded either way. */
  const requestActiveList = React.useCallback((key: string, currentScope: PcScope, dimsOverride?: { q: string; factSource: 'true' | null; status: PcStatusFilter }) => {
    const factSource = dimsOverride?.factSource ?? filtersRef.current.factSource
    const status = dimsOverride?.status ?? filtersRef.current.status
    const dims = { q: dimsOverride?.q ?? debouncedQRef.current, factSource, status }
    ASSET_LIST_KEY_DIMS.set(key, dims)
    return dedupListRequest(ASSET_LIST_INFLIGHT, `${key}#p1`, () => listPage({
      q: dims.q,
      factSource,
      status,
    }), currentScope, { generation: ASSET_LIST_CACHE.generation, keyEpoch: listKeyEpoch(ASSET_LIST_CACHE, key) })
  }, [listPage])

  /**
   * Applies a settled wire outcome for `key` to the cache and, when `key` is
   * still the committed key, to the displayed state. Contracts ①②⑥⑦⑨ live
   * here. `mode` distinguishes the loading-state face (foreground) from quiet
   * reconciliations (background: SWR hit revalidate / borrow fetch / mutation
   * re-sync). `seqAtStart` is the foreground seq that owns the loading flag;
   * `validatingToken` is the F-H (FIX7) ownership token of the background
   * read that set the progress line (foreground reads own none).
   */
  const applyActiveOutcome = React.useCallback((key: string, outcome: ProjectListOutcome<PcAssetListResponse>, mode: 'foreground' | 'background', seqAtStart: number | null, allowTruncate: boolean, validatingToken: number | null = null) => {
    // P1-2 (FIX4): the guard compares the scope BY VALUE; an abandoned
    // response still releases the faces it owns so loading/validating never
    // latch past a scope switch (the validating release is F-H owned).
    if (pcScopeKey(scopeRef.current) !== pcScopeKey(outcome.scope)) {
      if (mode === 'foreground') {
        if (seqAtStart !== null && seqAtStart === requestSeq.current) setLoading(false)
        return
      }
      clearValidatingOwned(validatingToken)
      return
    }
    // P0-1 (FIX4) mutation algebra, per key since F-A (FIX7): this read's
    // stamp is behind the key's current truth (a same-key write/refresh) or
    // alienated by an account reset (generation). Discard it wholesale
    // (display and cache untouched) — and F-B (FIX7): when the discarded key
    // is STILL the committed one, nothing else is scheduled to re-read it,
    // so the discard self-heals with one coalesced compensation revalidate
    // (same-stamp dedup makes it free when a reconcile is already in flight).
    if (readStampExpired(ASSET_LIST_CACHE, key, outcome.stamp)) {
      if (mode === 'foreground') {
        if (seqAtStart !== null && seqAtStart === requestSeq.current) setLoading(false)
      } else {
        clearValidatingOwned(validatingToken)
      }
      if (currentKeyRef.current === key) scheduleMutationRevalidate()
      return
    }
    const isCurrent = currentKeyRef.current === key
    // F-D (FIX7): any first-page landing (any key, ok or not) arms the
    // rule-13 key-change gate.
    const landReady = () => {
      listReadyRef.current = true
      if (!isCurrent) adoptActiveRef.current.run()
    }
    if (outcome.ok) {
      // Foreground sequencing: a newer foreground fetch owns the loading flag.
      if (mode === 'foreground' && (seqAtStart === null || seqAtStart !== requestSeq.current)) return
      if (mode === 'foreground') setLoading(false)
      const rows = outcome.response.assets
      const cursor = outcome.response.nextCursor ?? null
      const fingerprint = listFingerprint(rows, cursor)
      const prevEntry = ASSET_LIST_CACHE.entries.get(key)
      // ① 相同不替换: identical fingerprint — drop the response, no setState.
      if (prevEntry && prevEntry.fingerprint === fingerprint) {
        prevEntry.storedAt = Date.now()
        // The wire page equals the entry INCLUDING any poll verdict the fold
        // stamped — confirmed from the server side, mark untouched (F-B c).
        prevEntry.pollTouched = false
        if (isCurrent) {
          degradedKeyRef.current = null
          // P2-2 (FIX8): a success for the current key retires any error
          // banner left behind by an earlier failed read of it.
          setErrorKey(null)
          setStaleError(null)
          clearValidatingOwned(validatingToken)
          listReadyRef.current = true
          // The authoritative page landed (byte-identical): the tracked set
          // converges to the page's processing rows and the timeout faces
          // clear — already-tracked rows keep their first-seen deadline
          // floors (F4), so a landing never shortens a running wait.
          setTimedOutIds(() => new Set())
          ensurePolling(prevEntry.page.assets)
        } else {
          landReady()
        }
        return
      }
      // F9 (POO-261): a page-1 re-read never truncates pages the user loaded
      // explicitly via 加载更多 — EXCEPT a deliberate refresh, which reloads
      // everything on purpose (that is its contract).
      if (prevEntry && prevEntry.pagesLoaded > 1 && !allowTruncate) {
        if (isCurrent) {
          // P2-2 (FIX8): the read SUCCEEDED — retire a stale error banner.
          setErrorKey(null)
          setStaleError(null)
          clearValidatingOwned(validatingToken)
        }
        return
      }
      // ② 不同才替换 + ⑨ 引用稳定: instant whole-list swap, unchanged rows
      // keep their references (contract ③'s hook-side half: the row identity
      // the viewport needs stays continuous — scroll itself is the component's).
      const merged = stableMergedRows(prevEntry?.page.assets, rows, assetIdOf)
      const nextEntry: ProjectListCacheEntry<PcAssetListResponse> = {
        page: { ...outcome.response, assets: merged },
        fingerprint,
        pagesLoaded: 1,
        storedAt: Date.now(),
      }
      // F-B c (FIX7): this page replaces an entry a poll write-back had
      // touched. If the page's snapshot predates the poll GET, applying it
      // would silently drop the poll's verdict — schedule ONE compensating
      // re-read (the fresh read's apply clears the flag, so it never loops).
      // P2-1 (FIX8): the compensation targets the LANDED key — the current-
      // key timer would miss an abandoned key's dropped verdict (and merely
      // re-read the key that replaced it instead).
      const needsPollCompensation = Boolean(prevEntry?.pollTouched)
      // ⑥ 空结果页也进缓存: an empty page caches exactly like a full one.
      ASSET_LIST_CACHE.entries.set(key, nextEntry)
      if (needsPollCompensation) {
        if (isCurrent) scheduleMutationRevalidate()
        else pollCompensateRef.current.run(key)
      }
      if (isCurrent) {
        displayedKeyRef.current = key
        degradedKeyRef.current = null
        // P2-2 (FIX8): a success retires any stale error banner.
        setErrorKey(null)
        setStaleError(null)
        clearValidatingOwned(validatingToken)
        commitPage(nextEntry.page)
        setTimedOutIds(() => new Set())
        ensurePolling(merged)
        listReadyRef.current = true
      } else {
        landReady()
      }
      return
    }
    if (mode === 'foreground') {
      if (seqAtStart === null || seqAtStart !== requestSeq.current) return
      if (isCurrent) {
        degradedKeyRef.current = null
        // ⑦ 无缓存: the existing error face (rows dropped, banner shows).
        commitPage(null)
        setErrorKey(projectContextErrorKey(outcome.error))
      }
      // P1-1 (FIX8): release the loading face BEFORE landReady() — the
      // adoption a non-current landing triggers may start the NEXT key's
      // foreground fetch (setLoading(true)), and a release running after it
      // would blank that face mid-flight (the 切键+首载失败 fake-empty
      // window). Same order as the success branch above.
      setLoading(false)
      landReady()
      return
    }
    clearValidatingOwned(validatingToken)
    landReady()
    if (!isCurrent) return
    // ⑦ 命中缓存（或借用中）: keep every row on screen, surface the pill with
    // its retry exit instead of the blank error face.
    const entry = ASSET_LIST_CACHE.entries.get(key)
    if (entry || pageRef.current !== null) {
      setStaleError({ retry: retryStaleList })
    } else {
      setErrorKey(projectContextErrorKey(outcome.error))
    }
  }, [clearValidatingOwned, commitPage, ensurePolling, retryStaleList, scheduleMutationRevalidate])

  const runActiveFetch = React.useCallback(async (key: string, opts: { foreground: boolean, allowTruncate?: boolean }) => {
    const currentScope = scopeRef.current
    if (!currentScope || !activeRef.current) return
    if (opts.foreground) {
      const seq = ++requestSeq.current
      setLoading(true)
      setErrorKey(null)
      setStaleError(null)
      const outcome = await requestActiveList(key, currentScope)
      applyActiveOutcome(key, outcome, 'foreground', seq, true, null)
      return
    }
    // ④ 校对窗口对外暴露: the >300ms progress-line gating is the component's.
    const validatingToken = beginValidating()
    const outcome = await requestActiveList(key, currentScope)
    applyActiveOutcome(key, outcome, 'background', null, opts.allowTruncate ?? false, validatingToken)
  }, [requestActiveList, applyActiveOutcome, beginValidating])

  revalidateActiveRef.current.run = (key) => { void runActiveFetch(key, { foreground: false }) }

  // P2-1 (FIX8): the ABANDONED-key poll compensation — a quiet, face-free
  // re-read of the LANDED key. scheduleMutationRevalidate re-reads the
  // CURRENT key and would miss the dropped verdict after a committed-key
  // switch. The key's OWN recorded dims are replayed (the live refs already
  // hold the dims of the key that replaced it), the read owns no validating
  // face (token null — a non-committed key's compensation is invisible), and
  // P2-3 (FIX8) gates it on mount.
  pollCompensateRef.current.run = (key) => {
    if (!mountedRef.current) return
    const currentScope = scopeRef.current
    const dims = ASSET_LIST_KEY_DIMS.get(key)
    if (!currentScope || !activeRef.current || !dims) return
    void requestActiveList(key, currentScope, dims).then((outcome) => {
      applyActiveOutcome(key, outcome, 'background', null, false, null)
    })
  }

  /**
   * F-D (FIX7): the committed-key adoption — the rule-13 layout effect's
   * body, callable directly. A first-page result landing for a NON-committed
   * key flips `listReadyRef` and runs this once, so a committed-key switch
   * during the very first flight can no longer strand a false empty state
   * behind the still-closed gate. Also the F-H (FIX7) face boundary: a key
   * move hands the progress line to the new key's read.
   */
  adoptActiveRef.current.run = () => {
    const key = currentKeyRef.current
    if (!key || !activeRef.current) return
    if (displayedKeyRef.current === key) return
    const previousKey = displayedKeyRef.current
    displayedKeyRef.current = key
    // P1-2 (FIX4): the committed key moved — a loading face latched by an
    // abandoned foreground fetch for the PREVIOUS key converges here; the
    // foreground branch below re-arms it when a fresh fetch really starts.
    setLoading(false)
    setStaleError(null)
    clearValidating()
    const entry = ASSET_LIST_CACHE.entries.get(key)
    if (entry) {
      degradedKeyRef.current = null
      // P2-2 (FIX8): the key move retires the PREVIOUS key's error banner —
      // the adopted page is the new key's cached truth.
      setErrorKey(null)
      commitPage(entry.page)
      ensurePolling(entry.page.assets)
      revalidateActiveRef.current.run(key)
      return
    }
    const sameProject = Boolean(previousKey
      && previousKey.split('::').slice(0, 3).join('::') === key.split('::').slice(0, 3).join('::'))
    if (pageRef.current !== null && sameProject) {
      // ⑤ 未命中降权借用：keep the previous rows on screen (degraded, per the
      // component) until the real answer replaces them.
      degradedKeyRef.current = key
      revalidateActiveRef.current.run(key)
      return
    }
    degradedKeyRef.current = null
    void runActiveFetch(key, { foreground: true })
  }

  /** Contract ⑧ local-first: fold one asset into BOTH the displayed page and
   * the current key's cache entry (fingerprint re-stamped), so the next SWR
   * comparison judges against the locally-mutated truth. Write ops also
   * schedule the coalesced background revalidate — poll write-backs skip it:
   * the per-asset poll GET IS their fresh server read, and piling a whole-list
   * reconciliation onto every poll tick only adds wire noise (the other keys
   * reconcile on their next cache hit anyway). */
  const mutateLocalAsset = React.useCallback((mutate: (page: PcAssetListResponse) => PcAssetListResponse | null, opts?: { scheduleRevalidate?: boolean, fromPoll?: boolean }) => {
    const prev = pageRef.current
    if (!prev) return
    const next = mutate(prev)
    if (!next) return
    // P0-1 (FIX4) + F-A/F-B (FIX7): a local write bumps ONLY the key it
    // targets (displayed key, or the committed key while the first flight of
    // the abandoned-key window is airborne) — other keys' reads are untouched.
    // The bounded poll's write-back (fromPoll) NO LONGER BUMPS AT ALL: every
    // tick folds a fresh per-asset GET answer, and a bump would constantly
    // invalidate (and now re-request) any list read sharing the window.
    if (opts?.fromPoll !== true) {
      const bumpKey = displayedKeyRef.current ?? currentKeyRef.current
      if (bumpKey) bumpListKeyEpoch(ASSET_LIST_CACHE, bumpKey)
    }
    commitPage(next)
    // P2-4 (FIX4) + F-G (FIX7): record the write under the key the on-screen
    // page REALLY belongs to — and NEVER inside a borrow window: those rows
    // are the PREVIOUS key's, and folding them into the committed (borrowing)
    // key's entry would plant a dirty entry a revisit could adopt once two
    // reads have failed (ghost rows). In the abandoned-key window
    // (`displayedKey` null) nothing is recorded either — P2-4 unchanged.
    const key = degradedKeyRef.current === null ? displayedKeyRef.current : null
    if (key) {
      writeListCacheEntry(ASSET_LIST_CACHE, key, next, (p) => p.assets, false, opts?.fromPoll === true)
    }
    if (opts?.scheduleRevalidate !== false) scheduleMutationRevalidate()
  }, [commitPage, scheduleMutationRevalidate])

  /**
   * Fold one asset into the list. Write ops (upload / replace / confirm —
   * ProjectFileLibrary) keep the INSERT semantics: a fresh upload's row is
   * new to the page and must appear. The poll paths (batch tick folds, the
   * per-asset reconciles, the legacy chains) pass `replaceOnly` — F1 review
   * fix: they REPLACE in place only, so a row the displayed page does not
   * carry (it lives under another search / filter dimension) is never
   * inserted into the visible list or its cache entry; such a fold updates
   * just the row's tracking state (`absorbPollTracking` below).
   */
  const upsertAsset = React.useCallback((asset: PcAssetDto, opts?: { fromPoll?: boolean, replaceOnly?: boolean }) => {
    mutateLocalAsset((prev) => {
      const exists = prev.assets.some((candidate) => candidate.id === asset.id)
      if (!exists && opts?.replaceOnly === true) return null
      return {
        ...prev,
        assets: exists
          ? prev.assets.map((candidate) => (candidate.id === asset.id ? asset : candidate))
          : [asset, ...prev.assets],
      }
    }, { scheduleRevalidate: opts?.fromPoll !== true, fromPoll: opts?.fromPoll === true })
    absorbPollTracking(asset)
  }, [mutateLocalAsset, absorbPollTracking])

  /** Drop one asset from the local active list. */
  const removeAsset = React.useCallback((assetId: string) => {
    stopPolling(assetId)
    untrackAsset(assetId)
    mutateLocalAsset((prev) => ({
      ...prev,
      assets: prev.assets.filter((candidate) => candidate.id !== assetId),
    }))
  }, [stopPolling, untrackAsset, mutateLocalAsset])

  /**
   * One reconciling `pcGetAsset` for a tracked id the batch answer no longer
   * carries: `pc_not_found` → removeAsset (display page rows only — F1), a
   * landed verdict folds through upsertAsset ({ fromPoll, replaceOnly }),
   * a failed lookup is swallowed — not a verdict (A7: but it still respects
   * the row's own deadline, see below); the id stays tracked and the next
   * tick re-lists it. Reached through a property holder (the file's
   * discipline) so the batch tick and the recheck exit share it without a
   * circular useCallback dependency.
   */
  const reconcileRef = React.useRef<{ run: (assetId: string, atScope: PcScope) => Promise<void> }>({
    run: async () => {},
  })
  const reconcileTrackedAsset = async (assetId: string, atScope: PcScope) => {
    const token = (pollTokensRef.current.get(assetId) ?? 0) + 1
    pollTokensRef.current.set(assetId, token)
    let next: PcAssetDto | null = null
    let gone = false
    try {
      const result = await window.electronAPI.pcGetAsset({
        workspaceId: atScope.workspaceId,
        productSpaceId: atScope.productSpaceId,
        projectId: atScope.projectId,
        assetId,
      })
      next = result.asset
    } catch (error) {
      // The asset vanished: terminal. Anything else (transport blip,
      // transient 5xx) is not a verdict — stay tracked, never surface.
      // A7 review fix: the swallow must not outrun the row's own deadline
      // either — judge by the DISPLAYED row's createdAt; past it, mark 超时
      // and retire the bookkeeping instead of silently re-listing forever.
      gone = isPcError(error, 'pc_not_found')
      if (!gone) {
        const pageRow = pageRef.current?.assets.find((candidate) => candidate.id === assetId)
        if (pageRow && isAssetOverdue(assetId, pageRow.current.createdAt, Date.now())) {
          stopPolling(assetId)
          untrackAsset(assetId)
          markTimedOut(assetId)
        }
        return
      }
    }
    // Stale only when THIS asset's chain was superseded (re-armed, removed,
    // or the scope/deactivation cleared it) — never because a sibling
    // reconciled in the same tick (review R-2). A5 review fix: the judgment
    // is per-asset token ONLY — the batch tracker's shared token moves with
    // every tick and must not invalidate a sibling's reconcile. P1-2
    // (FIX4): the scope is compared by value.
    if (pollTokensRef.current.get(assetId) !== token
      || pcScopeKey(scopeRef.current) !== pcScopeKey(atScope)
      || !activeRef.current) return
    if (gone) {
      if (pageRef.current?.assets.some((candidate) => candidate.id === assetId)) {
        removeAsset(assetId)
      } else {
        // F1: the row is not on the displayed page — bookkeeping only, no
        // list/cache write, no revalidate.
        stopPolling(assetId)
        untrackAsset(assetId)
      }
      return
    }
    if (next) upsertAsset(next, { fromPoll: true, replaceOnly: true })
  }
  reconcileRef.current.run = reconcileTrackedAsset

  // POO-196 R-2 discipline on the legacy chain: per-asset tokens so sibling
  // chains never judge each other stale; the budget check is the row's OWN
  // deadline now (POO-384 Q4) instead of the fixed 60s window.
  pollRunRef.current.run = async (assetId, attempts) => {
    const currentScope = scopeRef.current
    if (!currentScope || !activeRef.current) return
    const token = (pollTokensRef.current.get(assetId) ?? 0) + 1
    pollTokensRef.current.set(assetId, token)
    let next: PcAssetDto | null = null
    let gone = false
    try {
      const result = await window.electronAPI.pcGetAsset({
        workspaceId: currentScope.workspaceId,
        productSpaceId: currentScope.productSpaceId,
        projectId: currentScope.projectId,
        assetId,
      })
      next = result.asset
    } catch (error) {
      // The asset vanished mid-poll: terminal, nothing to keep waiting for.
      gone = isPcError(error, 'pc_not_found')
      if (!gone) {
        // F2 review fix: the chain observes the same verdicts as the batch
        // tracker — a signinRequired failure marks the first-class state and
        // stops the polls; a forbidden one stops silently. Neither is
        // retryable from here.
        const code = readRpcErrorCode(error)
        const failureClass = classifyProjectFailure(error, 'pc', code).class
        if (failureClass === 'signinRequired') {
          markProjectSigninRequired(capabilitiesKeyOf(currentScope))
          stopAllPolling()
          return
        }
        if (failureClass === 'forbidden') {
          stopAllPolling()
          return
        }
        next = null
      }
    }
    // P1-2 (FIX4): the scope is compared by value, so a parent re-render that
    // rebuilt the scope object never orphans a poll answer.
    if (pollTokensRef.current.get(assetId) !== token
      || pcScopeKey(scopeRef.current) !== pcScopeKey(currentScope)
      || !activeRef.current) return
    if (gone) {
      stopPolling(assetId)
      untrackAsset(assetId)
      return
    }
    if (next) upsertAsset(next, { fromPoll: true, replaceOnly: true })
    if (next && PC_POLL_TERMINAL_STATES.has(next.current.processing)) {
      stopPolling(assetId)
      return
    }
    if (next && isAssetOverdue(assetId, next.current.createdAt, Date.now())) {
      // A successful read past the row's own deadline: the budget is spent —
      // stop the silent wait, but say so. The row's badge becomes 「超时」
      // with the recheck exit.
      stopPolling(assetId)
      untrackAsset(assetId)
      markTimedOut(assetId)
      return
    }
    if (!next) {
      // F2 review fix (baseline restored): a transient (non-404) RPC failure
      // is a retryable tick, not a verdict — the chain keeps going on its own
      // attempts/backoff, bounded by the row's deadline floor (first seen +
      // budget + grace, the same bound a tracked row is judged by). Past it
      // the wait ends in the explicit 超时 face instead of retrying forever.
      if (!firstSeenAtRef.current.has(assetId)) firstSeenAtRef.current.set(assetId, Date.now())
      if (Date.now() > (firstSeenFloorAt(assetId) ?? 0)) {
        stopPolling(assetId)
        untrackAsset(assetId)
        markTimedOut(assetId)
        return
      }
      const retryDelay = Math.min(PC_POLL_BASE_MS * 2 ** Math.min(attempts, 4), PC_POLL_MAX_MS)
      schedulePoll(assetId, retryDelay, attempts + 1)
      return
    }
    const delay = Math.min(PC_POLL_BASE_MS * 2 ** Math.min(attempts, 4), PC_POLL_MAX_MS)
    schedulePoll(assetId, delay, attempts + 1)
  }

  /**
   * POO-384 U6a — the batch tick. One `pcListAssets(processing, limit:100)`
   * per tick folds every answered row back through upsertAsset
   * ({ fromPoll, replaceOnly } — F1 review fix: the fold REPLACES in place
   * only, so an answer row the displayed page does not carry never enters
   * the visible list or its cache; the pollTouched compensation stays
   * intact). A tracked id missing from the answer reconciles once
   * (`pcGetAsset`, `pc_not_found` → removeAsset); with the answer overflowing
   * (nextCursor = >100 processing rows) the uncovered ids keep their legacy
   * chains instead — F2 review fix: once the overflow lifts, an id the
   * answer covers drops its leftover chain (no double polling). F7 review
   * fix: a HEALTHY tick advances the cadence one step (1s→2s→4s→8s ceiling);
   * a tracked-set change restarts the ladder. A tick failure is observed
   * (F8), swallowed and backed off; signinRequired (marking the first-class
   * state) or forbidden stops the tracker.
   */
  batchTickRef.current.run = async () => {
    const tracker = pollTrackerRef.current
    const currentScope = scopeRef.current
    if (!currentScope || !activeRef.current) return
    if (tracker.ids.size === 0) return
    // POO-383 Q11: a standing signin verdict for THIS scope stops the polls —
    // the gate faces own the story from there.
    if (isProjectSigninRequired(capabilitiesKeyOf(currentScope))) {
      stopAllPolling()
      return
    }
    const token = ++tracker.token
    const tracked = [...tracker.ids]
    tracker.inFlight = true
    let rearm = false
    try {
      let response: PcAssetListResponse
      try {
        response = await window.electronAPI.pcListAssets({
          workspaceId: currentScope.workspaceId,
          productSpaceId: currentScope.productSpaceId,
          projectId: currentScope.projectId,
          view: 'active',
          processing: 'processing',
          limit: PC_LIST_LIMIT_MAX,
        })
      } catch (error) {
        if (token !== tracker.token
          || pcScopeKey(scopeRef.current) !== pcScopeKey(currentScope)
          || !activeRef.current) return
        const code = readRpcErrorCode(error)
        const failureClass = classifyProjectFailure(error, 'pc', code).class
        if (failureClass === 'signinRequired') {
          markProjectSigninRequired(capabilitiesKeyOf(currentScope))
          stopAllPolling()
          return
        }
        if (failureClass === 'forbidden') {
          stopAllPolling()
          return
        }
        // Swallowed — but observed (F8 review fix): a persistent batch-tick
        // outage leaves a console trail, never a banner or toast.
        console.warn(`[pc-poll] batch tick failed: ${error instanceof Error ? error.message : String(error)}`)
        tracker.attempts += 1
        rearm = true
        return
      }
      if (token !== tracker.token
        || pcScopeKey(scopeRef.current) !== pcScopeKey(currentScope)
        || !activeRef.current) return
      // F7 review fix: a healthy tick ADVANCES the ladder one step (the
      // answer said "nothing new either way"); a fold that adds or removes a
      // tracked id restarts it (trackAsset / untrackAsset reset attempts).
      tracker.attempts += 1
      const overflow = Boolean(response.nextCursor)
      const answerIds = new Set<string>()
      for (const row of response.assets) {
        answerIds.add(row.id)
        upsertAsset(row, { fromPoll: true, replaceOnly: true })
        // F2 review fix (mutex): a tracked id the batch answer just covered
        // must not keep a private legacy chain left over from a previous
        // >100 answer — the fold owns its verdicts now.
        if (tracker.ids.has(row.id)) stopPolling(row.id)
      }
      for (const id of tracked) {
        if (!tracker.ids.has(id)) continue // resolved by one of the folds above
        if (answerIds.has(id)) continue // still processing per the answer
        if (overflow) {
          // >100 processing rows: the ids beyond the 100-row page keep the
          // legacy per-asset chains (已定案 Q12).
          if (!pollersRef.current.has(id)) schedulePoll(id, PC_POLL_BASE_MS, 0)
        } else {
          void reconcileTrackedAsset(id, currentScope)
        }
      }
      rearm = true
    } finally {
      tracker.inFlight = false
      if (rearm) scheduleBatchTick()
    }
  }

  /** The timeout exit: re-fetch THIS asset now and grant a fresh 15s grace
   * (POO-384 Q4). The asset rejoins the batch tracker either way. */
  const recheckAsset = React.useCallback((assetId: string) => {
    clearTimedOut(assetId)
    recheckGraceRef.current.set(assetId, Date.now() + PC_POLL_GRACE_MS)
    const currentScope = scopeRef.current
    if (!currentScope || !activeRef.current) return
    void reconcileRef.current.run(assetId, currentScope)
    trackAsset(assetId)
    scheduleBatchTick()
  }, [clearTimedOut, scheduleBatchTick, trackAsset])

  const refreshCapabilities = sharedCapabilities.refetchCapabilities
  const refetchCapabilities = sharedCapabilities.refetchCapabilities

  /**
   * Full re-sync. SX-15: capabilities and the list now fire in PARALLEL — the
   * gate verdict is applied only when BOTH have settled, and a gate that did
   * not pass discards the list response WITHOUT caching it (contract ⑩; the
   * old :506-513 semantics survive, minus the serial wait). A blocked or
   * failed capabilities read therefore still replaces the pane with its own
   * face while the list result is thrown away. With rows already on screen
   * the list leg re-syncs in the background — a write-op refresh never enters
   * the loading state (contract ⑧); without rows the loading face runs.
   */
  const refresh = React.useCallback(async () => {
    if (!activeRef.current) return
    const currentScope = scopeRef.current
    const key = currentKeyRef.current
    if (!currentScope || !key) return
    let hasRows = displayedKeyRef.current === key && (pageRef.current?.assets.length ?? 0) > 0
    if (!hasRows) {
      // Pane remount (or re-activation) with a cached page: adopt it the same
      // frame and let the parallel legs below revalidate it quietly.
      const cached = ASSET_LIST_CACHE.entries.get(key)
      if (cached) {
        displayedKeyRef.current = key
        degradedKeyRef.current = null
        commitPage(cached.page)
        ensurePolling(cached.page.assets)
        listReadyRef.current = true
        hasRows = true
      }
    }
    let seq: number | null = null
    let validatingToken: number | null = null
    if (hasRows) {
      // P0-1 (FIX4) + F-A (FIX7): a refresh issued after a local write reads
      // the POST-write stamp for its key (the write bumped the key's epoch)
      // and never joins the superseded read still in flight; that stale read
      // is discarded at apply time. The assets refresh itself must not bump:
      // a post-write refresh JOINS the write's own coalesced revalidate (one
      // fresh read per write, contract ⑧/⑫), and the no-rows path dedups
      // with the committed-key adoption's foreground fetch on a scope switch.
      // (The facts family is different: its writes have no local fold and
      // re-sync THROUGH refresh — it bumps its key there.)
      // P1-2 (FIX4): rows are on screen — release any loading face latched by
      // an abandoned foreground fetch; this re-sync reconciles quietly.
      setLoading(false)
      setErrorKey(null)
      setStaleError(null)
      validatingToken = beginValidating()
    } else {
      seq = ++requestSeq.current
      setLoading(true)
      setErrorKey(null)
      setStaleError(null)
    }
    const listPromise = requestActiveList(key, currentScope)
    const capsPromise = refreshCapabilities()
    const [outcome, capsOk] = await Promise.all([listPromise, capsPromise])
    if (pcScopeKey(scopeRef.current) !== pcScopeKey(currentScope)) {
      // P1-2 (FIX4): abandoned by a scope switch — release the faces this
      // refresh owned (F-H: only its own; same discipline as the ⑩ path).
      clearValidatingOwned(validatingToken)
      if (seq !== null && seq === requestSeq.current) setLoading(false)
      return
    }
    if (!capsOk) {
      // ⑩ 门控不过：丢弃已返回列表、不落缓存（门控脸已由 capabilities 落位）。
      clearValidatingOwned(validatingToken)
      if (seq !== null && seq === requestSeq.current) setLoading(false)
      return
    }
    applyActiveOutcome(key, outcome, hasRows ? 'background' : 'foreground', seq, true, validatingToken)
  }, [requestActiveList, refreshCapabilities, applyActiveOutcome, beginValidating, clearValidatingOwned, commitPage, ensurePolling])

  // Scope / activation changes re-read authoritative state; a pane becoming
  // visible again pauses its polls while hidden and re-syncs on return (X6).
  // POO-384 U9 (Q12): a resume signal (window focus / tab visible, throttled)
  // re-runs the SAME body — the cached page is adopted in the same frame and
  // one quiet background revalidation follows (never a blanking reload).
  // F5 review fix: a genuine resume with the committed key ALREADY displayed
  // and rows on screen skips the full refresh — it rides ONE quiet background
  // revalidation instead, so a multi-page list is never truncated back to
  // page 1 (F9 applies) and capabilities are not force-refetched (the 60s
  // shared cache stays authoritative); the mount / re-activation / scope
  // paths keep the full refresh (its no-rows branch owns the forced
  // capabilities read).
  const lastResumeSignalRef = React.useRef(0)
  React.useEffect(() => {
    if (!isActive) {
      stopAllPolling()
      return
    }
    const resumed = resumeSignal !== lastResumeSignalRef.current
    lastResumeSignalRef.current = resumeSignal
    const key = currentKeyRef.current
    if (resumed && key !== null
      && displayedKeyRef.current === key
      && (pageRef.current?.assets.length ?? 0) > 0) {
      revalidateActiveRef.current.run(key)
      return
    }
    listReadyRef.current = false
    displayedKeyRef.current = null
    degradedKeyRef.current = null
    void refresh()
  }, [scopeKey, isActive, refresh, stopAllPolling, resumeSignal])

  // Scope switches and unmounts must not leave timers behind (and must
  // invalidate any in-flight poll run — stopAllPolling clears the tokens).
  React.useEffect(() => {
    stopAllPolling()
  }, [scopeKey, stopAllPolling])

  React.useEffect(() => () => {
    mountedRef.current = false
    stopAllPolling()
    if (mutationTimerRef.current !== null) window.clearTimeout(mutationTimerRef.current)
  }, [stopAllPolling])

  // Contract ⑪: a workspace / product-space switch wipes the whole cache.
  React.useLayoutEffect(() => {
    observeListCacheScope(ASSET_LIST_CACHE, scopeKey)
  }, [scopeKey])

  /**
   * POO-368 U4: committed-key changes go through the cache FIRST — a hit
   * adopts the cached page pre-paint (same-frame rows, contracts ①③) and
   * revalidates quietly; a miss borrows the previous rows as degraded (⑤)
   * when this project has rows to borrow, else falls back to the foreground
   * loading fetch. Replaces the old always-refetch filter effect. The 300ms
   * debounce and the wire shapes are unchanged. F-D (FIX7): the body lives in
   * `adoptActiveRef` so a first-page landing for an abandoned key can run it
   * directly once the gate opens.
   */
  React.useLayoutEffect(() => {
    if (!isActive || !activeListKey || !listReadyRef.current) return
    adoptActiveRef.current.run()
  }, [activeListKey, isActive])

  const loadMore = React.useCallback(async () => {
    const currentScope = scopeRef.current
    const key = currentKeyRef.current
    const current = pageRef.current
    if (!currentScope || !activeRef.current || loadingMore || !current?.nextCursor || !key) return
    // P1-3 (FIX4): the on-screen rows are borrowed from the previous key —
    // paging them would append THIS key's page 2 to the wrong rows. A
    // load-more inside the borrow window is a no-op.
    if (degradedKeyRef.current !== null) return
    setLoadingMore(true)
    try {
      const factSource = filtersRef.current.factSource
      const status = filtersRef.current.status
      const cursor = current.nextCursor
      const next = await dedupListRequest(ASSET_LIST_INFLIGHT, `${key}#c:${cursor}`, () => listPage({
        q: debouncedQRef.current,
        factSource,
        status,
        cursor,
      }), currentScope, { generation: ASSET_LIST_CACHE.generation, keyEpoch: listKeyEpoch(ASSET_LIST_CACHE, key) })
      if (pcScopeKey(scopeRef.current) !== pcScopeKey(currentScope)) return
      // P1-3 (FIX4): page ownership — the user left THIS key while the page
      // was in flight; the answer belongs to the abandoned view, so it never
      // merges into (or pollutes the cache of) the key that replaced it.
      if (currentKeyRef.current !== key || displayedKeyRef.current !== key) return
      // F-C (FIX7): the page-2 read raced a same-key write/refresh (or an
      // account reset) — folding it in would graft stale truth onto the
      // post-write page (ghost rows). Drop the merge; the write's own
      // reconcile and the next page-1 hit re-sync the view.
      if (readStampExpired(ASSET_LIST_CACHE, key, next.stamp)) return
      if (!next.ok) {
        setErrorKey(projectContextErrorKey(next.error))
        return
      }
      // F1 review fix (defensive): merge by id — a row a poll write-back (or
      // the server's own paging) already delivered never duplicates in the
      // loaded pages.
      const seen = new Set<string>(current.assets.map(assetIdOf))
      const merged = [...current.assets, ...next.response.assets.filter((row) => {
        if (seen.has(row.id)) return false
        seen.add(row.id)
        return true
      })]
      const newPage: PcAssetListResponse = { ...next.response, assets: merged }
      commitPage(newPage)
      writeListCacheEntry(ASSET_LIST_CACHE, key, newPage, (p) => p.assets, true)
      ensurePolling(next.response.assets)
    } finally {
      setLoadingMore(false)
    }
  }, [loadingMore, listPage, commitPage, ensurePolling])

  /* ---------------- trash (same cache family, dim-less key) ---------------- */

  const requestTrashList = React.useCallback((key: string, currentScope: PcScope) => {
    return dedupListRequest(ASSET_LIST_INFLIGHT, `${key}#p1`, () => window.electronAPI.pcListAssets({
      workspaceId: currentScope.workspaceId,
      productSpaceId: currentScope.productSpaceId,
      projectId: currentScope.projectId,
      view: 'trash',
      limit: PC_LIST_LIMIT_DEFAULT,
    }), currentScope, { generation: ASSET_LIST_CACHE.generation, keyEpoch: listKeyEpoch(ASSET_LIST_CACHE, key) })
  }, [])

  // F-B (FIX7): property holder so applyTrashOutcome (defined below) can run
  // the first-load compensation without a circular useCallback dependency.
  const refreshTrashRef = React.useRef<{ run: () => void }>({ run: () => {} })

  const applyTrashOutcome = React.useCallback((key: string, outcome: ProjectListOutcome<PcAssetListResponse>) => {
    // P1-2 (FIX4): scope by value — a rebuilt scope object never strands a
    // trash read (trash flags are owned by refreshTrash's finally).
    if (pcScopeKey(scopeRef.current) !== pcScopeKey(outcome.scope)) return
    // P0-1 (FIX4) per key since F-A (FIX7): a trash write bumps the trash
    // key's epoch (an account reset bumps the generation) — this read started
    // before that, so its page is stale; discard. F-B (FIX7): when the
    // discard leaves NOTHING on screen and NO cache entry (the first-load
    // window), the slot has no other exit — compensate with one refreshTrash.
    // With rows on screen the next trash cache hit revalidates quietly.
    if (readStampExpired(ASSET_LIST_CACHE, key, outcome.stamp)) {
      // P2-3 (FIX8): the first-load compensation is gated on mount — an
      // unmounted pane issues no wire (and re-arms nothing).
      if (!ASSET_LIST_CACHE.entries.get(key) && trashRef.current === null && mountedRef.current) refreshTrashRef.current.run()
      return
    }
    if (outcome.ok) {
      const fingerprint = listFingerprint(outcome.response.assets, outcome.response.nextCursor ?? null)
      const prevEntry = ASSET_LIST_CACHE.entries.get(key)
      if (prevEntry && prevEntry.fingerprint === fingerprint) {
        prevEntry.storedAt = Date.now()
        return
      }
      // F9: never truncate a trash list the user paged into.
      if (prevEntry && prevEntry.pagesLoaded > 1) return
      const merged = stableMergedRows(prevEntry?.page.assets, outcome.response.assets, assetIdOf)
      const nextEntry: ProjectListCacheEntry<PcAssetListResponse> = {
        page: { ...outcome.response, assets: merged },
        fingerprint,
        pagesLoaded: prevEntry?.pagesLoaded ?? 1,
        storedAt: Date.now(),
      }
      ASSET_LIST_CACHE.entries.set(key, nextEntry)
      commitTrash(nextEntry.page)
      return
    }
    // ⑦ for the trash slot: rows on screen keep through a failure — the banner
    // (trashErrorKey) says so instead of the blank face.
    setTrashErrorKey(projectContextErrorKey(outcome.error))
    if (!ASSET_LIST_CACHE.entries.get(key) && trashRef.current === null) commitTrash(null)
  }, [commitTrash])

  const refreshTrash = React.useCallback(async () => {
    const currentScope = scopeRef.current
    const key = trashListKey
    if (!currentScope || !key || !activeRef.current) return
    const entry = ASSET_LIST_CACHE.entries.get(key)
    const hadRows = trashRef.current !== null
    if (entry || hadRows) {
      // Cached trash re-enters instantly and revalidates quietly (⑥ covers
      // an empty trash page too).
      if (entry) commitTrash(entry.page)
      setTrashErrorKey(null)
      const outcome = await requestTrashList(key, currentScope)
      applyTrashOutcome(key, outcome)
      return
    }
    setTrashLoading(true)
    setTrashErrorKey(null)
    try {
      const outcome = await requestTrashList(key, currentScope)
      applyTrashOutcome(key, outcome)
    } finally {
      setTrashLoading(false)
    }
  }, [trashListKey, requestTrashList, applyTrashOutcome, commitTrash])

  refreshTrashRef.current.run = () => { void refreshTrash() }

  const loadMoreTrash = React.useCallback(async () => {
    const currentScope = scopeRef.current
    const key = trashListKey
    const current = trashRef.current
    if (!currentScope || !activeRef.current || trashLoadingMore || !current?.nextCursor || !key) return
    // F-E (FIX7): the borrow-window guards FIX4 added here were a misimport —
    // they belong to the ACTIVE slot's paging. The trash key is dim-less and
    // its slot is independent, so the scope guard above is sufficient; paging
    // the trash while the active slot borrows is perfectly safe.
    setTrashLoadingMore(true)
    try {
      const cursor = current.nextCursor
      const next = await dedupListRequest(ASSET_LIST_INFLIGHT, `${key}#c:${cursor}`, () => window.electronAPI.pcListAssets({
        workspaceId: currentScope.workspaceId,
        productSpaceId: currentScope.productSpaceId,
        projectId: currentScope.projectId,
        view: 'trash',
        limit: PC_LIST_LIMIT_DEFAULT,
        cursor,
      }), currentScope, { generation: ASSET_LIST_CACHE.generation, keyEpoch: listKeyEpoch(ASSET_LIST_CACHE, key) })
      if (pcScopeKey(scopeRef.current) !== pcScopeKey(currentScope)) return
      // F-C (FIX7): same-key algebra on the trash slot too — a restore/purge
      // (or an account reset) that landed while this page flew makes its rows
      // stale; never merge them into the post-write trash page.
      if (readStampExpired(ASSET_LIST_CACHE, key, next.stamp)) return
      if (!next.ok) {
        // Page-level failure: keep the loaded rows, surface the retry banner.
        setTrashErrorKey(projectContextErrorKey(next.error))
        return
      }
      const merged = [...current.assets, ...next.response.assets]
      const newPage: PcAssetListResponse = { ...next.response, assets: merged }
      commitTrash(newPage)
      writeListCacheEntry(ASSET_LIST_CACHE, key, newPage, (p) => p.assets, true)
    } finally {
      setTrashLoadingMore(false)
    }
  }, [trashLoadingMore, trashListKey, commitTrash])

  // Trash data loads lazily on first entry and on re-entry after a change.
  // POO-384 U9 (Q12): a resume signal re-runs it — the cached trash page is
  // adopted and one quiet background revalidation follows (rows never blank).
  React.useEffect(() => {
    if (view === 'trash' && isActive) void refreshTrash()
  }, [view, isActive, refreshTrash, resumeSignal])

  const setView = React.useCallback((next: PcViewMode) => {
    setViewState(next)
  }, [])

  const mutateLocalTrashAsset = React.useCallback((mutate: (page: PcAssetListResponse) => PcAssetListResponse | null) => {
    const prev = trashRef.current
    if (!prev) return
    const next = mutate(prev)
    if (!next) return
    // P0-1 (FIX4) per key since F-A (FIX7): a trash write bumps ONLY the
    // trash key's epoch — in-flight reads of that key are stale and discarded
    // at apply time (with F-B's refreshTrash compensation in the first-load
    // window); the active slot's reads are untouched.
    const key = trashListKey
    if (key) bumpListKeyEpoch(ASSET_LIST_CACHE, key)
    commitTrash(next)
    if (key) writeListCacheEntry(ASSET_LIST_CACHE, key, next, (p) => p.assets)
    scheduleMutationRevalidate()
  }, [trashListKey, commitTrash, scheduleMutationRevalidate])

  const upsertTrashAsset = React.useCallback((asset: PcAssetDto) => {
    mutateLocalTrashAsset((prev) => {
      const exists = prev.assets.some((candidate) => candidate.id === asset.id)
      return {
        ...prev,
        assets: exists
          ? prev.assets.map((candidate) => (candidate.id === asset.id ? asset : candidate))
          : [asset, ...prev.assets],
      }
    })
  }, [mutateLocalTrashAsset])

  const removeTrashAsset = React.useCallback((assetId: string) => {
    mutateLocalTrashAsset((prev) => ({
      ...prev,
      assets: prev.assets.filter((candidate) => candidate.id !== assetId),
    }))
  }, [mutateLocalTrashAsset])

  // ⑤ read during render: the borrow flag always flips alongside the
  // validating/page setStates that accompany it, so no extra state is needed.
  const isDegraded = degradedKeyRef.current !== null && degradedKeyRef.current === activeListKey

  // The local status filter is the safety net for rows inserted locally after
  // the fetch — it only makes sense against rows belonging to the committed
  // key. While the previous key's rows are borrowed (⑤ degraded), filtering
  // them would blank the borrow, so they display raw until the real answer
  // lands (the wire pre-filters before pagination, consensus X10).
  const assets = React.useMemo(
    () => (isDegraded ? (page?.assets ?? []) : applyStatusFilter(page?.assets ?? [], filters.status)),
    [isDegraded, page?.assets, filters.status],
  )
  const trashAssets = React.useMemo(() => trash?.assets ?? [], [trash?.assets])

  return {
    capabilities: sharedCapabilities.capabilities,
    capabilityState: sharedCapabilities.capabilityState,
    capabilitiesErrorKey: sharedCapabilities.capabilitiesErrorKey,
    refetchCapabilities,
    assets,
    loadedAssets: page?.assets ?? [],
    loading,
    errorKey: errorKey ?? capabilitiesErrorKey,
    hasMore: Boolean(page?.nextCursor),
    loadingMore,
    filters,
    debouncedQ,
    setFilters,
    view,
    setView,
    trashAssets,
    trashLoading,
    trashErrorKey,
    trashHasMore: Boolean(trash?.nextCursor),
    trashLoadingMore,
    refresh,
    loadMore,
    upsertAsset,
    removeAsset,
    timedOutIds,
    prepDeadlineFloors,
    recheckAsset,
    refreshTrash,
    loadMoreTrash,
    upsertTrashAsset,
    removeTrashAsset,
    isDegraded,
    isValidating,
    validatingSince,
    staleError,
  }
}
