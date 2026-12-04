/**
 * POO-265 U2 — browser AREA RPC handlers (Plan decision C).
 *
 * The renderer's mirror surface for `BrowserAreaManager`: list / open /
 * activate / close / restore / reorder / collapse / current-session /
 * area-focus / control-support, plus the STATE_CHANGED / REMOVED / FLASH_TAB
 * broadcasts.
 *
 * Workspace ownership (decision B): every session-addressed request resolves
 * the caller's LOCAL workspace id `L` = `ctx.workspaceId ??
 * windowManager.getWorkspaceForWindow(ctx.webContentsId)`. A session the
 * local server knows must live in `L` (precedent: handlers/canvas.ts); a
 * session that exists only on a remote server requires its area (when one
 * exists) to live in `L`. Violations return a coded error
 * (`BROWSER_INSTANCE_NOT_OWNED`).
 *
 * Broadcasts go to ALL renderers `{ to: 'all' }` and carry BOTH workspace
 * ids; the renderer filters on the pair — the contract that works for local
 * and remote-mirror deployments (see handlers/browser.ts for the full
 * rationale). Later units APPEND here: U5 openCanvasTab / pinCanvasTab, U6
 * popOut / returnToSidebar / focusPopout, U8 openFile (Plan decision C).
 */

import { BrowserWindow } from 'electron'
import { RPC_CHANNELS } from '../../shared/types'
import { pushTyped, type RpcServer } from '@polo-ai/server-core/transport'
import { CodedError } from '@polo-ai/shared/protocol'
import type {
  BrowserAreaCloseTabRequest,
  BrowserAreaMoveTabRequest,
  BrowserAreaOpenUrlRequest,
  BrowserAreaSetAreaFocusRequest,
  BrowserAreaSetCollapsedRequest,
  BrowserAreaSetControlSupportedRequest,
} from '@polo-ai/shared/protocol'
import type { HandlerDeps } from './handler-deps'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.browserArea.LIST,
  RPC_CHANNELS.browserArea.OPEN_URL,
  RPC_CHANNELS.browserArea.OPEN_NEW_TAB,
  RPC_CHANNELS.browserArea.ACTIVATE_TAB,
  RPC_CHANNELS.browserArea.CLOSE_TAB,
  RPC_CHANNELS.browserArea.RESTORE_CLOSED_TAB,
  RPC_CHANNELS.browserArea.MOVE_TAB,
  RPC_CHANNELS.browserArea.SET_COLLAPSED,
  RPC_CHANNELS.browserArea.SET_ACTIVE_SESSION,
  RPC_CHANNELS.browserArea.SET_AREA_FOCUS,
  RPC_CHANNELS.browserArea.SET_CONTROL_SUPPORTED,
] as const

export function registerBrowserAreaHandlers(server: RpcServer, deps: HandlerDeps): void {
  const manager = deps.browserAreaManager
  if (!manager) return

  /**
   * Resolve the caller's local workspace id and prove the session belongs to
   * it. `ctx.workspaceId` is already `L` (set by updateClientWorkspace); a
   * caller without workspace context falls back to its window's mapping.
   */
  const requireCallerWorkspace = async (
    ctx: { workspaceId?: string | null; webContentsId?: number | null },
    sessionId?: string | null,
  ): Promise<string | null> => {
    const callerWorkspace = ctx.workspaceId
      ?? (ctx.webContentsId != null
        ? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId) ?? null
        : null)
    if (!callerWorkspace) {
      throw new CodedError('HANDLER_ERROR', 'Cannot determine the caller workspace for this browser area request.')
    }
    if (sessionId && deps.sessionManager) {
      // Locally-known session: its own workspace must be the caller's
      // (precedent handlers/canvas.ts). A session that exists only on a
      // remote server falls through to the area check below.
      const session = await deps.sessionManager.getSession(sessionId).catch(() => null)
      if (session && session.workspaceId !== callerWorkspace) {
        throw new CodedError('BROWSER_INSTANCE_NOT_OWNED',
          `Session "${sessionId}" does not belong to this workspace.`)
      }
      if (!session) {
        // Remote-only session: the area, when one exists, must live in L.
        const area = manager.peekArea(callerWorkspace, sessionId)
        if (area && area.workspaceId !== callerWorkspace) {
          throw new CodedError('BROWSER_INSTANCE_NOT_OWNED',
            `Session "${sessionId}" does not belong to this workspace.`)
        }
      }
    }
    return callerWorkspace
  }

  server.handle(RPC_CHANNELS.browserArea.LIST, () => {
    return manager.list()
  })

  server.handle(RPC_CHANNELS.browserArea.OPEN_URL, async (ctx, input: BrowserAreaOpenUrlRequest) => {
    if (!input || typeof input.url !== 'string' || !input.url) {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openUrl requires { sessionId, url }.')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.openUrl({ url: input.url, workspaceId, sessionId: input.sessionId, activation: input.activation })
  })

  server.handle(RPC_CHANNELS.browserArea.OPEN_NEW_TAB, async (ctx, input: { sessionId: string }) => {
    if (!input?.sessionId) throw new CodedError('HANDLER_ERROR', 'browserArea.openNewTab requires { sessionId }.')
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.openNewTab({ workspaceId, sessionId: input.sessionId })
  })

  server.handle(RPC_CHANNELS.browserArea.ACTIVATE_TAB, async (ctx, input: { sessionId: string; tabId: string }) => {
    if (!input?.sessionId || !input?.tabId) {
      throw new CodedError('HANDLER_ERROR', 'browserArea.activateTab requires { sessionId, tabId }.')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.activateTab({ workspaceId, sessionId: input.sessionId, tabId: input.tabId })
  })

  server.handle(RPC_CHANNELS.browserArea.CLOSE_TAB, async (ctx, input: BrowserAreaCloseTabRequest) => {
    if (!input?.sessionId || !input?.tabId) {
      throw new CodedError('HANDLER_ERROR', 'browserArea.closeTab requires { sessionId, tabId }.')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    // The close confirmation dialog parents to the caller's window.
    const hostWindow = ctx.webContentsId != null
      ? BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && win.webContents?.id === ctx.webContentsId) ?? null
      : null
    return manager.closeTab({ workspaceId, sessionId: input.sessionId, tabId: input.tabId, hostWindow })
  })

  server.handle(RPC_CHANNELS.browserArea.RESTORE_CLOSED_TAB, async (ctx, input: { sessionId: string }) => {
    if (!input?.sessionId) throw new CodedError('HANDLER_ERROR', 'browserArea.restoreClosedTab requires { sessionId }.')
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.restoreClosedTab({ workspaceId, sessionId: input.sessionId })
  })

  server.handle(RPC_CHANNELS.browserArea.MOVE_TAB, async (ctx, input: BrowserAreaMoveTabRequest) => {
    if (!input?.sessionId || !input?.tabId || typeof input.toIndex !== 'number') {
      throw new CodedError('HANDLER_ERROR', 'browserArea.moveTab requires { sessionId, tabId, toIndex }.')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.moveTab({ workspaceId, sessionId: input.sessionId, tabId: input.tabId, toIndex: input.toIndex })
  })

  server.handle(RPC_CHANNELS.browserArea.SET_COLLAPSED, async (ctx, input: BrowserAreaSetCollapsedRequest) => {
    if (!input?.sessionId || typeof input.collapsed !== 'boolean') {
      throw new CodedError('HANDLER_ERROR', 'browserArea.setCollapsed requires { sessionId, collapsed }.')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.setCollapsed({ workspaceId, sessionId: input.sessionId, collapsed: input.collapsed })
  })

  server.handle(RPC_CHANNELS.browserArea.SET_ACTIVE_SESSION, async (ctx, input: { sessionId: string }) => {
    if (!input?.sessionId) throw new CodedError('HANDLER_ERROR', 'browserArea.setActiveSession requires { sessionId }.')
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    manager.setActiveSession({ workspaceId, sessionId: input.sessionId })
  })

  server.handle(RPC_CHANNELS.browserArea.SET_AREA_FOCUS, async (ctx, input: BrowserAreaSetAreaFocusRequest) => {
    if (!input?.sessionId || typeof input.focused !== 'boolean') {
      throw new CodedError('HANDLER_ERROR', 'browserArea.setAreaFocus requires { sessionId, focused }.')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    manager.setAreaFocus({ workspaceId, sessionId: input.sessionId, focused: input.focused })
  })

  server.handle(RPC_CHANNELS.browserArea.SET_CONTROL_SUPPORTED, async (ctx, input: BrowserAreaSetControlSupportedRequest) => {
    if (!input?.sessionId || typeof input.supported !== 'boolean') {
      throw new CodedError('HANDLER_ERROR', 'browserArea.setControlSupported requires { sessionId, supported }.')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    manager.setControlSupported({ workspaceId, sessionId: input.sessionId, supported: input.supported })
  })

  // Broadcasts — { to: 'all' }, renderer filters on the dual workspace ids.
  manager.onAreaChanged((area) => {
    pushTyped(server, RPC_CHANNELS.browserArea.STATE_CHANGED, { to: 'all' }, area)
  })
  manager.onAreaRemoved((payload) => {
    pushTyped(server, RPC_CHANNELS.browserArea.REMOVED, { to: 'all' }, payload)
  })
  manager.onFlashTab((payload) => {
    pushTyped(server, RPC_CHANNELS.browserArea.FLASH_TAB, { to: 'all' }, payload)
  })
}
