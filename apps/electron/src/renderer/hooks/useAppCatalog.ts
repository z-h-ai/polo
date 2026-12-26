import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { i18n } from '@polo-ai/shared/i18n'
import type {
  AppCatalogCacheEntry,
  CatalogApp,
  DeniedAppCatalogSnapshot,
} from '@polo-ai/shared/admin'
import type { ResolveLaunchResponse } from '@polo-ai/shared/product-spaces'
import {
  classifyAdminAuthorizationFailure,
  markAppCatalogAccessDenied,
} from '@polo-ai/shared/admin/authorization'
import {
  compareCatalogSemVer,
  normalizeCatalogSemVer,
} from '@polo-ai/shared/admin/semver'
import { getAppCatalogApps } from '@polo-ai/shared/admin/catalog-view'
import {
  createLocalAppScopeKey,
  unwrapLocalAppAdmission,
  normalizeLocalAppPermissions,
  type CatalogLocalAppScope,
  type LocalAppRuntimeStatus,
  type LocalAppStartResult,
  type ProductSpaceAppIdentity,
  type ProductSpaceAppInstallState,
} from '@polo-ai/shared/protocol'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import {
  isProductSpaceContractUnsupported,
  reportProductSpaceContractFailure,
} from '@/lib/product-space-contract-failure'
import {
  emitAdminCatalogSessionAuthFailure,
} from '@/lib/admin-auth-failure'
import { getHomeAppErrorCode } from '@/lib/home-app-errors'
import { sameProductSpaceAppIdentity } from './product-space-app-identity'

export interface AppCatalogState {
  catalog: AppCatalogCacheEntry | null
  loading: boolean
  refreshing: boolean
  warningCode: string | null
  errorCode: string | null
  statusErrorCode: 'status_read_failed' | null
  statusErrorScopeKeys: Record<string, true>
  statusLoadingScopeKeys: Record<string, true>
  accessMode: 'online' | 'offline' | 'denied' | null
  statuses: Record<string, LocalAppRuntimeStatus>
  /** Installation-only projection. Runtime lifecycle remains owned by POO-47. */
  installStates: Record<string, ProductSpaceAppInstallState>
  /**
   * POO-539 (M18/S9): true once the latest install-state probe ANSWERED for
   * the CURRENT catalog (success or a verified "nothing to probe"). Consumers
   * use it as the tri-state gate for withdrawn-stub filtering: a probe still
   * in flight or failed keeps every withdrawn tombstone visible (the old
   * behavior) instead of misreading the empty map as "nothing installed".
   */
  installStatesLoaded: boolean
  /**
   * CreatorCircle relations visible in the active space's Catalog, derived
   * from the entries' creator_circle sources (REQ-022: the "我的圈子"
   * relation entry). Empty for enterprise spaces and when nothing was
   * derived yet.
   */
  creatorCircles: CreatorCircleRelation[]
  /**
   * POO-205: catalogEntryIds of the member-visible "我的应用" app entries in
   * the CURRENT catalog. The rows themselves stay in `apps` (launch/install/
   * status flows are identical); this index lets the home directory split
   * them into their own partition. Reset with the catalog, never merged.
   */
  memberCatalogEntryIds: Record<string, true>
  host: {
    platform: 'darwin' | 'win32' | 'linux'
    arch: 'arm64' | 'x64'
  } | null
}

export interface CreatorCircleRelation {
  circleId: string
  name: string
}

/**
 * Distinct creator_circle sources across the space's Catalog entries — the
 * account's visible CreatorCircle relations (REQ-022). Deduplicated by
 * circleId; entries without such sources contribute nothing.
 */
export function selectCreatorCircleRelations(
  entries: ReadonlyArray<Record<string, unknown>>,
): CreatorCircleRelation[] {
  const byCircleId = new Map<string, CreatorCircleRelation>()
  for (const rawEntry of entries) {
    const sources = rawEntry.sources
    if (!Array.isArray(sources)) continue
    for (const source of sources) {
      if (!source || typeof source !== 'object') continue
      const candidate = source as { kind?: unknown; circleId?: unknown; name?: unknown }
      if (candidate.kind !== 'creator_circle') continue
      const circleId = typeof candidate.circleId === 'string' && candidate.circleId
        ? candidate.circleId
        : (typeof candidate.name === 'string' ? candidate.name : '')
      if (!circleId) continue
      if (!byCircleId.has(circleId)) {
        byCircleId.set(circleId, {
          circleId,
          name: typeof candidate.name === 'string' && candidate.name ? candidate.name : circleId,
        })
      }
    }
  }
  return [...byCircleId.values()]
}

export const CATALOG_RUNTIME_STATUS_LIMIT = 10_000
export const BUSY_RUNTIME_STATUS_LIMIT = 32
export const CATALOG_SYNC_SUPERSEDED_RETRY_LIMIT = 2
export const BUSY_RUNTIME_STATUS_POLL_INTERVAL_MS = 500

export interface BusyStatusPollRequest {
  requestGeneration: number
  isCurrent(): boolean
}

interface BusyStatusPollTimers {
  set(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>
  clear(timer: ReturnType<typeof setTimeout>): void
}

export interface BusyStatusPoller {
  replace(task: ((request: BusyStatusPollRequest) => Promise<void>) | null): void
  stop(): void
}

/**
 * Runs a replaceable status poll with one shared in-flight slot.
 *
 * A busy-set change invalidates the old loop immediately, but the replacement
 * still waits for the old request to settle. The request generation is a
 * second commit fence, so an invalidated response cannot publish stale state.
 */
export function createBusyStatusPoller(
  intervalMs = BUSY_RUNTIME_STATUS_POLL_INTERVAL_MS,
  timers: BusyStatusPollTimers = {
    set: (callback, delayMs) => setTimeout(callback, delayMs),
    clear: timer => clearTimeout(timer),
  },
): BusyStatusPoller {
  let stopped = false
  let loopGeneration = 0
  let requestGeneration = 0
  let task: ((request: BusyStatusPollRequest) => Promise<void>) | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let inFlight: Promise<void> | null = null

  const clearTimer = () => {
    if (timer === null) return
    timers.clear(timer)
    timer = null
  }

  const schedule = (generation: number) => {
    clearTimer()
    if (stopped || generation !== loopGeneration || !task) return
    timer = timers.set(() => {
      timer = null
      void run(generation)
    }, intervalMs)
  }

  const run = async (generation: number) => {
    const previous = inFlight
    if (previous) {
      try {
        await previous
      } catch {
        // Poll failures are represented in hook state; they must not break the loop.
      }
    }
    if (stopped || generation !== loopGeneration || !task) return

    const currentTask = task
    const currentRequestGeneration = ++requestGeneration
    const isCurrent = () => (
      !stopped
      && generation === loopGeneration
      && currentRequestGeneration === requestGeneration
      && task === currentTask
    )
    const active = Promise.resolve().then(() => currentTask({
      requestGeneration: currentRequestGeneration,
      isCurrent,
    }))
    inFlight = active
    try {
      await active
    } catch {
      // The next single-flight cycle retries busy status reads.
    } finally {
      if (inFlight === active) inFlight = null
      if (isCurrent()) schedule(generation)
    }
  }

  return {
    replace(nextTask) {
      if (stopped) return
      loopGeneration += 1
      task = nextTask
      clearTimer()
      if (task) schedule(loopGeneration)
    },
    stop() {
      if (stopped) return
      stopped = true
      loopGeneration += 1
      task = null
      clearTimer()
    },
  }
}

function isCatalogAccessDenied(
  errorCode: string | null | undefined,
  status?: number,
): boolean {
  return classifyAdminAuthorizationFailure(
    { errorCode: errorCode ?? undefined, status },
    { catalogScoped: true },
  ) === 'catalog_scope'
}

export function markCatalogAccessDenied(
  catalog: AppCatalogCacheEntry,
): DeniedAppCatalogSnapshot {
  return markAppCatalogAccessDenied(catalog)
}

export type CatalogVersionComparison =
  | { strategy: 'semver'; order: -1 | 0 | 1 }
  | { strategy: 'invalid'; order: null; reason: 'invalid_semver' }

export { normalizeCatalogSemVer }

export function compareCatalogVersions(
  available: string,
  installed: string,
): CatalogVersionComparison {
  const left = normalizeCatalogSemVer(available)
  const right = normalizeCatalogSemVer(installed)
  if (!left || !right) {
    return { strategy: 'invalid', order: null, reason: 'invalid_semver' }
  }
  return {
    strategy: 'semver',
    order: compareCatalogSemVer(left, right)!,
  }
}

export function isNewerCatalogVersion(available: string, installed: string): boolean {
  return compareCatalogVersions(available, installed).order === 1
}

export function selectRuntimeStatusApps(
  apps: CatalogApp[],
  busyScopeKeys?: ReadonlySet<string>,
  scopeKeyForApp: (app: CatalogApp) => string = app => app.id,
): CatalogApp[] {
  const selected = apps
    .filter(app => (
      app.deliveryMode === 'local_bundle'
      && (!busyScopeKeys || busyScopeKeys.has(scopeKeyForApp(app)))
    ))
  return busyScopeKeys
    ? selected.slice(0, BUSY_RUNTIME_STATUS_LIMIT)
    : selected
}

function scopeForCatalogApp(
  catalog: AppCatalogCacheEntry,
  app: CatalogApp,
): CatalogLocalAppScope {
  if (app.organizationId !== catalog.organizationId) {
    throw new Error(i18n.t('homeApps.errors.staleContext'))
  }
  return {
    kind: 'catalog',
    accountId: catalog.accountId,
    organizationId: catalog.organizationId,
    catalogAppId: app.id,
  }
}

/**
 * Collision-free STABLE Catalog identity for install-state reconciliation
 * and lookups: account + productSpace + catalogEntry + artifact instance.
 * Deliberately different from the runtime scope (single catalogAppId slot):
 * a legal cross-version reissue (entry-new live + entry-old withdrawn on the
 * same artifact instance) must keep BOTH identities addressable.
 */
function productSpaceUiIdentityKey(
  accountId: string,
  productSpaceId: string,
  catalogEntryId: string,
  artifactInstanceId: string,
): string {
  return JSON.stringify([
    'product-space-install',
    accountId,
    productSpaceId,
    catalogEntryId,
    artifactInstanceId,
  ])
}

/**
 * Collision-free STABLE operation identity for ProductSpace install/uninstall
 * single-flight: a JSON tuple over account, productSpace, catalogEntry, and
 * artifact instance. Opaque IDs may contain any delimiter, so delimiter
 * concatenation could merge two distinct identities; versionId is
 * deliberately excluded — the single-flight slot belongs to the STABLE
 * artifact instance, and runExclusive scopes it by operation kind.
 */
function productSpaceOperationIdentityKey(identity: ProductSpaceAppIdentity): string {
  return JSON.stringify([
    'product-space-op',
    identity.accountId,
    identity.productSpaceId,
    identity.catalogEntryId,
    identity.artifactInstanceId,
  ])
}

export function identityForProductSpaceApp(
  catalog: AppCatalogCacheEntry,
  app: CatalogApp,
): ProductSpaceAppIdentity {
  if (
    app.organizationId !== catalog.organizationId
    || !app.catalogEntryId
    || !app.artifactInstanceId
    || !app.catalogVersion
    // The RAW authoritative sources and availability are part of the sealed
    // identity contract: an app projected without them (stale cache, foreign
    // fixture) can never produce a provable identity.
    || !app.catalogSources
    || app.catalogSources.length === 0
    || !app.rawAvailability
  ) throw new Error(i18n.t('homeApps.errors.staleContext'))
  return {
    accountId: catalog.accountId,
    productSpaceId: catalog.organizationId,
    catalogRevision: catalog.appConfigVersion,
    catalogEntryId: app.catalogEntryId,
    artifactInstanceId: app.artifactInstanceId,
    versionId: app.catalogVersion.versionId,
    version: app.catalogVersion.version,
    sources: app.catalogSources.map(source => ({
      kind: source.kind,
      name: source.name ?? null,
      circleId: source.circleId ?? null,
    })),
    availability: app.rawAvailability,
  }
}

interface ContextSnapshot {
  contextKey: string
  contextGeneration: number
  catalog: AppCatalogCacheEntry
  syncGeneration?: number
}

/**
 * Projects a validated ProductSpace Catalog into the home App grid view
 * model. Delivery data is deliberately absent: launching requires a fresh
 * resolve-launch grant, so the projection never carries runnable URLs.
 *
 * POO-205 Catalog v2: the directory lists apps AND skills (the built-in apps
 * left the catalog), and an app entry carries `visibility`: `member` rows are
 * the owner-private "我的应用" entries — they stay IN the projected apps (the
 * launch/install/status flows treat them like any other entry) and are ALSO
 * registered in `memberCatalogEntryIds` so the directory projection can split
 * them into their own partition. Published "my apps" are ordinary `space`
 * entries with a `self` source and their owner remembered; the OWNER'S copy
 * of such a row is indexed the same way (C12) so the shared grid never
 * duplicates an app its publisher already sees in the 我的应用 partition.
 */
function mapProductSpaceCatalogToCacheEntry(
  productSpaceId: string,
  accountId: string,
  catalogResult: {
    catalogRevision?: string
    entries: ReadonlyArray<Record<string, unknown>>
    withdrawnEntries?: ReadonlyArray<Record<string, unknown>>
  },
): { catalog: AppCatalogCacheEntry; memberCatalogEntryIds: Record<string, true> } {
  const apps: CatalogApp[] = []
  const withdrawnApps: CatalogApp[] = []
  const memberCatalogEntryIds: Record<string, true> = {}
  const mapEntry = (
    rawEntry: Record<string, unknown>,
    index: number,
    availability: 'available' | 'withdrawn' | 'unavailable',
  ): CatalogApp | null => {
    const entry = rawEntry as {
      kind?: string
      catalogEntryId?: string
      artifactInstanceId?: string
      version?: {
        versionId: string
        version: string
        checksum?: string
      }
      name?: string
      description?: string
      iconUrl?: string
      icon?: { glyph?: unknown; palette?: unknown }
      availability?: string
      sources?: ReadonlyArray<{ kind: string; name?: string }>
      unavailableReason?: string
      permissions?: string[]
      visibility?: string
      ownerAccountId?: string
    }
    if (
      (entry.kind !== 'app' && entry.kind !== 'skill')
      || !entry.catalogEntryId
      || !entry.name
    ) return null
    // POO-205: member-visible app entries are the owner's 我的应用 rows. The
    // schema guarantees an owner account on member entries; an entry that
    // only carries an owner account (visibility absent — a stale projection)
    // is treated as member ONLY when it names THIS account, never another's.
    const isMemberEntry = entry.kind === 'app'
      && (entry.visibility === 'member'
        || (entry.visibility === undefined && entry.ownerAccountId === accountId))
    // C12 (R14): a member-PUBLISHED row is an ordinary `space` entry, but the
    // v2 projection remembers its owner and keeps its `self` source. The
    // owner reads their own app from myapps:list in the 我的应用 partition —
    // it must NOT duplicate into the shared grid — so such rows are indexed
    // alongside member rows and the directory projection splits them out of
    // `entries` the same way.
    const isOwnPublishedEntry = entry.kind === 'app'
      && entry.visibility === 'space'
      && entry.ownerAccountId === accountId
    if ((isMemberEntry || isOwnPublishedEntry) && entry.catalogEntryId) {
      memberCatalogEntryIds[entry.catalogEntryId] = true
    }
    const effectiveAvailability = entry.availability === 'available'
      ? 'available'
      : availability === 'withdrawn'
      ? 'withdrawn'
      : 'unavailable'
    const sourceNames = [...new Set(
      (entry.sources ?? [])
        .map(source => source.name?.trim())
        .filter((name): name is string => Boolean(name)),
    )]
    return {
      id: entry.catalogEntryId,
      catalogEntryId: entry.catalogEntryId,
      artifactInstanceId: entry.artifactInstanceId,
      catalogVersion: entry.version,
      sourceNames,
      unavailableReason: entry.unavailableReason,
      organizationId: productSpaceId,
      name: entry.name,
      description: entry.description ?? '',
      iconUrl: entry.iconUrl,
      // POO-538 (Q13-A): the fixed-library icon spec rides the wire entry
      // verbatim; the renderer's icon library validates the shape (an
      // out-of-library glyph or palette degrades to the letter tile). The
      // raw-entry read is untyped, so widen to the wire truth first — the
      // zod layer upstream guarantees the {glyph,palette} shape when set.
      icon: entry.icon && typeof entry.icon.glyph === 'string' && typeof entry.icon.palette === 'number'
        ? { glyph: entry.icon.glyph, palette: entry.icon.palette }
        : undefined,
      creatorName: sourceNames.join(' · ') || undefined,
      // ProductSpace delivery is intentionally unknown until resolve-launch.
      // It must never be inferred from fixture-only Catalog fields.
      deliveryMode: 'resolve_launch',
      permissions: entry.permissions,
      // POO-70 H1: this is the useAppCatalog INDEX projection (position in
      // the authoritative Catalog entries array), NOT a server DTO field.
      // Directory ordering must default to authoritative Catalog entry
      // order; any other ordering may only use fields that actually exist.
      sortOrder: index,
      availability: effectiveAvailability,
      // RAW authoritative sources + availability, sealed into operation
      // identities. The effective `availability` above is a lossy UI
      // projection ('blocked' collapses into 'unavailable') and the
      // `sourceNames` above is a deduped display projection — neither may be
      // used to seal an identity.
      catalogSources: (entry.sources ?? []).map(source => ({ ...source })),
      rawAvailability: entry.availability === 'available' || entry.availability === 'unavailable' || entry.availability === 'blocked'
        ? entry.availability
        : availability === 'withdrawn' ? 'withdrawn' : 'unavailable',
    }
  }
  for (const [index, rawEntry] of catalogResult.entries.entries()) {
    const app = mapEntry(rawEntry, index, 'available')
    if (app) apps.push(app)
  }
  for (const [index, rawEntry] of (catalogResult.withdrawnEntries ?? []).entries()) {
    const app = mapEntry(rawEntry, apps.length + index, 'withdrawn')
    if (app) withdrawnApps.push(app)
  }
  return {
    catalog: {
      accountId,
      organizationId: productSpaceId,
      appConfigVersion: catalogResult.catalogRevision ?? '',
      authorizationStatus: 'authorized',
      syncedAt: Date.now(),
      apps,
      trustedReleases: {},
      warnings: [],
      withdrawnApps,
    },
    memberCatalogEntryIds,
  }
}

/**
 * The full live surface of one `useAppCatalog` instance. POO-70 H1's
 * MemberCatalogProvider holds EXACTLY ONE instance per ProductSpace context;
 * this type is the injection contract for the H2 extraction transition
 * (HomePage may inject its existing instance instead of the provider
 * creating a second one).
 */
export type AppCatalogInstance = ReturnType<typeof useAppCatalog>

export function useAppCatalog() {
  const productSpace = useOptionalProductSpaceContext()
  const catalogContextKey = productSpace?.productSpaceContextKey ?? null
  const [state, setState] = useState<AppCatalogState>({
    catalog: null,
    loading: Boolean(productSpace),
    refreshing: false,
    warningCode: null,
    errorCode: null,
    statusErrorCode: null,
    statusErrorScopeKeys: {},
    statusLoadingScopeKeys: {},
    accessMode: null,
    statuses: {},
    installStates: {},
    installStatesLoaded: false,
    creatorCircles: [],
    memberCatalogEntryIds: {},
    host: null,
  })
  const catalogRef = useRef<AppCatalogCacheEntry | null>(null)
  const revokedContextRef = useRef<{ key: string } | null>(null)
  const contextRecoveryRef = useRef<{ revocation: { key: string }; promise: Promise<boolean> } | null>(null)
  const contextKeyRef = useRef<string | null>(catalogContextKey)
  contextKeyRef.current = catalogContextKey
  const knownCatalogRevisionRef = useRef<string | null>(null)
  // Context generation invalidates lifecycle results only when account/org
  // authorization changes. Sync generation is intentionally separate so an
  // ordinary same-context Catalog refresh cannot discard a successful start.
  const contextGenerationRef = useRef(0)
  const syncGenerationRef = useRef(0)
  const operationsRef = useRef(new Map<string, Promise<unknown>>())
  const cancellationOperationsRef = useRef(new Map<string, Promise<void>>())
  const lifecycleActionGenerationRef = useRef(new Map<string, number>())
  const statusReadGenerationRef = useRef(new Map<string, number>())
  const busyStatusPollerRef = useRef<BusyStatusPoller | null>(null)

  const isCurrentSnapshot = useCallback((snapshot: ContextSnapshot): boolean => (
    contextKeyRef.current === snapshot.contextKey
    && contextGenerationRef.current === snapshot.contextGeneration
    && (
      snapshot.syncGeneration === undefined
      || syncGenerationRef.current === snapshot.syncGeneration
    )
    && catalogRef.current?.accountId === snapshot.catalog.accountId
    && catalogRef.current?.organizationId === snapshot.catalog.organizationId
  ), [])

  const currentSnapshotForApp = useCallback((app: CatalogApp): ContextSnapshot => {
    const catalog = catalogRef.current
    if (
      !catalogContextKey
      || !catalog
      || catalog.accountId !== productSpace?.accountId
      || app.organizationId !== catalog.organizationId
    ) {
      throw new Error(i18n.t('homeApps.errors.staleContext'))
    }
    return {
      contextKey: catalogContextKey,
      contextGeneration: contextGenerationRef.current,
      catalog,
    }
  }, [productSpace?.accountId, catalogContextKey])

  const scopeForApp = useCallback((app: CatalogApp): CatalogLocalAppScope => (
    scopeForCatalogApp(currentSnapshotForApp(app).catalog, app)
  ), [currentSnapshotForApp])

  const scopeKeyForApp = useCallback((app: CatalogApp): string => (
    createLocalAppScopeKey(scopeForApp(app))
  ), [scopeForApp])

  /**
   * Collision-free STABLE identity key for UI selection and home quick-entry
   * persistence: account + productSpace + catalogEntryId + artifact
   * instance. Deliberately SEPARATE from the runtime scope key above (which
   * carries only one catalogAppId slot): a catalogEntryId reused across
   * artifact instances must keep its live row, withdrawn row, inspector
   * selection, and quick-entry slot independent.
   */
  const uiIdentityKeyForApp = useCallback((app: CatalogApp): string => {
    const catalog = currentSnapshotForApp(app).catalog
    if (!app.catalogEntryId || !app.artifactInstanceId) {
      throw new Error(i18n.t('homeApps.errors.staleContext'))
    }
    return JSON.stringify([
      'product-space-ui',
      catalog.accountId,
      catalog.organizationId,
      app.catalogEntryId,
      app.artifactInstanceId,
    ])
  }, [currentSnapshotForApp])

  const refreshProductSpaceInstallStates = useCallback(async (
    apps: CatalogApp[],
    suppliedSnapshot?: ContextSnapshot,
  ) => {
    const catalog = suppliedSnapshot?.catalog ?? catalogRef.current
    const contextKey = suppliedSnapshot?.contextKey ?? contextKeyRef.current
    if (!catalog || !contextKey) return
    const snapshot = suppliedSnapshot ?? {
      contextKey,
      contextGeneration: contextGenerationRef.current,
      catalog,
    }
    if (!isCurrentSnapshot(snapshot)) return
    try {
      // Installation state is secondary to Catalog visibility. A malformed
      // or stale identity fails this cache read closed without turning a
      // successfully loaded Catalog into a page-level failure.
      const activeIdentities: ProductSpaceAppIdentity[] = []
      const withdrawnIdentities: ProductSpaceAppIdentity[] = []
      for (const app of apps) {
        if (app.availability === 'withdrawn') {
          // A withdrawn tombstone is no longer in the fresh Catalog, so the
          // authoritative-tuple channel would fail the whole batch closed.
          // Its retained local installation is read through the restricted
          // withdrawn-management identity (artifact instance scope) instead;
          // an identity that cannot be built is skipped, never fatal.
          try {
            withdrawnIdentities.push(identityForProductSpaceApp(catalog, app))
          } catch {
            continue
          }
          continue
        }
        activeIdentities.push(identityForProductSpaceApp(catalog, app))
      }
      if (activeIdentities.length === 0 && withdrawnIdentities.length === 0) {
        setState(current => ({ ...current, installStates: {}, installStatesLoaded: true }))
        return
      }
      const [activeStates, withdrawnStates] = await Promise.all([
        activeIdentities.length > 0
          ? window.electronAPI.localApps.getProductSpaceInstallStates(activeIdentities)
          : Promise.resolve([]),
        withdrawnIdentities.length > 0
          ? window.electronAPI.localApps.getProductSpaceWithdrawnInstallStates(withdrawnIdentities)
          : Promise.resolve([]),
      ])
      if (!isCurrentSnapshot(snapshot)) return
      const states = [...activeStates, ...withdrawnStates]
      // Keyed by the STABLE Catalog UI identity (accountId + productSpaceId +
      // catalogEntryId + artifactInstanceId): the runtime scope
      // (artifactInstanceId alone) aliases two Catalog identities after a
      // legal cross-version reissue (entry-new live + entry-old withdrawn
      // sharing artifact-X), which would collide requested rows and fail the
      // whole reconciliation.
      const identityKey = (identity: ProductSpaceAppIdentity): string => (
        productSpaceUiIdentityKey(
          identity.accountId,
          identity.productSpaceId,
          identity.catalogEntryId,
          identity.artifactInstanceId,
        )
      )
      const requested = new Map<string, ProductSpaceAppIdentity>()
      for (const identity of withdrawnIdentities) {
        requested.set(identityKey(identity), identity)
      }
      // A live entry always wins its identity key over a withdrawn one.
      for (const identity of activeIdentities) {
        requested.set(identityKey(identity), identity)
      }
      const next: Record<string, ProductSpaceAppInstallState> = {}
      for (const installState of states) {
        const expected = requested.get(identityKey(installState.app))
        if (!expected || !sameProductSpaceAppIdentity(expected, installState.app)) {
          throw new Error(i18n.t('homeApps.errors.staleContext'))
        }
        next[identityKey(installState.app)] = installState
      }
      if (Object.keys(next).length !== requested.size) {
        throw new Error(i18n.t('homeApps.errors.staleContext'))
      }
      setState(current => isCurrentSnapshot(snapshot)
        ? { ...current, installStates: next, installStatesLoaded: true }
        : current)
    } catch {
      if (isCurrentSnapshot(snapshot)) {
        // POO-539 (M18/S9): a failed probe must NOT read as "nothing
        // installed" — the loaded gate stays closed so withdrawn stubs keep
        // their retention until the probe answers.
        setState(current => ({ ...current, installStates: {}, installStatesLoaded: false }))
      }
    }
  }, [isCurrentSnapshot])

  const refreshRuntimeStatuses = useCallback(async (
    apps?: CatalogApp[],
    busyScopeKeys?: ReadonlySet<string>,
    suppliedSnapshot?: ContextSnapshot,
    refreshMode: 'replace' | 'merge' = (
      apps === undefined && busyScopeKeys === undefined ? 'replace' : 'merge'
    ),
    commitGuard?: () => boolean,
  ) => {
    const catalog = suppliedSnapshot?.catalog ?? catalogRef.current
    const contextKey = suppliedSnapshot?.contextKey ?? contextKeyRef.current
    if (!catalog || !contextKey) {
      if (refreshMode === 'replace') {
        setState(current => ({
          ...current,
          statuses: {},
          statusErrorCode: null,
          statusErrorScopeKeys: {},
          statusLoadingScopeKeys: {},
        }))
      }
      return
    }
    const snapshot: ContextSnapshot = suppliedSnapshot ?? {
      contextKey,
      contextGeneration: contextGenerationRef.current,
      catalog,
    }
    if (!isCurrentSnapshot(snapshot) || (commitGuard && !commitGuard())) return

    const selectedApps = selectRuntimeStatusApps(
      apps ?? getAppCatalogApps(catalog),
      busyScopeKeys,
      app => createLocalAppScopeKey(scopeForCatalogApp(catalog, app)),
    )
    if (selectedApps.length === 0) {
      if (
        refreshMode === 'replace'
        && isCurrentSnapshot(snapshot)
        && (!commitGuard || commitGuard())
      ) {
        setState(current => ({
          ...current,
          statuses: {},
          statusErrorCode: null,
          statusErrorScopeKeys: {},
          statusLoadingScopeKeys: {},
        }))
      }
      return
    }

    const scopes = selectedApps.map(app => scopeForCatalogApp(catalog, app))
    const requestedScopeKeys = new Set(scopes.map(createLocalAppScopeKey))
    // Every source of runtime status (full sync, lifecycle finally, and busy
    // polling) shares this per-scope generation. A newer read permanently
    // fences an older snapshot even when their batches or sources differ.
    const statusReadGenerations = new Map<string, number>()
    for (const scopeKey of requestedScopeKeys) {
      const next = (statusReadGenerationRef.current.get(scopeKey) ?? 0) + 1
      statusReadGenerationRef.current.set(scopeKey, next)
      statusReadGenerations.set(scopeKey, next)
    }
    const successfulStatuses = new Map<string, LocalAppRuntimeStatus>()
    const failedScopeKeys = new Set<string>()
    for (let offset = 0; offset < scopes.length; offset += CATALOG_RUNTIME_STATUS_LIMIT) {
      const batch = scopes.slice(offset, offset + CATALOG_RUNTIME_STATUS_LIMIT)
      const requestedKeys = new Set(batch.map(createLocalAppScopeKey))
      try {
        const statuses = await window.electronAPI.localApps.getRuntimeStatuses({
          scopes: batch,
        })
        for (const status of statuses) {
          const scope = status.scope
          if (!scope || scope.kind !== 'catalog') {
            throw new Error(i18n.t('homeApps.errors.staleContext'))
          }
          const scopeKey = createLocalAppScopeKey(scope)
          if (!requestedKeys.has(scopeKey)) {
            throw new Error(i18n.t('homeApps.errors.staleContext'))
          }
          successfulStatuses.set(scopeKey, status)
        }
        for (const scopeKey of requestedKeys) {
          if (!successfulStatuses.has(scopeKey)) failedScopeKeys.add(scopeKey)
        }
      } catch {
        for (const scopeKey of requestedKeys) failedScopeKeys.add(scopeKey)
      }
    }
    if (!isCurrentSnapshot(snapshot) || (commitGuard && !commitGuard())) return

    setState(current => {
      if (!isCurrentSnapshot(snapshot) || (commitGuard && !commitGuard())) {
        return current
      }
      const latestRequestedScopeKeys = new Set([...requestedScopeKeys]
        .filter(scopeKey => (
          statusReadGenerationRef.current.get(scopeKey)
          === statusReadGenerations.get(scopeKey)
        )))
      if (latestRequestedScopeKeys.size === 0) return current
      const nextStatuses: Record<string, LocalAppRuntimeStatus> = (
        refreshMode === 'merge'
          ? { ...current.statuses }
          : Object.fromEntries([...requestedScopeKeys]
            .filter(scopeKey => !latestRequestedScopeKeys.has(scopeKey))
            .flatMap(scopeKey => {
              const status = current.statuses[scopeKey]
              return status ? [[scopeKey, status]] : []
            }))
      )
      for (const [scopeKey, status] of successfulStatuses) {
        if (!latestRequestedScopeKeys.has(scopeKey)) continue
        nextStatuses[scopeKey] = status
      }
      for (const scopeKey of failedScopeKeys) {
        if (!latestRequestedScopeKeys.has(scopeKey)) continue
        const previousStatus = current.statuses[scopeKey]
        if (previousStatus) {
          // A later 10,000-item chunk may fail after earlier chunks succeeded.
          // Preserve the last known value per failed scope instead of replacing
          // installed withdrawn apps with an invented not-installed status.
          nextStatuses[scopeKey] = previousStatus
        }
      }
      const nextStatusErrorScopeKeys: Record<string, true> = (
        refreshMode === 'merge'
          ? { ...current.statusErrorScopeKeys }
          : Object.fromEntries([...requestedScopeKeys]
            .filter(scopeKey => !latestRequestedScopeKeys.has(scopeKey))
            .flatMap(scopeKey => (
              current.statusErrorScopeKeys[scopeKey]
                ? [[scopeKey, true as const]]
                : []
            )))
      )
      const nextStatusLoadingScopeKeys = {
        ...current.statusLoadingScopeKeys,
      }
      for (const scopeKey of requestedScopeKeys) {
        if (latestRequestedScopeKeys.has(scopeKey)) {
          delete nextStatusLoadingScopeKeys[scopeKey]
        }
      }
      for (const scopeKey of successfulStatuses.keys()) {
        if (!latestRequestedScopeKeys.has(scopeKey)) continue
        delete nextStatusErrorScopeKeys[scopeKey]
      }
      for (const scopeKey of failedScopeKeys) {
        if (!latestRequestedScopeKeys.has(scopeKey)) continue
        nextStatusErrorScopeKeys[scopeKey] = true
      }
      const hasStatusErrors = Object.keys(nextStatusErrorScopeKeys).length > 0
      return {
        ...current,
        statuses: nextStatuses,
        statusErrorCode: hasStatusErrors ? 'status_read_failed' : null,
        statusErrorScopeKeys: nextStatusErrorScopeKeys,
        statusLoadingScopeKeys: nextStatusLoadingScopeKeys,
      }
    })
  }, [isCurrentSnapshot])

  const sync = useCallback(async (force = false) => {
    if (
      !productSpace
      || !catalogContextKey
      || !productSpace.activeProductSpaceId
    ) {
      catalogRef.current = null
      setState(current => ({
        ...current,
        catalog: null,
        loading: false,
        refreshing: false,
        warningCode: null,
        errorCode: null,
        statusErrorCode: null,
        statusErrorScopeKeys: {},
        statusLoadingScopeKeys: {},
        accessMode: null,
        statuses: {},
        installStates: {},
        installStatesLoaded: false,
        creatorCircles: [],
        memberCatalogEntryIds: {},
      }))
      return
    }
    const syncGeneration = ++syncGenerationRef.current
    const contextGeneration = contextGenerationRef.current
    const contextKey = catalogContextKey
    setState(current => ({
      ...current,
      loading: !current.catalog,
      refreshing: Boolean(current.catalog),
      errorCode: null,
    }))
    try {
      // Unified ProductSpace Catalog (S01). The response was already parsed
      // against the shared ProductSpace schema at the server boundary; a
      // catalog for another space is rejected there and never hydrated here.
      // The legacy Organization Catalog is not consulted as a fallback.
      let catalogResult = await window.electronAPI.productSpaceGetCatalog(
        productSpace.activeProductSpaceId,
        force ? undefined : knownCatalogRevisionRef.current ?? undefined,
      )
      for (
        let retry = 0;
        !catalogResult.success
          && catalogResult.errorCode === 'REQUEST_SUPERSEDED'
          && retry < CATALOG_SYNC_SUPERSEDED_RETRY_LIMIT;
        retry += 1
      ) {
        if (
          syncGeneration !== syncGenerationRef.current
          || contextGeneration !== contextGenerationRef.current
          || contextKeyRef.current !== contextKey
        ) return
        catalogResult = await window.electronAPI.productSpaceGetCatalog(
          productSpace.activeProductSpaceId,
          force ? undefined : knownCatalogRevisionRef.current ?? undefined,
        )
      }
      if (
        syncGeneration !== syncGenerationRef.current
        || contextGeneration !== contextGenerationRef.current
        || contextKeyRef.current !== contextKey
      ) return
      if (!catalogResult.success) {
        // PC-F11: a contract-incompatible Catalog is never a local load
        // error — it goes through the global contract channel.
        if (isProductSpaceContractUnsupported(catalogResult)) {
          reportProductSpaceContractFailure({
            errorCode: 'product_space_contract_unsupported',
            source: 'catalog',
          })
          return
        }
        emitAdminCatalogSessionAuthFailure(catalogResult)
        const failureCode = catalogResult.errorCode || 'request_failed'
        // Authorization loss keeps a denied catalog tombstone: visible for
        // explanation, never launchable. A returned denied snapshot is
        // authoritative even alongside a transient network error.
        const hasDeniedSnapshot = catalogResult.accessMode === 'denied'
          && 'catalog' in catalogResult
          && Boolean(catalogResult.catalog)
        if (hasDeniedSnapshot || isCatalogAccessDenied(failureCode, catalogResult.status)) {
          revokedContextRef.current = { key: contextKey }
          const deniedContextGeneration = ++contextGenerationRef.current
          const deniedSnapshot = catalogResult.accessMode === 'denied'
            && 'catalog' in catalogResult
            && catalogResult.catalog
            ? catalogResult.catalog
            : null
          const deniedCatalog = deniedSnapshot
            ?? (catalogRef.current
              ? markAppCatalogAccessDenied(catalogRef.current)
              : null)
          catalogRef.current = deniedCatalog
          setState(current => ({
            ...current,
            catalog: deniedCatalog,
            loading: false,
            refreshing: false,
            warningCode: null,
            errorCode: failureCode,
            statusLoadingScopeKeys: {},
            accessMode: 'denied',
            installStates: {},
            installStatesLoaded: false,
            creatorCircles: [],
            memberCatalogEntryIds: {},
          }))
          if (deniedCatalog) {
            await refreshRuntimeStatuses(
              getAppCatalogApps(deniedCatalog),
              undefined,
              {
                contextKey,
                contextGeneration: deniedContextGeneration,
                catalog: deniedCatalog,
              },
              'replace',
            )
          }
          return
        }
        setState(current => ({
          ...current,
          loading: false,
          refreshing: false,
          errorCode: failureCode,
          accessMode: catalogRef.current ? 'offline' : null,
          // A failed refresh invalidates stale circle relations (fail-closed):
          // the relation entry must not re-echo the previous Catalog.
          creatorCircles: [],
          memberCatalogEntryIds: {},
        }))
        return
      }
      const revocation = revokedContextRef.current
      if (revocation?.key === contextKey) {
        // A successful data read is not a committed Main context. Keep the
        // denied projection until its trusted recovery transaction finishes.
        let recovered = false
        if ((catalogResult.accessMode ?? 'online') === 'online' && !catalogResult.notModified) {
          let recovery = contextRecoveryRef.current
          if (!recovery || recovery.revocation !== revocation) {
            recovery = { revocation, promise: Promise.resolve()
              .then(() => productSpace.onRecoverActiveProductSpace?.() ?? false)
              .catch(() => false) }
            contextRecoveryRef.current = recovery
          }
          recovered = await recovery.promise
          if (contextRecoveryRef.current === recovery) contextRecoveryRef.current = null
        }
        // Recovery can change the provider version and start a fresh sync.
        // Clear only this scope's marker; the newer sync shares its promise.
        if (recovered && revokedContextRef.current === revocation) revokedContextRef.current = null
        if (syncGeneration !== syncGenerationRef.current
          || contextGeneration !== contextGenerationRef.current
          || contextKeyRef.current !== contextKey) return
        if (!recovered) {
          setState(current => ({ ...current, loading: false, refreshing: false,
            errorCode: 'PRODUCT_SPACE_CONTEXT_REQUIRED', accessMode: 'denied' }))
          return
        }
      }
      if (catalogResult.notModified && catalogRef.current) {
        setState(current => ({
          ...current,
          loading: false,
          refreshing: false,
          errorCode: null,
          accessMode: 'offline',
        }))
        return
      }
      const projection = mapProductSpaceCatalogToCacheEntry(
        productSpace.activeProductSpaceId,
        productSpace.accountId,
        catalogResult,
      )
      const result = {
        catalog: projection.catalog,
        memberCatalogEntryIds: projection.memberCatalogEntryIds,
        accessMode: catalogResult.accessMode ?? 'online',
        warningCode: catalogResult.warningCode ?? null,
      }
      // Withdrawn tombstones are NOT diffed renderer-side: Main records the
      // verified Catalog into its persisted authority and emits credential-
      // stripped tombstones (catalogResult.withdrawnEntries) that survive
      // renderer restarts. mapProductSpaceCatalogToCacheEntry has already
      // projected them into withdrawnApps.
      // REQ-022: creator_circle sources of the active space's Catalog are
      // the account's visible CreatorCircle relations.
      const creatorCircles = selectCreatorCircleRelations(catalogResult.entries)
      knownCatalogRevisionRef.current = result.catalog.appConfigVersion
      catalogRef.current = result.catalog
      const snapshot: ContextSnapshot = {
        contextKey,
        contextGeneration,
        catalog: result.catalog,
        syncGeneration,
      }
      setState(current => {
        const sameCatalogContext = (
          current.catalog?.accountId === result.catalog.accountId
          && current.catalog.organizationId === result.catalog.organizationId
        )
        const knownStatuses = sameCatalogContext ? current.statuses : {}
        const knownStatusErrors = sameCatalogContext
          ? current.statusErrorScopeKeys
          : {}
        const statusLoadingScopeKeys: Record<string, true> = {}
        for (const app of getAppCatalogApps(result.catalog)) {
          if (app.deliveryMode !== 'local_bundle') continue
          const scopeKey = createLocalAppScopeKey(
            scopeForCatalogApp(result.catalog, app),
          )
          if (!knownStatuses[scopeKey] && !knownStatusErrors[scopeKey]) {
            statusLoadingScopeKeys[scopeKey] = true
          }
        }
        return {
          ...current,
          catalog: result.catalog,
          loading: false,
          refreshing: false,
          warningCode: result.warningCode ?? null,
          errorCode: null,
          accessMode: result.accessMode,
          statusLoadingScopeKeys,
          // POO-539 (M18/S9): the fresh catalog's install probe has not run
          // yet — close the loaded gate so the withdrawn-stub filter never
          // reads the PREVIOUS context's states (or an empty map) as the new
          // catalog's install facts. refreshProductSpaceInstallStates opens
          // it again when its snapshot commits.
          installStatesLoaded: false,
          creatorCircles,
          memberCatalogEntryIds: result.memberCatalogEntryIds,
        }
      })
      await refreshRuntimeStatuses(
        getAppCatalogApps(result.catalog),
        undefined,
        snapshot,
        'replace',
      )
      await refreshProductSpaceInstallStates(getAppCatalogApps(result.catalog), snapshot)
    } catch (error) {
      if (
        syncGeneration !== syncGenerationRef.current
        || contextGeneration !== contextGenerationRef.current
        || contextKeyRef.current !== contextKey
      ) return
      const errorCode = getHomeAppErrorCode(error) ?? 'request_failed'
      if (isCatalogAccessDenied(errorCode)) {
        revokedContextRef.current = { key: contextKey }
        const deniedContextGeneration = ++contextGenerationRef.current
        const deniedCatalog = catalogRef.current
          ? markCatalogAccessDenied(catalogRef.current)
          : null
        catalogRef.current = deniedCatalog
        setState(current => ({
          ...current,
          catalog: deniedCatalog,
          loading: false,
          refreshing: false,
          warningCode: null,
          errorCode,
          statusLoadingScopeKeys: {},
          accessMode: 'denied',
          installStates: {},
          installStatesLoaded: false,
          creatorCircles: [],
          memberCatalogEntryIds: {},
        }))
        if (deniedCatalog) {
          await refreshRuntimeStatuses(
            getAppCatalogApps(deniedCatalog),
            undefined,
            {
              contextKey,
              contextGeneration: deniedContextGeneration,
              catalog: deniedCatalog,
            },
            'replace',
          )
        }
      } else {
        setState(current => ({
          ...current,
          loading: false,
          refreshing: false,
          errorCode,
          accessMode: catalogRef.current ? 'offline' : null,
          creatorCircles: [],
          memberCatalogEntryIds: {},
        }))
      }
    }
  }, [
    productSpace,
    catalogContextKey,
    refreshProductSpaceInstallStates,
    refreshRuntimeStatuses,
  ])

  useEffect(() => {
    let cancelled = false
    void window.electronAPI.localApps.getHostInfo()
      .then(host => {
        if (!cancelled) setState(current => ({ ...current, host }))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    contextGenerationRef.current += 1
    syncGenerationRef.current += 1
    operationsRef.current.clear()
    cancellationOperationsRef.current.clear()
    lifecycleActionGenerationRef.current.clear()
    statusReadGenerationRef.current.clear()
    catalogRef.current = null
    knownCatalogRevisionRef.current = null
    setState(current => ({
      ...current,
      catalog: null,
      loading: Boolean(catalogContextKey),
      refreshing: false,
      warningCode: null,
      errorCode: null,
      statusErrorCode: null,
      statusErrorScopeKeys: {},
      statusLoadingScopeKeys: {},
      accessMode: null,
      statuses: {},
      installStates: {},
      installStatesLoaded: false,
      creatorCircles: [],
      memberCatalogEntryIds: {},
    }))
    void sync()
    return () => {
      contextGenerationRef.current += 1
      syncGenerationRef.current += 1
    }
  }, [catalogContextKey, sync])

  const busyScopes = useMemo(() => Object.entries(state.statuses)
    .filter(([, status]) => (
      status.status === 'downloading'
      || status.status === 'installing'
      || status.status === 'starting'
      || status.installationStatus !== undefined
    ))
    // The 500ms loop is only for a bounded active set. Full Catalog state is
    // loaded once or after operations, never polled item-by-item.
    .slice(0, BUSY_RUNTIME_STATUS_LIMIT)
    .flatMap(([scopeKey, status]) => (
      status.scope?.kind === 'catalog'
        ? [{ scopeKey, scope: status.scope }]
        : []
    )), [state.statuses])
  const busyScopesSignature = JSON.stringify(busyScopes)

  useEffect(() => {
    const poller = createBusyStatusPoller()
    busyStatusPollerRef.current = poller
    return () => {
      if (busyStatusPollerRef.current === poller) {
        busyStatusPollerRef.current = null
      }
      poller.stop()
    }
  }, [])

  useEffect(() => {
    const selected = JSON.parse(busyScopesSignature) as Array<{
      scopeKey: string
      scope: CatalogLocalAppScope
    }>
    const poller = busyStatusPollerRef.current
    if (selected.length === 0) {
      poller?.replace(null)
      return
    }
    const busyKeys = new Set(selected.map(item => item.scopeKey))
    // Replacing the task advances the poller's loop generation. The shared
    // in-flight slot prevents overlapping 500ms reads even when this busy set
    // changes while the previous request is still pending.
    poller?.replace(request => refreshRuntimeStatuses(
      undefined,
      busyKeys,
      undefined,
      'merge',
      request.isCurrent,
    ))
    return () => poller?.replace(null)
  }, [busyScopesSignature, refreshRuntimeStatuses])

  const runExclusive = useCallback(<T,>(
    scopeKey: string,
    operationKind: 'install' | 'start' | 'stop' | 'uninstall',
    operation: () => Promise<T>,
  ): Promise<T> => {
    // Only identical lifecycle commands are single-flight. A stop must remain
    // able to cross an entered start so the main process can serialize and
    // stop the process as soon as startup completes.
    const operationKey = JSON.stringify([scopeKey, operationKind])
    const existing = operationsRef.current.get(operationKey) as
      | Promise<T>
      | undefined
    if (existing) return existing
    const promise = operation().finally(() => {
      if (operationsRef.current.get(operationKey) === promise) {
        operationsRef.current.delete(operationKey)
      }
    })
    operationsRef.current.set(operationKey, promise)
    return promise
  }, [])

  const runCancellationExclusive = useCallback((
    scopeKey: string,
    operation: () => Promise<void>,
  ): Promise<void> => {
    const existing = cancellationOperationsRef.current.get(scopeKey)
    if (existing) return existing
    const promise = operation().finally(() => {
      if (cancellationOperationsRef.current.get(scopeKey) === promise) {
        cancellationOperationsRef.current.delete(scopeKey)
      }
    })
    cancellationOperationsRef.current.set(scopeKey, promise)
    return promise
  }, [])

  const requireCurrent = useCallback((snapshot: ContextSnapshot) => {
    if (!isCurrentSnapshot(snapshot)) {
      throw new Error(i18n.t('homeApps.errors.staleContext'))
    }
  }, [isCurrentSnapshot])

  const advanceLifecycleActionGeneration = useCallback((scopeKey: string) => {
    const next = (lifecycleActionGenerationRef.current.get(scopeKey) ?? 0) + 1
    lifecycleActionGenerationRef.current.set(scopeKey, next)
    return next
  }, [])

  const isCurrentLifecycleAction = useCallback((
    scopeKey: string,
    generation: number,
  ) => (
    (lifecycleActionGenerationRef.current.get(scopeKey) ?? 0) === generation
  ), [])

  const requireCurrentLifecycleAction = useCallback((
    scopeKey: string,
    generation: number,
  ) => {
    if (!isCurrentLifecycleAction(scopeKey, generation)) {
      throw new Error(i18n.t('homeApps.errors.staleContext'))
    }
  }, [isCurrentLifecycleAction])

  const install = useCallback((
    app: CatalogApp,
    confirmedAppConfigVersion: string,
  ) => {
    const snapshot = currentSnapshotForApp(app)
    const scope = scopeForCatalogApp(snapshot.catalog, app)
    const scopeKey = createLocalAppScopeKey(scope)
    return runExclusive(scopeKey, 'install', async () => {
      const release = app.currentRelease
      if (!release || !state.host) {
        throw new Error(i18n.t('homeApps.errors.releaseUnavailable'))
      }
      if (!normalizeCatalogSemVer(release.version)) {
        throw new Error(i18n.t('homeApps.errors.invalidVersion'))
      }
      if (state.accessMode !== 'online') {
        throw new Error(i18n.t('homeApps.errors.offlineInstall'))
      }
      if (app.availability !== 'available') {
        throw new Error(i18n.t('homeApps.errors.unavailable'))
      }
      requireCurrent(snapshot)
      setState(current => ({
        ...current,
        statuses: {
          ...current.statuses,
          [scopeKey]: {
            appId: app.id,
            scope,
            status: 'downloading',
            progress: {
              phase: 'downloading',
              bytesDownloaded: 0,
              sizeBytes: release.sizeBytes,
              percent: 0,
            },
          },
        },
      }))
      try {
        await window.electronAPI.localApps.install({
          scope,
          appConfigVersion: confirmedAppConfigVersion,
          permissions: normalizeLocalAppPermissions(app.permissions),
          release: {
            version: release.version,
            runtime: release.runtime,
            checksum: release.checksum,
            sizeBytes: release.sizeBytes,
            platform: release.platform ?? null,
            arch: release.arch ?? null,
          },
        })
        requireCurrent(snapshot)
      } catch (error) {
        if (
          getHomeAppErrorCode(error) === 'RELEASE_CHANGED'
          && isCurrentSnapshot(snapshot)
        ) {
          await sync(true)
        }
        throw error
      } finally {
        if (isCurrentSnapshot(snapshot)) {
          await refreshRuntimeStatuses([app], undefined, snapshot, 'merge')
        }
      }
    })
  }, [
    currentSnapshotForApp,
    isCurrentSnapshot,
    refreshRuntimeStatuses,
    requireCurrent,
    runExclusive,
    state.accessMode,
    state.host,
    sync,
  ])

  const start = useCallback((app: CatalogApp): Promise<LocalAppStartResult> => {
    const snapshot = currentSnapshotForApp(app)
    const scope = scopeForCatalogApp(snapshot.catalog, app)
    const scopeKey = createLocalAppScopeKey(scope)
    return runExclusive(scopeKey, 'start', async () => {
      const lifecycleActionGeneration = (
        lifecycleActionGenerationRef.current.get(scopeKey) ?? 0
      )
      if (app.availability !== 'available') {
        throw new Error(i18n.t('homeApps.errors.unavailable'))
      }
      if (state.accessMode !== 'online') {
        throw new Error(i18n.t('homeApps.errors.offlineInstall'))
      }
      requireCurrent(snapshot)
      setState(current => ({
        ...current,
        statuses: {
          ...current.statuses,
          [scopeKey]: {
            ...(current.statuses[scopeKey] ?? { appId: app.id, scope }),
            status: 'starting',
          },
        },
      }))
      let result: LocalAppStartResult | undefined
      try {
        result = unwrapLocalAppAdmission(await window.electronAPI.localApps.start(scope))
        requireCurrent(snapshot)
        // STOP/UNINSTALL are newer user intent for this exact scope. A late
        // START may refresh diagnostics, but its URL must not escape to HomePage.
        requireCurrentLifecycleAction(scopeKey, lifecycleActionGeneration)
      } finally {
        if (
          isCurrentSnapshot(snapshot)
          && isCurrentLifecycleAction(scopeKey, lifecycleActionGeneration)
        ) {
          await refreshRuntimeStatuses([app], undefined, snapshot, 'merge')
        }
      }
      requireCurrent(snapshot)
      requireCurrentLifecycleAction(scopeKey, lifecycleActionGeneration)
      return result!
    })
  }, [
    currentSnapshotForApp,
    isCurrentLifecycleAction,
    isCurrentSnapshot,
    refreshRuntimeStatuses,
    requireCurrent,
    requireCurrentLifecycleAction,
    runExclusive,
    state.accessMode,
  ])

  const stop = useCallback((app: CatalogApp) => {
    const snapshot = currentSnapshotForApp(app)
    const scope = scopeForCatalogApp(snapshot.catalog, app)
    const scopeKey = createLocalAppScopeKey(scope)
    advanceLifecycleActionGeneration(scopeKey)
    return runExclusive(scopeKey, 'stop', async () => {
      await window.electronAPI.localApps.stop(scope)
      requireCurrent(snapshot)
      await refreshRuntimeStatuses([app], undefined, snapshot, 'merge')
    })
  }, [
    advanceLifecycleActionGeneration,
    currentSnapshotForApp,
    refreshRuntimeStatuses,
    requireCurrent,
    runExclusive,
  ])

  const uninstall = useCallback((app: CatalogApp, preserveData: boolean) => {
    const snapshot = currentSnapshotForApp(app)
    const scope = scopeForCatalogApp(snapshot.catalog, app)
    const scopeKey = createLocalAppScopeKey(scope)
    advanceLifecycleActionGeneration(scopeKey)
    return runExclusive(scopeKey, 'uninstall', async () => {
      await window.electronAPI.localApps.uninstall(scope, { preserveData })
      requireCurrent(snapshot)
      await refreshRuntimeStatuses([app], undefined, snapshot, 'merge')
    })
  }, [
    advanceLifecycleActionGeneration,
    currentSnapshotForApp,
    refreshRuntimeStatuses,
    requireCurrent,
    runExclusive,
  ])

  const cancelInstall = useCallback((app: CatalogApp) => {
    const snapshot = currentSnapshotForApp(app)
    const scope = scopeForCatalogApp(snapshot.catalog, app)
    const scopeKey = createLocalAppScopeKey(scope)
    return runCancellationExclusive(scopeKey, async () => {
      await window.electronAPI.localApps.cancelInstall(scope)
      requireCurrent(snapshot)
      await refreshRuntimeStatuses([app], undefined, snapshot, 'merge')
    })
  }, [
    currentSnapshotForApp,
    refreshRuntimeStatuses,
    requireCurrent,
    runCancellationExclusive,
  ])

  const getLogs = useCallback(async (app: CatalogApp) => {
    const snapshot = currentSnapshotForApp(app)
    const admittedWithDeliveryAccess = (
      app.availability === undefined
      || app.availability === 'available'
    )
    const result = await window.electronAPI.localApps.getLogs(
      scopeForCatalogApp(snapshot.catalog, app),
      { tail: 300 },
    )
    requireCurrent(snapshot)
    const currentApp = catalogRef.current
      ? getAppCatalogApps(catalogRef.current)
          .find(candidate => candidate.id === app.id)
      : undefined
    const currentlyHasDeliveryAccess = Boolean(
      currentApp
      && (
        currentApp.availability === undefined
        || currentApp.availability === 'available'
      ),
    )
    // A same-organization refresh intentionally preserves lifecycle results,
    // but a log read is bound to its admitted delivery/retained capability.
    // Do not let an older retained response publish after re-authorization.
    if (currentlyHasDeliveryAccess !== admittedWithDeliveryAccess) {
      throw new Error(i18n.t('homeApps.errors.staleContext'))
    }
    return result
  }, [currentSnapshotForApp, requireCurrent])

  const resolveRemoteUrl = useCallback(async (app: CatalogApp) => {
    if (app.deliveryMode !== 'remote_url' || app.availability !== 'available') {
      throw new Error(i18n.t('homeApps.errors.unavailable'))
    }
    const snapshot = currentSnapshotForApp(app)
    const scope = scopeForCatalogApp(snapshot.catalog, app)
    const result = await window.electronAPI.localApps.resolveRemoteUrl(scope)
    requireCurrent(snapshot)
    if (
      result.appId !== app.id
      || createLocalAppScopeKey(result.scope) !== createLocalAppScopeKey(scope)
    ) {
      throw new Error(i18n.t('homeApps.errors.staleContext'))
    }
    return result.url
  }, [currentSnapshotForApp, requireCurrent])

  /**
   * Resolves a fresh, fixed ProductSpace launch context for POO-47. No URL or
   * bundle metadata from the Catalog projection is trusted here.
   */
  const resolveLaunch = useCallback(async (
    app: CatalogApp,
  ): Promise<ResolveLaunchResponse> => {
    if (
      app.availability !== 'available'
      || !app.catalogEntryId
      || !app.artifactInstanceId
      || !app.catalogVersion
      || state.accessMode !== 'online'
    ) {
      throw new Error(i18n.t('homeApps.errors.unavailable'))
    }
    const snapshot = currentSnapshotForApp(app)
    requireCurrent(snapshot)
    const launchSyncGeneration = syncGenerationRef.current
    const result = await window.electronAPI.productSpaceResolveLaunch(
      snapshot.catalog.organizationId,
      app.catalogEntryId,
    )
    requireCurrent(snapshot)
    if (!result.success) {
      if (result.errorCode === 'NOT_FOUND' && syncGenerationRef.current === launchSyncGeneration) {
        // Entry-level refusal leaves the ProductSpace online. Publish only a
        // local unavailable projection for this exact version; a fresh Catalog
        // can restore it. A late denial cannot overwrite a newer sync.
        const currentCatalog = catalogRef.current
        if (currentCatalog) {
          const unavailableCatalog: AppCatalogCacheEntry = {
            ...currentCatalog,
            apps: currentCatalog.apps.map(candidate => (
              candidate.catalogEntryId === app.catalogEntryId
              && candidate.artifactInstanceId === app.artifactInstanceId
              && candidate.catalogVersion?.versionId === app.catalogVersion?.versionId
              && candidate.catalogVersion?.version === app.catalogVersion?.version
                ? { ...candidate, availability: 'unavailable' }
                : candidate
            )),
          }
          catalogRef.current = unavailableCatalog
          setState(current => isCurrentSnapshot(snapshot) && current.catalog === currentCatalog
            ? { ...current, catalog: unavailableCatalog }
            : current)
        }
      }
      const error = new Error(result.message)
      Object.assign(error, { code: result.errorCode, errorCode: result.errorCode })
      throw error
    }
    const launch = result.launch
    const currentApp = catalogRef.current?.apps.find(
      candidate => candidate.catalogEntryId === app.catalogEntryId,
    )
    if (
      !currentApp
      || currentApp.availability !== 'available'
      || currentApp.artifactInstanceId !== app.artifactInstanceId
      || currentApp.catalogVersion?.versionId !== app.catalogVersion.versionId
      || currentApp.catalogVersion?.version !== app.catalogVersion.version
      || launch.productSpaceId !== snapshot.catalog.organizationId
      || launch.catalogEntryId !== app.catalogEntryId
      || launch.subject.kind !== 'artifact_instance'
      || launch.subject.artifactType !== 'app'
      || launch.subject.artifactInstanceId !== app.artifactInstanceId
      || launch.subject.versionId !== app.catalogVersion.versionId
      || launch.subject.version !== app.catalogVersion.version
      || Date.parse(launch.expiresAt) <= Date.now()
    ) {
      throw new Error(i18n.t('homeApps.errors.staleContext'))
    }
    return launch
  }, [currentSnapshotForApp, isCurrentSnapshot, requireCurrent, state.accessMode])

  const installProductSpaceBundle = useCallback((app: CatalogApp) => {
    const snapshot = currentSnapshotForApp(app)
    const identity = identityForProductSpaceApp(snapshot.catalog, app)
    const operationKey = productSpaceOperationIdentityKey(identity)
    return runExclusive(operationKey, 'install', async () => {
      if (state.accessMode !== 'online' || app.availability !== 'available') {
        throw new Error(i18n.t('homeApps.errors.unavailable'))
      }
      requireCurrent(snapshot)
      const installed = unwrapLocalAppAdmission(await window.electronAPI.localApps.installProductSpaceBundle({
        app: identity,
      }))
      requireCurrent(snapshot)
      if (
        installed.scope?.kind !== 'catalog'
        || installed.scope.accountId !== identity.accountId
        || installed.scope.organizationId !== identity.productSpaceId
        || installed.scope.catalogAppId !== identity.artifactInstanceId
        || installed.currentVersion !== identity.version
      ) throw new Error(i18n.t('homeApps.errors.staleContext'))
      await refreshProductSpaceInstallStates(getAppCatalogApps(snapshot.catalog), snapshot)
      return installed
    })
  }, [
    currentSnapshotForApp,
    refreshProductSpaceInstallStates,
    requireCurrent,
    runExclusive,
    state.accessMode,
  ])

  const uninstallProductSpaceBundle = useCallback((
    app: CatalogApp,
    preserveData = true,
  ) => {
    const snapshot = currentSnapshotForApp(app)
    const identity = identityForProductSpaceApp(snapshot.catalog, app)
    const operationKey = productSpaceOperationIdentityKey(identity)
    return runExclusive(operationKey, 'uninstall', async () => {
      requireCurrent(snapshot)
      await window.electronAPI.localApps.uninstallProductSpaceBundle(
        identity,
        { preserveData },
      )
      requireCurrent(snapshot)
      await refreshProductSpaceInstallStates(getAppCatalogApps(snapshot.catalog), snapshot)
    })
  }, [
    currentSnapshotForApp,
    refreshProductSpaceInstallStates,
    requireCurrent,
    runExclusive,
  ])

  const getInstallState = useCallback((app: CatalogApp): ProductSpaceAppInstallState | undefined => {
    // Look up by the STABLE Catalog UI identity (accountId + productSpaceId
    // + catalogEntryId + artifactInstanceId) — a live entry and a withdrawn
    // tombstone that share either a catalogEntryId OR an artifactInstanceId
    // keep separate install states.
    const catalog = catalogRef.current
    if (!catalog || !app.artifactInstanceId) return undefined
    try {
      const snapshot = currentSnapshotForApp(app)
      const identityKey = productSpaceUiIdentityKey(
        snapshot.catalog.accountId,
        snapshot.catalog.organizationId,
        app.catalogEntryId ?? app.id,
        app.artifactInstanceId,
      )
      return state.installStates[identityKey]
    } catch {
      return undefined
    }
  }, [currentSnapshotForApp, state.installStates])

  return {
    productSpace,
    state,
    creatorCircles: state.creatorCircles,
    sync,
    install,
    start,
    stop,
    uninstall,
    cancelInstall,
    getLogs,
    resolveLaunch,
    installProductSpaceBundle,
    uninstallProductSpaceBundle,
    getInstallState,
    resolveRemoteUrl,
    scopeForApp,
    scopeKeyForApp,
    uiIdentityKeyForApp,
    refreshRuntimeStatuses,
  }
}
