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
      // a stale verdict.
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
