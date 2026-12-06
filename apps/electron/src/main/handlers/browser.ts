import { BrowserWindow } from 'electron'
import { CodedError, RPC_CHANNELS, type BrowserPaneCreateOptions, type BrowserEmptyStateLaunchPayload, type BrowserEmbedBounds } from '../../shared/types'
import type { BrowserScreenshotOptions } from '../browser-pane-manager'
import { pushTyped, type RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from './handler-deps'
import { resolvePoloFileUrlPath } from '../browser-file-protocol'
import { handlerLog } from '../logger'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.browserPane.CREATE,
  RPC_CHANNELS.browserPane.DESTROY,
  // product-closure U12: explicit logout teardown (destroy all + clear
  // partition storage). Only ever invoked from the renderer's logout flow.
  RPC_CHANNELS.browserPane.DESTROY_ALL,
  RPC_CHANNELS.browserPane.LIST,
  RPC_CHANNELS.browserPane.NAVIGATE,
  RPC_CHANNELS.browserPane.GO_BACK,
  RPC_CHANNELS.browserPane.GO_FORWARD,
  RPC_CHANNELS.browserPane.RELOAD,
  RPC_CHANNELS.browserPane.STOP,
  RPC_CHANNELS.browserPane.FOCUS,
  RPC_CHANNELS.browserPane.LAUNCH,
  RPC_CHANNELS.browserPane.SNAPSHOT,
  RPC_CHANNELS.browserPane.CLICK,
  RPC_CHANNELS.browserPane.FILL,
  RPC_CHANNELS.browserPane.SELECT,
  RPC_CHANNELS.browserPane.SCREENSHOT,
  RPC_CHANNELS.browserPane.EVALUATE,
  RPC_CHANNELS.browserPane.SCROLL,
  RPC_CHANNELS.browserPane.EMBED,
  RPC_CHANNELS.browserPane.DETACH_TO_POPUP,
  RPC_CHANNELS.browserPane.SET_EMBED_BOUNDS,
  RPC_CHANNELS.browserPane.UNEMBED,
  RPC_CHANNELS.browserPane.SET_EMBED_OCCLUSION,
  RPC_CHANNELS.browserPane.SET_ELEMENT_PICKING,
  // POO-265 U7: page search on the embedded page view.
  RPC_CHANNELS.browserPane.FIND_IN_PAGE,
  RPC_CHANNELS.browserPane.STOP_FIND_IN_PAGE,
] as const

export function registerBrowserHandlers(server: RpcServer, deps: HandlerDeps): void {
  const { browserPaneManager, platform } = deps
  if (!browserPaneManager) return

  server.handle(RPC_CHANNELS.browserPane.CREATE, (ctx, input?: string | BrowserPaneCreateOptions) => {
    // Stamp the window with the requester's workspace so manual UI-opened
    // tabs stay scoped to the workspace where the user clicked. If
    // ctx.workspaceId is null (no workspace context — e.g. CLI / agent
    // harness), the window stays globally visible (legacy behavior).
    const workspaceId = ctx.workspaceId ?? null

    // Show requests share FOCUS routing, with the caller's main window as
    // the host. Creating the backing window never makes it visible.
    const id = typeof input === 'string'
      ? browserPaneManager.createInstance(input, { workspaceId })
      : input?.bindToSessionId
        ? browserPaneManager.createForSession(input.bindToSessionId, { show: false, allowReuseManual: false, workspaceId })
        : browserPaneManager.createInstance(input?.id, { show: false, workspaceId })
    if (typeof input !== 'string' && input?.show) {
      browserPaneManager.focus(id, resolveHostWindow(ctx.webContentsId) ?? undefined)
    }
    return id
  })

  server.handle(RPC_CHANNELS.browserPane.DESTROY, (_ctx, id: string) => {
    return browserPaneManager.requestDestroy(id)
  })

  // product-closure U12: logout teardown — destroy every instance AND clear
  // the shared partition's storage data (cookies, localStorage). Deliberately
  // an explicit renderer-initiated IPC: quitting or relaunching the app must
  // never wipe browser storage on its own. Awaiting the promise keeps the
  // caller synchronized (no re-login race against a still-clearing storage).
  server.handle(RPC_CHANNELS.browserPane.DESTROY_ALL, () => {
    return browserPaneManager.destroyAllAndClearStorage()
  })

  server.handle(RPC_CHANNELS.browserPane.LIST, () => {
    // Return all instances. Workspace isolation is enforced renderer-side
    // (filterInstancesForWorkspace), which knows BOTH the local workspace id
    // and the remote-mirror workspace id for the active workspace. A server-
    // side filter on ctx.workspaceId would miss remote-stamped tabs because
    // ctx.workspaceId is always the local id (set by updateClientWorkspace).
    return browserPaneManager.listInstances()
  })

  // POO-265 U3b (decision E / Spec D8 置灰的主进程一侧): the USER's navigation
  // entries refuse a tab the assistant is currently operating
  // (`agentControl.active && mode === 'none'`) with a coded error. The
  // assistant itself drives the SAME manager methods through the capability
  // channel (`dispatchCapability` → `perform`), which is deliberately NOT
  // gated — see browser-pane-manager.ts.
  const refuseIfAssistantOperating = (id: string): void => {
    if (browserPaneManager.isAssistantOperating(id)) {
      throw new CodedError('BROWSER_AGENT_OPERATING', `Browser instance "${id}" is currently operated by the assistant — take over or stop the assistant first.`)
    }
  }

  server.handle(RPC_CHANNELS.browserPane.NAVIGATE, async (_ctx, id: string, url: string) => {
    try {
      refuseIfAssistantOperating(id)
      return await browserPaneManager.navigate(id, url)
    } catch (err) {
      platform.logger.error(`[browser-pane] navigate failed for ${id}:`, err)
      throw err
    }
  })

  server.handle(RPC_CHANNELS.browserPane.GO_BACK, async (_ctx, id: string) => {
    try {
      refuseIfAssistantOperating(id)
      return await browserPaneManager.goBack(id)
    } catch (err) {
      platform.logger.error(`[browser-pane] goBack failed for ${id}:`, err)
      throw err
    }
  })

  server.handle(RPC_CHANNELS.browserPane.GO_FORWARD, async (_ctx, id: string) => {
    try {
      refuseIfAssistantOperating(id)
      return await browserPaneManager.goForward(id)
    } catch (err) {
      platform.logger.error(`[browser-pane] goForward failed for ${id}:`, err)
      throw err
    }
  })

  server.handle(RPC_CHANNELS.browserPane.RELOAD, (_ctx, id: string) => {
    refuseIfAssistantOperating(id)
    browserPaneManager.reload(id)
  })

  server.handle(RPC_CHANNELS.browserPane.STOP, (_ctx, id: string) => {
    browserPaneManager.stop(id)
  })

  server.handle(RPC_CHANNELS.browserPane.FOCUS, (ctx, id: string) => {
    browserPaneManager.focus(id, resolveHostWindow(ctx.webContentsId) ?? undefined)
  })

  // POO-135: embed/restore. The embed host is the calling window itself — the
  // sidebar lives in the main window's renderer, so the sender's
  // webContentsId resolves to the target BrowserWindow.
  const resolveHostWindow = (webContentsId?: number | null): BrowserWindow | null => {
    if (!webContentsId) return null
    return BrowserWindow.getAllWindows().find(
      (win) => !win.isDestroyed() && win.webContents?.id === webContentsId,
    ) ?? null
  }

  server.handle(RPC_CHANNELS.browserPane.EMBED, (ctx, id: string, bounds?: BrowserEmbedBounds) => {
    const hostWindow = resolveHostWindow(ctx.webContentsId)
    if (!hostWindow) {
      throw new Error('[browser-pane] embed failed: host window not found for sender')
    }
    browserPaneManager.embedInstance(id, hostWindow, bounds)
  })

  server.handle(RPC_CHANNELS.browserPane.DETACH_TO_POPUP, (_ctx, id: string) => {
    browserPaneManager.detachToPopup(id)
  })

  server.handle(RPC_CHANNELS.browserPane.SET_EMBED_BOUNDS, (ctx, id: string, bounds: BrowserEmbedBounds) => {
    const hostWindow = resolveHostWindow(ctx.webContentsId)
    if (!hostWindow) return
    browserPaneManager.setEmbedBounds(id, bounds)
  })

  // POO-135 r1: the sidebar container unmounted — stop the native view from
  // covering window content (it stays embedded; re-attaches on next bounds).
  server.handle(RPC_CHANNELS.browserPane.UNEMBED, (ctx, id: string) => {
    const hostWindow = resolveHostWindow(ctx.webContentsId)
    if (!hostWindow) return
    browserPaneManager.unembedInstance(id)
  })

  // POO-198: window DOM is about to cover (or has cleared from) this window's
  // sidebar — the embedded native views yield and come back in Main.
  server.handle(RPC_CHANNELS.browserPane.SET_EMBED_OCCLUSION, (ctx, occluded: boolean) => {
    const hostWindow = resolveHostWindow(ctx.webContentsId)
    if (!hostWindow) return
    browserPaneManager.setEmbedOcclusion(hostWindow, occluded)
  })

  server.handle(RPC_CHANNELS.browserPane.SET_ELEMENT_PICKING, async (_ctx, id: string, active: boolean, options?: { targetSessionId?: string | null }) => {
    try {
      await browserPaneManager.setElementPicking(id, active, options)
    } catch (err) {
      platform.logger.error(`[browser-pane] set-element-picking(${active}) failed for ${id}:`, err)
      throw err
    }
  })

  // POO-265 U7 (Spec D12): the renderer find bar drives page search on the
  // tab's page view; results ride FIND_RESULT back to the find bar mirror.
  server.handle(RPC_CHANNELS.browserPane.FIND_IN_PAGE, (_ctx, id: string, text: string, options?: { forward?: boolean; findNext?: boolean }) => {
    browserPaneManager.findInPage(id, text, options)
  })

  server.handle(RPC_CHANNELS.browserPane.STOP_FIND_IN_PAGE, (_ctx, id: string, action?: 'clearSelection' | 'keepSelection' | 'activateSelection') => {
    browserPaneManager.stopFindInPage(id, action)
  })

  server.handle(RPC_CHANNELS.browserPane.LAUNCH, async (ctx, payload: BrowserEmptyStateLaunchPayload) => {
    try {
      return await browserPaneManager.handleEmptyStateLaunchFromRenderer(ctx.webContentsId!, payload)
    } catch (err) {
      platform.logger.error('[browser-pane] empty-state launch IPC failed:', err)
      throw err
    }
  })

  server.handle(RPC_CHANNELS.browserPane.SNAPSHOT, async (_ctx, id: string) => {
    try {
      return await browserPaneManager.getAccessibilitySnapshot(id)
    } catch (err) {
      platform.logger.error(`[browser-pane] snapshot failed for ${id}:`, err)
      throw err
    }
  })

  server.handle(RPC_CHANNELS.browserPane.CLICK, async (_ctx, id: string, ref: string) => {
    try {
      return await browserPaneManager.clickElement(id, ref)
    } catch (err) {
      platform.logger.error(`[browser-pane] click failed for ${id} ref=${ref}:`, err)
      throw err
    }
  })

  server.handle(RPC_CHANNELS.browserPane.FILL, async (_ctx, id: string, ref: string, value: string) => {
    try {
      return await browserPaneManager.fillElement(id, ref, value)
    } catch (err) {
      platform.logger.error(`[browser-pane] fill failed for ${id} ref=${ref}:`, err)
      throw err
    }
  })

  server.handle(RPC_CHANNELS.browserPane.SELECT, async (_ctx, id: string, ref: string, value: string) => {
    try {
      return await browserPaneManager.selectOption(id, ref, value)
    } catch (err) {
      platform.logger.error(`[browser-pane] select failed for ${id} ref=${ref}:`, err)
      throw err
    }
  })

  server.handle(RPC_CHANNELS.browserPane.SCREENSHOT, async (_ctx, id: string, options?: BrowserScreenshotOptions) => {
    try {
      const result = await browserPaneManager.screenshot(id, options)
      return {
        base64: result.imageBuffer.toString('base64'),
        imageFormat: result.imageFormat,
        metadata: result.metadata,
      }
    } catch (err) {
      platform.logger.error(`[browser-pane] screenshot failed for ${id}:`, err)
      throw err
    }
  })

  server.handle(RPC_CHANNELS.browserPane.EVALUATE, async (_ctx, id: string, expression: string) => {
    try {
      return await browserPaneManager.evaluate(id, expression)
    } catch (err) {
      platform.logger.error(`[browser-pane] evaluate failed for ${id}:`, err)
      throw err
    }
  })

  server.handle(RPC_CHANNELS.browserPane.SCROLL, async (_ctx, id: string, direction: string, amount?: number) => {
    const validDirections = ['up', 'down', 'left', 'right']
    if (!validDirections.includes(direction)) {
      throw new Error(`Invalid scroll direction: ${direction}`)
    }
    try {
      return await browserPaneManager.scroll(id, direction as 'up' | 'down' | 'left' | 'right', amount)
    } catch (err) {
      platform.logger.error(`[browser-pane] scroll failed for ${id}:`, err)
      throw err
    }
  })

  // Forward browser events to all locally-connected renderers. Workspace
  // isolation is enforced renderer-side (filterInstancesForWorkspace), which
  // handles both the local workspace id and the remote-mirror workspace id.
  //
  // We can't route STATE_CHANGED to `{ to: 'workspace', workspaceId }` here
  // because the broadcast routing uses the client's transport-level workspaceId
  // (the local Polo AI window's id, set by `updateClientWorkspace`),
  // while remote-bridged instances are stamped with the remote server's
  // workspaceId. The two never match, so a workspace-targeted broadcast would
  // silently fail to reach the renderer. Broadcast to all + filter in the
  // renderer is the contract that actually works in both local-only and
  // remote-mirror deployments.
  browserPaneManager.onOpenRequested?.((info, host, reason) => {
    // POO-265 U2 (Plan decision C): the area manager orchestrates FIRST —
    // auto-presentation may expand the area / switch to the assistant tab /
    // emit a flash — then the legacy OPEN_REQUESTED push goes out unchanged.
    deps.browserAreaManager?.presentInstance(info.id, host, reason, { openRequested: true })
    const clientId = deps.windowManager?.getClientIdForWindow(host.webContents.id)
    if (!clientId) throw new Error('[browser-pane] sidebar renderer is not connected')
    pushTyped(server, RPC_CHANNELS.browserPane.OPEN_REQUESTED, { to: 'client', clientId }, info, reason)
  })

  browserPaneManager.onStateChange((info) => {
    // POO-265 U2: BPM's state/removed slots are single and this handler owns
    // them — forward into the area manager (title/url mirror + orphan agent
    // tab adoption) before the broadcast.
    deps.browserAreaManager?.onInstanceStateChanged(info)
    pushTyped(server, RPC_CHANNELS.browserPane.STATE_CHANGED, { to: 'all' }, info)
  })

  browserPaneManager.onRemoved((id) => {
    // POO-265 U2: forward instance removal (any path) into the area manager —
    // its areas shrink with their tabs and empty areas are deleted.
    deps.browserAreaManager?.onInstanceRemoved(id)
    pushTyped(server, RPC_CHANNELS.browserPane.REMOVED, { to: 'all' }, id)
  })

  browserPaneManager.onInteracted((id) => {
    pushTyped(server, RPC_CHANNELS.browserPane.INTERACTED, { to: 'all' }, id)
  })

  // POO-265 U3b (decision E / Spec D8 自动呈现): the agent-control
  // 未激活 → 激活 jump drives the area manager's ONCE-PER-TAB automatic
  // presentation (expand + switch for the current session, else flash).
  // Like BPM's other single slots this one is owned HERE and forwarded —
  // the area manager never subscribes BPM callbacks directly.
  browserPaneManager.onAgentControlActivated((id, host) => {
    deps.browserAreaManager?.presentInstance(id, host, 'automatic')
  })

  // POO-135: element picker outcomes — same broadcast + renderer-filter
  // contract as the other browser events (the picking renderer may be the
  // main window's sidebar, the popup toolbar, or a remote client).
  browserPaneManager.onElementPickerEvent((event) => {
    pushTyped(server, RPC_CHANNELS.browserPane.ELEMENT_PICKER_EVENT, { to: 'all' }, event)
  })

  // product-closure U11: terminal download outcomes — broadcast-only (no
  // request channel), same contract as the other browser events. The
  // renderer filters by workspace and toasts with a reveal-in-folder action.
  browserPaneManager.onDownloadEvent((event) => {
    pushTyped(server, RPC_CHANNELS.browserPane.DOWNLOAD_EVENT, { to: 'all' }, event)
  })

  // POO-265 U7 (decision J): BPM matches the AREA shortcuts on its
  // webContents (page views, overlay capsule) and dispatches here — the area
  // manager resolves the area and drives closeTab / restoreClosedTab / the
  // find-bar & address-bar nudges. Zoom never leaves BPM.
  browserPaneManager.onAreaShortcut((payload) => {
    deps.browserAreaManager?.handleInstanceShortcut(payload)
  })

  browserPaneManager.onOpenLinkInNewTab((payload) => {
    // U6U7-r1 seam gap 3 (fixed U9): a LOCAL link's 「在新标签页打开链接」
    // (right-clicked inside a rendered file tab — its anchors are rewritten to
    // polo-file:) must open a FILE tab, exactly like the trusted-click path —
    // routing it through openUrl would create a web tab whose navigation the
    // protocol whitelist then refuses, stranding an empty tab. http(s) links
    // keep the Spec D3 conversation-link orchestration.
    if (payload.url.startsWith('polo-file:')) {
      const resolved = resolvePoloFileUrlPath(payload.url)
      if (resolved.ok && deps.browserAreaManager?.openFileForTab(payload.instanceId, resolved.path)) return
      handlerLog.warn(`[browser] context-menu polo-file link lost its area: ${payload.url}`)
      return
    }
    // Spec D3: the context menu's 「在新标签页打开链接」 goes through the SAME
    // open/dedup orchestration as a conversation link (never the assistant tab).
    deps.browserAreaManager?.openUrl({ url: payload.url, workspaceId: payload.workspaceId, sessionId: payload.sessionId ?? '', activation: 'active' })
  })

  browserPaneManager.onFindResult((result) => {
    pushTyped(server, RPC_CHANNELS.browserPane.FIND_RESULT, { to: 'all' }, {
      id: result.instanceId,
      matches: result.matches,
      activeMatchOrdinal: result.activeMatchOrdinal,
    })
  })
}
