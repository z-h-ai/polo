import { describe, expect, it, mock } from 'bun:test'
let sequence = 100
let failPopup = false
let failLoad = false
let allocatedViews = 0
let deferredLoad: Promise<void> | null = null
const registrations = new Map<number, string>()
class FakeWindow {
  webContents = {
    id: ++sequence, events: new Map<string, (...args: any[]) => void>(),
    on(name: string, fn: any) { this.events.set(name, fn) },
    off(name: string) { this.events.delete(name) },
    emit(name: string, ...args: any[]) { this.events.get(name)?.(...args) },
  }
  dead = false
  visible = false
  views: any[] = []
  events = new Map<string, (...args: any[]) => void>()
  constructor() { if (failPopup) throw new Error('popup creation failed') }
  isDestroyed() { return this.dead }
  getContentSize() { return [880, 720] }
  addBrowserView(view: any) { this.views.push(view) }
  removeBrowserView(view: any) { this.views = this.views.filter(v => v !== view) }
  show() { this.visible = true }
  focus() {}
  hide() { this.visible = false }
  on(name: string, fn: any) { this.events.set(name, fn) }
  off(name: string) { this.events.delete(name) }
  once(name: string, fn: any) { this.on(name, fn) }
  destroy() { this.dead = true; this.events.get('closed')?.() }
  close() { this.events.get('close')?.({ preventDefault() {} }) }
}
class FakeView {
  constructor() { allocatedViews += 1 }
  bounds: any
  webContents = { id: ++sequence, dead: false, setWindowOpenHandler() {}, loadURL: async () => { if (failLoad) throw new Error('carrier unavailable') }, loadFile: async () => { if (failLoad) throw new Error('carrier unavailable'); if (deferredLoad) await deferredLoad }, on() {}, off() {}, isDestroyed() { return this.dead }, close() { this.dead = true } }
  setBounds(bounds: any) { this.bounds = bounds }
}
mock.module('electron', () => ({ BrowserView: FakeView, BrowserWindow: FakeWindow, app: {}, dialog: { showMessageBox: async () => ({ response: 0 }) }, nativeTheme: { shouldUseDarkColors: false } }))
mock.module('../webview-security', () => ({ registerGenUiCarrier: (id: number, session: string) => registrations.set(id, session), unregisterGenUiCarrier: (id: number) => registrations.delete(id) }))
const { setSyncTrustedProductSpaceAccountId, beginAccountTransition, settleAccountTransition } = await import('@polo-ai/server-core/handlers/rpc/trusted-product-space-account')
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount, setRuntimeProductSpaceRestricted } = await import('@polo-ai/server-core/runtime/product-space-executions')
const { CanvasPopupManager } = await import('../canvas-popup-manager')
const appInfo = { appId: 'guide', title: 'Guide', indexPath: '/owned/session/guide/index.html' }
const bounds = { x: 10, y: 50, width: 450, height: 700 }
async function setup() {
  setSyncTrustedProductSpaceAccountId(null)
  setRuntimeActiveProductSpace(null)
  failLoad = false
  failPopup = false
  const host = new FakeWindow()
  const manager = new CanvasPopupManager()
  const scopes = new Map<number, unknown>()
  manager.setWindowManager({ registerAuxRenderer: (id: number, _host: any, ws: string) => scopes.set(id, ws), unregisterAuxRenderer: (id: number) => scopes.delete(id) } as any)
  await manager.embed('sess-a', appInfo, host as any, 'ws-a', bounds)
  const entry = () => (manager as any).popouts.get('sess-a')?.get('guide')
  return { host, manager, entry, scopes }
}
describe('persistent canvas carrier ownership and recovery', async () => {
  it('moves one carrier, hides in place, and returns without rebuilding the guest owner', async () => {
    const { host, manager, entry } = await setup()
    const view = entry().view
    manager.detachToPopup('sess-a')
    const popup = entry().popup
    expect(host.views).not.toContain(view)
    expect(popup.views).toContain(view)
    popup.close()
    expect(entry().poppedOut).toBe(true)
    expect(entry().visible).toBe(false)
    expect(view.webContents.dead).toBe(false)
    manager.focus('sess-a')
    expect(popup.visible).toBe(true)
    manager.attachFromPopup('sess-a')
    await manager.embed('sess-a', appInfo, host as any, 'ws-a', bounds)
    expect(entry().view).toBe(view)
    expect(host.views).toContain(view)
    expect(popup.dead).toBe(true)
    manager.destroyAll()
  })
  it('cancelling a close during AI work preserves its original location and carrier', async () => {
    const { manager, entry } = await setup()
    manager.detachToPopup('sess-a')
    const original = entry()
    const accepted = await manager.requestDestroy('sess-a', true)
    expect(accepted).toBe(false)
    expect(entry()).toBe(original)
    expect(entry().poppedOut).toBe(true)
    expect(entry().view.webContents.dead).toBe(false)
    manager.destroyAll()
  })
  it('popup creation failure leaves the original sidebar view and registration intact', async () => {
    const { host, manager, entry } = await setup()
    const view = entry().view
    failPopup = true
    expect(() => manager.detachToPopup('sess-a')).toThrow('popup creation failed')
    failPopup = false
    expect(host.views).toContain(view)
    expect(entry().poppedOut).toBe(false)
    expect(registrations.get(view.webContents.id)).toBe('sess-a')
    manager.destroyAll()
  })
  it('host reload and renderer crash revoke carriers without renderer RELEASE', async () => {
    const first = await setup()
    const firstView = first.entry().view
    first.host.webContents.emit('did-start-navigation', {}, 'file:///reload', false, true)
    expect(firstView.webContents.dead).toBe(true)
    expect(first.scopes.size).toBe(0)
    first.manager.destroyAll()
    const second = await setup()
    const secondView = second.entry().view
    second.host.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(secondView.webContents.dead).toBe(true)
    expect(second.scopes.size).toBe(0)
    second.manager.destroyAll()
  })
  it('Main account transition revokes an existing popup synchronously', async () => {
    const { manager, entry, scopes } = await setup()
    manager.detachToPopup('sess-a')
    const view = entry().view, popup = entry().popup
    const epoch = beginAccountTransition()
    expect(view.webContents.dead).toBe(true)
    expect(popup.dead).toBe(true)
    expect(scopes.size).toBe(0)
    settleAccountTransition(epoch, 'abort')
    manager.destroyAll()
  })
  it('asynchronous carrier failure rejects embed, retains an explicit failure state and permits retry', async () => {
    const { host, manager, scopes } = await setup()
    manager.destroy('sess-a')
    const states: any[] = []
    manager.onStateChanged(state => states.push(state))
    failLoad = true
    await expect(manager.embed('sess-a', appInfo, host as any, 'ws-a', bounds)).rejects.toThrow('carrier unavailable')
    expect(scopes.size).toBe(0)
    expect(states.at(-1)).toMatchObject({ sessionId: 'sess-a', isVisible: true, loadFailed: true })
    expect(states.at(-1).closed).toBeUndefined()
    failLoad = false
    await manager.embed('sess-a', appInfo, host as any, 'ws-a', bounds)
    expect(scopes.size).toBe(1)
    manager.destroyAll()
  })
  it('restricted and partially signed-out scopes allocate zero native views', async () => {
    const host = new FakeWindow()
    const attempt = async () => {
      const manager = new CanvasPopupManager(), before = allocatedViews
      try { await expect(manager.embed('sess-a', appInfo, host as any, 'ws-a', bounds)).rejects.toThrow('scope is unavailable'); expect(allocatedViews).toBe(before) } finally { manager.destroyAll() }
    }
    setSyncTrustedProductSpaceAccountId('account-a'); setRuntimeActiveProductSpaceAccount('account-a'); setRuntimeActiveProductSpace('space-a')
    setRuntimeProductSpaceRestricted('space-a', true)
    await attempt()
    setRuntimeProductSpaceRestricted('space-a', false)
    setSyncTrustedProductSpaceAccountId(null)
    await attempt() // signed out while the old fence survives
    setRuntimeActiveProductSpace(null)
    const epoch = beginAccountTransition()
    try { await attempt() } finally { settleAccountTransition(epoch, 'abort') }
  })
  it('a mid-flight replacement for the SAME app cannot make the older EMBED report success (POO-341: per-app carrier)', async () => {
    const { host, manager, entry } = await setup()
    manager.destroy('sess-a')
    let release!: () => void
    deferredLoad = new Promise<void>(resolve => { release = resolve })
    const old = manager.embed('sess-a', appInfo, host as any, 'ws-a', bounds)
    const observed = old.catch(error => error)
    deferredLoad = null
    // The bundle regenerated mid-flight: the SAME app's stale carrier is
    // destroyed and re-created — a DIFFERENT app would simply get its own
    // carrier and the older embed would legitimately succeed.
    await manager.embed('sess-a', { ...appInfo, indexPath: '/owned/session/guide/index-v2.html', version: 2 }, host as any, 'ws-a', bounds)
    release()
    expect(await observed).toBeInstanceOf(Error)
    expect(entry().app.indexPath).toBe('/owned/session/guide/index-v2.html')
    manager.destroyAll()
  })
  it('foreign workspace and foreign sender controls fail before changing the surface', async () => {
    const { host, manager, entry } = await setup()
    expect(() => manager.assertOwner('sess-a', host.webContents.id, 'ws-b')).toThrow()
    expect(() => manager.assertOwner('sess-a', host.webContents.id + 10, 'ws-a')).toThrow()
    expect(entry().poppedOut).toBe(false)
    manager.destroyAll()
  })
  it('host destruction and scope release destroy exactly owned views and registrations', async () => {
    const { host, manager, entry, scopes } = await setup()
    const view = entry().view
    manager.releaseForHost(host.webContents.id + 10)
    expect(view.webContents.dead).toBe(false)
    host.destroy()
    expect(view.webContents.dead).toBe(true)
    expect(scopes.size).toBe(0)
    expect(registrations.has(view.webContents.id)).toBe(false)
    const second = await setup()
    const other = second.entry().view
    second.manager.releaseForHost(second.host.webContents.id)
    expect(other.webContents.dead).toBe(true)
    second.manager.destroyAll()
  })
})

describe('POO-198 canvas embed occlusion (sidebar view yields to window DOM)', () => {
  it('occluding unmounts the view from the sidebar; clearing remounts it at its last bounds', async () => {
    const { host, manager, entry } = await setup()
    const view = entry().view
    expect(host.views).toContain(view)

    manager.setEmbedOcclusion(host as any, true)
    expect(host.views).not.toContain(view)
    expect(entry().embedOccluded).toBe(true)

    manager.setEmbedOcclusion(host as any, false)
    expect(host.views).toContain(view)
    expect(entry().embedOccluded).toBe(false)
    expect(view.bounds).toEqual(bounds)
    manager.destroyAll()
  })

  it('bounds updated while occluded win on restore, and a popped-out canvas is untouched', async () => {
    const { host, manager, entry } = await setup()
    manager.setEmbedOcclusion(host as any, true)
    await manager.embed('sess-a', appInfo, host as any, 'ws-a', { x: 20, y: 0, width: 380, height: 600 })
    expect(host.views).not.toContain(entry().view)

    manager.setEmbedOcclusion(host as any, false)
    expect(entry().view.bounds).toEqual({ x: 20, y: 0, width: 380, height: 600 })
    manager.destroyAll()

    const popped = await setup()
    popped.manager.detachToPopup('sess-a')
    const popup = popped.entry().popup
    popup.views.length = 0
    popped.manager.setEmbedOcclusion(popped.host as any, true)
    expect(popup.views).toEqual([])
    expect(popped.entry().embedOccluded).toBe(false)
    popped.manager.destroyAll()
  })

  it('a canvas the sidebar let go (unembed) stays gone after an occlusion clear; a canvas opened under an overlay waits it out', async () => {
    const { host, manager, entry } = await setup()
    manager.unembed('sess-a')
    manager.setEmbedOcclusion(host as any, false)
    expect(host.views).not.toContain(entry().view)
    manager.destroyAll()

    const under = await setup()
    under.manager.unembed('sess-a')
    under.manager.setEmbedOcclusion(under.host as any, true)
    await under.manager.embed('sess-a', appInfo, under.host as any, 'ws-a', bounds)
    expect(under.host.views).not.toContain(under.entry().view)
    under.manager.setEmbedOcclusion(under.host as any, false)
    expect(under.host.views).toContain(under.entry().view)
    under.manager.destroyAll()
  })
})

describe('POO-265 U6 r1 (review M4-a/M4-b): the canvas carrier survives host changes', () => {
  /** A manager whose windowManager resolves ws-a's MAIN window (carrierWentAway rebinds there). */
  function makeManager(main: FakeWindow) {
    const manager = new CanvasPopupManager()
    manager.setWindowManager({
      registerAuxRenderer: () => {},
      unregisterAuxRenderer: () => {},
      getWindowByWorkspace: (workspaceId: string | null) => (workspaceId === 'ws-a' ? (main as unknown as Electron.BrowserWindow) : null),
    } as never)
    return manager
  }

  it('M4-a: mounting into the carrier re-points the owner binding — closing the ORIGINAL main window keeps the canvas alive; occlusion restores follow the CURRENT host', async () => {
    const main = new FakeWindow()
    const manager = makeManager(main)
    const carrier = new FakeWindow()
    manager.setAreaPopoutWindowLookup(() => carrier as unknown as Electron.BrowserWindow)
    await manager.embed('sess-a', appInfo, main as any, 'ws-a', bounds)
    const view = (manager as any).popouts.get('sess-a')?.get('guide').view

    // The area's carrier takes over: entry.host + the three release listeners follow.
    await manager.mountToHost('sess-a', appInfo, carrier as any, 'ws-a', bounds)
    const entry = (manager as any).popouts.get('sess-a')?.get('guide')
    expect(entry.host).toBe(carrier)
    expect(carrier.views).toContain(view)
    expect(main.views).not.toContain(view)

    // Closing the ORIGINAL main window must NOT destroy the canvas (r1 M4-a).
    main.destroy()
    expect(view.webContents.dead).toBe(false)
    expect((manager as any).popouts.has('sess-a')).toBe(true)

    // Occlusion restores mount into the CURRENT host (the carrier), never the
    // dead original (setEmbedOcclusion reads entry.host).
    manager.setEmbedOcclusion(carrier as any, true)
    expect(carrier.views).not.toContain(view)
    manager.setEmbedOcclusion(carrier as any, false)
    expect(carrier.views).toContain(view)
    manager.destroyAll()
  })

  it('M4-a: the binding follows the view — closing the NEW host (the carrier) still destroys the canvas', async () => {
    const main = new FakeWindow()
    const manager = makeManager(main)
    const carrier = new FakeWindow()
    manager.setAreaPopoutWindowLookup(() => carrier as unknown as Electron.BrowserWindow)
    await manager.embed('sess-a', appInfo, main as any, 'ws-a', bounds)
    const view = (manager as any).popouts.get('sess-a')?.get('guide').view
    await manager.mountToHost('sess-a', appInfo, carrier as any, 'ws-a', bounds)
    carrier.destroy()
    expect(view.webContents.dead).toBe(true)
    manager.destroyAll()
  })

  it('M4-b: carrierWentAway (carrier close / auto return) detaches the view ALIVE, re-points the binding at the workspace main window, and the pane re-embeds the SAME view', async () => {
    const main = new FakeWindow()
    const manager = makeManager(main)
    const carrier = new FakeWindow()
    manager.setAreaPopoutWindowLookup(() => carrier as unknown as Electron.BrowserWindow)
    await manager.embed('sess-a', appInfo, main as any, 'ws-a', bounds)
    const view = (manager as any).popouts.get('sess-a')?.get('guide').view
    await manager.mountToHost('sess-a', appInfo, carrier as any, 'ws-a', bounds)

    // The carrier tears down (red traffic light / 「收回」 / narrow→wide return).
    manager.carrierWentAway('sess-a')
    // The view SURVIVED and is off the dying window…
    expect(view.webContents.dead).toBe(false)
    expect(carrier.views).not.toContain(view)
    // …and the owner binding points at the pane again.
    expect((manager as any).popouts.get('sess-a')?.get('guide').host).toBe(main)

    // The right pane re-embeds the SAME view (assertOwner accepts the rebound host).
    await manager.mountToHost('sess-a', appInfo, main as any, 'ws-a', bounds)
    expect(main.views).toContain(view)
    manager.destroyAll()
  })

  it('M4-b 顺手项: a stale host UNEMBED does not pull the view off its current window; the current host unembeds as before', async () => {
    const main = new FakeWindow()
    const manager = makeManager(main)
    const carrier = new FakeWindow()
    manager.setAreaPopoutWindowLookup(() => carrier as unknown as Electron.BrowserWindow)
    await manager.embed('sess-a', appInfo, main as any, 'ws-a', bounds)
    const view = (manager as any).popouts.get('sess-a')?.get('guide').view
    await manager.mountToHost('sess-a', appInfo, carrier as any, 'ws-a', bounds)

    // The OLD host's late container unmount (sender = the main window) — ignored.
    manager.unembed('sess-a', main.webContents.id)
    expect(carrier.views).toContain(view)
    // The CURRENT host's unembed is honored.
    manager.unembed('sess-a', carrier.webContents.id)
    expect(carrier.views).not.toContain(view)
    manager.destroyAll()
  })
})
