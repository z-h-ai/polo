/** A persistent renderer carrier moves as one BrowserView; its trusted guest never remounts. */
import { BrowserView, BrowserWindow, app, nativeTheme, dialog } from 'electron'
import { i18n } from '@polo-ai/shared/i18n'
import { join } from 'path'
import type { BrowserEmbedBounds, CanvasPaneApp, CanvasPanePopoutState } from '@polo-ai/shared/protocol'
import { registerGenUiCarrier, unregisterGenUiCarrier } from './webview-security'
import { captureCompleteTrustedSessionScopeToken, isTrustedSessionScopeTokenCurrent, getAccountTransitionEpoch, getTrustedAccountGeneration, getSyncTrustedProductSpaceAccountState, isAccountTransitionInProgress, type TrustedSessionScopeToken } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import { onRuntimeScopeChanged, getRuntimeFenceGeneration, getRuntimeActiveProductSpace, isRuntimeProductSpaceRestricted } from '@polo-ai/server-core/runtime/product-space-executions'
import { mainLog } from './logger'
import type { WindowManager } from './window-manager'

const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL
interface CanvasEntry {
  view: BrowserView
  host: BrowserWindow
  popup: BrowserWindow | null
  app: CanvasPaneApp
  workspaceId: string | null
  poppedOut: boolean
  visible: boolean
  mountedIn: BrowserWindow | null
  /** POO-198: last sidebar bounds — the view re-attaches there after yielding to window DOM. */
  embedBounds: BrowserEmbedBounds | null
  /** POO-198: off the window because window DOM covers the sidebar (not because the sidebar let it go). */
  embedOccluded: boolean
  ready: Promise<void>
  cleanupHost: () => void
  scope: { token: TrustedSessionScopeToken | null; epoch: number; generation: number; fence: number }
}

/**
 * POO-341 — the carriers are PER APP: `popouts` maps sessionId → (appId →
 * entry). A conversation can hold several app tabs at once (Spec Q3-A); each
 * app keeps its own BrowserView carrier and its guest state across tab
 * switches (behavior 2). Methods that take an optional `appId` act on that
 * one carrier when given; without it they act on the session's currently
 * mounted carrier (focus / detach / destroy) or on ALL of its carriers
 * (unembed / hide / attach / session teardown) — the legacy single-carrier
 * spelling keeps working unchanged.
 */
export class CanvasPopupManager {
  private popouts = new Map<string, Map<string, CanvasEntry>>()
  private windowManager: WindowManager | null = null
  private readonly offScope: () => void
  constructor() {
    this.offScope = onRuntimeScopeChanged(() => {
      // POO-341 (requirement b): a scope change (logout / account or space
      // switch) destroys EVERY stale carrier of EVERY session — the
      // single-carrier rule simply generalizes to all of them. One state
      // emission per affected session.
      for (const sessionId of [...this.popouts.keys()]) {
        const carriers = this.popouts.get(sessionId)
        if (!carriers) continue
        let destroyed = false
        for (const [appId, entry] of [...carriers]) {
          if (!this.scopeCurrent(entry.scope)) { this.destroy(sessionId, false, appId); destroyed = true }
        }
        if (destroyed) {
          const remaining = this.popouts.get(sessionId)
          this.emit(sessionId, undefined, !remaining || remaining.size === 0)
        }
      }
    })
  }
  private scopeCurrent(scope: CanvasEntry['scope']): boolean {
    const { token, epoch, generation, fence } = scope
    if (token) return isTrustedSessionScopeTokenCurrent(token) && !isRuntimeProductSpaceRestricted(token.productSpaceId)
    return getSyncTrustedProductSpaceAccountState().status === 'signed_out' && !getRuntimeActiveProductSpace() && !isAccountTransitionInProgress() && getAccountTransitionEpoch() === epoch && getTrustedAccountGeneration() === generation && getRuntimeFenceGeneration() === fence
  }
  private stateListeners = new Set<(state: CanvasPanePopoutState) => void>()
  setWindowManager(value: WindowManager | null): void { this.windowManager = value }
  /**
   * POO-265 U6 (phase C): the AREA popout carrier that currently hosts this
   * session's area — injected from index.ts (BrowserAreaManager.
   * getPopoutWindowForSession). Its webContents counts as an owner so the
   * carrier's renderer can drive embed/unembed/destroy exactly like the
   * sidebar does; an unregistered window stays refused.
   */
  private areaPopoutWindowLookup: ((workspaceId: string | null, sessionId: string) => BrowserWindow | null) | null = null
  setAreaPopoutWindowLookup(lookup: (workspaceId: string | null, sessionId: string) => BrowserWindow | null): void { this.areaPopoutWindowLookup = lookup }
  onStateChanged(listener: (state: CanvasPanePopoutState) => void): () => void {
    this.stateListeners.add(listener)
    return () => { this.stateListeners.delete(listener) }
  }
  /**
   * ONE state emission per session (Plan item 5): `poppedOut` is true when
   * ANY carrier of the session is in a standalone window; `isVisible`
   * reflects `entry` when one is given, else the session's carriers as a
   * whole.
   */
  private emit(sessionId: string, entry?: CanvasEntry, closed = false): void {
    const carriers = [...(this.popouts.get(sessionId)?.values() ?? [])]
    const state = {
      sessionId,
      poppedOut: carriers.some((candidate) => candidate.poppedOut),
      isVisible: entry ? entry.visible : carriers.some((candidate) => candidate.visible),
      ...(closed ? { closed: true } : {}),
    }
    for (const listener of this.stateListeners) { try { listener(state) } catch (error) { mainLog.warn('[canvas] state consumer failed', error) } }
  }
  /** Every live carrier of one session (order: map insertion = open order). */
  private carriersOf(sessionId: string): CanvasEntry[] {
    return [...(this.popouts.get(sessionId)?.values() ?? [])]
  }
  /**
   * POO-341 r1 (review clean-up): the one-app-or-all carrier lookup shared by
   * the control entrypoints — with an `appId`, exactly that carrier (or none);
   * without it, every carrier of the session.
   */
  private carrierTargets(sessionId: string, appId?: string | null): CanvasEntry[] {
    return appId
      ? [this.popouts.get(sessionId)?.get(appId)].filter((entry): entry is CanvasEntry => Boolean(entry))
      : this.carriersOf(sessionId)
  }
  /**
   * One carrier of one session. With `appId` — exactly that app's. Without —
   * the currently MOUNTED carrier, else the popped-out one, else the first
   * (the legacy single-carrier spelling).
   */
  private carrierFor(sessionId: string, appId?: string | null): CanvasEntry | undefined {
    const carriers = this.popouts.get(sessionId)
    if (!carriers || carriers.size === 0) return undefined
    if (appId) return carriers.get(appId)
    const all = [...carriers.values()]
    const mounted = all.find((entry) => !entry.poppedOut && entry.mountedIn && !entry.mountedIn.isDestroyed())
    return mounted ?? all.find((entry) => entry.poppedOut) ?? all[0]
  }
  /**
   * All controls accept only the exact owner window or a canvas carrier
   * renderer of this session. The accepted host is `entry.host` — the window
   * the carrier CURRENTLY renders in ({@link bindHost} re-points it on every
   * mount, r1 review M4-a), which since POO-265 U5 starts as the right-pane
   * host. POO-341: the sender must own the REQUESTED carrier (`appId`) or —
   * when omitted — any carrier of the session; stale-scope carriers are
   * destroyed first and a request for one of them fails closed.
   *
   * POO-265 U6 phase C: the condition below also accepts the registered AREA
   * popout window — a carrier renderer may drive embed/unembed/destroy
   * exactly like the sidebar; an unregistered window stays refused
   * (fail-closed).
   */
  assertOwner(sessionId: string, senderId: number | null | undefined, workspaceId: string | null | undefined, appId?: string | null): CanvasEntry | undefined {
    const carriers = this.popouts.get(sessionId)
    const existing = carriers ? [...carriers.values()] : []
    if (existing.length === 0) return undefined
    // Stale scope destroys the carrier it belonged to — a request for THAT
    // carrier (or a legacy request while any carrier dies) throws instead of
    // operating on a revoked context.
    let revokedTarget = false
    for (const [id, entry] of [...carriers!]) {
      if (this.scopeCurrent(entry.scope)) continue
      this.destroy(sessionId, false, id)
      if (appId ? id === appId : true) revokedTarget = true
    }
    if (revokedTarget) throw new Error('Canvas scope has ended')
    const remaining = this.popouts.get(sessionId)
    if (!remaining || remaining.size === 0) return undefined
    const relevant = appId && remaining.has(appId) ? [remaining.get(appId)!] : [...remaining.values()]
    const owned = relevant.some((entry) =>
      entry.workspaceId === (workspaceId ?? null)
      && (senderId === entry.host.webContents.id || senderId === entry.view.webContents.id),
    )
    if (!owned) {
      // U6 phase C: the AREA popout carrier hosting this session's area is a
      // legitimate owner too — the canvas tab rides the standalone window and
      // its renderer drives the carrier exactly like the sidebar does.
      const carrier = this.areaPopoutWindowLookup?.(workspaceId ?? null, sessionId)
      if (!carrier || carrier.isDestroyed() || senderId !== carrier.webContents.id) {
        throw new Error('Canvas belongs to another window or workspace')
      }
    }
    return appId ? remaining.get(appId) : this.carrierFor(sessionId)
  }
  private mount(entry: CanvasEntry, target: BrowserWindow): void {
    if (entry.mountedIn === target) return
    if (entry.mountedIn && !entry.mountedIn.isDestroyed()) entry.mountedIn.removeBrowserView(entry.view)
    target.addBrowserView(entry.view)
    entry.mountedIn = target
  }
  private unmount(entry: CanvasEntry): void {
    if (entry.mountedIn && !entry.mountedIn.isDestroyed()) entry.mountedIn.removeBrowserView(entry.view)
    entry.mountedIn = null
  }
  /**
   * POO-265 U6 r1 (review M4-a): bind the release listeners to the CURRENT
   * host and re-point `entry.host` at it. The carrier view OUTLIVES host
   * windows — when it mounts into a new host (the area's independent window,
   * then back to the sidebar), the old host's `closed` /
   * `render-process-gone` / `did-start-navigation` listeners must detach and
   * the new host's must attach, or closing the ORIGINAL host would destroy a
   * canvas that now lives elsewhere. Occlusion restores
   * ({@link CanvasPopupManager.setEmbedOcclusion}) and the close-confirm
   * parent follow `entry.host`, so they track the new host for free. The
   * aux-renderer registration rides along.
   */
  private bindHost(entry: CanvasEntry, sessionId: string, appId: string, host: BrowserWindow): void {
    entry.cleanupHost()
    entry.host = host
    const current = entry
    const release = () => { if (this.popouts.get(sessionId)?.get(appId) === current) this.destroy(sessionId, true, appId) }
    const onNavigation = (_event: unknown, _url: string, sameDocument: boolean, mainFrame: boolean) => { if (mainFrame && !sameDocument) release() }
    const fail = () => { if (this.popouts.get(sessionId)?.get(appId) === current) this.failLoad(sessionId, appId, current) }
    host.once('closed', release)
    host.webContents.on('render-process-gone', release)
    host.webContents.on('did-start-navigation', onNavigation)
    entry.view.webContents.on('render-process-gone', fail)
    entry.cleanupHost = () => {
      host.off('closed', release)
      host.webContents.off('render-process-gone', release)
      host.webContents.off('did-start-navigation', onNavigation)
      entry.view.webContents.off('render-process-gone', fail)
    }
    this.windowManager?.registerAuxRenderer(entry.view.webContents.id, host, entry.workspaceId)
  }
  /** Clamp a sidebar bounds report and remember it for occlusion restores (POO-198). */
  private placeEmbeddedView(entry: CanvasEntry, bounds: BrowserEmbedBounds): void {
    const placed = { x: Math.max(0, Math.round(bounds.x)), y: Math.max(0, Math.round(bounds.y)), width: Math.max(1, Math.round(bounds.width)), height: Math.max(1, Math.round(bounds.height)) }
    entry.embedBounds = placed
    entry.view.setBounds(placed)
  }
  /** Mount into the sidebar host — unless window DOM currently covers the pane (POO-198). */
  private mountEmbedded(entry: CanvasEntry, target: BrowserWindow): void {
    this.mount(entry, target)
    if (target === entry.host && this.occludedEmbedHosts.has(target)) {
      entry.embedOccluded = true
      this.unmount(entry)
    }
  }
  /**
   * POO-265 U5 — general name of the embed entry (Plan decision I), POO-341
   * per-app (Plan item 5): mount ONE app's canvas carrier into `host` at
   * renderer-reported `bounds`, the SAME bounds-reporting contract the web
   * tabs use. Creates the carrier (BrowserView loading canvas-popout.html)
   * on first mount per app, preserves its guest across unmount/remount
   * cycles (the tab switch — every OTHER app of the session keeps its
   * carrier, mounted ones just yield the host), replaces it when the SAME
   * app's bundle identity changes, and defers to a live popup.
   *
   * HOST ABSTRACTION (U6 will reuse this from the area's independent window):
   * `host` is any BrowserWindow that renders the canvas slot and reports
   * bounds; ownership is checked by {@link assertOwner} — the extension point
   * comment there marks the one place U6 opens it to registered popout
   * windows. Occlusion yield (`setEmbedOcclusion`) and the legacy
   * detach/attach popup flow are untouched and keep working on top.
   */
  async mountToHost(sessionId: string, app_: CanvasPaneApp, host: BrowserWindow, workspaceId: string | null | undefined, bounds: BrowserEmbedBounds): Promise<void> {
    this.assertOwner(sessionId, host.webContents.id, workspaceId, app_.appId)
    let entry = this.popouts.get(sessionId)?.get(app_.appId)
    if (entry && entry.app.indexPath !== app_.indexPath) {
      // Same app, regenerated bundle — the old carrier dies and re-creates
      // (the legacy app-replacement behavior, narrowed to one app).
      this.destroy(sessionId, false, app_.appId)
      entry = undefined
    }
    if (!entry) {
      const token = captureCompleteTrustedSessionScopeToken(workspaceId)
      const scope = { token, epoch: getAccountTransitionEpoch(), generation: getTrustedAccountGeneration(), fence: getRuntimeFenceGeneration() }
      if (!this.scopeCurrent(scope)) throw new Error('Canvas scope is unavailable')
      const view = new BrowserView({ webPreferences: { preload: join(__dirname, 'bootstrap-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false, webviewTag: true } })
      entry = { view, host, popup: null, app: app_, workspaceId: workspaceId ?? null, poppedOut: false, visible: true, mountedIn: null, embedBounds: null, embedOccluded: false, scope, ready: Promise.resolve(), cleanupHost: () => {} }
      const carriers = this.popouts.get(sessionId) ?? new Map<string, CanvasEntry>()
      carriers.set(app_.appId, entry)
      this.popouts.set(sessionId, carriers)
      registerGenUiCarrier(view.webContents.id, sessionId)
      this.bindHost(entry, sessionId, app_.appId, host)
      view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      const current = entry
      const query = new URLSearchParams({ sessionId, app: JSON.stringify(app_) })
      const load = VITE_DEV_SERVER_URL ? view.webContents.loadURL(`${VITE_DEV_SERVER_URL}/canvas-popout.html?${query}`) : view.webContents.loadFile(join(__dirname, 'renderer/canvas-popout.html'), { search: query.toString() })
      entry.ready = load.catch(error => {
        if (this.popouts.get(sessionId)?.get(app_.appId) === current) this.failLoad(sessionId, app_.appId, current)
        throw error
      })
    }
    // Mounting this app yields the session's OTHER carriers currently on the
    // same host — unmounted but KEPT (their guests never remount; behavior 2).
    for (const [otherId, other] of [...(this.popouts.get(sessionId) ?? [])]) {
      if (otherId === app_.appId) continue
      if (other.poppedOut) continue
      if (other.mountedIn && other.mountedIn !== host && !other.mountedIn.isDestroyed()) continue
      other.embedOccluded = false
      this.unmount(other)
    }
    if (entry.poppedOut) return
    // POO-265 U6 r1 (review M4-a): the view moved hosts (sidebar ↔ the area's
    // independent window) — follow it, so release listens on the LIVE host and
    // occlusion restores / the confirm parent point at the current one.
    if (entry.host !== host) this.bindHost(entry, sessionId, app_.appId, host)
    // A canvas opening while window DOM covers the sidebar waits it out too
    // (POO-198) — otherwise the fresh view would cover the very overlay.
    this.mountEmbedded(entry, host)
    this.placeEmbeddedView(entry, bounds)
    entry.visible = true
    this.emit(sessionId, entry)
    await entry.ready
    if (this.popouts.get(sessionId)?.get(app_.appId) !== entry || !this.scopeCurrent(entry.scope)) throw new Error('Canvas scope or host has ended')
  }
  /** Legacy spelling of {@link mountToHost} — the canvasPane.EMBED channel keeps working unchanged (decision I). */
  async embed(sessionId: string, app_: CanvasPaneApp, host: BrowserWindow, workspaceId: string | null | undefined, bounds: BrowserEmbedBounds): Promise<void> {
    return this.mountToHost(sessionId, app_, host, workspaceId, bounds)
  }
  unembed(sessionId: string, senderId?: number | null, appId?: string | null): void {
    // r1 (review M4-b, 顺手项): only the host that ACTUALLY renders the view
    // may unembed it — an old host's late container unmount must not pull the
    // view off its CURRENT window. Main calls without a sender (the carrier
    // teardown path always means it). POO-341: without an appId every
    // currently mounted carrier of the session yields (the canvas slot is
    // gone as a whole).
    const targets = this.carrierTargets(sessionId, appId)
    if (!targets.length) return
    let changed = false
    for (const entry of targets) {
      if (entry.poppedOut) continue
      if (senderId != null && entry.mountedIn && !entry.mountedIn.isDestroyed() && senderId !== entry.mountedIn.webContents.id) continue
      // The sidebar container is gone for its own reasons — an in-flight window
      // occlusion must not bring this view back on its own (POO-198).
      entry.embedOccluded = false
      this.unmount(entry)
      changed = true
    }
    if (changed) this.emit(sessionId, targets[0])
  }
  /**
   * POO-198: the sidebar's canvas is a native view composited above the window
   * DOM, so a fullscreen overlay / modal scrim can never paint over it from the
   * renderer. While window DOM covers the pane, the view leaves the window;
   * when the DOM clears it comes back at its last sidebar bounds. Popped-out
   * canvases live in their own window and are never touched, and a canvas the
   * sidebar let go on purpose (unembed) stays gone.
   */
  setEmbedOcclusion(hostWindow: BrowserWindow, occluded: boolean): void {
    if (occluded) this.occludedEmbedHosts.add(hostWindow)
    else this.occludedEmbedHosts.delete(hostWindow)
    for (const entry of this.popouts.values()) {
      for (const carrier of entry.values()) {
        if (carrier.poppedOut) continue
        if (occluded) {
          if (carrier.mountedIn !== hostWindow) continue
          carrier.embedOccluded = true
          this.unmount(carrier)
        } else {
          if (!carrier.embedOccluded) continue
          carrier.embedOccluded = false
          this.mount(carrier, carrier.host)
          if (carrier.embedBounds) carrier.view.setBounds(carrier.embedBounds)
        }
      }
    }
  }
  /** POO-198: windows whose sidebar DOM is currently covering its native views. */
  private occludedEmbedHosts = new WeakSet<BrowserWindow>()
  detachToPopup(sessionId: string, _app?: CanvasPaneApp, _workspaceId?: string | null, appId?: string | null): void {
    const entry = this.carrierFor(sessionId, appId)
    if (!entry) throw new Error('Open the canvas before detaching it')
    if (entry.popup && !entry.popup.isDestroyed()) { this.focus(sessionId, appId); return }
    // Construct before moving the carrier: a failed popup leaves the sidebar intact.
    const popup = new BrowserWindow({ width: 880, height: 720, minWidth: 480, minHeight: 360, show: false, title: entry.app.title, backgroundColor: nativeTheme.shouldUseDarkColors ? '#2b292e' : '#fafafb', autoHideMenuBar: true })
    const layout = () => { const [width, height] = popup.getContentSize(); entry.view.setBounds({ x: 0, y: 0, width, height }) }
    try { this.mount(entry, popup); layout() } catch (error) { popup.destroy(); this.mountEmbedded(entry, entry.host); throw error }
    entry.popup = popup
    entry.poppedOut = true
    entry.visible = true
    popup.on('resize', layout)
    popup.on('close', event => { event.preventDefault(); this.hide(sessionId, entry.app.appId) })
    popup.on('closed', () => { if (entry.popup === popup) { entry.popup = null; entry.visible = false; this.emit(sessionId, entry) } })
    popup.show()
    popup.focus()
    this.emit(sessionId, entry)
  }
  attachFromPopup(sessionId: string, appId?: string | null): void {
    // Without an appId every popped-out carrier of the session returns; with
    // one, only that app's popup.
    const targets = this.carrierTargets(sessionId, appId).filter((entry) => entry.poppedOut)
    if (!targets.length) return
    for (const entry of targets) {
      this.unmount(entry)
      const popup = entry.popup
      entry.popup = null
      if (popup && !popup.isDestroyed()) popup.destroy()
      entry.poppedOut = false
      entry.visible = true
    }
    // Renderer measures the sidebar before the view is attached there.
    this.emit(sessionId, targets[0])
  }
  hide(sessionId: string, appId?: string | null): void {
    // POO-341: without an appId every carrier of the session hides (the
    // members-drawer suspend covers the whole pane); with one, only that app.
    const targets = this.carrierTargets(sessionId, appId)
    if (!targets.length) return
    for (const entry of targets) {
      if (entry.poppedOut) entry.popup?.hide()
      else this.unmount(entry)
      entry.visible = false
    }
    this.emit(sessionId, targets[0])
  }
  focus(sessionId: string, appId?: string | null): void {
    const entry = this.carrierFor(sessionId, appId)
    if (!entry) return
    if (entry.poppedOut && entry.popup && !entry.popup.isDestroyed()) { entry.popup.show(); entry.popup.focus() }
    entry.visible = true
    this.emit(sessionId, entry)
  }
  async requestDestroy(sessionId: string, aiActive: boolean, appId?: string | null): Promise<boolean> {
    const entry = this.carrierFor(sessionId, appId)
    if (!entry) return true
    if (aiActive) {
      const parent = entry.poppedOut && entry.popup ? entry.popup : entry.host
      const answer = await dialog.showMessageBox(parent, { type: 'warning', title: entry.app.title, message: i18n.t('genui.app.closeActiveTitle'), detail: i18n.t('genui.app.closeActiveBody'), buttons: [i18n.t('common.cancel'), i18n.t('common.close')], defaultId: 0, cancelId: 0 })
      if (answer.response !== 1) return false
    }
    if (this.popouts.get(sessionId)?.get(entry.app.appId) !== entry) return false
    this.destroy(sessionId, true, entry.app.appId)
    return true
  }
  /**
   * POO-341 (behavior 3 刷新): reload ONE app's carrier page — the guest
   * re-mounts from the bundle's initial state, the carrier view itself is
   * kept. Throws when that app has no live carrier (the RELOAD handler's
   * EMBED-style gate ran first; a missing carrier means the canvas was never
   * embedded).
   */
  reload(sessionId: string, app: CanvasPaneApp): void {
    const entry = this.popouts.get(sessionId)?.get(app.appId)
    if (!entry) throw new Error('Open the canvas before reloading it')
    if (!entry.view.webContents.isDestroyed()) entry.view.webContents.reloadIgnoringCache()
  }
  private failLoad(sessionId: string, appId: string, entry: CanvasEntry): void {
    this.destroy(sessionId, false, appId)
    for (const listener of this.stateListeners) { try { listener({ sessionId, poppedOut: false, isVisible: true, loadFailed: true }) } catch (error) { mainLog.warn('[canvas] failure consumer failed', error) } }
  }
  /**
   * Destroy one app's carrier (`appId`) or EVERY carrier of the session
   * (no appId — session teardown / RELEASE). ONE state emission per call;
   * `closed` rides it when nothing of the session is left.
   */
  destroy(sessionId: string, notify = true, appId?: string | null): void {
    const carriers = this.popouts.get(sessionId)
    if (!carriers) return
    const targets = appId
      ? (carriers.has(appId) ? [carriers.get(appId)!] : [])
      : [...carriers.values()]
    if (!targets.length) return
    for (const entry of targets) {
      carriers.delete(entry.app.appId)
      this.teardownEntry(entry)
    }
    if (carriers.size === 0) this.popouts.delete(sessionId)
    const remaining = this.popouts.get(sessionId)
    if (notify) this.emit(sessionId, undefined, !remaining || remaining.size === 0)
  }
  /** Release one carrier's owned resources (view, registrations, popup). Never throws. */
  private teardownEntry(entry: CanvasEntry): void {
    const wcId = entry.view.webContents.id
    const popup = entry.popup
    entry.popup = null
    const releases = [
      () => entry.cleanupHost(),
      () => this.unmount(entry),
      () => unregisterGenUiCarrier(wcId),
      () => this.windowManager?.unregisterAuxRenderer(wcId),
      () => { if (popup && !popup.isDestroyed()) popup.destroy() },
      () => { if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close({ waitForBeforeUnload: false }) },
    ]
    for (const release of releases) { try { release() } catch (error) { mainLog.error('[canvas] failed to release owned resource', error) } }
    entry.visible = false
  }
  /**
   * POO-265 U6 r1 (review M4-b): the AREA carrier went away (user close,
   * 「收回」, narrow→wide auto return, session teardown). Detach EVERY canvas
   * view of the session from the carrier window WITHOUT destroying them — a
   * view still attached at window destroy() dies with the window (engine
   * fact) and the generation in flight would be lost — and re-point the owner
   * binding at the workspace's MAIN window so the right pane can re-embed the
   * same views (assertOwner accepts the current `entry.host`). Views that
   * were never mounted in the carrier keep their sidebar binding untouched.
   * Popped-out carriers are left alone, as before.
   */
  carrierWentAway(sessionId: string): void {
    const carriers = this.carriersOf(sessionId)
    if (!carriers.length) return
    for (const entry of carriers) {
      if (entry.poppedOut) continue
      this.unmount(entry)
      entry.embedOccluded = false
      const main = entry.workspaceId ? this.windowManager?.getWindowByWorkspace?.(entry.workspaceId) ?? null : null
      if (main && !main.isDestroyed() && main !== entry.host) this.bindHost(entry, sessionId, entry.app.appId, main)
    }
    this.emit(sessionId, undefined)
  }
  releaseForHost(senderId: number): void {
    // POO-341: every carrier hosted by the dying window, across every app of
    // every session — one state emission per affected session.
    for (const sessionId of [...this.popouts.keys()]) {
      const carriers = this.popouts.get(sessionId)
      if (!carriers) continue
      let destroyed = false
      for (const [appId, entry] of [...carriers]) {
        if (entry.host.webContents.id !== senderId) continue
        this.destroy(sessionId, false, appId)
        destroyed = true
      }
      if (destroyed) {
        const remaining = this.popouts.get(sessionId)
        this.emit(sessionId, undefined, !remaining || remaining.size === 0)
      }
    }
  }
  isPoppedOut(sessionId: string): boolean { return this.carriersOf(sessionId).some((entry) => entry.poppedOut) }
  destroyAll(): void {
    for (const sessionId of [...this.popouts.keys()]) this.destroy(sessionId, true)
    this.offScope()
  }
}
export function isCanvasPopupSupported(): boolean { return typeof BrowserWindow !== 'undefined' && typeof app !== 'undefined' }
