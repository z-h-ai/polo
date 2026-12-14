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
 * a list failure can never erase a feature-disabled state, and a disabled
 * feature never issues a doomed list call. A blocked state replaces the whole
 * pane with neutral guidance copy (no engine vocabulary, R8a) — each state has
 * its own i18n key pair under `projectContext.capability.*`.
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

/* ------------------------------------------------------------------ */
/* POO-358: the ONE shared capability read (workspace x space x project) */
/* ------------------------------------------------------------------ */

/** The shared capability cache TTL (POO-358): the file page and the
 * conversation share one answer per project for this long; a policy switch
 * lands on the next TTL expiry, the next explicit refetch, or the next
 * invalidation — never a per-keystroke refetch. */
export const PC_CAPABILITIES_CACHE_TTL_MS = 60_000

interface SharedCapabilitiesEntry {
  caps: PcCapabilitiesCompat
  expiresAt: number
}

const capabilitiesCache = new Map<string, SharedCapabilitiesEntry>()
const capabilitiesListeners = new Map<string, Set<() => void>>()
const capabilitiesInflight = new Map<string, Promise<PcCapabilitiesCompat>>()

function capabilitiesKeyOf(scope: PcScope): string {
  return `${scope.workspaceId}::${scope.productSpaceId}::${scope.projectId}`
}

function cachedCapabilities(scope: PcScope): PcCapabilitiesCompat | null {
  const entry = capabilitiesCache.get(capabilitiesKeyOf(scope))
  if (!entry) return null
  if (Date.now() >= entry.expiresAt) {
    // Stale: drop it (failure semantics below decide the next face).
    capabilitiesCache.delete(capabilitiesKeyOf(scope))
    return null
  }
  return entry.caps
}

/** POO-358: drop the shared capability answer for ONE project and poke every
 * mounted reader to refetch now. This is the PFC-09/PFC-10 convergence
 * path — a pc_forbidden write failure (the policy switched under us) or any
 * other freshness need calls this instead of waiting out the TTL. */
export function invalidateProjectCapabilities(scope: PcScope): void {
  const key = capabilitiesKeyOf(scope)
  capabilitiesCache.delete(key)
  for (const listener of capabilitiesListeners.get(key) ?? []) listener()
}

/** Test seam: clear the whole shared cache (per-file isolation). */
export function resetProjectCapabilitiesCacheForTests(): void {
  capabilitiesCache.clear()
  capabilitiesInflight.clear()
}

async function fetchSharedCapabilities(scope: PcScope): Promise<PcCapabilitiesCompat> {
  const key = capabilitiesKeyOf(scope)
  // Single-flight: concurrent readers (file page + conversation) share one
  // wire call.
  const inflight = capabilitiesInflight.get(key)
  if (inflight) return inflight
  const request = window.electronAPI.pcListCapabilities({
    workspaceId: scope.workspaceId,
    productSpaceId: scope.productSpaceId,
    projectId: scope.projectId,
  }).then((caps) => {
    // ONLY a success is cached — a failed read must not pin a stale verdict.
    capabilitiesCache.set(key, { caps, expiresAt: Date.now() + PC_CAPABILITIES_CACHE_TTL_MS })
    return caps
  }).finally(() => {
    capabilitiesInflight.delete(key)
  })
  capabilitiesInflight.set(key, request)
  return request
}

export interface UseProjectCapabilitiesResult {
  capabilities: PcCapabilitiesCompat | null
  capabilityState: PcCapabilityState
  capabilitiesErrorKey: string | null
  /** Force a fresh wire read (bypasses the cache, writes through it). */
  refetchCapabilities: () => Promise<boolean>
}

/**
 * POO-358: the project capability read, SHARED per (workspace, space,
 * project). The file page, the conversation page and any future reader all
 * consume this one hook: a fresh cached answer is adopted without a wire
 * call and without the loading face, a stale/missing one rides a
 * single-flight fetch, failures are never cached, and
 * `invalidateProjectCapabilities` pokes every mounted instance.
 */
export function useProjectCapabilities(input: {
  scope: PcScope | null
  /** False keeps the hook idle (no wire call, no state). */
  enabled: boolean
}): UseProjectCapabilitiesResult {
  const { scope, enabled } = input
  const scopeKey = scope ? capabilitiesKeyOf(scope) : null
  const [capabilities, setCapabilities] = React.useState<PcCapabilitiesCompat | null>(null)
  const [capabilityState, setCapabilityState] = React.useState<PcCapabilityState>('idle')
  const [capabilitiesErrorKey, setCapabilitiesErrorKey] = React.useState<string | null>(null)
  const seqRef = React.useRef(0)
  const scopeRef = React.useRef(scope)
  scopeRef.current = scope

  const runFetch = React.useCallback(async (mode: 'adopt-or-fetch' | 'force'): Promise<boolean> => {
    const currentScope = scopeRef.current
    if (!currentScope || !enabled) return false
    const seq = ++seqRef.current
    if (mode === 'adopt-or-fetch') {
      const cached = cachedCapabilities(currentScope)
      if (cached) {
        if (seq !== seqRef.current) return false
        setCapabilities(cached)
        setCapabilityState(capabilityStateOf(cached, null))
        setCapabilitiesErrorKey(null)
        return capabilityStateOf(cached, null) === 'ok'
      }
    }
    setCapabilityState((previous) => (previous === 'ok' && mode !== 'force' ? previous : 'loading'))
    try {
      const caps = await fetchSharedCapabilities(currentScope)
      if (seq !== seqRef.current || scopeRef.current !== currentScope) return false
      const next = capabilityStateOf(caps, null)
      setCapabilities(caps)
      setCapabilityState(next)
      setCapabilitiesErrorKey(null)
      return next === 'ok'
    } catch (error) {
      if (seq !== seqRef.current || scopeRef.current !== currentScope) return false
      setCapabilities(null)
      setCapabilityState(capabilityStateOf(null, error))
      setCapabilitiesErrorKey(projectContextErrorKey(error))
      return false
    }
  }, [enabled])

  React.useEffect(() => {
    if (!scope || !enabled) {
      seqRef.current += 1
      setCapabilities(null)
      setCapabilityState('idle')
      setCapabilitiesErrorKey(null)
      return
    }
    void runFetch('adopt-or-fetch')
    // POO-358: an invalidation (a pc_forbidden write failure elsewhere)
    // pokes THIS instance to refetch immediately.
    const key = capabilitiesKeyOf(scope)
    let listeners = capabilitiesListeners.get(key)
    if (!listeners) {
      listeners = new Set()
      capabilitiesListeners.set(key, listeners)
    }
    const listener = () => { void runFetch('adopt-or-fetch') }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) capabilitiesListeners.delete(key)
    }
  }, [scopeKey, enabled, runFetch]) // eslint-disable-line react-hooks/exhaustive-deps -- scope identity churn is keyed by scopeKey

  const refetchCapabilities = React.useCallback(() => runFetch('force'), [runFetch])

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
  /** Replace/add one asset in the local list (mutation responses carry the DTO). */
  upsertAsset: (asset: PcAssetDto) => void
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

export function useProjectAssets({ scope, enabled, active = true }: UseProjectAssetsOptions): UseProjectAssetsResult {
  // POO-358: capabilities ride the SHARED per-project hook (60s cache,
  // failures not cached, invalidation-aware) — the file page and the
  // conversation read the same answer instead of racing two fetchers.
  const sharedCapabilities = useProjectCapabilities({ scope, enabled })
  const { capabilities, capabilityState, capabilitiesErrorKey } = sharedCapabilities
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

  const scopeKey = scope ? `${scope.workspaceId}::${scope.productSpaceId}` : null
  const isActive = Boolean(scope) && enabled && active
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
  // change (which would re-fire the mount effect on every keystroke).
  const scopeRef = React.useRef(scope)
  scopeRef.current = scope
  const activeRef = React.useRef(isActive)
  activeRef.current = isActive
  const filtersRef = React.useRef(filters)
  filtersRef.current = filters
  const debouncedQRef = React.useRef(debouncedQ)
  debouncedQRef.current = debouncedQ

  // Debounce the query (300ms) before it reaches the wire.
  React.useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(filters.q.trim()), PC_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [filters.q])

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

  const upsertAsset = React.useCallback((asset: PcAssetDto) => {
    setPage((prev) => {
      if (!prev) return prev
      const exists = prev.assets.some((candidate) => candidate.id === asset.id)
      return {
        ...prev,
        assets: exists
          ? prev.assets.map((candidate) => (candidate.id === asset.id ? asset : candidate))
          : [asset, ...prev.assets],
      }
    })
    // A row that left processing (any terminal state) is no longer timed out —
    // whether the answer came from a poll, a recheck or a fresh list.
    if (asset.current.processing !== 'processing') clearTimedOut(asset.id)
    if (asset.current.processing === 'processing' && !pollersRef.current.has(asset.id)) {
      schedulePoll(asset.id, PC_POLL_BASE_MS, 0, Date.now())
    }
  }, [schedulePoll, clearTimedOut])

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
    if (pollTokensRef.current.get(assetId) !== token
      || scopeRef.current !== currentScope
      || !activeRef.current) return
    if (gone) {
      stopPolling(assetId)
      return
    }
    if (next) upsertAsset(next)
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

  const refreshCapabilities = sharedCapabilities.refetchCapabilities
  const refetchCapabilities = sharedCapabilities.refetchCapabilities

  const refreshList = React.useCallback(async () => {
    const currentScope = scopeRef.current
    if (!currentScope || !activeRef.current) return
    const currentFilters = filtersRef.current
    const seq = ++requestSeq.current
    setLoading(true)
    setErrorKey(null)
    try {
      const list = await listPage({
        q: debouncedQRef.current,
        factSource: currentFilters.factSource,
        status: currentFilters.status,
      })
      if (seq !== requestSeq.current || scopeRef.current !== currentScope) return
      setPage(list)
      ensurePolling(list.assets)
      // The authoritative page landed: every processing row gets a fresh poll
      // budget (ensurePolling re-arms the budgeted-out ones), so no row stays
      // marked timed out from before the refresh.
      setTimedOutIds(() => new Set())
      // Later filter changes may re-fetch the list alone (capabilities stay put).
      listReadyRef.current = true
    } catch (error) {
      if (seq !== requestSeq.current || scopeRef.current !== currentScope) return
      setPage(null)
      setErrorKey(projectContextErrorKey(error))
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [listPage, ensurePolling])

  /** Full re-sync: capabilities first (a blocked gate must not fire a doomed
   * list call), then the list. Capabilities survive list failures (#7). */
  const refresh = React.useCallback(async () => {
    if (!activeRef.current) return
    const ok = await refreshCapabilities()
    if (!ok) return
    await refreshList()
  }, [refreshCapabilities, refreshList])

  const listReadyRef = React.useRef(false)
  // Scope / activation changes re-read authoritative state; a pane becoming
  // visible again pauses its polls while hidden and re-syncs on return (X6).
  React.useEffect(() => {
    if (!isActive) {
      stopAllPolling()
      return
    }
    listReadyRef.current = false
    void refresh()
  }, [scopeKey, isActive, refresh, stopAllPolling])

  // Scope switches and unmounts must not leave timers behind (and must
  // invalidate any in-flight poll run — stopAllPolling clears the tokens).
  React.useEffect(() => {
    stopAllPolling()
  }, [scopeKey, stopAllPolling])

  React.useEffect(() => () => {
    stopAllPolling()
  }, [stopAllPolling])

  // Committed filter changes re-fetch the list only — capabilities are stable
  // per scope and a list failure must not reset them (#7).
  React.useEffect(() => {
    if (!isActive || !listReadyRef.current) return
    void refreshList()
  }, [debouncedQ, filters.factSource, filters.status, isActive, refreshList])

  const loadMore = React.useCallback(async () => {
    const currentScope = scopeRef.current
    if (!currentScope || !activeRef.current || loadingMore || !page?.nextCursor) return
    setLoadingMore(true)
    try {
      const next = await listPage({
        q: debouncedQRef.current,
        factSource: filtersRef.current.factSource,
        status: filtersRef.current.status,
        cursor: page.nextCursor,
      })
      setPage((prev) => (prev
        ? { ...next, assets: [...prev.assets, ...next.assets] }
        : next))
      ensurePolling(next.assets)
    } catch (error) {
      setErrorKey(projectContextErrorKey(error))
    } finally {
      setLoadingMore(false)
    }
  }, [loadingMore, page?.nextCursor, listPage, ensurePolling])

  const refreshTrash = React.useCallback(async () => {
    const currentScope = scopeRef.current
    if (!currentScope || !activeRef.current) return
    setTrashLoading(true)
    setTrashErrorKey(null)
    try {
      const list = await window.electronAPI.pcListAssets({
        workspaceId: currentScope.workspaceId,
        productSpaceId: currentScope.productSpaceId,
        projectId: currentScope.projectId,
        view: 'trash',
        limit: PC_LIST_LIMIT_DEFAULT,
      })
      setTrash(list)
    } catch (error) {
      setTrash(null)
      setTrashErrorKey(projectContextErrorKey(error))
    } finally {
      setTrashLoading(false)
    }
  }, [activeRef])

  const loadMoreTrash = React.useCallback(async () => {
    const currentScope = scopeRef.current
    if (!currentScope || !activeRef.current || trashLoadingMore || !trash?.nextCursor) return
    setTrashLoadingMore(true)
    try {
      const next = await window.electronAPI.pcListAssets({
        workspaceId: currentScope.workspaceId,
        productSpaceId: currentScope.productSpaceId,
        projectId: currentScope.projectId,
        view: 'trash',
        limit: PC_LIST_LIMIT_DEFAULT,
        cursor: trash.nextCursor,
      })
      setTrash((prev) => (prev
        ? { ...next, assets: [...prev.assets, ...next.assets] }
        : next))
    } catch (error) {
      // Page-level failure: keep the loaded rows, surface the retry banner.
      setTrashErrorKey(projectContextErrorKey(error))
    } finally {
      setTrashLoadingMore(false)
    }
  }, [trashLoadingMore, trash?.nextCursor, activeRef])

  // Trash data loads lazily on first entry and on re-entry after a change.
  React.useEffect(() => {
    if (view === 'trash' && isActive) void refreshTrash()
  }, [view, isActive, refreshTrash])

  const setView = React.useCallback((next: PcViewMode) => {
    setViewState(next)
  }, [])

  const removeAsset = React.useCallback((assetId: string) => {
    stopPolling(assetId)
    setPage((prev) => prev
      ? { ...prev, assets: prev.assets.filter((candidate) => candidate.id !== assetId) }
      : prev)
  }, [stopPolling])

  const upsertTrashAsset = React.useCallback((asset: PcAssetDto) => {
    setTrash((prev) => {
      if (!prev) return prev
      const exists = prev.assets.some((candidate) => candidate.id === asset.id)
      return {
        ...prev,
        assets: exists
          ? prev.assets.map((candidate) => (candidate.id === asset.id ? asset : candidate))
          : [asset, ...prev.assets],
      }
    })
  }, [])

  const removeTrashAsset = React.useCallback((assetId: string) => {
    setTrash((prev) => prev
      ? { ...prev, assets: prev.assets.filter((candidate) => candidate.id !== assetId) }
      : prev)
  }, [])

  const assets = React.useMemo(
    () => applyStatusFilter(page?.assets ?? [], filters.status),
    [page?.assets, filters.status],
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
    recheckAsset,
    refreshTrash,
    loadMoreTrash,
    upsertTrashAsset,
    removeTrashAsset,
  }
}
