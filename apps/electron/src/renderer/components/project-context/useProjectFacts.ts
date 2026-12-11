import * as React from 'react'
import type { PcFactsResponse } from '@polo-ai/shared/protocol'
import { PC_LIST_LIMIT_DEFAULT } from '@polo-ai/shared/protocol'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import { PC_SEARCH_DEBOUNCE_MS, projectContextErrorKey, type PcScope } from './useProjectAssets'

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
 * editor, history, archive/trash/restore). Entry-specific failures get their
 * own copy — a vanished entry is NOT a vanished file — everything else falls
 * through to the shared pc_* table.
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
}

interface FactsPage {
  items: FactItem[]
  nextCursor: string | null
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

  // Debounce the query (300ms, shared constant with the files page) before it
  // reaches the wire.
  React.useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(q.trim()), PC_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [q])

  const fetchFirstPage = React.useCallback(async (options?: { quiet?: boolean }): Promise<void> => {
    const currentScope = scopeRef.current
    if (!currentScope || !activeRef.current) return
    const currentView = viewRef.current
    const wireCall = () => window.electronAPI.pcListFacts({
      workspaceId: currentScope.workspaceId,
      productSpaceId: currentScope.productSpaceId,
      projectId: currentScope.projectId,
      view: currentView,
      // The segment filter only applies to the active view — archived and
      // trash are entries-only server-side.
      kind: currentView === 'active' ? kindRef.current : undefined,
      q: debouncedQRef.current || undefined,
      limit: PC_LIST_LIMIT_DEFAULT,
    })
    if (!options?.quiet) {
      // Foreground fetch: owns the seq chain — a newer foreground call (or a
      // scope switch) invalidates an older response wholesale.
      const seq = ++requestSeq.current
      fetchInFlightRef.current = true
      setLoading(true)
      setErrorKey(null)
      try {
        const list = await wireCall()
        if (seq !== requestSeq.current || scopeRef.current !== currentScope) return
        pagesLoadedRef.current = 1
        setPage({ items: list.items, nextCursor: list.nextCursor ?? null })
      } catch (error) {
        if (seq !== requestSeq.current || scopeRef.current !== currentScope) return
        pagesLoadedRef.current = 1
        setPage(null)
        setErrorKey(projectContextErrorKey(error))
      } finally {
        if (seq === requestSeq.current) {
          fetchInFlightRef.current = false
          setLoading(false)
        }
      }
      return
    }
    // Quiet poll tick: NEVER rides the foreground seq chain (synchronous
    // back-to-back ticks would each judge every other stale and swallow their
    // own failures). A tick discards itself only when a FOREGROUND fetch or a
    // scope switch started after it fired.
    const seqAtTick = requestSeq.current
    try {
      const list = await wireCall()
      if (requestSeq.current !== seqAtTick || scopeRef.current !== currentScope || !activeRef.current) return
      pagesLoadedRef.current = 1
      setPage({ items: list.items, nextCursor: list.nextCursor ?? null })
    } catch (error) {
      if (requestSeq.current !== seqAtTick || scopeRef.current !== currentScope || !activeRef.current) return
      throw error
    }
  }, [])

  const refresh = React.useCallback(async (): Promise<void> => {
    // POO-261 review fix (F11-5): a manual/mutation refresh also RE-ARMS the
    // light poll after a stall (the poll gave up silently below) and clears
    // the stall banner.
    pollFailuresRef.current = 0
    setPollEpoch((epoch) => epoch + 1)
    await fetchFirstPage()
  }, [fetchFirstPage])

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
  const quietRefreshRef = React.useRef(fetchFirstPage)
  quietRefreshRef.current = fetchFirstPage

  React.useEffect(() => {
    if (!isActive || view !== 'active') return
    const pollSeq = ++pollSeqRef.current
    const timer = window.setInterval(() => {
      if (pollSeq !== pollSeqRef.current) return
      if (fetchInFlightRef.current) return // a foreground fetch is in flight
      if (multiPageLoadedRef.current) return // F9: page>1 loaded — skip the truncating tick
      void quietRefreshRef.current({ quiet: true })
        .then(() => {
          // A clean tick resets the consecutive-failure budget.
          pollFailuresRef.current = 0
        })
        .catch(() => {
          pollFailuresRef.current += 1
          if (pollFailuresRef.current >= PC_FACTS_POLL_MAX_CONSECUTIVE_FAILURES) {
            // Budget spent without a clean tick: stop the silent polling —
            // the stall is SURFACED (banner + 重试 = the refresh that re-arms
            // the poll), and the visible rows stay whatever the last good
            // page held.
            pollSeqRef.current += 1
            // The stall's honest copy: the light poll could not reach the
            // service three ticks in a row. 重试 (refresh) clears it and
            // re-arms the poll.
            setErrorKey('projectContext.errors.serviceUnavailable')
          }
        })
    }, PC_FACTS_POLL_MS)
    return () => window.clearInterval(timer)
  }, [isActive, view, scopeKey, pollEpoch])

  React.useEffect(() => {
    pollFailuresRef.current = 0
  }, [scopeKey, view, kind, debouncedQ])

  /* ---------------- fetch chains ---------------- */

  // Scope / activation / view / segment / committed-query changes re-read
  // authoritative state; a pane becoming visible again re-syncs on return (X6).
  React.useEffect(() => {
    if (!isActive) return
    void fetchFirstPage()
  }, [scopeKey, isActive, view, kind, debouncedQ, fetchFirstPage])

  const loadMore = React.useCallback(async (): Promise<void> => {
    const currentScope = scopeRef.current
    if (!currentScope || !activeRef.current || loadingMore || !page?.nextCursor) return
    const currentView = viewRef.current
    setLoadingMore(true)
    try {
      const next = await window.electronAPI.pcListFacts({
        workspaceId: currentScope.workspaceId,
        productSpaceId: currentScope.productSpaceId,
        projectId: currentScope.projectId,
        view: currentView,
        kind: currentView === 'active' ? kindRef.current : undefined,
        q: debouncedQRef.current || undefined,
        limit: PC_LIST_LIMIT_DEFAULT,
        cursor: page.nextCursor,
      })
      setPage((prev) => (prev
        ? { items: [...prev.items, ...next.items], nextCursor: next.nextCursor ?? null }
        : { items: [...next.items], nextCursor: next.nextCursor ?? null }))
      pagesLoadedRef.current += 1
    } catch (error) {
      // Page-level failure: keep the loaded rows, surface the retry banner.
      setErrorKey(projectContextErrorKey(error))
    } finally {
      setLoadingMore(false)
    }
  }, [loadingMore, page?.nextCursor])

  const setView = React.useCallback((next: FactView) => {
    setViewState(next)
  }, [])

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
  }
}
