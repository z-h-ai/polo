import { existsSync, statSync } from 'node:fs'
import { BrowserWindow } from 'electron'
import { RPC_CHANNELS, type BrowserEmbedBounds, type CanvasPaneApp } from '../../shared/types'
import { pushTyped, type RpcServer } from '@polo-ai/server-core/transport'
import { resolve } from 'path'
import { resolveTrustedSessionContext, type GenUiDeps } from './genui'
import { CANVAS_APP_ID_PATTERN } from '../browser-area-canvas-persistence'
import type { HandlerDeps } from './handler-deps'

export { CANVAS_APP_ID_PATTERN }

export const HANDLED_CHANNELS = [RPC_CHANNELS.canvasPane.EMBED, RPC_CHANNELS.canvasPane.UNEMBED, RPC_CHANNELS.canvasPane.SET_EMBED_OCCLUSION, RPC_CHANNELS.canvasPane.HIDE, RPC_CHANNELS.canvasPane.DESTROY, RPC_CHANNELS.canvasPane.RELEASE, RPC_CHANNELS.canvasPane.DETACH_TO_POPUP, RPC_CHANNELS.canvasPane.ATTACH_FROM_POPUP, RPC_CHANNELS.canvasPane.FOCUS, RPC_CHANNELS.canvasPane.RELOAD] as const

/**
 * POO-341: the canvas app bundle path resolver the BrowserAreaManager's
 * restart hydration consumes (`setCanvasAppPathResolver`). Derives
 * `<dataPath>/genui-apps/<appId>/index.html` from the TRUSTED session
 * context — the same anchor as the pin audit (the calling workspace mapping
 * is the only anchor; the managed-vs-storage identity cross-check rejects a
 * moved or fabricated session, which is what keeps another account's or
 * workspace's persisted tabs from restoring).
 *
 * r1 review High-5 — the resolver DISTINGUISHES the two failure shapes so an
 * unresolvable context cannot permanently lose the user's tabs:
 * - returns the bundle path: the context resolved and the file exists;
 * - returns null: the trusted context resolved but the bundle FILE is gone
 *   (or the appId shape is invalid) — the intended APPTAB-06 drop;
 * - THROWS: the session context cannot be resolved for this call — every
 *   `resolveTrustedSessionContext` failure is a `CodedError` (workspace
 *   unknown or unregistered, session not found or moved, storage identity
 *   mismatch, an empty workspaceId; r2 review Nit-6 there is no "storage not
 *   hydrated yet" form). The hydration skips the entry, KEEPS the stored
 *   record and retries on the session's next activation.
 */
export type CanvasAppPathResolver = (input: { sessionId: string; workspaceId: string | null; appId: string }) => string | null

export function createCanvasAppPathResolver(deps: GenUiDeps): CanvasAppPathResolver {
  return ({ sessionId, workspaceId, appId }) => {
    if (!CANVAS_APP_ID_PATTERN.test(appId)) return null
    // NOT caught: a failing trusted-context resolution is the DEFERRED shape
    // (see the type contract above) — only malformed ids and missing files
    // come back as null.
    const { dataPath } = resolveTrustedSessionContext({ workspaceId, webContentsId: null }, deps, sessionId)
    const bundlePath = resolve(dataPath, 'genui-apps', appId, 'index.html')
    if (!existsSync(bundlePath)) return null
    try {
      if (!statSync(bundlePath).isFile()) return null
    } catch {
      return null // vanished between the existence check and the stat — same missing shape
    }
    return bundlePath
  }
}

export function registerCanvasPaneHandlers(server: RpcServer, deps: HandlerDeps): void {
  const manager = deps.canvasPopupManager
  if (!manager) return
  /**
   * POO-341 r1 (review Medium-3): the gate EMBED and RELOAD share, extracted
   * so the two channels cannot drift. Order: the sender must be a window
   * whose workspace mapping matches the caller context (the EMBED ownership
   * check) → the payload shape → the TRUSTED session context → full bundle
   * path equality (the renderer names ids only, Main derives the path).
   * EMBED additionally runs `assertOwner` inside the manager's
   * `mountToHost`; RELOAD calls it explicitly below.
   */
  const findHost = (webContentsId?: number | null) => BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.webContents.id === webContentsId)
  const assertCanvasBundleGate = (ctx: { workspaceId?: string | null; webContentsId?: number | null }, sessionId: string, app: CanvasPaneApp, op: string): { host: NonNullable<ReturnType<typeof findHost>>; dataPath: string } => {
    const host = findHost(ctx.webContentsId)
    if (!host || deps.windowManager?.getWorkspaceForWindow(host.webContents.id) !== ctx.workspaceId) throw new Error('Canvas owner window is unavailable')
    if (!sessionId || !app?.appId || !app.indexPath) throw new Error(`Invalid canvas ${op} request`)
    const { dataPath } = resolveTrustedSessionContext(ctx, deps, sessionId)
    if (!CANVAS_APP_ID_PATTERN.test(app.appId) || resolve(app.indexPath) !== resolve(dataPath, 'genui-apps', app.appId, 'index.html')) throw new Error('Canvas bundle identity mismatch')
    return { host, dataPath }
  }
  server.handle(RPC_CHANNELS.canvasPane.EMBED, (ctx, sessionId: string, app: CanvasPaneApp, bounds: BrowserEmbedBounds) => {
    const { host } = assertCanvasBundleGate(ctx, sessionId, app, 'embed')
    if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) || bounds.width <= 0 || bounds.height <= 0) throw new Error('Invalid canvas embed request')
    return manager.embed(sessionId, app, host, ctx.workspaceId, bounds)
  })
  server.handle(RPC_CHANNELS.canvasPane.RELEASE, ctx => { if (ctx.webContentsId) manager.releaseForHost(ctx.webContentsId) })
  // POO-341: the per-app carriers accept an optional appId on every control;
  // without one the legacy session-wide spelling applies.
  const guard = (ctx: { webContentsId?: number | null; workspaceId?: string | null }, id: string, appId?: string | null) => manager.assertOwner(id, ctx.webContentsId, ctx.workspaceId, appId)
  // r1 (review M4-b, 顺手项): the sender rides along — a stale host's late
  // container unmount must not pull the view off its CURRENT window (carrier).
  server.handle(RPC_CHANNELS.canvasPane.UNEMBED, (ctx, id: string, appId?: string) => { guard(ctx, id, appId); manager.unembed(id, ctx.webContentsId ?? null, appId) })
  // POO-198: window DOM is about to cover (or has cleared from) this window's
  // sidebar — every canvas embedded there yields and comes back in Main. Not
  // owner-guarded on purpose: it is a window-scoped bulk op, like RELEASE.
  server.handle(RPC_CHANNELS.canvasPane.SET_EMBED_OCCLUSION, (ctx, occluded: boolean) => {
    const host = findHost(ctx.webContentsId)
    if (host) manager.setEmbedOcclusion(host, occluded)
  })
  server.handle(RPC_CHANNELS.canvasPane.HIDE, (ctx, id: string, appId?: string) => { guard(ctx, id, appId); manager.hide(id, appId) })
  server.handle(RPC_CHANNELS.canvasPane.DESTROY, async (ctx, id: string, appId?: string) => { const original = guard(ctx, id, appId); const session = await deps.sessionManager?.getSession(id); if (guard(ctx, id, appId) !== original) return false; return manager.requestDestroy(id, Boolean(session?.isProcessing), appId) })
  server.handle(RPC_CHANNELS.canvasPane.DETACH_TO_POPUP, (ctx, id: string, app: CanvasPaneApp, appId?: string) => { guard(ctx, id, appId); manager.detachToPopup(id, app, ctx.workspaceId, appId) })
  server.handle(RPC_CHANNELS.canvasPane.ATTACH_FROM_POPUP, (ctx, id: string, appId?: string) => { guard(ctx, id, appId); manager.attachFromPopup(id, appId) })
  server.handle(RPC_CHANNELS.canvasPane.FOCUS, (ctx, id: string, appId?: string) => { guard(ctx, id, appId); manager.focus(id, appId) })
  // POO-341 (behavior 3 刷新): reload ONE app's carrier through the SAME gate
  // EMBED runs (owner window + workspace mapping, trusted session context,
  // bundle path equality — r1 review Medium-3) PLUS the explicit
  // `assertOwner` EMBED gets via `mountToHost`: only the carrier's current
  // host or a registered popout window may reload it. Async so a gate
  // rejection reaches the RPC caller as a rejected promise.
  server.handle(RPC_CHANNELS.canvasPane.RELOAD, async (ctx, sessionId: string, app: CanvasPaneApp) => {
    const { host } = assertCanvasBundleGate(ctx, sessionId, app, 'reload')
    manager.assertOwner(sessionId, host.webContents.id, ctx.workspaceId, app.appId)
    return manager.reload(sessionId, app)
  })
  manager.onStateChanged(state => pushTyped(server, RPC_CHANNELS.canvasPane.STATE_CHANGED, { to: 'all' }, state))
}
