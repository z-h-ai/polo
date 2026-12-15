import * as React from 'react'
import type { PcFactsResponse } from '@polo-ai/shared/protocol'
import { PC_LIST_LIMIT_DEFAULT } from '@polo-ai/shared/protocol'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import {
  bumpListKeyEpoch,
  createProjectListCache,
  dedupListRequest,
  listFingerprint,
  listKeyEpoch,
  observeListCacheScope,
  pcScopeKey,
  projectContextErrorKey,
  readStampExpired,
  resetProjectAssetListCaches,
  stableMergedRows,
  writeListCacheEntry,
  PC_SEARCH_DEBOUNCE_MS,
  type PcScope,
  type ProjectListCacheEntry,
  type ProjectListOutcome,
} from './useProjectAssets'

export type { PcScope }

/**
 * POO-261 D13 renderer data hook for the facts page (the third project tab).
 * One unified wire call (`pcListFacts`) serves all three views — the list
 * shape is `{ kind:'entry', entry } | { kind:'asset', asset, markedByName,
 * markedAt }` with a cursor for 加载更多. Owns: the view (active/archived/
 * trash) and segment (all/entries/files) state, the debounced search query,
 * cursor pagination, a LIGHT refresh poll for the active view only
 * (archived/trash are quiet states — nothing there changes behind the
 * user's back), and `refresh` for post-mutation re-syncs.
 *
 * Error codes surface as i18n keys — `factsErrorKey` below layers the
 * ENTRY-specific copy (revision conflict, trash expiry, vanished entry) on
 * top of the shared pc_* table in useProjectAssets.
 *
 * POO-368 U4 (rule 13): view × kind × debounced q combinations are served
 * through the same module-level SWR cache engine as the files hook — a hit
 * adopts the cached page in the same frame and revalidates quietly; a miss
 * borrows the previous rows as a degraded display. Contracts ①…⑫ are marked
 * at their implementation points (shared helpers live in useProjectAssets).
 */

/** Light active-view refresh cadence (POO-261 D13: 轻轮询, not the per-asset
 * processing poll — entries have no processing state to chase). */
export const PC_FACTS_POLL_MS = 15_000
/** Consecutive failed poll ticks before the light poll gives up (the error
 * banner with 重试 takes over; the next manual refresh re-arms it). */
const PC_FACTS_POLL_MAX_CONSECUTIVE_FAILURES = 3

export type FactView = 'active' | 'archived' | 'trash'
export type FactKind = 'all' | 'entries' | 'files'
export type FactItem = PcFactsResponse['items'][number]

/**
 * The error-code → i18n-key mapping for the entry family RPCs (detail,
 * editor, history, archive/trash/restore). POO-383 U5: a THIN wrapper — the
 * entry-class business keys first (键与文案保留不动: a vanished entry is NOT
 * a vanished file), everything else falls through to the converged shared
 * mapping (`projectContextErrorKey`: business keys → stage overrides →
 * classifier class copy).
 */
export function factsErrorKey(error: unknown): string {
  const code = readRpcErrorCode(error)
  if (code === 'pc_not_found') return 'projectContext.errors.entryNotFound'
  if (code === 'pc_trash_expired') return 'projectContext.errors.entryTrashExpired'
  if (code === 'pc_revision_conflict') return 'projectContext.errors.entryRevisionConflict'
  return projectContextErrorKey(error)
}

interface UseProjectFactsOptions {
  scope: PcScope | null
  /** False keeps the hook idle (the pane never issues pc calls without a
   * committed project scope). */
  enabled: boolean
  /** False pauses the light poll and refreshes (pane hidden); re-activation
   * re-syncs (same discipline as useProjectAssets X6). */
  active?: boolean
  /** POO-328 D7: the view the hook STARTS in. The facts trash section mounts
   * straight into the trash view, so it seeds `trash` instead of paying a
   * wasted active-view first fetch (the section's hook instance is its own —
   * unmounting resets to whatever the next mount seeds). */
  initialView?: FactView
  /** POO-328 D3: the segment the hook STARTS in. The merged library only
   * ever displays ENTRY rows from this hook (its files come from
   * useProjectAssets), so it seeds `entries` — seeding post-mount via
   * setKind would pay a wasted kind:'all' first fetch. */
  initialKind?: FactKind
}

export interface UseProjectFactsResult {
  items: FactItem[]
  loading: boolean
  errorKey: string | null
  hasMore: boolean
  loadingMore: boolean
  view: FactView
  setView: (view: FactView) => void
  kind: FactKind
  setKind: (kind: FactKind) => void
  /** Raw search text; the debounced value is what reaches the wire. */
  q: string
  setQ: React.Dispatch<React.SetStateAction<string>>
  debouncedQ: string
  /** Re-fetch page 1 of the CURRENT view/segment/query (post-mutation re-sync). */
  refresh: () => Promise<void>
  loadMore: () => Promise<void>
  /** POO-368 U4 contract ⑤: the committed key has no cache entry and the rows
   * on screen are the PREVIOUS key's, borrowed until the real answer lands. */
  isDegraded: boolean
  /** POO-368 U4 contract ④: a background reconciliation is in flight. */
  isValidating: boolean
  /** POO-368 U4 contract ④: epoch ms when the in-flight reconciliation started
   * (the >300ms/150ms progress-line decisions belong to the component). */
  validatingSince: number | null
  /** POO-368 U4 contract ⑦: the last reconciliation failed but rows are on
   * screen — 「列表可能不是最新 · 重试」 copy is the component's. */
  staleError: { retry: () => void } | null
}

interface FactsPage {
  items: FactItem[]
  nextCursor: string | null
}

/* ── the module-level SWR cache for the facts family (same engine as the
 * files hook; keys are scoped per project and cleared on ws/ps switches) ── */

const FACTS_LIST_CACHE = createProjectListCache<FactsPage>()
const FACTS_LIST_INFLIGHT = new Map<string, Promise<ProjectListOutcome<FactsPage>>>()
const factItemIdOf = (item: FactItem) => (item.kind === 'entry' ? item.entry.id : item.asset.id)

/** Test seam: the module-level cache survives React unmounts by design; the
 * isolated tests reset it between cases (cold cache — generation and key
 * epochs included). */
export function __resetProjectFactsCacheForTests(): void {
  FACTS_LIST_CACHE.entries.clear()
  FACTS_LIST_CACHE.scopePrefix = null
  FACTS_LIST_CACHE.generation = 0
  FACTS_LIST_CACHE.keyEpochs.clear()
  FACTS_LIST_INFLIGHT.clear()
}

/** P1-1 (FIX4) + F-A (FIX7): the ONE production entry point for account-
 * scoped cache teardown — wipes BOTH list families (files/trash + facts),
 * drops their in-flight requests and BUMPS both families' GENERATION.
 * Contract ⑪'s account dimension: a same-`ws::ps` account switch must not
 * flash the previous account's rows, and a response already in flight for
 * the leaving account must never write into the fresh session's cache (the
 * generation guard discards it at apply time — whatever its key).
 * `App.resetAccountScopedClientState` calls this on every account exit
 * (auth failure / logout / reset). */
export function resetProjectContextListCaches(): void {
  resetProjectAssetListCaches()
  FACTS_LIST_CACHE.entries.clear()
  FACTS_LIST_INFLIGHT.clear()
  FACTS_LIST_CACHE.generation += 1
  FACTS_LIST_CACHE.keyEpochs.clear()
}

export function useProjectFacts({ scope, enabled, active = true, initialView = 'active', initialKind = 'all' }: UseProjectFactsOptions): UseProjectFactsResult {
  const [page, setPage] = React.useState<FactsPage | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [errorKey, setErrorKey] = React.useState<string | null>(null)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [view, setViewState] = React.useState<FactView>(initialView)
  const [kind, setKind] = React.useState<FactKind>(initialKind)
  const [q, setQ] = React.useState('')
  const [debouncedQ, setDebouncedQ] = React.useState('')
  // POO-368 U4 contract ④/⑦ — the exposed SWR status of the current slot.
  const [isValidating, setIsValidating] = React.useState(false)
  const [validatingSince, setValidatingSince] = React.useState<number | null>(null)
  const [staleError, setStaleError] = React.useState<{ retry: () => void } | null>(null)

  const scopeKey = scope ? `${scope.workspaceId}::${scope.productSpaceId}::${scope.projectId}` : null
  const isActive = Boolean(scope) && enabled && active
  const requestSeq = React.useRef(0)
  /** True while a foreground (first-page) fetch is in flight — the light poll
   * skips its tick instead of racing it. */
  const fetchInFlightRef = React.useRef(false)
  /** POO-261 review fix (F9): pages the user has LOADED — 1 after every
   * (re)read of page 1, more only after explicit 加载更多. The quiet poll
   * reads this, not `hasMore`: a whole-list tick may only be skipped when a
   * multi-page list is actually on screen (a tick would truncate it). */
  const pagesLoadedRef = React.useRef(1)

  // Latest-value holders: the fetch chain stays stable per scope and reads
  // the live values through refs instead of re-binding on every keystroke.
  // The page mirror is written eagerly on every commit so the poll tick and
  // a user action can never chain onto stale rows.
  const scopeRef = React.useRef(scope)
  scopeRef.current = scope
  const activeRef = React.useRef(isActive)
  activeRef.current = isActive
  const viewRef = React.useRef(view)
  viewRef.current = view
  const kindRef = React.useRef(kind)
  kindRef.current = kind
  const debouncedQRef = React.useRef(debouncedQ)
  debouncedQRef.current = debouncedQ
  const pageRef = React.useRef<FactsPage | null>(page)
  pageRef.current = page

  const commitPage = React.useCallback((next: FactsPage | null) => {
    pageRef.current = next
    setPage(next)
  }, [])

  // The committed cache key: workspace × project × view × kind × debounced q
  // (the segment filter only applies to the active view, mirroring the wire).
  const listKey = scope
    ? `${scope.workspaceId}::${scope.productSpaceId}::${scope.projectId}::facts::${view}::${view === 'active' ? kind : '-'}::${debouncedQ}`
    : null
  const currentKeyRef = React.useRef<string | null>(listKey)
  currentKeyRef.current = listKey
  /** Which key the `page` state currently represents. */
  const displayedKeyRef = React.useRef<string | null>(null)
  /** Contract ⑤: the key whose answer is pending while the previous rows are
   * borrowed for display. */
  const degradedKeyRef = React.useRef<string | null>(null)

  // Property holder breaking the apply → retry → revalidate → apply cycle.
  const revalidateRef = React.useRef<{ run: (key: string) => void }>({ run: () => {} })

  const retryStaleList = React.useCallback(() => {
    const key = currentKeyRef.current
    if (!key || !activeRef.current) return
    revalidateRef.current.run(key)
  }, [])

  // F-H (FIX7): the validating face has an OWNER — the background read that
  // started it. A landing read clears the face only when it still owns it
  // (superseded reads — including their discards — never switch off a newer
  // read's progress line; the light poll owns no face at all, P2-1).
  const validatingTokenRef = React.useRef(0)
  const validatingOwnerRef = React.useRef<number | null>(null)
  const beginValidating = React.useCallback(() => {
    validatingTokenRef.current += 1
    // P2-4 (FIX8): a refresh/retry that JOINS an in-flight read (same stamp
    // → the dedup hands back the shared promise) re-owns the face but must
    // NOT reset its clock — validatingSince drives the progress-line
    // decision, and a reset here strobe-restarts a line the user has already
    // been watching for one continuous read.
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
  const clearValidatingOwned = React.useCallback((token: number | null) => {
    if (token === null || validatingOwnerRef.current !== token) return
    clearValidating()
  }, [clearValidating])

  // Contract ⑪: a workspace / product-space switch wipes the whole cache.
  React.useLayoutEffect(() => {
    observeListCacheScope(FACTS_LIST_CACHE, scope ? `${scope.workspaceId}::${scope.productSpaceId}` : null)
  }, [scopeKey, scope])

  // Debounce the query (300ms, shared constant with the files page) before it
  // reaches the wire.
  React.useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(q.trim()), PC_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [q])

  /** Contract ⑫: page-1 requests for the same key share one in-flight promise
   * (per F-A stamp — a post-write refresh never joins a superseded read). */
  const requestFactsList = React.useCallback((key: string, currentScope: PcScope) => {
    const viewAtCall = viewRef.current
    const kindAtCall = viewAtCall === 'active' ? kindRef.current : undefined
    return dedupListRequest<FactsPage>(FACTS_LIST_INFLIGHT, `${key}#p1`, async () => {
      const list = await window.electronAPI.pcListFacts({
        workspaceId: currentScope.workspaceId,
        productSpaceId: currentScope.productSpaceId,
        projectId: currentScope.projectId,
        view: viewAtCall,
        kind: kindAtCall,
        q: debouncedQRef.current || undefined,
        limit: PC_LIST_LIMIT_DEFAULT,
      })
      return { items: list.items, nextCursor: list.nextCursor ?? null }
    }, currentScope, { generation: FACTS_LIST_CACHE.generation, keyEpoch: listKeyEpoch(FACTS_LIST_CACHE, key) })
  }, [])

  /**
   * Applies a settled wire outcome for `key` to the cache and, when `key` is
   * still the committed key, to the displayed state. `mode` distinguishes the
   * loading-state face (foreground), quiet reconciliations (background: SWR
   * hit revalidate / borrow fetch / mutation re-sync) and the light poll's
   * quiet tick (poll: failures surface through the poll budget, not the pill).
   * `seqAtStart` is the foreground seq that owns the loading flag.
   */
  const applyFactsOutcome = React.useCallback((key: string, outcome: ProjectListOutcome<FactsPage>, mode: 'foreground' | 'background' | 'poll', seqAtStart: number | null, allowTruncate: boolean, validatingToken: number | null = null) => {
    // P1-2 (FIX4): the guard compares the scope BY VALUE; an abandoned
    // response still clears the faces it owns so loading/validating never
    // latch past a scope switch. (The poll owns no faces — P2-1 below.)
    if (pcScopeKey(scopeRef.current) !== pcScopeKey(outcome.scope) || !activeRef.current) {
      if (mode === 'foreground') {
        if (seqAtStart !== null && seqAtStart === requestSeq.current) setLoading(false)
        return
      }
      if (mode === 'background') clearValidatingOwned(validatingToken)
      return
    }
    // P0-1 (FIX4) mutation algebra, per key since F-A (FIX7): this read's
    // stamp is behind its key's current truth (a write-op refresh bumped the
    // KEY's epoch, or a later refresh superseded this one) or alienated by an
    // account reset (generation) — its page is stale; discard it wholesale.
    // The bumping refresh always issues its own newer read for the key, so
    // the discard needs no extra compensation here (unlike the assets slot).
    if (readStampExpired(FACTS_LIST_CACHE, key, outcome.stamp)) {
      if (mode === 'foreground') {
        if (seqAtStart !== null && seqAtStart === requestSeq.current) setLoading(false)
        return
      }
      if (mode === 'background') clearValidatingOwned(validatingToken)
      return
    }
    const isCurrent = currentKeyRef.current === key
    if (outcome.ok) {
      if (mode === 'foreground' && (seqAtStart === null || seqAtStart !== requestSeq.current)) return
      if (mode === 'foreground') setLoading(false)
      const items = outcome.response.items
      const cursor = outcome.response.nextCursor ?? null
      const fingerprint = listFingerprint(items, cursor)
      const prevEntry = FACTS_LIST_CACHE.entries.get(key)
      // ① 相同不替换: identical fingerprint — drop the response, no setState.
      // (P2-1: the poll owns no validating face — it never sets, never clears.
      // F-H: the background read only clears the face it still owns.)
      if (prevEntry && prevEntry.fingerprint === fingerprint) {
        prevEntry.storedAt = Date.now()
        if (isCurrent) {
          degradedKeyRef.current = null
          if (mode !== 'poll') {
            // P2-2 (FIX8): a success retires any stale error banner.
            setErrorKey(null)
            setStaleError(null)
            clearValidatingOwned(validatingToken)
          }
          pagesLoadedRef.current = prevEntry.pagesLoaded
        }
        return
      }
      // F9 (POO-261): a page-1 re-read never truncates pages the user loaded
      // explicitly via 加载更多 — EXCEPT a deliberate refresh, which reloads
      // everything on purpose (that is its contract).
      if (prevEntry && prevEntry.pagesLoaded > 1 && !allowTruncate) {
        if (isCurrent && mode !== 'poll') {
          // P2-2 (FIX8): the read SUCCEEDED — retire a stale error banner.
          setErrorKey(null)
          setStaleError(null)
          clearValidatingOwned(validatingToken)
        }
        return
      }
      // ② 不同才替换 + ⑨ 引用稳定: instant whole-list swap, unchanged rows
      // keep their references (contract ③'s hook-side half).
      const merged = stableMergedRows(prevEntry?.page.items, items, factItemIdOf)
      const nextEntry: ProjectListCacheEntry<FactsPage> = {
        page: { items: merged, nextCursor: cursor },
        fingerprint,
        pagesLoaded: 1,
        storedAt: Date.now(),
      }
      // ⑥ 空结果页也进缓存 (即时空态).
      FACTS_LIST_CACHE.entries.set(key, nextEntry)
      if (isCurrent) {
        displayedKeyRef.current = key
        degradedKeyRef.current = null
        pagesLoadedRef.current = 1
        if (mode !== 'poll') {
          // P2-2 (FIX8): a success retires any stale error banner.
          setErrorKey(null)
          setStaleError(null)
          clearValidatingOwned(validatingToken)
        }
        commitPage(nextEntry.page)
      }
      return
    }
    if (mode === 'foreground') {
      if (seqAtStart === null || seqAtStart !== requestSeq.current) return
      if (isCurrent) {
        degradedKeyRef.current = null
        pagesLoadedRef.current = 1
        // ⑦ 无缓存: the existing error face (rows dropped, banner shows).
        commitPage(null)
        setErrorKey(projectContextErrorKey(outcome.error))
      }
      setLoading(false)
      return
    }
    if (mode === 'background') clearValidatingOwned(validatingToken)
    if (!isCurrent || mode === 'poll') return
    // ⑦ 命中缓存（或借用中）: keep every row on screen, surface the pill with
    // its retry exit instead of the blank error face.
    const entry = FACTS_LIST_CACHE.entries.get(key)
    if (entry || pageRef.current !== null) {
      setStaleError({ retry: retryStaleList })
    } else {
      setErrorKey(projectContextErrorKey(outcome.error))
    }
  }, [clearValidatingOwned, commitPage, retryStaleList])

  /**
   * Runs one wire round for `key`. `foreground` owns the loading face and the
   * seq chain (existing discipline); `background` is a quiet reconciliation;
   * `poll` is the light poll's quiet tick — it never rides the foreground seq
   * chain (synchronous back-to-back ticks would each judge every other stale)
   * and reports its outcome for the consecutive-failure budget. Resolves with
   * the outcome (or null when a guard bailed) — it never rejects.
   */
  const fetchKey = React.useCallback(async (key: string, opts: { mode: 'foreground' | 'background' | 'poll', allowTruncate?: boolean }): Promise<ProjectListOutcome<FactsPage> | null> => {
    const currentScope = scopeRef.current
    if (!currentScope || !activeRef.current) return null
    if (opts.mode === 'foreground') {
      const seq = ++requestSeq.current
      fetchInFlightRef.current = true
      setLoading(true)
      setErrorKey(null)
      setStaleError(null)
      const outcome = await requestFactsList(key, currentScope)
      applyFactsOutcome(key, outcome, 'foreground', seq, true)
      if (seq === requestSeq.current) fetchInFlightRef.current = false
      return outcome
    }
    // P2-1 (FIX4): only a BACKGROUND reconciliation flips the validating
    // face. The light poll's quiet tick must not strobe the progress line
    // every 15s — it never sets the flag, and (owning no flag) it never
    // clears one either.
    if (opts.mode === 'background') {
      const validatingToken = beginValidating()
      const outcome = await requestFactsList(key, currentScope)
      applyFactsOutcome(key, outcome, 'background', null, opts.allowTruncate ?? false, validatingToken)
      return outcome
    }
    const seqAtTick = requestSeq.current
    const outcome = await requestFactsList(key, currentScope)
    // A tick discards itself only when a FOREGROUND fetch or a scope switch
    // started after it fired.
    if (requestSeq.current !== seqAtTick
      || pcScopeKey(scopeRef.current) !== pcScopeKey(currentScope)
      || !activeRef.current) {
      return null
    }
    applyFactsOutcome(key, outcome, 'poll', null, false)
    return outcome
  }, [requestFactsList, applyFactsOutcome, beginValidating])

  revalidateRef.current.run = (key) => { void fetchKey(key, { mode: 'background' }) }

  const refresh = React.useCallback(async (): Promise<void> => {
    // POO-261 review fix (F11-5): a manual/mutation refresh also RE-ARMS the
    // light poll after a stall (the poll gave up silently below) and clears
    // the stall banner.
    pollFailuresRef.current = 0
    setPollEpoch((epoch) => epoch + 1)
    const key = currentKeyRef.current
    if (!key) return
    setErrorKey(null)
    setStaleError(null)
    let hasRows = displayedKeyRef.current === key && pageRef.current !== null
    if (!hasRows) {
      // Remount with a cached page: adopt it the same frame, revalidate quiet.
      const cached = FACTS_LIST_CACHE.entries.get(key)
      if (cached) {
        displayedKeyRef.current = key
        degradedKeyRef.current = null
        pagesLoadedRef.current = cached.pagesLoaded
        commitPage(cached.page)
        hasRows = true
      }
    }
    if (hasRows) {
      // P0-1 (FIX4) + F-A (FIX7): the facts family re-syncs its writes
      // THROUGH refresh (archive/delete/edit have no local fold) — with rows
      // on screen this is the write-op re-sync, so bump the KEY's own epoch
      // (the family generation only moves on account resets): the refresh's
      // answer is its OWN wire read, a second write-op refresh of the same
      // key never joins (nor gets reverted by) the first one's in-flight
      // answer, a pre-write page already in flight is discarded at apply
      // time, and another instance refreshing a DIFFERENT key (the trash
      // section chain) can no longer invalidate this read — that cross-key
      // family bump was F-A. The no-rows path must NOT bump: it rides the
      // same dedup window as the committed-key layout effect's foreground
      // fetch (⑫).
      bumpListKeyEpoch(FACTS_LIST_CACHE, key)
      // P1-2 (FIX4): rows are on screen — release any loading face latched by
      // an abandoned foreground fetch; this re-sync reconciles quietly.
      setLoading(false)
    }
    // Contract ⑧: with rows on screen a write-op refresh reconciles in the
    // background — it never enters the loading state. A deliberate refresh
    // reloads page 1 wholesale (F9's documented exception), hence truncate.
    await fetchKey(key, { mode: hasRows ? 'background' : 'foreground', allowTruncate: true })
  }, [fetchKey, commitPage])

  /* ---------------- light active-view poll ---------------- */

  const pollFailuresRef = React.useRef(0)
  const pollSeqRef = React.useRef(0)
  // POO-261 review fix (F9): a quiet WHOLE-LIST tick truncates a multi-page
  // list back to page 1 — the tick skips entirely once the user has loaded
  // more (row-inline updates are not worth that cost; a manual refresh still
  // reloads everything deliberately).
  const multiPageLoadedRef = React.useRef(false)
  multiPageLoadedRef.current = pagesLoadedRef.current > 1
  // POO-261 review fix (F11-5): bumping this epoch re-arms the poll after a
  // stall (the poll gave up after its consecutive-failure budget; the next
  // manual refresh restarts it).
  const [pollEpoch, setPollEpoch] = React.useState(0)
  const pollTickRef = React.useRef(fetchKey)
  pollTickRef.current = fetchKey

  React.useEffect(() => {
    if (!isActive || view !== 'active') return
    const pollSeq = ++pollSeqRef.current
    const timer = window.setInterval(() => {
      if (pollSeq !== pollSeqRef.current) return
      if (fetchInFlightRef.current) return // a foreground fetch is in flight
      if (multiPageLoadedRef.current) return // F9: page>1 loaded — skip the truncating tick
      void pollTickRef.current(currentKeyRef.current ?? '', { mode: 'poll' })
        .then((outcome) => {
          if (outcome === null) return // a guard bailed — not a poll verdict
          // A clean tick resets the consecutive-failure budget; a failed one
          // spends it (three in a row stop the silent polling and surface
          // the banner — the visible rows stay whatever the last good page
          // held, and 重试 (refresh) clears it and re-arms the poll).
          if (outcome.ok) {
            pollFailuresRef.current = 0
            return
          }
          pollFailuresRef.current += 1
          if (pollFailuresRef.current >= PC_FACTS_POLL_MAX_CONSECUTIVE_FAILURES) {
            pollSeqRef.current += 1
            // POO-383 (PFR-49): classify the ACTUAL failure — a dead network
            // says 连不上服务器, a server outage says 服务暂时不可用.
            setErrorKey(projectContextErrorKey(outcome.error))
          }
        })
    }, PC_FACTS_POLL_MS)
    return () => window.clearInterval(timer)
  }, [isActive, view, scopeKey, pollEpoch])

  React.useEffect(() => {
    pollFailuresRef.current = 0
  }, [scopeKey, view, kind, debouncedQ])

  /* ---------------- committed-key changes (cache-first) ---------------- */

  // Contract ⑪ observed above; this effect replaces the old always-refetch
  // effect: scope / activation / view / segment / committed-query changes go
  // through the cache FIRST — a hit adopts the cached page pre-paint (same
  // frame) and revalidates quietly; a miss borrows the previous rows as
  // degraded (⑤) within the SAME project, else runs the foreground loading
  // fetch. A pane becoming visible again re-syncs on return (X6).
  React.useLayoutEffect(() => {
    if (!isActive) return
    const key = currentKeyRef.current
    if (!key) return
    if (displayedKeyRef.current === key) {
      // X6 re-activation (e.g. the merged library re-enables entries): the
      // rows already belong to the committed key — revalidate quietly instead
      // of the old full foreground refetch.
      if (pageRef.current !== null) revalidateRef.current.run(key)
      else void fetchKey(key, { mode: 'foreground' })
      return
    }
    const previousKey = displayedKeyRef.current
    displayedKeyRef.current = key
    // P1-2 (FIX4): the committed key moved — a loading face latched by an
    // abandoned foreground fetch for the PREVIOUS key converges here; the
    // foreground branch below re-arms it when a fresh fetch really starts.
    setLoading(false)
    setStaleError(null)
    // F-H (FIX7): the progress line belongs to the previous key's read — the
    // move hands it over; the new key's read re-owns it if it reconciles.
    clearValidating()
    const entry = FACTS_LIST_CACHE.entries.get(key)
    if (entry) {
      degradedKeyRef.current = null
      // P2-2 (FIX8): the key move retires the PREVIOUS key's error banner —
      // the adopted page is the new key's cached truth.
      setErrorKey(null)
      pagesLoadedRef.current = entry.pagesLoaded
      commitPage(entry.page)
      revalidateRef.current.run(key)
      return
    }
    const sameProject = Boolean(previousKey
      && previousKey.split('::').slice(0, 3).join('::') === key.split('::').slice(0, 3).join('::'))
    if (pageRef.current !== null && sameProject) {
      // ⑤ 未命中降权借用：keep the previous rows on screen until the real
      // answer replaces them.
      degradedKeyRef.current = key
      revalidateRef.current.run(key)
      return
    }
    degradedKeyRef.current = null
    void fetchKey(key, { mode: 'foreground' })
  }, [scopeKey, isActive, view, kind, debouncedQ, fetchKey, commitPage, clearValidating])

  const loadMore = React.useCallback(async (): Promise<void> => {
    const currentScope = scopeRef.current
    const key = currentKeyRef.current
    const current = pageRef.current
    if (!currentScope || !activeRef.current || loadingMore || !current?.nextCursor || !key) return
    // P1-3 (FIX4): the on-screen rows are borrowed from the previous key —
    // paging them would append THIS key's page 2 to the wrong rows. A
    // load-more inside the borrow window is a no-op.
    if (degradedKeyRef.current !== null) return
    const currentView = viewRef.current
    setLoadingMore(true)
    try {
      const cursor = current.nextCursor
      const next = await dedupListRequest<FactsPage>(FACTS_LIST_INFLIGHT, `${key}#c:${cursor}`, async () => {
        const list = await window.electronAPI.pcListFacts({
          workspaceId: currentScope.workspaceId,
          productSpaceId: currentScope.productSpaceId,
          projectId: currentScope.projectId,
          view: currentView,
          kind: currentView === 'active' ? kindRef.current : undefined,
          q: debouncedQRef.current || undefined,
          limit: PC_LIST_LIMIT_DEFAULT,
          cursor,
        })
        return { items: list.items, nextCursor: list.nextCursor ?? null }
      }, currentScope, { generation: FACTS_LIST_CACHE.generation, keyEpoch: listKeyEpoch(FACTS_LIST_CACHE, key) })
      if (pcScopeKey(scopeRef.current) !== pcScopeKey(currentScope)) return
      // P1-3 (FIX4): page ownership — the user left THIS key while the page
      // was in flight; the answer belongs to the abandoned view and never
      // merges into (or pollutes the cache of) the key that replaced it.
      if (currentKeyRef.current !== key || displayedKeyRef.current !== key) return
      // F-C (FIX7): the page-2 read raced a same-key write-op refresh (or an
      // account reset) — folding it in would resurrect rows the refresh just
      // dropped. Drop the merge; the refresh's own answer is authoritative.
      if (readStampExpired(FACTS_LIST_CACHE, key, next.stamp)) return
      if (!next.ok) {
        // Page-level failure: keep the loaded rows, surface the retry banner.
        setErrorKey(projectContextErrorKey(next.error))
        return
      }
      const merged = [...current.items, ...next.response.items]
      const newPage: FactsPage = { items: merged, nextCursor: next.response.nextCursor ?? null }
      commitPage(newPage)
      pagesLoadedRef.current += 1
      writeListCacheEntry(FACTS_LIST_CACHE, key, newPage, (p) => p.items, true)
    } finally {
      setLoadingMore(false)
    }
  }, [loadingMore, commitPage])

  const setView = React.useCallback((next: FactView) => {
    setViewState(next)
  }, [])

  // ⑤ read during render: the borrow flag always flips alongside the
  // validating/page setStates that accompany it, so no extra state is needed.
  const isDegraded = degradedKeyRef.current !== null && degradedKeyRef.current === listKey

  return {
    items: page?.items ?? [],
    loading,
    errorKey,
    hasMore: Boolean(page?.nextCursor),
    loadingMore,
    view,
    setView,
    kind,
    setKind,
    q,
    setQ,
    debouncedQ,
    refresh,
    loadMore,
    isDegraded,
    isValidating,
    validatingSince,
    staleError,
  }
}
