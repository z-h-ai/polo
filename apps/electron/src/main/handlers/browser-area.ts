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
 * local server knows must live in `L` (precedent: handlers/canvas.ts). A
 * session the local server does NOT know (e.g. it exists only on a remote
 * server) may still open its `(L, sessionId)` area — the compound key makes
 * every area the caller can reach live in `L` by construction, and another
 * workspace's area is simply unreachable (fail-closed, r1 Minor2). Violations
 * for locally-known sessions return a coded error
 * (`BROWSER_INSTANCE_NOT_OWNED`).
 *
 * openUrl validates the scheme BEFORE a tab is created (r1 Minor1): only
 * http(s) passes (`about:blank` allowed), anything else is a coded
 * HANDLER_ERROR — a blocked scheme must not leave a ghost tab behind.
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
import { resolveBrowserNavigationUrl } from '../browser-navigation-scheme'
import type {
  BrowserAreaCloseTabRequest,
  BrowserAreaFocusPopoutRequest,
  BrowserAreaMoveTabRequest,
  BrowserAreaOpenUrlRequest,
  BrowserAreaPopOutRequest,
  BrowserAreaReturnToSidebarRequest,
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
  RPC_CHANNELS.browserArea.POP_OUT,
  RPC_CHANNELS.browserArea.RETURN_TO_SIDEBAR,
  RPC_CHANNELS.browserArea.FOCUS_POPOUT,
] as const

export function registerBrowserAreaHandlers(server: RpcServer, deps: HandlerDeps): void {
  const manager = deps.browserAreaManager
  if (!manager) return

  /**
   * String-typed payload fields (r1 Minor6): truthiness alone lets a number
   * through, which only fails later as a raw TypeError inside the manager —
   * the RPC surface must fail with a coded HANDLER_ERROR instead.
   */
  const requireString = (value: unknown, field: string, op: string): string => {
    if (typeof value !== 'string' || !value) {
      throw new CodedError('HANDLER_ERROR', `browserArea.${op} requires ${field} as a string.`)
    }
    return value
  }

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
      // (precedent handlers/canvas.ts). A session the local server does not
      // know falls through — the compound `(L, sessionId)` key already
      // guarantees it can only ever reach or create areas inside L (r1
      // Minor2: the previous "area must live in L" branch here was dead code
      // and was removed; areas are keyed by the caller workspace, so an
      // existing area always lives in L by construction).
      const session = await deps.sessionManager.getSession(sessionId).catch(() => null)
      if (session && session.workspaceId !== callerWorkspace) {
        throw new CodedError('BROWSER_INSTANCE_NOT_OWNED',
          `Session "${sessionId}" does not belong to this workspace.`)
      }
    }
    return callerWorkspace
  }

  server.handle(RPC_CHANNELS.browserArea.LIST, () => {
    return manager.list()
  })

  server.handle(RPC_CHANNELS.browserArea.OPEN_URL, async (ctx, input: BrowserAreaOpenUrlRequest) => {
    // Trim before the emptiness check (r2 N4): an all-whitespace address must
    // be refused — it used to pass the truthiness check and resolve into an
    // empty-query search page.
    if (!input || typeof input.url !== 'string' || !input.url.trim()) {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openUrl requires { sessionId, url }.')
    }
    requireString(input.sessionId, 'sessionId', 'openUrl')
    // Scheme guard BEFORE any tab is created (r1 Minor1): a blocked scheme
    // must fail as a coded error instead of leaving a ghost tab whose mirror
    // shows an address the engine never loaded. Only http(s) passes;
    // `about:blank` (the initial empty document) stays allowed. The message
    // carries the protocol only — the raw address may contain local paths.
    const resolution = resolveBrowserNavigationUrl(input.url)
    if (!resolution.ok) {
      throw new CodedError('HANDLER_ERROR', `browserArea.openUrl cannot open "${resolution.protocol}" URLs.`)
    }
    const resolvedUrl = resolution.url.toLowerCase()
    if (!resolvedUrl.startsWith('http://') && !resolvedUrl.startsWith('https://') && resolvedUrl !== 'about:blank') {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openUrl only accepts http(s) URLs (about:blank allowed).')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.openUrl({ url: input.url, workspaceId, sessionId: input.sessionId, activation: input.activation })
  })

  server.handle(RPC_CHANNELS.browserArea.OPEN_NEW_TAB, async (ctx, input: { sessionId: string }) => {
    requireString(input?.sessionId, 'sessionId', 'openNewTab')
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.openNewTab({ workspaceId, sessionId: input.sessionId })
  })

  server.handle(RPC_CHANNELS.browserArea.ACTIVATE_TAB, async (ctx, input: { sessionId: string; tabId: string }) => {
    requireString(input?.sessionId, 'sessionId', 'activateTab')
    requireString(input?.tabId, 'tabId', 'activateTab')
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.activateTab({ workspaceId, sessionId: input.sessionId, tabId: input.tabId })
  })

  server.handle(RPC_CHANNELS.browserArea.CLOSE_TAB, async (ctx, input: BrowserAreaCloseTabRequest) => {
    requireString(input?.sessionId, 'sessionId', 'closeTab')
    requireString(input?.tabId, 'tabId', 'closeTab')
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    // The close confirmation dialog parents to the caller's window.
    const hostWindow = ctx.webContentsId != null
      ? BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && win.webContents?.id === ctx.webContentsId) ?? null
      : null
    return manager.closeTab({ workspaceId, sessionId: input.sessionId, tabId: input.tabId, hostWindow })
  })

  server.handle(RPC_CHANNELS.browserArea.RESTORE_CLOSED_TAB, async (ctx, input: { sessionId: string }) => {
    requireString(input?.sessionId, 'sessionId', 'restoreClosedTab')
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.restoreClosedTab({ workspaceId, sessionId: input.sessionId })
  })

  server.handle(RPC_CHANNELS.browserArea.MOVE_TAB, async (ctx, input: BrowserAreaMoveTabRequest) => {
    requireString(input?.sessionId, 'sessionId', 'moveTab')
    requireString(input?.tabId, 'tabId', 'moveTab')
    if (typeof input?.toIndex !== 'number') {
      throw new CodedError('HANDLER_ERROR', 'browserArea.moveTab requires { sessionId, tabId, toIndex }.')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.moveTab({ workspaceId, sessionId: input.sessionId, tabId: input.tabId, toIndex: input.toIndex })
  })

  server.handle(RPC_CHANNELS.browserArea.SET_COLLAPSED, async (ctx, input: BrowserAreaSetCollapsedRequest) => {
    requireString(input?.sessionId, 'sessionId', 'setCollapsed')
    if (typeof input?.collapsed !== 'boolean') {
      throw new CodedError('HANDLER_ERROR', 'browserArea.setCollapsed requires { sessionId, collapsed }.')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.setCollapsed({ workspaceId, sessionId: input.sessionId, collapsed: input.collapsed })
  })

  server.handle(RPC_CHANNELS.browserArea.SET_ACTIVE_SESSION, async (ctx, input: { sessionId: string }) => {
    requireString(input?.sessionId, 'sessionId', 'setActiveSession')
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    manager.setActiveSession({ workspaceId, sessionId: input.sessionId })
  })

  server.handle(RPC_CHANNELS.browserArea.SET_AREA_FOCUS, async (ctx, input: BrowserAreaSetAreaFocusRequest) => {
    requireString(input?.sessionId, 'sessionId', 'setAreaFocus')
    if (typeof input?.focused !== 'boolean') {
      throw new CodedError('HANDLER_ERROR', 'browserArea.setAreaFocus requires { sessionId, focused }.')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    manager.setAreaFocus({ workspaceId, sessionId: input.sessionId, focused: input.focused })
  })

  server.handle(RPC_CHANNELS.browserArea.SET_CONTROL_SUPPORTED, async (ctx, input: BrowserAreaSetControlSupportedRequest) => {
    requireString(input?.sessionId, 'sessionId', 'setControlSupported')
    if (typeof input?.supported !== 'boolean') {
      throw new CodedError('HANDLER_ERROR', 'browserArea.setControlSupported requires { sessionId, supported }.')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    manager.setControlSupported({ workspaceId, sessionId: input.sessionId, supported: input.supported })
  })

  // ── POO-265 U6: the independent-window carrier ───────────────────────────
  // A caller inside the CARRIER resolves to its workspace through the aux
  // registration (registerAuxWindow(win, L)) — getWorkspaceForWindow covers it,
  // so the carrier renderer can drive its own area like the sidebar does.

  server.handle(RPC_CHANNELS.browserArea.POP_OUT, async (ctx, input: BrowserAreaPopOutRequest) => {
    requireString(input?.sessionId, 'sessionId', 'popOut')
    if (typeof input?.manual !== 'boolean') {
      throw new CodedError('HANDLER_ERROR', 'browserArea.popOut requires { sessionId, manual }.')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.popOut({ workspaceId, sessionId: input.sessionId, manual: input.manual })
  })

  server.handle(RPC_CHANNELS.browserArea.RETURN_TO_SIDEBAR, async (ctx, input: BrowserAreaReturnToSidebarRequest) => {
    requireString(input?.sessionId, 'sessionId', 'returnToSidebar')
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.returnToSidebar({ workspaceId, sessionId: input.sessionId })
  })

  server.handle(RPC_CHANNELS.browserArea.FOCUS_POPOUT, async (ctx, input: BrowserAreaFocusPopoutRequest) => {
    requireString(input?.sessionId, 'sessionId', 'focusPopout')
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.focusPopout({ workspaceId, sessionId: input.sessionId })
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
