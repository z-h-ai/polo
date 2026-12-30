/**
 * POO-585 (plan §1-①/§2.1) — ViewerChrome: the CONTEXT-SCOPED registry +
 * portal pair that lets a viewer's own header controls teleport into a
 * tabbed host's second chrome row.
 *
 * Scope discipline: the registry travels through React context, never a
 * module-level global map — the production main window mounts several
 * viewers at once (chat overlays, file tabs), and a global map would
 * teleport overlay controls into the wrong row. Hosts (U10: the two
 * BrowserAreaChrome call sites) create ONE registry via
 * `createViewerChromeRegistry()`, mount `ViewerChromeProvider`, and render
 * `ViewerChromeOutlet` inside the second row. Viewers call `useViewerChrome()`:
 * - `null`  → no tabbed host around (chat overlays, standalone panes) — the
 *   viewer keeps rendering its OWN header (zero change for those hosts);
 * - registry → the viewer suppresses its header and portals its controls
 *   into the outlet row.
 *
 * The update mechanism mirrors the reviewed candidate: a version counter +
 * `useSyncExternalStore`. Setters bump the version only when CONTENT
 * actually changes (shallow guards on caps/layout/menu ids), so a viewer
 * republishing identical caps/actions every render cannot ping-pong the
 * host into an infinite re-render loop.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** §2.3 form flags the host's layout function publishes for the row's controls. */
export interface ViewerChromeLayout {
  showSource: boolean
  showToggles: boolean
  showPageTotal: boolean
  zoomForm: 'full' | 'compact' | 'mini'
  markerForm: 'full' | 'compact'
  editToggleForm: 'full' | 'icon'
  showSaveStatus: boolean
  syncChipCompact: boolean
}

/**
 * What the viewer HAS to offer the row (plan §2.1): Markdown carries the
 * WYSIWYG/source switch, plain text none — the host's budget must not
 * reserve toggle width for it.
 */
export interface ViewerChromeCapabilities {
  marker: boolean
  toggleCount: number
  toggleLabeled: boolean
  pageNav: boolean
  zoom: boolean
  editChips: boolean
  editToggle: boolean
}

/** A viewer's extra 「⋯」-menu entry (POO-585 plan §1-⑩: 「全部复制」 lands at group ③'s end). */
export interface ViewerChromeMenuAction {
  id: string
  i18nKey: string
  icon: 'copy'
  run(): void
}

/** One zoom nudge from Main (plan §1-③): `n` increases monotonically per registry. */
export interface ViewerChromeZoomRequest {
  action: 'zoomIn' | 'zoomOut' | 'zoomReset'
  n: number
}

export interface ViewerChromeRegistry {
  /** The row's control container (U10's exit div); null = no second row mounted. */
  setOutlet(el: HTMLElement | null): void
  /** Host-only: the measured row width in px (feeds the host's layout ladder). */
  setWidth(px: number): void
  /** Viewers (via useViewerChromeCapabilities); unmount resets to zero caps. */
  setCaps(caps: ViewerChromeCapabilities): void
  /** Host-only: the computed layout for the current width + caps. */
  setLayout(layout: ViewerChromeLayout): void
  /** Main-routed zoom nudge (plan §1-③); → { action, n }, n monotonically increasing. */
  requestZoom(action: 'zoomIn' | 'zoomOut' | 'zoomReset'): void
  /** Viewer-only: replace the 「⋯」 menu's extra actions (empty array clears). */
  publishMenuActions(actions: ViewerChromeMenuAction[]): void
  subscribe(listener: () => void): () => void
  getCaps(): ViewerChromeCapabilities
  getLayout(): ViewerChromeLayout
  getZoomRequest(): ViewerChromeZoomRequest | null
  getMenuActions(): ViewerChromeMenuAction[]
}

/** All-zero capabilities (nothing to offer the row) — a viewer's pre-publish and unmount state. */
const ZERO_VIEWER_CHROME_CAPS: ViewerChromeCapabilities = {
  marker: false,
  toggleCount: 0,
  toggleLabeled: false,
  pageNav: false,
  zoom: false,
  editChips: false,
  editToggle: false,
}

/** Layout published before the host computes one (everything at its full form). */
const FULL_VIEWER_CHROME_LAYOUT: ViewerChromeLayout = {
  showSource: true,
  showToggles: true,
  showPageTotal: true,
  zoomForm: 'full',
  markerForm: 'full',
  editToggleForm: 'full',
  showSaveStatus: true,
  syncChipCompact: false,
}

function capsEqual(a: ViewerChromeCapabilities, b: ViewerChromeCapabilities): boolean {
  return (
    a.marker === b.marker &&
    a.toggleCount === b.toggleCount &&
    a.toggleLabeled === b.toggleLabeled &&
    a.pageNav === b.pageNav &&
    a.zoom === b.zoom &&
    a.editChips === b.editChips &&
    a.editToggle === b.editToggle
  )
}

function layoutEqual(a: ViewerChromeLayout, b: ViewerChromeLayout): boolean {
  return (
    a.showSource === b.showSource &&
    a.showToggles === b.showToggles &&
    a.showPageTotal === b.showPageTotal &&
    a.zoomForm === b.zoomForm &&
    a.markerForm === b.markerForm &&
    a.editToggleForm === b.editToggleForm &&
    a.showSaveStatus === b.showSaveStatus &&
    a.syncChipCompact === b.syncChipCompact
  )
}

function menuActionIdsEqual(a: ViewerChromeMenuAction[], b: ViewerChromeMenuAction[]): boolean {
  return a.length === b.length && a.every((action, index) => action.id === b[index]?.id)
}

export function createViewerChromeRegistry(): ViewerChromeRegistry {
  let listeners: (() => void)[] = []
  let version = 0
  let outlet: HTMLElement | null = null
  let width = 0
  let caps: ViewerChromeCapabilities = ZERO_VIEWER_CHROME_CAPS
  let layout: ViewerChromeLayout = FULL_VIEWER_CHROME_LAYOUT
  let zoomRequest: ViewerChromeZoomRequest | null = null
  let zoomCounter = 0
  let menuActions: ViewerChromeMenuAction[] = []

  function emit(): void {
    version += 1
    for (const listener of [...listeners]) listener()
  }

  const registry: ViewerChromeRegistry = {
    setOutlet(el) {
      if (outlet === el) return
      outlet = el
      emit()
    },
    setWidth(px) {
      // The host already knows the width it measured — no notify needed.
      width = px
    },
    setCaps(next) {
      if (capsEqual(caps, next)) return
      caps = { ...next }
      emit()
    },
    setLayout(next) {
      if (layoutEqual(layout, next)) return
      layout = { ...next }
      emit()
    },
    requestZoom(action) {
      zoomCounter += 1
      zoomRequest = { action, n: zoomCounter }
      emit()
    },
    publishMenuActions(next) {
      // ALWAYS replaces the stored array (fresh `run` closures stay readable
      // via getMenuActions); the notify fires only when the ID SEQUENCE
      // changed — a re-publish with the same ids keeps the host's menu
      // surface unchanged without ping-ponging re-renders.
      const idsChanged = !menuActionIdsEqual(menuActions, next)
      menuActions = [...next]
      if (idsChanged) emit()
    },
    subscribe(listener) {
      listeners.push(listener)
      return () => {
        listeners = listeners.filter((registered) => registered !== listener)
      }
    },
    getCaps() {
      return caps
    },
    getLayout() {
      return layout
    },
    getZoomRequest() {
      return zoomRequest
    },
    getMenuActions() {
      return menuActions
    },
  }
  // Internal reads for this module's hooks/components; not part of the consumer contract.
  const internal = registry as ViewerChromeRegistryInternal
  internal.getVersion = () => version
  internal.getWidth = () => width
  internal.getOutlet = () => outlet
  return registry
}

/** Internal: the version / width / outlet reads only this module's hooks and components need. */
type ViewerChromeRegistryInternal = ViewerChromeRegistry & {
  getVersion(): number
  getWidth(): number
  getOutlet(): HTMLElement | null
}

function useRegistryVersion(registry: ViewerChromeRegistry | null): number {
  return useSyncExternalStore(
    registry?.subscribe ?? (() => () => {}),
    () => (registry ? (registry as ViewerChromeRegistryInternal).getVersion() : 0),
    () => 0,
  )
}

const ViewerChromeContext = createContext<ViewerChromeRegistry | null>(null)

/** Hosts wrap the area content; null default = every non-hosted viewer keeps its own header. `children` optional: a provider with no children is legal (and createElement(props-only) callers need the rest-parameter form to typecheck). */
export function ViewerChromeProvider({ registry, children }: { registry: ViewerChromeRegistry; children?: ReactNode }) {
  return <ViewerChromeContext.Provider value={registry}>{children}</ViewerChromeContext.Provider>
}

/** The scoped registry, or null outside a tabbed host (the viewer renders its own header then). */
export function useViewerChrome(): ViewerChromeRegistry | null {
  return useContext(ViewerChromeContext)
}

/** The host-published layout; null outside a tabbed host (非页签宿主为 null). */
export function useViewerChromeLayout(): ViewerChromeLayout | null {
  const registry = useViewerChrome()
  useRegistryVersion(registry)
  return registry ? registry.getLayout() : null
}

/**
 * Viewer-side capability publication: publishes in an effect, resets to zero
 * caps on unmount so a gone viewer never reserves row budget.
 *
 * `enabled` (POO-585 review P2: nested overlays) — a MODAL overlay mounted
 * INSIDE a tabbed host's provider (e.g. an image fullscreen opened from a
 * read-only markdown tab) must not touch the tab's registry at all: with
 * `enabled=false` the hook neither publishes nor clears, so the host viewer's
 * caps stay intact. The flag is constant per mount in practice (an overlay's
 * embedded-ness never flips).
 */
export function useViewerChromeCapabilities(caps: ViewerChromeCapabilities, enabled = true): void {
  const registry = useViewerChrome()
  useEffect(() => {
    if (!registry || !enabled) return
    registry.setCaps(caps)
    return () => registry.setCaps(ZERO_VIEWER_CHROME_CAPS)
  }, [registry, caps, enabled])
}

/**
 * Viewer-side 「⋯」-menu action publication. A deps change REPLACES the
 * publication — the newer effect run publishes before the older cleanup's
 * deferred clear ever lands, and the generation check below cancels that
 * clear (a re-publish keeps the same ids with fresh `run` closures: clearing
 * it would kill the menu entry until remount). The cleanup clears ONLY when
 * this instance's generation is still the last one AND the registry still
 * holds exactly its own action elements (identity, not ids).
 * `enabled=false` (a modal overlay inside a tabbed host) leaves the host's
 * published actions untouched — same contract as `useViewerChromeCapabilities`.
 */
export function useViewerChromeMenuActions(actions: ViewerChromeMenuAction[], enabled = true): void {
  const registry = useViewerChrome()
  // Publication generation: bumped on every effect RUN of this hook instance.
  // The deferred cleanup compares against it, so a superseding run — a deps
  // change re-publish, StrictMode's setup→cleanup→setup re-run, a same-commit
  // keyed handover to a successor viewer — is never wiped by the run it
  // superseded.
  const generationRef = useRef(0)
  useEffect(() => {
    if (!registry || !enabled) return
    const generation = ++generationRef.current
    registry.publishMenuActions(actions)
    // POO-585 复查 fix (#185 ping-pong): the clear must NOT run synchronously
    // inside the unmount's passive phase — an emit there re-renders the
    // registry's useSyncExternalStore subscribers (the host's menu row) in the
    // same nested-update window, and when the unmount itself was triggered by
    // that re-render the two halves ping-pong to React's nested-update limit.
    // Defer the clear one microtask and CLEAR ONLY OUR OWN publication: the
    // generation check discards a cleanup whose publication has been
    // superseded in the same commit, and the identity check (below) refuses
    // to clear a successor's elements even when the ids coincide.
    return () => {
      void Promise.resolve().then(() => {
        if (generationRef.current !== generation) return // a newer effect run (deps change / StrictMode re-run) took over
        if (menuActionsStillOurs(registry, actions)) {
          registry.publishMenuActions([])
        }
      })
    }
  }, [registry, actions, enabled])
}

/** True when the registry's CURRENT publication is exactly `actions` — same
 * length and every element identical (the registry stores `[...next]`, so the
 * stored elements keep the caller's identity). The ownership check for the
 * deferred clear above: ids are NOT ownership (two viewers publish the same
 * 'copy-all' id), so only element identity proves the publication is still
 * ours to clear. */
function menuActionsStillOurs(registry: ViewerChromeRegistry, actions: ViewerChromeMenuAction[]): boolean {
  const current = registry.getMenuActions()
  return current.length === actions.length && current.every((action, index) => action === actions[index])
}

/**
 * Zoom nudge delivery (plan §1-③): only requests that arrive AFTER this
 * mount are delivered — the seen-`n` discipline (OfficePreview's seenRef
 * pattern). A nudge emitted before the viewer mounted is NEVER replayed.
 * `enabled=false` (a modal overlay inside a tabbed host) never subscribes —
 * the host viewer stays the single nudge owner (POO-585 review P2).
 */
export function useViewerChromeZoom(handler: (request: ViewerChromeZoomRequest) => void, enabled = true): void {
  const registry = useViewerChrome()
  const handlerRef = useRef(handler)
  handlerRef.current = handler
  useEffect(() => {
    if (!registry || !enabled) return
    // Baseline = whatever arrived before mount (typically nothing — Main only
    // nudges while a tabbed host is live) — replaying it would be a double step.
    let seenN = registry.getZoomRequest()?.n ?? 0
    return registry.subscribe(() => {
      const request = registry.getZoomRequest()
      if (request && request.n > seenN) {
        seenN = request.n
        handlerRef.current(request)
      }
    })
  }, [registry, enabled])
}

/** The row's control container (U10 renders it inside the second chrome row). */
export function ViewerChromeOutlet({ registry, className }: { registry: ViewerChromeRegistry; className?: string }) {
  // POO-585 review P3-a: a fresh closure per render detached + re-attached the
  // outlet element on EVERY parent render (each ref swap is a registry emit —
  // an emit storm on hosts that re-render often). Memoize on the registry.
  const setOutletElement = useCallback((el: HTMLElement | null) => {
    registry.setOutlet(el)
  }, [registry])
  return (
    <div
      ref={setOutletElement}
      className={className ?? 'flex shrink-0 items-center gap-1'}
      data-testid="browser-area-row2-controls"
    />
  )
}

/** Teleports the viewer's controls into the outlet; renders null until one exists. */
export function ViewerChromePortal({ children }: { children: ReactNode }) {
  const registry = useViewerChrome()
  useRegistryVersion(registry)
  if (!registry) return null
  const outlet = (registry as ViewerChromeRegistryInternal).getOutlet()
  if (!outlet) return null
  return createPortal(children, outlet)
}
