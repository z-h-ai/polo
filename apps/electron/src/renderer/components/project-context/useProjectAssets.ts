import * as React from 'react'
import type {
  PcAssetDto,
  PcAssetListResponse,
  PcCapabilitiesCompat,
  PcListProcessingFilter,
} from '@polo-ai/shared/protocol'
import { PC_LIST_LIMIT_DEFAULT } from '@polo-ai/shared/protocol'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'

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

/** Bounded poll for processing rows (consensus E-2): 1s doubling to 8s, at
 * most 60s per asset, then it gives up silently — the row keeps its 处理中
 * badge and the next manual refresh picks the final state up. */
export const PC_POLL_BASE_MS = 1_000
export const PC_POLL_MAX_MS = 8_000
export const PC_POLL_BUDGET_MS = 60_000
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
}

/** The module-level SWR cache for one list family (assets / facts / trash). */
export interface ProjectListCache<P> {
  entries: Map<string, ProjectListCacheEntry<P>>
  /** The `ws::ps` prefix whose entries currently own the map (contract ⑪). */
  scopePrefix: string | null
  /** P0-1 (FIX4) mutation algebra: bumped by EVERY local write (upsert /
   * remove / trash write / poll write-back) and by a deliberate refresh. A
   * wire response carrying an OLDER epoch started before that write — its
   * page is stale against locally-mutated truth and is discarded wholesale
   * at apply time, so a pre-write read can never wipe a local mutation (and
   * the dedup key below keeps a post-write reconcile from ever SHARING the
   * pre-write request). */
  mutationEpoch: number
}

export function createProjectListCache<P>(): ProjectListCache<P> {
  return { entries: new Map(), scopePrefix: null, mutationEpoch: 0 }
}

/** Contract ⑪: a workspace / product-space (or account) switch wipes the
 * WHOLE cache. Each hook observes its scope prefix; the first render that
 * sees a different prefix clears the map once. */
export function observeListCacheScope<P>(cache: ProjectListCache<P>, prefix: string | null): void {
  if (cache.scopePrefix === prefix) return
  cache.entries.clear()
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
 * `epoch` is the cache's mutation epoch at request start (P0-1, FIX4): the
 * apply-side guard discards outcomes stamped older than the cache's current
 * epoch. */
export type ProjectListOutcome<P> =
  | { scope: PcScope; ok: true; response: P; epoch: number }
  | { scope: PcScope; ok: false; error: unknown; epoch: number }

/** Contract ⑫: same-key in-flight requests share ONE promise. Rapid filter
 * toggling can never stack duplicate wire calls for the same combination —
 * and (P0-1, FIX4) the dedup key carries the mutation epoch, so a request
 * issued AFTER a local write never joins the pre-write read still in flight:
 * the post-write reconcile always gets its own fresh wire answer. */
export function dedupListRequest<P>(
  inflight: Map<string, Promise<ProjectListOutcome<P>>>,
  inflightKey: string,
  call: () => Promise<P>,
  scope: PcScope,
  epoch: number,
): Promise<ProjectListOutcome<P>> {
  const epochKey = `${inflightKey}#e${epoch}`
  const existing = inflight.get(epochKey)
  if (existing) return existing
  const promise = call().then(
    (response): ProjectListOutcome<P> => ({ scope, ok: true, response, epoch }),
    (error): ProjectListOutcome<P> => ({ scope, ok: false, error, epoch }),
  )
  inflight.set(epochKey, promise)
  void promise.then(() => {
    if (inflight.get(epochKey) === promise) inflight.delete(epochKey)
  })
  return promise
}

/** Writes a page into the cache entry for `key`, preserving pagination depth
 * (and bumping it when the caller just folded in a 加载更多 page). */
export function writeListCacheEntry<P extends { nextCursor?: string | null }>(
  cache: ProjectListCache<P>,
  key: string,
  page: P,
  rowsOf: (page: P) => ReadonlyArray<unknown>,
  bumpPages = false,
): void {
  const prev = cache.entries.get(key)
  cache.entries.set(key, {
    page,
    fingerprint: listFingerprint(rowsOf(page), page.nextCursor ?? null),
    pagesLoaded: (prev?.pagesLoaded ?? 1) + (bumpPages ? 1 : 0),
    storedAt: Date.now(),
  })
}

/** Every `pc_*` error code the surface can produce, mapped to its i18n key. */
const PC_ERROR_KEYS: Record<string, string> = {
  pc_forbidden: 'projectContext.errors.forbidden',
  pc_not_found: 'projectContext.errors.notFound',
  pc_feature_disabled: 'projectContext.errors.featureDisabled',
  pc_read_only: 'projectContext.errors.readOnly',
  pc_library_not_ready: 'projectContext.errors.libraryNotReady',
  pc_validation_error: 'projectContext.errors.validation',
  pc_revision_conflict: 'projectContext.errors.revisionConflict',
  pc_replace_not_uploader: 'projectContext.errors.replaceNotUploader',
  pc_confirmed_required: 'projectContext.errors.confirmedRequired',
  pc_upload_not_found: 'projectContext.errors.uploadNotFound',
  pc_upload_expired: 'projectContext.errors.uploadExpired',
  pc_upload_too_large: 'projectContext.errors.uploadTooLarge',
  pc_upload_failed: 'projectContext.errors.uploadFailed',
  pc_content_not_indexed: 'projectContext.errors.contentNotIndexed',
  pc_trash_expired: 'projectContext.errors.trashExpired',
  pc_service_unavailable: 'projectContext.errors.serviceUnavailable',
  pc_signin_required: 'projectContext.errors.signinRequired',
  pc_unavailable_in_personal: 'projectContext.errors.unavailableInPersonal',
  pc_download_failed: 'projectContext.errors.downloadFailed',
  // POO-261 C6 (D10): fetch-to-local failed at the trusted side's own
  // boundary (grant, containment or atomic write) — deliberately distinct
  // from pc_download_failed (the legacy ~/Downloads flow).
  pc_local_file_failed: 'projectContext.errors.localFileFailed',
}

/**
 * The ONE error-code → i18n-key mapping for the whole project-context surface.
 * A coded `pc_*` failure maps to its user-facing copy; anything else (transport
 * loss, non-coded Error) degrades to the generic retryable text.
 */
export function projectContextErrorKey(error: unknown): string {
  const code = readRpcErrorCode(error)
  if (code && PC_ERROR_KEYS[code]) return PC_ERROR_KEYS[code]
  return 'projectContext.errors.generic'
}

/** True when the error carries the given `pc_*` code (bridge-carriable aware). */
export function isPcError(error: unknown, code: string): boolean {
  return readRpcErrorCode(error) === code
}

/** POO-205: the pc* wire scopes every call with the session's PROJECT
 * (Spec Q2: every enterprise session lives in exactly one project — the
 * shared library is the project's, not the space's). */
export interface PcScope {
  workspaceId: string
  productSpaceId: string
  projectId: string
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
   * local rows + cache without scheduling an extra whole-list revalidate. */
  upsertAsset: (asset: PcAssetDto, opts?: { fromPoll?: boolean }) => void
  /** Drop one asset from the local active list. */
  removeAsset: (assetId: string) => void
  /**
   * Assets whose bounded prep poll ran out its budget and gave up — the row
   * stays processing server-side but the renderer stopped waiting. The badge
   * uses this to say 「准备超时」 instead of an eternal 「正在准备」.
   */
  timedOutIds: ReadonlySet<string>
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

/** Maps a gate state to its neutral title/hint i18n key pair. */
export function pcCapabilityCopyKeys(state: PcCapabilityState): { titleKey: string; hintKey: string } | null {
  switch (state) {
    case 'not_configured':
      return { titleKey: 'projectContext.capability.notConfiguredTitle', hintKey: 'projectContext.capability.notConfiguredHint' }
    case 'storage_unavailable':
      return { titleKey: 'projectContext.capability.storageUnavailableTitle', hintKey: 'projectContext.capability.storageUnavailableHint' }
    case 'signed_out':
      return { titleKey: 'projectContext.capability.signedOutTitle', hintKey: 'projectContext.capability.signedOutHint' }
    case 'forbidden':
      return { titleKey: 'projectContext.capability.forbiddenTitle', hintKey: 'projectContext.capability.forbiddenHint' }
    case 'service_unavailable':
      return { titleKey: 'projectContext.capability.serviceUnavailableTitle', hintKey: 'projectContext.capability.serviceUnavailableHint' }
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
  return 'service_unavailable'
}

/* ── the module-level caches (one map for the whole assets family — active
 * and trash keys coexist; the facts hook owns its own instance) ── */

const ASSET_LIST_CACHE = createProjectListCache<PcAssetListResponse>()
const ASSET_LIST_INFLIGHT = new Map<string, Promise<ProjectListOutcome<PcAssetListResponse>>>()
const assetIdOf = (row: PcAssetDto) => row.id

/** Test seam: the module-level cache survives React unmounts by design (SWR
 * across pane remounts); isolated tests reset it between cases. The mutation
 * epoch restarts at 0 — the seam promises a COLD cache, epoch included. */
export function __resetProjectListCachesForTests(): void {
  ASSET_LIST_CACHE.entries.clear()
  ASSET_LIST_CACHE.scopePrefix = null
  ASSET_LIST_CACHE.mutationEpoch = 0
  ASSET_LIST_INFLIGHT.clear()
}

/** P1-1 (FIX4, contract ⑪'s account dimension): the production reset for the
 * assets family. Wipes every cached page and every in-flight request and
 * BUMPS the mutation epoch, so a list response that was already in flight
 * for the leaving account is discarded at apply time instead of publishing
 * the previous account's rows into the next one. App's
 * `resetAccountScopedClientState` calls the combined entry point (facts
 * included) on every account exit. */
export function resetProjectAssetListCaches(): void {
  ASSET_LIST_CACHE.entries.clear()
  ASSET_LIST_INFLIGHT.clear()
  ASSET_LIST_CACHE.mutationEpoch += 1
}

export function useProjectAssets({ scope, enabled, active = true }: UseProjectAssetsOptions): UseProjectAssetsResult {
  const [capabilities, setCapabilities] = React.useState<PcCapabilitiesCompat | null>(null)
  const [capabilityState, setCapabilityState] = React.useState<PcCapabilityState>('idle')
  const [capabilitiesErrorKey, setCapabilitiesErrorKey] = React.useState<string | null>(null)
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
  const requestSeq = React.useRef(0)
  const capsSeq = React.useRef(0)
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

  const clearValidating = React.useCallback(() => {
    setIsValidating(false)
    setValidatingSince(null)
  }, [])

  // Debounce the query (300ms) before it reaches the wire.
  React.useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(filters.q.trim()), PC_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [filters.q])

  // Property holder breaking the apply → retry → revalidate → apply cycle.
  const revalidateActiveRef = React.useRef<{ run: (key: string) => void }>({ run: () => {} })

  const retryStaleList = React.useCallback(() => {
    const key = currentKeyRef.current
    if (!key || !activeRef.current) return
    revalidateActiveRef.current.run(key)
  }, [])

  /* ---------------- processing poll (consensus E-2) ---------------- */

  const pollersRef = React.useRef<Map<string, { timer: number; attempts: number; startedAt: number }>>(new Map())

  const stopPolling = React.useCallback((assetId: string) => {
    const entry = pollersRef.current.get(assetId)
    if (!entry) return
    window.clearTimeout(entry.timer)
    pollersRef.current.delete(assetId)
    // Invalidate an in-flight run for this asset: its token no longer matches.
    pollTokensRef.current.delete(assetId)
  }, [])

  const stopAllPolling = React.useCallback(() => {
    for (const entry of pollersRef.current.values()) window.clearTimeout(entry.timer)
    pollersRef.current.clear()
    pollTokensRef.current.clear()
  }, [])

  // Property holder so the poll chain can recurse without a circular
  // useCallback dependency (and so the closure always sees the latest scope).
  const pollRunRef = React.useRef<{ run: (assetId: string, attempts: number, startedAt: number) => Promise<void> }>({
    run: async () => {},
  })

  /** Arms (or re-arms) the bounded poll for one asset. */
  const schedulePoll = React.useCallback((assetId: string, delay: number, attempts: number, startedAt: number) => {
    stopPolling(assetId)
    if (!activeRef.current || !scopeRef.current) return
    const timer = window.setTimeout(() => {
      void pollRunRef.current.run(assetId, attempts, startedAt)
    }, delay)
    pollersRef.current.set(assetId, { timer, attempts, startedAt })
  }, [stopPolling])

  /** Starts polls for every still-processing row that has none yet. */
  const ensurePolling = React.useCallback((assets: readonly PcAssetDto[]) => {
    if (!activeRef.current || !scopeRef.current) return
    for (const asset of assets) {
      if (asset.current.processing !== 'processing') continue
      if (pollersRef.current.has(asset.id)) continue
      schedulePoll(asset.id, PC_POLL_BASE_MS, 0, Date.now())
    }
  }, [schedulePoll])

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
   * (per mutation epoch — a post-write reconcile never shares a pre-write
   * read, P0-1/FIX4). */
  const requestActiveList = React.useCallback((key: string, currentScope: PcScope) => {
    const factSource = filtersRef.current.factSource
    const status = filtersRef.current.status
    return dedupListRequest(ASSET_LIST_INFLIGHT, `${key}#p1`, () => listPage({
      q: debouncedQRef.current,
      factSource,
      status,
    }), currentScope, ASSET_LIST_CACHE.mutationEpoch)
  }, [listPage])

  /**
   * Applies a settled wire outcome for `key` to the cache and, when `key` is
   * still the committed key, to the displayed state. Contracts ①②⑥⑦⑨ live
   * here. `mode` distinguishes the loading-state face (foreground) from quiet
   * reconciliations (background: SWR hit revalidate / borrow fetch / mutation
   * re-sync). `seqAtStart` is the foreground seq that owns the loading flag.
   */
  const applyActiveOutcome = React.useCallback((key: string, outcome: ProjectListOutcome<PcAssetListResponse>, mode: 'foreground' | 'background', seqAtStart: number | null, allowTruncate: boolean) => {
    // P1-2 (FIX4): the guard compares the scope BY VALUE; an abandoned
    // response still clears the faces it owns so loading/validating never
    // latch past a scope switch.
    if (pcScopeKey(scopeRef.current) !== pcScopeKey(outcome.scope)) {
      if (mode === 'foreground') {
        if (seqAtStart !== null && seqAtStart === requestSeq.current) setLoading(false)
        return
      }
      clearValidating()
      return
    }
    // P0-1 (FIX4) mutation algebra: this read started BEFORE the cache's last
    // local write — its page is stale against locally-mutated truth. Discard
    // it wholesale (display and cache untouched), faces owned by it released.
    if (outcome.epoch < ASSET_LIST_CACHE.mutationEpoch) {
      if (mode === 'foreground') {
        if (seqAtStart !== null && seqAtStart === requestSeq.current) setLoading(false)
        return
      }
      clearValidating()
      return
    }
    const isCurrent = currentKeyRef.current === key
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
        if (isCurrent) {
          degradedKeyRef.current = null
          setStaleError(null)
          clearValidating()
          listReadyRef.current = true
          // The authoritative page landed (byte-identical): every processing
          // row re-arms with a fresh budget and timeout faces clear.
          setTimedOutIds(() => new Set())
          ensurePolling(prevEntry.page.assets)
        }
        return
      }
      // F9 (POO-261): a page-1 re-read never truncates pages the user loaded
      // explicitly via 加载更多 — EXCEPT a deliberate refresh, which reloads
      // everything on purpose (that is its contract).
      if (prevEntry && prevEntry.pagesLoaded > 1 && !allowTruncate) {
        if (isCurrent) {
          setStaleError(null)
          clearValidating()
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
      // ⑥ 空结果页也进缓存: an empty page caches exactly like a full one.
      ASSET_LIST_CACHE.entries.set(key, nextEntry)
      if (isCurrent) {
        displayedKeyRef.current = key
        degradedKeyRef.current = null
        setStaleError(null)
        clearValidating()
        commitPage(nextEntry.page)
        setTimedOutIds(() => new Set())
        ensurePolling(merged)
        listReadyRef.current = true
      }
      return
    }
    if (mode === 'foreground') {
      if (seqAtStart === null || seqAtStart !== requestSeq.current) return
      clearValidating()
      if (isCurrent) {
        degradedKeyRef.current = null
        // ⑦ 无缓存: the existing error face (rows dropped, banner shows).
        commitPage(null)
        setErrorKey(projectContextErrorKey(outcome.error))
      }
      setLoading(false)
      return
    }
    clearValidating()
    if (!isCurrent) return
    // ⑦ 命中缓存（或借用中）: keep every row on screen, surface the pill with
    // its retry exit instead of the blank error face.
    const entry = ASSET_LIST_CACHE.entries.get(key)
    if (entry || pageRef.current !== null) {
      setStaleError({ retry: retryStaleList })
    } else {
      setErrorKey(projectContextErrorKey(outcome.error))
    }
  }, [clearValidating, commitPage, ensurePolling, retryStaleList])

  const runActiveFetch = React.useCallback(async (key: string, opts: { foreground: boolean, allowTruncate?: boolean }) => {
    const currentScope = scopeRef.current
    if (!currentScope || !activeRef.current) return
    if (opts.foreground) {
      const seq = ++requestSeq.current
      setLoading(true)
      setErrorKey(null)
      setStaleError(null)
      const outcome = await requestActiveList(key, currentScope)
      applyActiveOutcome(key, outcome, 'foreground', seq, true)
      return
    }
    // ④ 校对窗口对外暴露: the >300ms progress-line gating is the component's.
    setIsValidating(true)
    setValidatingSince(Date.now())
    const outcome = await requestActiveList(key, currentScope)
    applyActiveOutcome(key, outcome, 'background', null, opts.allowTruncate ?? false)
  }, [requestActiveList, applyActiveOutcome])

  revalidateActiveRef.current.run = (key) => { void runActiveFetch(key, { foreground: false }) }

  /* ---------------- contract ⑧: write ops → local first + quiet revalidate ---------------- */

  const mutationTimerRef = React.useRef<number | null>(null)
  /** Coalesces same-tick write bursts (uploads, deletes, fact-source flips)
   * into ONE background revalidation of the CURRENT key. Never enters a
   * loading state — ⑧'s 失效只触发后台校对. Other keys (trash included) are
   * covered by their next cache hit, which always revalidates quietly. */
  const scheduleMutationRevalidate = React.useCallback(() => {
    if (mutationTimerRef.current !== null) return
    mutationTimerRef.current = window.setTimeout(() => {
      mutationTimerRef.current = null
      const key = currentKeyRef.current
      if (key && activeRef.current) revalidateActiveRef.current.run(key)
    }, 0)
  }, [])

  /** Contract ⑧ local-first: fold one asset into BOTH the displayed page and
   * the current key's cache entry (fingerprint re-stamped), so the next SWR
   * comparison judges against the locally-mutated truth. Write ops also
   * schedule the coalesced background revalidate — poll write-backs skip it:
   * the per-asset poll GET IS their fresh server read, and piling a whole-list
   * reconciliation onto every poll tick only adds wire noise (the other keys
   * reconcile on their next cache hit anyway). */
  const mutateLocalAsset = React.useCallback((mutate: (page: PcAssetListResponse) => PcAssetListResponse | null, opts?: { scheduleRevalidate?: boolean }) => {
    const prev = pageRef.current
    if (!prev) return
    const next = mutate(prev)
    if (!next) return
    // P0-1 (FIX4): every local write — uploads, deletes, fact-source flips,
    // INCLUDING the bounded poll's write-back (fromPoll) — bumps the cache's
    // mutation epoch. Page reads already in flight for an older epoch are
    // discarded at apply time, so a stale snapshot can never wipe a row the
    // user just added, unmarked, or removed.
    ASSET_LIST_CACHE.mutationEpoch += 1
    commitPage(next)
    // P2-4 (FIX4): record the write under the key the on-screen page REALLY
    // belongs to. In the abandoned-key window (first fetch of the committed
    // key still in flight, `displayedKey` still null) the rows on screen are
    // the PREVIOUS key's — folding them into the committed key's entry would
    // plant a dirty cache entry a later revisit would adopt (ghost rows).
    const key = displayedKeyRef.current
    if (key) writeListCacheEntry(ASSET_LIST_CACHE, key, next, (p) => p.assets)
    if (opts?.scheduleRevalidate !== false) scheduleMutationRevalidate()
  }, [commitPage, scheduleMutationRevalidate])

  const upsertAsset = React.useCallback((asset: PcAssetDto, opts?: { fromPoll?: boolean }) => {
    mutateLocalAsset((prev) => {
      const exists = prev.assets.some((candidate) => candidate.id === asset.id)
      return {
        ...prev,
        assets: exists
          ? prev.assets.map((candidate) => (candidate.id === asset.id ? asset : candidate))
          : [asset, ...prev.assets],
      }
    }, { scheduleRevalidate: opts?.fromPoll !== true })
    // A row that left processing (any terminal state) is no longer timed out —
    // whether the answer came from a poll, a recheck or a fresh list.
    if (asset.current.processing !== 'processing') clearTimedOut(asset.id)
    if (asset.current.processing === 'processing' && !pollersRef.current.has(asset.id)) {
      schedulePoll(asset.id, PC_POLL_BASE_MS, 0, Date.now())
    }
  }, [mutateLocalAsset, schedulePoll, clearTimedOut])

  pollRunRef.current.run = async (assetId, attempts, startedAt) => {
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
      // Anything else (transport blip, transient 5xx) is a retryable tick, not
      // a verdict — the budget below still bounds it (review R-2).
      gone = isPcError(error, 'pc_not_found')
      if (!gone) next = null
    }
    // Stale only when THIS asset's chain was superseded (re-armed, removed, or
    // the scope/deactivation cleared it) — never because a sibling asset
    // polled in the same tick (review R-2: the old hook-wide counter did).
    // P1-2 (FIX4): the scope is compared by value, so a parent re-render that
    // rebuilt the scope object never orphans a poll answer.
    if (pollTokensRef.current.get(assetId) !== token
      || pcScopeKey(scopeRef.current) !== pcScopeKey(currentScope)
      || !activeRef.current) return
    if (gone) {
      stopPolling(assetId)
      return
    }
    if (next) upsertAsset(next, { fromPoll: true })
    if (next && PC_POLL_TERMINAL_STATES.has(next.current.processing)) {
      stopPolling(assetId)
      return
    }
    if (Date.now() - startedAt >= PC_POLL_BUDGET_MS) {
      // Budget spent without a verdict: stop the silent wait, but say so —
      // the row's badge becomes 「准备超时,点击重试」 with the recheck exit.
      stopPolling(assetId)
      markTimedOut(assetId)
      return
    }
    const delay = Math.min(PC_POLL_BASE_MS * 2 ** Math.min(attempts, 4), PC_POLL_MAX_MS)
    schedulePoll(assetId, delay, attempts + 1, startedAt)
  }

  /** The timeout exit: re-fetch THIS asset now (a fresh budget) and drop the
   * timeout face. The poll algorithm itself is untouched. */
  const recheckAsset = React.useCallback((assetId: string) => {
    clearTimedOut(assetId)
    schedulePoll(assetId, 0, 0, Date.now())
  }, [clearTimedOut, schedulePoll])

  const refreshCapabilities = React.useCallback(async (): Promise<boolean> => {
    const currentScope = scopeRef.current
    if (!currentScope) return false
    const seq = ++capsSeq.current
    setCapabilityState('loading')
    try {
      const caps = await window.electronAPI.pcListCapabilities({
        workspaceId: currentScope.workspaceId,
        productSpaceId: currentScope.productSpaceId,
        projectId: currentScope.projectId,
      })
      // P1-2 (FIX4): by value — the landing page rebuilds the scope object on
      // every parent render; the identity compare aborted the caps leg behind
      // refresh's back and silently discarded every first list answer there.
      if (seq !== capsSeq.current || pcScopeKey(scopeRef.current) !== pcScopeKey(currentScope)) return false
      const next = capabilityStateOf(caps, null)
      setCapabilities(caps)
      setCapabilityState(next)
      setCapabilitiesErrorKey(null)
      return next === 'ok'
    } catch (error) {
      // P1-2 (FIX4): by value — the landing page rebuilds the scope object on
      // every parent render; the identity compare aborted the caps leg behind
      // refresh's back and silently discarded every first list answer there.
      if (seq !== capsSeq.current || pcScopeKey(scopeRef.current) !== pcScopeKey(currentScope)) return false
      setCapabilities(null)
      setCapabilityState(capabilityStateOf(null, error))
      setCapabilitiesErrorKey(projectContextErrorKey(error))
      return false
    }
  }, [])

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
    if (hasRows) {
      // P0-1 (FIX4): the assets family bumps its mutation epoch at every LOCAL
      // write (upsert/remove/trash/poll write-back) — a refresh issued after a
      // write therefore reads a post-write epoch and NEVER joins the pre-write
      // read still in flight; that stale read is discarded at apply time. The
      // refresh itself must not bump: a post-write refresh JOINS the write's
      // own coalesced revalidate (one fresh read per write, contract ⑧/⑫),
      // and the no-rows path dedups with the committed-key layout effect's
      // foreground fetch on a scope switch. (The facts family is different:
      // its writes have no local fold and re-sync THROUGH refresh — it bumps
      // there.)
      // P1-2 (FIX4): rows are on screen — release any loading face latched by
      // an abandoned foreground fetch; this re-sync reconciles quietly.
      setLoading(false)
      setErrorKey(null)
      setStaleError(null)
      setIsValidating(true)
      setValidatingSince(Date.now())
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
      // refresh owned (same discipline as the ⑩ gate path below).
      clearValidating()
      if (seq !== null && seq === requestSeq.current) setLoading(false)
      return
    }
    if (!capsOk) {
      // ⑩ 门控不过：丢弃已返回列表、不落缓存（门控脸已由 capabilities 落位）。
      clearValidating()
      if (seq !== null && seq === requestSeq.current) setLoading(false)
      return
    }
    applyActiveOutcome(key, outcome, hasRows ? 'background' : 'foreground', seq, true)
  }, [requestActiveList, refreshCapabilities, applyActiveOutcome, clearValidating, commitPage, ensurePolling])

  const listReadyRef = React.useRef(false)
  // Scope / activation changes re-read authoritative state; a pane becoming
  // visible again pauses its polls while hidden and re-syncs on return (X6).
  React.useEffect(() => {
    if (!isActive) {
      stopAllPolling()
      return
    }
    listReadyRef.current = false
    displayedKeyRef.current = null
    degradedKeyRef.current = null
    void refresh()
  }, [scopeKey, isActive, refresh, stopAllPolling])

  // Scope switches and unmounts must not leave timers behind (and must
  // invalidate any in-flight poll run — stopAllPolling clears the tokens).
  React.useEffect(() => {
    stopAllPolling()
  }, [scopeKey, stopAllPolling])

  React.useEffect(() => () => {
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
   * debounce and the wire shapes are unchanged.
   */
  React.useLayoutEffect(() => {
    if (!isActive || !activeListKey || !listReadyRef.current) return
    if (displayedKeyRef.current === activeListKey) return
    const previousKey = displayedKeyRef.current
    const entry = ASSET_LIST_CACHE.entries.get(activeListKey)
    displayedKeyRef.current = activeListKey
    // P1-2 (FIX4): the committed key moved — a loading face latched by an
    // abandoned foreground fetch for the PREVIOUS key converges here; the
    // foreground branch below re-arms it when a fresh fetch really starts.
    setLoading(false)
    setStaleError(null)
    if (entry) {
      degradedKeyRef.current = null
      commitPage(entry.page)
      ensurePolling(entry.page.assets)
      revalidateActiveRef.current.run(activeListKey)
      return
    }
    const sameProject = Boolean(previousKey
      && previousKey.split('::').slice(0, 3).join('::') === activeListKey.split('::').slice(0, 3).join('::'))
    if (pageRef.current !== null && sameProject) {
      // ⑤ 未命中降权借用：keep the previous rows on screen (degraded, per the
      // component) until the real answer replaces them.
      degradedKeyRef.current = activeListKey
      revalidateActiveRef.current.run(activeListKey)
      return
    }
    degradedKeyRef.current = null
    void runActiveFetch(activeListKey, { foreground: true })
  }, [activeListKey, isActive, runActiveFetch, commitPage, ensurePolling])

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
      }), currentScope, ASSET_LIST_CACHE.mutationEpoch)
      if (pcScopeKey(scopeRef.current) !== pcScopeKey(currentScope)) return
      // P1-3 (FIX4): page ownership — the user left THIS key while the page
      // was in flight; the answer belongs to the abandoned view, so it never
      // merges into (or pollutes the cache of) the key that replaced it.
      if (currentKeyRef.current !== key || displayedKeyRef.current !== key) return
      if (!next.ok) {
        setErrorKey(projectContextErrorKey(next.error))
        return
      }
      const merged = [...current.assets, ...next.response.assets]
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
    }), currentScope, ASSET_LIST_CACHE.mutationEpoch)
  }, [])

  const applyTrashOutcome = React.useCallback((key: string, outcome: ProjectListOutcome<PcAssetListResponse>) => {
    // P1-2 (FIX4): scope by value — a rebuilt scope object never strands a
    // trash read (trash flags are owned by refreshTrash's finally).
    if (pcScopeKey(scopeRef.current) !== pcScopeKey(outcome.scope)) return
    // P0-1 (FIX4): a trash restore/delete bumps the shared family epoch —
    // this read started before that write, so its page is stale; discard.
    if (outcome.epoch < ASSET_LIST_CACHE.mutationEpoch) return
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

  const loadMoreTrash = React.useCallback(async () => {
    const currentScope = scopeRef.current
    const key = trashListKey
    const current = trashRef.current
    if (!currentScope || !activeRef.current || trashLoadingMore || !current?.nextCursor || !key) return
    // P1-3 (FIX4): the active slot is borrowing another key's rows — paging
    // is a no-op until the real answer lands (borrow 同款 entry guard).
    if (degradedKeyRef.current !== null) return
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
      }), currentScope, ASSET_LIST_CACHE.mutationEpoch)
      if (pcScopeKey(scopeRef.current) !== pcScopeKey(currentScope)) return
      // P1-3 (FIX4): page ownership, trash analog — the trash key is
      // dim-less, so it only moves when the scope does (caught above); the
      // remaining abandonment signal is the active slot entering a borrow
      // window while this page flew. The merge is dropped (P1-3's 同款).
      if (degradedKeyRef.current !== null) return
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
  React.useEffect(() => {
    if (view === 'trash' && isActive) void refreshTrash()
  }, [view, isActive, refreshTrash])

  const setView = React.useCallback((next: PcViewMode) => {
    setViewState(next)
  }, [])

  const removeAsset = React.useCallback((assetId: string) => {
    stopPolling(assetId)
    mutateLocalAsset((prev) => ({
      ...prev,
      assets: prev.assets.filter((candidate) => candidate.id !== assetId),
    }))
  }, [stopPolling, mutateLocalAsset])

  const mutateLocalTrashAsset = React.useCallback((mutate: (page: PcAssetListResponse) => PcAssetListResponse | null) => {
    const prev = trashRef.current
    if (!prev) return
    const next = mutate(prev)
    if (!next) return
    // P0-1 (FIX4): a trash write bumps the shared family epoch — any trash
    // (or active) page read still in flight from before the write is stale
    // and discarded at apply time.
    ASSET_LIST_CACHE.mutationEpoch += 1
    commitTrash(next)
    const key = trashListKey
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
    capabilities,
    capabilityState,
    capabilitiesErrorKey,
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
