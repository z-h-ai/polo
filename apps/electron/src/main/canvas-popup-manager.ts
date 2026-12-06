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

export class CanvasPopupManager {
  private popouts = new Map<string, CanvasEntry>()
  private windowManager: WindowManager | null = null
  private readonly offScope: () => void
  constructor() {
    this.offScope = onRuntimeScopeChanged(() => {
      for (const [id, entry] of [...this.popouts]) if (!this.scopeCurrent(entry.scope)) this.destroy(id)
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
  private emit(sessionId: string, entry: CanvasEntry, closed = false): void {
    const state = { sessionId, poppedOut: entry.poppedOut, isVisible: entry.visible, ...(closed ? { closed: true } : {}) }
    for (const listener of this.stateListeners) { try { listener(state) } catch (error) { mainLog.warn('[canvas] state consumer failed', error) } }
  }
  /**
   * All controls accept only the exact owner window or this canvas's carrier
   * renderer. The accepted host is `entry.host` — the window the canvas
   * CURRENTLY renders in ({@link bindHost} re-points it on every mount, r1
   * review M4-a), which since POO-265 U5 starts as the right-pane host.
   *
   * POO-265 U6 phase C: the condition below also accepts the registered AREA
   * popout window — a carrier renderer may drive embed/unembed/destroy
   * exactly like the sidebar; an unregistered window stays refused
   * (fail-closed).
   */
  assertOwner(sessionId: string, senderId: number | null | undefined, workspaceId: string | null | undefined): CanvasEntry | undefined {
    const entry = this.popouts.get(sessionId)
    if (entry && !this.scopeCurrent(entry.scope)) { this.destroy(sessionId); throw new Error('Canvas scope has ended') }
    if (entry && (entry.workspaceId !== (workspaceId ?? null) || (senderId !== entry.host.webContents.id && senderId !== entry.view.webContents.id))) {
      // U6 phase C: the AREA popout carrier hosting this session's area is a
      // legitimate owner too — the canvas tab rides the standalone window and
      // its renderer drives the carrier exactly like the sidebar does.
      const carrier = this.areaPopoutWindowLookup?.(workspaceId ?? null, sessionId)
      if (!carrier || carrier.isDestroyed() || senderId !== carrier.webContents.id) {
        throw new Error('Canvas belongs to another window or workspace')
      }
    }
    return entry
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
  private bindHost(entry: CanvasEntry, sessionId: string, host: BrowserWindow): void {
    entry.cleanupHost()
    entry.host = host
    const current = entry
    const release = () => { if (this.popouts.get(sessionId) === current) this.destroy(sessionId) }
    const onNavigation = (_event: unknown, _url: string, sameDocument: boolean, mainFrame: boolean) => { if (mainFrame && !sameDocument) release() }
    const fail = () => { if (this.popouts.get(sessionId) === current) this.failLoad(sessionId, current) }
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
   * POO-265 U5 — general name of the embed entry (Plan decision I): mount the
   * session's canvas carrier into `host` at renderer-reported `bounds`, the
   * SAME bounds-reporting contract the web tabs use. Creates the carrier
   * (BrowserView loading canvas-popout.html) on first mount, preserves its
   * guest across unmount/remount cycles (the U5 tab switch), replaces it when
   * a different app arrives, and defers to a live popup.
   *
   * HOST ABSTRACTION (U6 will reuse this from the area's independent window):
   * `host` is any BrowserWindow that renders the canvas slot and reports
   * bounds; ownership is checked by {@link assertOwner} — the extension point
   * comment there marks the one place U6 opens it to registered popout
   * windows. Occlusion yield (`setEmbedOcclusion`) and the legacy
   * detach/attach popup flow are untouched and keep working on top.
   */
  async mountToHost(sessionId: string, app_: CanvasPaneApp, host: BrowserWindow, workspaceId: string | null | undefined, bounds: BrowserEmbedBounds): Promise<void> {
    let entry = this.assertOwner(sessionId, host.webContents.id, workspaceId)
    if (entry && (entry.app.appId !== app_.appId || entry.app.indexPath !== app_.indexPath)) {
      this.destroy(sessionId, false)
      entry = undefined
    }
    if (!entry) {
      const token = captureCompleteTrustedSessionScopeToken(workspaceId)
      const scope = { token, epoch: getAccountTransitionEpoch(), generation: getTrustedAccountGeneration(), fence: getRuntimeFenceGeneration() }
      if (!this.scopeCurrent(scope)) throw new Error('Canvas scope is unavailable')
      const view = new BrowserView({ webPreferences: { preload: join(__dirname, 'bootstrap-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false, webviewTag: true } })
      entry = { view, host, popup: null, app: app_, workspaceId: workspaceId ?? null, poppedOut: false, visible: true, mountedIn: null, embedBounds: null, embedOccluded: false, scope, ready: Promise.resolve(), cleanupHost: () => {} }
      this.popouts.set(sessionId, entry)
      registerGenUiCarrier(view.webContents.id, sessionId)
      this.bindHost(entry, sessionId, host)
      view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      const current = entry
      const query = new URLSearchParams({ sessionId, app: JSON.stringify(app_) })
      const load = VITE_DEV_SERVER_URL ? view.webContents.loadURL(`${VITE_DEV_SERVER_URL}/canvas-popout.html?${query}`) : view.webContents.loadFile(join(__dirname, 'renderer/canvas-popout.html'), { search: query.toString() })
      entry.ready = load.catch(error => {
        if (this.popouts.get(sessionId) === current) this.failLoad(sessionId, current)
        throw error
      })
    }
    if (entry.poppedOut) return
    // POO-265 U6 r1 (review M4-a): the view moved hosts (sidebar ↔ the area's
    // independent window) — follow it, so release listens on the LIVE host and
    // occlusion restores / the confirm parent point at the current one.
    if (entry.host !== host) this.bindHost(entry, sessionId, host)
    // A canvas opening while window DOM covers the sidebar waits it out too
    // (POO-198) — otherwise the fresh view would cover the very overlay.
    this.mountEmbedded(entry, host)
    this.placeEmbeddedView(entry, bounds)
    entry.visible = true
    this.emit(sessionId, entry)
    await entry.ready
    if (this.popouts.get(sessionId) !== entry || !this.scopeCurrent(entry.scope)) throw new Error('Canvas scope or host has ended')
  }
  /** Legacy spelling of {@link mountToHost} — the canvasPane.EMBED channel keeps working unchanged (decision I). */
  async embed(sessionId: string, app_: CanvasPaneApp, host: BrowserWindow, workspaceId: string | null | undefined, bounds: BrowserEmbedBounds): Promise<void> {
    return this.mountToHost(sessionId, app_, host, workspaceId, bounds)
  }
  unembed(sessionId: string, senderId?: number | null): void {
    const entry = this.popouts.get(sessionId)
    if (!entry || entry.poppedOut) return
    // r1 (review M4-b, 顺手项): only the host that ACTUALLY renders the view
    // may unembed it — an old host's late container unmount must not pull the
    // view off its current window. Main calls without a sender (the carrier
    // teardown path always means it).
    if (senderId != null && entry.mountedIn && !entry.mountedIn.isDestroyed() && senderId !== entry.mountedIn.webContents.id) return
    // The sidebar container is gone for its own reasons — an in-flight window
    // occlusion must not bring this view back on its own (POO-198).
    entry.embedOccluded = false
    this.unmount(entry)
  }
  /**
   * POO-265 U6 r1 (review M4-b): the AREA carrier went away (user close,
   * 「收回」, narrow→wide auto return, session teardown). Detach the canvas
   * view from the carrier window WITHOUT destroying it — a view still
   * attached at window destroy() dies with the window (engine fact) and the
   * generation in flight would be lost — and re-point the owner binding at
   * the workspace's MAIN window so the right pane can re-embed the same view
   * (assertOwner accepts the current `entry.host`). A view that was never
   * mounted in the carrier keeps its sidebar binding untouched.
   */
  carrierWentAway(sessionId: string): void {
    const entry = this.popouts.get(sessionId)
    if (!entry || entry.poppedOut) return
    this.unmount(entry)
    entry.embedOccluded = false
    const main = entry.workspaceId ? this.windowManager?.getWindowByWorkspace?.(entry.workspaceId) ?? null : null
    if (main && !main.isDestroyed() && main !== entry.host) this.bindHost(entry, sessionId, main)
    this.emit(sessionId, entry)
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
      if (entry.poppedOut) continue
      if (occluded) {
        if (entry.mountedIn !== hostWindow) continue
        entry.embedOccluded = true
        this.unmount(entry)
      } else {
        if (!entry.embedOccluded) continue
        entry.embedOccluded = false
        this.mount(entry, entry.host)
        if (entry.embedBounds) entry.view.setBounds(entry.embedBounds)
      }
    }
  }
  /** POO-198: windows whose sidebar DOM is currently covering its native views. */
  private occludedEmbedHosts = new WeakSet<BrowserWindow>()
  detachToPopup(sessionId: string, _app?: CanvasPaneApp, _workspaceId?: string | null): void {
    const entry = this.popouts.get(sessionId)
    if (!entry) throw new Error('Open the canvas before detaching it')
    if (entry.popup && !entry.popup.isDestroyed()) { this.focus(sessionId); return }
    // Construct before moving the carrier: a failed popup leaves the sidebar intact.
    const popup = new BrowserWindow({ width: 880, height: 720, minWidth: 480, minHeight: 360, show: false, title: entry.app.title, backgroundColor: nativeTheme.shouldUseDarkColors ? '#2b292e' : '#fafafb', autoHideMenuBar: true })
    const layout = () => { const [width, height] = popup.getContentSize(); entry.view.setBounds({ x: 0, y: 0, width, height }) }
    try { this.mount(entry, popup); layout() } catch (error) { popup.destroy(); this.mountEmbedded(entry, entry.host); throw error }
    entry.popup = popup
    entry.poppedOut = true
    entry.visible = true
    popup.on('resize', layout)
    popup.on('close', event => { event.preventDefault(); this.hide(sessionId) })
    popup.on('closed', () => { if (entry.popup === popup) { entry.popup = null; entry.visible = false; this.emit(sessionId, entry) } })
    popup.show()
    popup.focus()
    this.emit(sessionId, entry)
  }
  attachFromPopup(sessionId: string): void {
    const entry = this.popouts.get(sessionId)
    if (!entry) return
    this.unmount(entry)
    const popup = entry.popup
    entry.popup = null
    if (popup && !popup.isDestroyed()) popup.destroy()
    entry.poppedOut = false
    entry.visible = true
    this.emit(sessionId, entry)
    // Renderer measures the sidebar before the view is attached there.
  }
  hide(sessionId: string): void {
    const entry = this.popouts.get(sessionId)
    if (!entry) return
    if (entry.poppedOut) entry.popup?.hide()
    else this.unmount(entry)
    entry.visible = false
    this.emit(sessionId, entry)
  }
  focus(sessionId: string): void {
    const entry = this.popouts.get(sessionId)
    if (!entry) return
    if (entry.poppedOut && entry.popup && !entry.popup.isDestroyed()) { entry.popup.show(); entry.popup.focus() }
    entry.visible = true
    this.emit(sessionId, entry)
  }
  async requestDestroy(sessionId: string, aiActive: boolean): Promise<boolean> {
    const entry = this.popouts.get(sessionId)
    if (!entry) return true
    if (aiActive) {
      const parent = entry.poppedOut && entry.popup ? entry.popup : entry.host
      const answer = await dialog.showMessageBox(parent, { type: 'warning', title: entry.app.title, message: i18n.t('genui.app.closeActiveTitle'), detail: i18n.t('genui.app.closeActiveBody'), buttons: [i18n.t('common.cancel'), i18n.t('common.close')], defaultId: 0, cancelId: 0 })
      if (answer.response !== 1) return false
    }
    if (this.popouts.get(sessionId) !== entry) return false
    this.destroy(sessionId)
    return true
  }
  private failLoad(sessionId: string, entry: CanvasEntry): void {
    this.destroy(sessionId, false)
    for (const listener of this.stateListeners) { try { listener({ sessionId, poppedOut: false, isVisible: true, loadFailed: true }) } catch (error) { mainLog.warn('[canvas] failure consumer failed', error) } }
  }
  destroy(sessionId: string, notify = true): void {
    const entry = this.popouts.get(sessionId)
    if (!entry) return
    this.popouts.delete(sessionId)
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
    if (notify) this.emit(sessionId, entry, true)
  }
  releaseForHost(senderId: number): void {
    for (const [id, entry] of this.popouts) if (entry.host.webContents.id === senderId) this.destroy(id)
  }
  isPoppedOut(sessionId: string): boolean { return this.popouts.get(sessionId)?.poppedOut ?? false }
  destroyAll(): void { for (const id of [...this.popouts.keys()]) this.destroy(id); this.offScope() }
}
export function isCanvasPopupSupported(): boolean { return typeof BrowserWindow !== 'undefined' && typeof app !== 'undefined' }
