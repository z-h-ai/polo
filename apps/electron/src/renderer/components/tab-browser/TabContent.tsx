import { lazy, Suspense, useEffect } from 'react'
import type { ReactNode } from 'react'
import { useStore } from 'jotai'
import { BodyLayerScopeProvider, POLO_SURFACE_SCOPE } from '@polo-ai/ui'
import { ClientHomeRouter } from '@/components/circles/ClientHomeRouter'
import { useOptionalMemberCatalog } from '@/context/MemberCatalogContext'
import { MemberCircleResourceProvider } from '@/context/MemberCircleResourceContext'
import type { CircleReturnTargetIds } from '@polo-ai/shared/protocol'
import { rightPaneSurfaceHiddenSuspendAtom } from '@/atoms/right-pane-suspension'
import { WebAppView } from './WebAppView'
import { PaymentCenterView } from './PaymentCenterView'
import { EmbeddedAdminTabView } from './EmbeddedAdminTabView'
import { SurfaceLeaveDismiss } from './SurfaceLeaveDismiss'
import { useTabShell } from '@/context/TabShellContext'
import { CONNECTOR_TAB_ID, MEMORY_TAB_ID, type TabInstance } from '../../../shared/tab-browser-types'

/**
 * POO-486 U0: the connector market rides a DYNAMIC import (same discipline
 * as the lazy settings pages) — a static import here would drag the market
 * (its brand asset included) back into the first-screen static closure and
 * blow the POO-414 R6 budget.
 */
const ConnectorMarketView = lazy(() =>
  import('@/components/connectors/ConnectorMarketView').then(m => ({ default: m.ConnectorMarketView })),
)

/**
 * POO-260 U-C11: the personal-memory manage page rides the same dynamic-import
 * discipline as the connector market above — the page (its data plumbing
 * included) must not enter the first-screen static closure.
 */
const MemoryManagePage = lazy(() =>
  import('@/components/memory/MemoryManagePage').then(m => ({ default: m.MemoryManagePage })),
)

interface TabContentProps {
  renderPolo: () => ReactNode
  /**
   * POO-392 复查 B1: the singleton settings tab's body, injected by TabShell
   * (the import lives there, mirroring renderPolo). Injecting keeps this
   * module free of the settings-pages graph, so a direct TabContent mount —
   * several isolated test harnesses — no longer pulls it. Optional: unset
   * renders nothing for an active settings tab. The tab never persists and
   * never restores (restoreTabs drops it), so only a host that explicitly
   * activates settings without the injection could observe the absence —
   * production always mounts through TabShell.
   */
  renderSettings?: () => ReactNode
  /**
   * The App-threaded A1 re-login entry for the C8 account-mismatch recovery
   * (POO-100 C8 wiring). OPTIONAL: App forwards enterAdminLogin via TabShell;
   * unset only in isolated mounts. Unset, the mismatch recovery keeps the
   * minimal target and the user recovers through the existing account menu.
   */
  onReauthenticateRequest?: (target: CircleReturnTargetIds | null) => void
}

/**
 * POO-259: a tab carrying `paymentCenter` mounts the payment controller view
 * instead of the generic webapp view — but ONLY while the TabShell can
 * provide the payment partition (derived from the CURRENT scope; null when
 * the scope is incomplete). Without it the tab falls back to WebAppView, so
 * a payment tab can never mount a guest on the wrong partition.
 *
 * POO-326 U5: a tab carrying `adminConsole` NEVER falls back to WebAppView —
 * an admin tab mounts the embedded console view only, which renders its own
 * placeholder while the partition scope is unavailable (attaching an admin
 * console page onto the generic webapp partition would put a session-bearing
 * admin origin on the wrong cookie jar). The embedded view owns the
 * partition-availability decision; this layer only routes.
 *
 * POO-486 U0: the singleton connector market tab (constant
 * `CONNECTOR_TAB_ID`) NEVER falls back to WebAppView either —
 * `polo://connector` is a marker URL, not a webview location. The market is
 * a pure React surface (no guest, no partition), so the routing needs only
 * the constant id.
 */
function WebTabLayer({ tab, active }: { tab: TabInstance; active: boolean }) {
  const { paymentCenterPartition } = useTabShell()
  const isPaymentCenterTab = Boolean(tab.paymentCenter)
    && typeof paymentCenterPartition === 'string'
    && paymentCenterPartition.length > 0
  return (
    <div className={active ? 'block h-full min-h-0' : 'hidden'}>
      {tab.adminConsole
        ? <EmbeddedAdminTabView tab={tab} active={active} />
        : tab.id === CONNECTOR_TAB_ID
          ? (
            <Suspense fallback={null}>
              <ConnectorMarketView />
            </Suspense>
          )
          : tab.id === MEMORY_TAB_ID
            ? (
              // POO-260 U-C11: `polo://memory` is a marker URL (same discipline
              // as the connector) — the manage page is a pure React surface.
              <Suspense fallback={null}>
                <MemoryManagePage />
              </Suspense>
            )
            : isPaymentCenterTab ? <PaymentCenterView tab={tab} active={active} /> : <WebAppView tab={tab} />}
    </div>
  )
}

/**
 * The home-branch surface (POO-70 C9 / POO-100). POO-142 moved the SINGLE
 * member-circle resource provider OUT of this surface to the TabContent root,
 * so the silent circle pull runs with the shell (not only while the home tab
 * is active). The router still reads THE one shared instance through
 * `useMemberCircles()` — a row click's invalidation refreshes list and detail
 * through one context, exactly as before. (POO-193 removed the POO-142
 * workbench "not joined yet" banner; the provider stays at the root.)
 *
 * Lifecycle: the provider mounts/dies with the keyed TabShell scope (account
 * + ProductSpace context key), so no relations fact of a previous scope can
 * survive into the next one; the N1 route stack still lives in the App-level
 * ClientPageProvider, so the route and its depth survive the tab switch.
 */
function ClientHomeSurface({
  onReauthenticateRequest,
}: {
  onReauthenticateRequest?: (target: CircleReturnTargetIds | null) => void
}) {
  return (
    <ClientHomeRouter onReauthenticateRequest={onReauthenticateRequest} />
  )
}

export function TabContent({ renderPolo, renderSettings, onReauthenticateRequest }: TabContentProps) {
  const { activeTab, openTabs, backgroundTabs = [] } = useTabShell()
  // Optional read: isolated shells (tests, minimal mounts) have no App-level
  // catalog — relations still load, only invalidateAndRefresh's catalog
  // coupling reports 'unavailable'.
  const catalog = useOptionalMemberCatalog()
  const activeType = activeTab.type

  // POO-368 U2 (rule 04), suspension source B: this SAME surface fact — the
  // exact expression of the hidden class below — is what the right pane's
  // suspension channel reads. While a non polo/project surface is active
  // (home / webapp / admin tab) the right pane suspends: the native hosts
  // withdraw (unembed → park) and the pane folds instantly, so returning
  // home or opening a webapp tab can never leave native content composited
  // over a hidden surface (the 残留 bug). The write rides this component —
  // the one place the visible truth lives — and the ambient provider store
  // (the same discipline as TabShellProvider's atom bridge).
  const store = useStore()
  const poloSurfaceActive = activeType === 'polo' || activeType === 'project'
  useEffect(() => {
    store.set(rightPaneSurfaceHiddenSuspendAtom, !poloSurfaceActive)
    return () => {
      store.set(rightPaneSurfaceHiddenSuspendAtom, false)
    }
  }, [poloSurfaceActive, store])

  return (
    <MemberCircleResourceProvider catalog={catalog}>
      {/* The tab surfaces keep their h-full sizing inside the flex-1
      min-h-0 region. */}
      <div
        className="flex h-full min-h-0 flex-col text-foreground"
        style={{ paddingTop: 'var(--content-top-offset)' }}
      >
        <div className="relative min-h-0 flex-1">
          {/* POO-205 §10: a project tab IS the assistant workspace for that
          project — the same singleton polo surface, rebound by the App-level
          active-tab effect to the tab's project. */}
          {/* POO-449 U1: the polo surface's body-level overlays carry the
          `polo-surface` scope — and ONLY this subtree does (home/settings
          layers register unowned). The owner below closes them on the
          surface's true→false edge. */}
          <BodyLayerScopeProvider scope={POLO_SURFACE_SCOPE}>
            <div className={poloSurfaceActive ? 'flex h-full min-h-0 flex-col' : 'hidden'}>
              {renderPolo()}
            </div>
          </BodyLayerScopeProvider>
          <SurfaceLeaveDismiss poloSurfaceActive={poloSurfaceActive} />

          {activeType === 'home' && <ClientHomeSurface onReauthenticateRequest={onReauthenticateRequest} />}

          {/* POO-392: the singleton settings tab body — injected by TabShell
          (renderSettings). Not a polo/project surface — the right-pane
          suspension below already folds the pane for it through the
          surface-hidden source. */}
          {activeType === 'settings' && renderSettings?.()}

          {[...openTabs, ...backgroundTabs]
            .filter((tab) => tab.type === 'webapp')
            .map((tab) => (
              <WebTabLayer key={tab.id} tab={tab} active={activeTab.id === tab.id} />
            ))}
        </div>
      </div>
    </MemberCircleResourceProvider>
  )
}
