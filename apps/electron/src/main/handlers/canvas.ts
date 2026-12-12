import { existsSync, statSync } from 'node:fs'
import { BrowserWindow } from 'electron'
import { RPC_CHANNELS, type BrowserEmbedBounds, type CanvasPaneApp } from '../../shared/types'
import { pushTyped, type RpcServer } from '@polo-ai/server-core/transport'
import { resolve } from 'path'
import { resolveTrustedSessionContext, type GenUiDeps } from './genui'
import type { HandlerDeps } from './handler-deps'

export const HANDLED_CHANNELS = [RPC_CHANNELS.canvasPane.EMBED, RPC_CHANNELS.canvasPane.UNEMBED, RPC_CHANNELS.canvasPane.SET_EMBED_OCCLUSION, RPC_CHANNELS.canvasPane.HIDE, RPC_CHANNELS.canvasPane.DESTROY, RPC_CHANNELS.canvasPane.RELEASE, RPC_CHANNELS.canvasPane.DETACH_TO_POPUP, RPC_CHANNELS.canvasPane.ATTACH_FROM_POPUP, RPC_CHANNELS.canvasPane.FOCUS, RPC_CHANNELS.canvasPane.RELOAD] as const

/**
 * POO-265 U5 r1 (review Minor1): the canvas appId shape BOTH embed gates
 * enforce — this file's EMBED and browser-area's OPEN_CANVAS_TAB — kept as
 * one copy so the gates cannot drift.
 */
export const CANVAS_APP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/**
 * POO-341: the canvas app bundle path resolver the BrowserAreaManager's
 * restart hydration consumes (`setCanvasAppPathResolver`). Derives
 * `<dataPath>/genui-apps/<appId>/index.html` from the TRUSTED session
 * context — the same anchor as the pin audit (the calling workspace mapping
 * is the only anchor; the managed-vs-storage identity cross-check rejects a
 * moved or fabricated session, which is what keeps another account's or
 * workspace's persisted tabs from restoring) — and requires the file to
 * exist. Null (never a throw) for every unresolvable input: the hydration
 * drops the entry silently.
 */
export type CanvasAppPathResolver = (input: { sessionId: string; workspaceId: string | null; appId: string }) => string | null

export function createCanvasAppPathResolver(deps: GenUiDeps): CanvasAppPathResolver {
  return ({ sessionId, workspaceId, appId }) => {
    try {
      if (!CANVAS_APP_ID_PATTERN.test(appId)) return null
      const { dataPath } = resolveTrustedSessionContext({ workspaceId, webContentsId: null }, deps, sessionId)
      const bundlePath = resolve(dataPath, 'genui-apps', appId, 'index.html')
      if (!existsSync(bundlePath) || !statSync(bundlePath).isFile()) return null
      return bundlePath
    } catch {
      return null
    }
  }
}

export function registerCanvasPaneHandlers(server: RpcServer, deps: HandlerDeps): void {
  const manager = deps.canvasPopupManager
  if (!manager) return
  server.handle(RPC_CHANNELS.canvasPane.EMBED, (ctx, sessionId: string, app: CanvasPaneApp, bounds: BrowserEmbedBounds) => {
    const host = BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.webContents.id === ctx.webContentsId)
    if (!host || deps.windowManager?.getWorkspaceForWindow(host.webContents.id) !== ctx.workspaceId) throw new Error('Canvas owner window is unavailable')
    if (!sessionId || !app?.appId || !app.indexPath || !bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) || bounds.width <= 0 || bounds.height <= 0) throw new Error('Invalid canvas embed request')
    const { dataPath } = resolveTrustedSessionContext(ctx, deps, sessionId)
    if (!CANVAS_APP_ID_PATTERN.test(app.appId) || resolve(app.indexPath) !== resolve(dataPath, 'genui-apps', app.appId, 'index.html')) throw new Error('Canvas bundle identity mismatch')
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
    const host = BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.webContents.id === ctx.webContentsId)
    if (host) manager.setEmbedOcclusion(host, occluded)
  })
  server.handle(RPC_CHANNELS.canvasPane.HIDE, (ctx, id: string, appId?: string) => { guard(ctx, id, appId); manager.hide(id, appId) })
  server.handle(RPC_CHANNELS.canvasPane.DESTROY, async (ctx, id: string, appId?: string) => { const original = guard(ctx, id, appId); const session = await deps.sessionManager?.getSession(id); if (guard(ctx, id, appId) !== original) return false; return manager.requestDestroy(id, Boolean(session?.isProcessing), appId) })
  server.handle(RPC_CHANNELS.canvasPane.DETACH_TO_POPUP, (ctx, id: string, app: CanvasPaneApp, appId?: string) => { guard(ctx, id, appId); manager.detachToPopup(id, app, ctx.workspaceId, appId) })
  server.handle(RPC_CHANNELS.canvasPane.ATTACH_FROM_POPUP, (ctx, id: string, appId?: string) => { guard(ctx, id, appId); manager.attachFromPopup(id, appId) })
  server.handle(RPC_CHANNELS.canvasPane.FOCUS, (ctx, id: string, appId?: string) => { guard(ctx, id, appId); manager.focus(id, appId) })
  // POO-341 (behavior 3 刷新): reload ONE app's carrier. The gate mirrors
  // EMBED (owner window, trusted session context, bundle path equality) —
  // the renderer names ids only, Main derives the path. Async so a gate
  // rejection reaches the RPC caller as a rejected promise.
  server.handle(RPC_CHANNELS.canvasPane.RELOAD, async (ctx, sessionId: string, app: CanvasPaneApp) => {
    const host = BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.webContents.id === ctx.webContentsId)
    if (!host || deps.windowManager?.getWorkspaceForWindow(host.webContents.id) !== ctx.workspaceId) throw new Error('Canvas owner window is unavailable')
    if (!sessionId || !app?.appId || !app.indexPath) throw new Error('Invalid canvas reload request')
    const { dataPath } = resolveTrustedSessionContext(ctx, deps, sessionId)
    if (!CANVAS_APP_ID_PATTERN.test(app.appId) || resolve(app.indexPath) !== resolve(dataPath, 'genui-apps', app.appId, 'index.html')) throw new Error('Canvas bundle identity mismatch')
    return manager.reload(sessionId, app)
  })
  manager.onStateChanged(state => pushTyped(server, RPC_CHANNELS.canvasPane.STATE_CHANGED, { to: 'all' }, state))
}
