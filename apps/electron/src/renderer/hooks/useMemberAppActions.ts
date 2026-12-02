import { useCallback, useRef, useState, createElement } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import type { CatalogApp } from '@polo-ai/shared/admin'
import { getCatalogAppIdentityKey } from '@polo-ai/shared/admin/catalog-view'
import type { ResolveLaunchResponse } from '@polo-ai/shared/product-spaces'
import type { ProductSpaceAppLaunchHandoff } from '@/context/ProductSpaceContext'
import type { AppCatalogInstance } from '@/hooks/useAppCatalog'
import {
  getHomeAppErrorCode,
  homeAppErrorPresentation,
} from '@/lib/home-app-errors'
import { HomeAppErrorToastDescription } from '@/components/tab-browser/HomeAppErrorToastDescription'
import { createHomeQuickAccessContextKey } from '@/lib/home-quick-access'
import { recordHomeAppUsage } from '@/lib/home-app-usage'

/**
 * POO-70 H2 (P70-CARD-02/03): the open / install / permission-feedback
 * actions for member work Apps, extracted verbatim from the former HomePage
 * handlers so the home AND the future circle detail views drive the SAME
 * trusted flow.
 *
 * POO-237: opening an App no longer asks the member to confirm an install
 * or an update. An uninstalled (or stale-versioned) bundle installs inside
 * the SAME open action and launches right after; the install step keeps the
 * busy state, the install error toasts and the fixed-version handoff the
 * former confirmation flow had.
 *
 * Authority contract (unchanged by the extraction):
 * - the launch authority stays with the injected catalog's
 *   `resolveLaunch` (fresh online grant) + the existing
 *   `launchHandoff.publish` — this hook NEVER bypasses or overrides them;
 * - a failed or refused open keeps the card (the object) in place: nothing
 *   navigates, nothing unmounts, the error surfaces as the same toasts;
 * - a refused authorization (NOT_AUTHORIZED / forbidden / cancelled install)
 *   never starts anything — INSTALL_CANCELLED stays silent, matching the
 *   cancelled-by-member permission feedback;
 * - bundle bytes are only written AFTER a fresh grant authorized the install
 *   (authorize → install → re-resolve);
 * - the launched artifact is PINNED to the version the authoritative
 *   resolve returned: the install flow re-resolves after install and
 *   publishes THAT response, never a locally fabricated one.
 *
 * Injection contract (H1 handoff): the hook consumes the catalog instance it
 * is GIVEN. It never calls `useAppCatalog` itself and never requires a
 * mounted `MemberCatalogProvider` — during the H2 extraction the caller
 * (HomePage) keeps its original instance and passes it in, and H1's
 * `<MemberCatalogProvider catalog={...}>` may wrap the consuming subtree with
 * that same instance without creating a second one.
 */

/** A resolved launch of a locally deliverable App bundle (fixed version). */
export type MemberAppBundleLaunch = ResolveLaunchResponse & {
  subject: Extract<ResolveLaunchResponse['subject'], { kind: 'artifact_instance' }>
  delivery: Extract<ResolveLaunchResponse['delivery'], { kind: 'bundle' }>
}

export function isMemberAppBundleLaunch(
  launch: ResolveLaunchResponse,
): launch is MemberAppBundleLaunch {
  return launch.subject.kind === 'artifact_instance'
    && launch.subject.artifactType === 'app'
    && launch.delivery.kind === 'bundle'
}

export type MemberAppOperationKind = 'open' | 'install'

/**
 * One in-flight action, keyed by the catalog's stable UI identity key so
 * consumers can reflect a busy state on exactly one card. `install` marks
 * the download/prepare step of an open (POO-237); the marker is back to
 * absent once the launch is published or the step failed.
 */
export interface MemberAppOperationState {
  identityKey: string
  operation: MemberAppOperationKind
}

export interface MemberAppActionsContext {
  /** Space kind selecting the authorization-loss wording, as before. */
  spaceKind: 'personal' | 'enterprise' | null
  /** The existing launch handoff surface (same instance the page publishes through). */
  launchHandoff: ProductSpaceAppLaunchHandoff
}

export interface UseMemberAppActionsArgs {
  context: MemberAppActionsContext
  /** THE injected authoritative catalog instance — never created here. */
  catalog: AppCatalogInstance
}

export interface MemberAppActionsApi {
  /**
   * Opens an App through the existing authorized flow: availability gate,
   * fresh `resolveLaunch` grant, bundle-install detour (no confirmation,
   * POO-237), sealed handoff publish. Failures keep the card and surface
   * the established toasts.
   */
  open: (app: CatalogApp) => Promise<void>
  /**
   * POO-205 C12 + POO-237: the 我的应用 open path resolved its launch
   * DIRECTLY by the member-app id and already knows the granted version is
   * not the installed one — install it (no confirmation) and launch, through
   * the SAME install step `open` takes.
   */
  installAndOpen: (app: CatalogApp) => Promise<void>
  /** In-flight actions by UI identity key; empty when everything settled. */
  operationStates: Readonly<Record<string, MemberAppOperationState>>
}

export function useMemberAppActions({
  context,
  catalog,
}: UseMemberAppActionsArgs): MemberAppActionsApi {
  const { t } = useTranslation()
  const { spaceKind, launchHandoff } = context
  const inFlight = useRef(new Set<string>())
  const [operationStates, setOperationStates] = useState<
    Record<string, MemberAppOperationState>
  >({})

  // Match directory rows and persistent usage records. Runtime UI keys use
  // a different tuple prefix and cannot address these consumers' cards.
  const identityKeyFor = useCallback((app: CatalogApp): string => {
    const snapshot = catalog.state.catalog
    return snapshot ? getCatalogAppIdentityKey(snapshot, app) : app.id
  }, [catalog])

  const beginOperation = useCallback((
    app: CatalogApp,
    operation: MemberAppOperationKind,
  ): string | null => {
    const identityKey = identityKeyFor(app)
    // React state is presentation only: two events can arrive before render.
    if (inFlight.current.has(identityKey)) return null
    inFlight.current.add(identityKey)
    setOperationStates(previous => ({
      ...previous,
      [identityKey]: { identityKey, operation },
    }))
    return identityKey
  }, [identityKeyFor])

  const endOperation = useCallback((identityKey: string): void => {
    inFlight.current.delete(identityKey)
    setOperationStates(previous => {
      if (!(identityKey in previous)) return previous
      const next = { ...previous }
      delete next[identityKey]
      return next
    })
  }, [])

  /**
   * The install step of an open (POO-237): authorize, install the granted
   * version, re-resolve and publish THAT launch. The caller owns the
   * in-flight slot (`identityKey`) and releases it; this only flips the
   * marker to `install` so the card shows the longer step. Every failure
   * surfaces here (install wording) and never launches — the caller's open
   * wording stays for its own resolve/publish failures.
   */
  const installAndLaunch = useCallback(async (
    app: CatalogApp,
    identityKey: string,
  ): Promise<void> => {
    const usageContextKey = catalog.productSpace?.productSpaceContextKey
    setOperationStates(previous => ({
      ...previous,
      [identityKey]: { identityKey, operation: 'install' },
    }))
    try {
      // Authorize BEFORE any bundle byte is written: the grant is fresh and
      // still valid for this exact version, or nothing is installed.
      await catalog.resolveLaunch(app)
      await catalog.installProductSpaceBundle(app)
      toast.success(t('homeApps.toast.installed', { name: app.name }))
      const accountId = catalog.state.catalog?.accountId
      if (!accountId) throw new Error(t('homeApps.errors.staleContext'))
      const launch = await catalog.resolveLaunch(app)
      if (!isMemberAppBundleLaunch(launch)) {
        throw new Error(t('homeApps.errors.staleContext'))
      }
      launchHandoff.publish(accountId, launch)
      if (usageContextKey) {
        recordHomeAppUsage(createHomeQuickAccessContextKey(usageContextKey), identityKey)
      }
    } catch (error) {
      if (getHomeAppErrorCode(error) !== 'INSTALL_CANCELLED') {
        toast.error(t('homeApps.errors.installTitle', { name: app.name }), {
          // product-closure U5: copyable code badge on artifact-unavailability.
          description: createElement(HomeAppErrorToastDescription, {
            presentation: homeAppErrorPresentation(t, error, 'install', spaceKind),
          }),
        })
      }
    }
  }, [catalog, launchHandoff, spaceKind, t])

  const open = useCallback(async (app: CatalogApp): Promise<void> => {
    if (app.availability !== 'available') {
      toast.error(t('homeApps.errors.unavailable'))
      return
    }
    const identityKey = beginOperation(app, 'open')
    if (!identityKey) return
    const usageContextKey = catalog.productSpace?.productSpaceContextKey
    try {
      const accountId = catalog.state.catalog?.accountId
      if (!accountId) throw new Error(t('homeApps.errors.staleContext'))
      const launch = await catalog.resolveLaunch(app)
      if (isMemberAppBundleLaunch(launch)) {
        const installState = catalog.getInstallState(app)
        if (
          installState?.state !== 'installed'
          || installState.currentVersion !== launch.subject.version
        ) {
          // POO-237: an uninstalled or stale-versioned bundle installs right
          // inside the open — no confirmation dialog, no second click.
          await installAndLaunch(app, identityKey)
          return
        }
      }
      launchHandoff.publish(accountId, launch)
      if (usageContextKey) {
        recordHomeAppUsage(createHomeQuickAccessContextKey(usageContextKey), identityKey)
      }
    } catch (error) {
      toast.error(t('homeApps.errors.openTitle', { name: app.name }), {
        // product-closure U5: infrastructure-side failures carry a copyable
        // server-code badge so「联系企业管理」has the real code attached.
        // createElement (not JSX): this file stays .ts.
        description: createElement(HomeAppErrorToastDescription, {
          presentation: homeAppErrorPresentation(t, error, 'open', spaceKind),
        }),
      })
    } finally {
      endOperation(identityKey)
    }
  }, [beginOperation, catalog, endOperation, installAndLaunch, launchHandoff, spaceKind, t])

  /**
   * POO-205 C12 + POO-237: the 我的应用 open path resolves the launch
   * DIRECTLY by the member-app id (the A3a admin branch keys on
   * `member_app.id + owner`) and has already compared the granted version
   * with the installed one. Only the install step remains: it runs the SAME
   * authorize → install → re-resolve → handoff `open` takes, with the same
   * busy-state discipline and toasts, never a bypass.
   */
  const installAndOpen = useCallback(async (app: CatalogApp): Promise<void> => {
    const identityKey = beginOperation(app, 'install')
    if (!identityKey) return
    try {
      await installAndLaunch(app, identityKey)
    } finally {
      endOperation(identityKey)
    }
  }, [beginOperation, endOperation, installAndLaunch])

  return {
    open,
    installAndOpen,
    operationStates,
  }
}
