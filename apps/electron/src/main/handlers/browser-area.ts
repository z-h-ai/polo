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

import { BrowserWindow, ipcMain } from 'electron'
import { RPC_CHANNELS } from '../../shared/types'
import { pushTyped, type RpcServer } from '@polo-ai/server-core/transport'
import { CodedError } from '@polo-ai/shared/protocol'
import { resolveBrowserNavigationUrl } from '../browser-navigation-scheme'
import {
  isRegisteredFileTabWebContents,
  resolvePoloFileUrlPath,
} from '../browser-file-protocol'
import { mainLog } from '../logger'
// POO-341 r1 (review clean-up): THE canvas appId shape, shared with
// handlers/canvas.ts and browser-area-canvas-persistence.ts (one copy so the
// gates cannot drift). The persistence module is dependency-light (shared
// config storage + the main logger) — unlike handlers/canvas.ts, whose genui
// trust-anchor import chain stays out of this file's module graph on purpose
// (see the openCanvasTab lazy-import note below).
import { CANVAS_APP_ID_PATTERN } from '../browser-area-canvas-persistence'
import type {
  BrowserAreaCloseTabRequest,
  BrowserAreaFocusPopoutRequest,
  BrowserAreaMoveTabRequest,
  BrowserAreaOpenFileRequest,
  BrowserAreaOpenCanvasTabRequest,
  BrowserAreaOpenUrlRequest,
  BrowserAreaPopOutRequest,
  BrowserAreaReturnToSidebarRequest,
  BrowserAreaPinCanvasTabRequest,
  BrowserAreaSetAreaFocusRequest,
  BrowserAreaSetCollapsedRequest,
  BrowserAreaSetControlSupportedRequest,
  CanvasPaneApp,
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
  RPC_CHANNELS.browserArea.OPEN_FILE,
  // POO-265 U5 — canvas tabs (Spec D10) + the pin forward.
  RPC_CHANNELS.browserArea.OPEN_CANVAS_TAB,
  RPC_CHANNELS.browserArea.PIN_CANVAS_TAB,
] as const

/**
 * POO-304 U2 (review P2 robustness): the wire shape of the openFile `ref`.
 * Absent/malformed returns false (the open then behaves as a plain path
 * open); a PRESENT but ill-typed field throws a coded HANDLER_ERROR. The
 * rules:
 * - `type` is the two-value enum, `id` a non-empty string of at most 128
 *   characters WITHOUT separators (`/`) or traversal (`..`) — ids flow into
 *   marker URLs today and into the U3 fetch RPC tomorrow;
 * - `version` / `refVersion` are a positive integer or null (the wire's
 *   "unknown") — anything else (strings, objects, 0, negatives) is refused;
 * - `productSpaceId` / `projectId` are strings of at most 128 characters.
 */
const OPEN_FILE_REF_ID_MAX = 128

function validateOpenFileRef(ref: unknown): boolean {
  if (!ref || typeof ref !== 'object') return false
  const { type, id, version, refVersion, productSpaceId, projectId } = ref as Record<string, unknown>
  if (type !== 'project-file' && type !== 'fact-entry') return false
  if (typeof id !== 'string' || !id.trim() || id.length > OPEN_FILE_REF_ID_MAX) {
    throw new CodedError('HANDLER_ERROR', 'browserArea.openFile requires ref.id as a non-empty string of at most 128 characters.')
  }
  if (id.includes('/') || id.includes('..')) {
    throw new CodedError('HANDLER_ERROR', 'browserArea.openFile: ref.id must not contain path separators or traversal segments.')
  }
  const versionOk = (value: unknown): boolean =>
    value === null || (typeof value === 'number' && Number.isInteger(value) && value >= 1)
  if (version !== undefined && !versionOk(version)) {
    throw new CodedError('HANDLER_ERROR', 'browserArea.openFile requires ref.version as a positive integer or null.')
  }
  if (refVersion !== undefined && !versionOk(refVersion)) {
    throw new CodedError('HANDLER_ERROR', 'browserArea.openFile requires ref.refVersion as a positive integer or null.')
  }
  for (const [field, value] of [['productSpaceId', productSpaceId], ['projectId', projectId]] as const) {
    if (value === undefined) continue
    if (typeof value !== 'string' || !value.trim() || value.length > OPEN_FILE_REF_ID_MAX) {
      throw new CodedError('HANDLER_ERROR', `browserArea.openFile requires ref.${field} as a non-empty string of at most 128 characters.`)
    }
  }
  return true
}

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

  server.handle(RPC_CHANNELS.browserArea.OPEN_FILE, async (ctx, input: BrowserAreaOpenFileRequest) => {
    // POO-265 U8 (Spec D9): scope + sensitive validation happens INSIDE the
    // manager — a rejected file never creates a tab; the result carries
    // `status: 'fallback'` and a FILE_FALLBACK broadcast reaches every
    // renderer. POO-304 (D4): `path` and `ref` are ALTERNATIVES — exactly one
    // of them must be present (a `ref` + `path` pair is the U3 binding call
    // and is accepted; the manager keys the tab by ref id).
    requireString(input?.sessionId, 'sessionId', 'openFile')
    const pathValue = typeof input?.path === 'string' ? input.path : null
    // POO-304 U2 (review P2 robustness): an over-long path must say so —
    // silently treating it as absent made the RPC report a MISSING operand.
    if (pathValue !== null && pathValue.length > 4096) {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openFile: path is too long (max 4096 characters).')
    }
    const hasPath = pathValue !== null && pathValue.trim().length > 0
    // POO-304 U2 (review P2 robustness): the ref shape is validated HERE —
    // the id's size and separator rules, the version integers and the owning
    // ids' types — so a malformed payload fails as a coded HANDLER_ERROR
    // instead of reaching the manager (and from U3, the fetch RPC).
    const ref = input?.ref
    const hasRef = validateOpenFileRef(ref)
    if (!hasPath && !hasRef) {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openFile requires { sessionId, path } or { sessionId, ref }.')
    }
    if (typeof input?.title !== 'undefined' && typeof input.title !== 'string') {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openFile requires title as a string.')
    }
    if (typeof input?.relativeToSession !== 'undefined' && typeof input.relativeToSession !== 'boolean') {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openFile requires relativeToSession as a boolean.')
    }
    // POO-366: the undecoded href spelling rides `rawPath` — same size cap
    // as `path` (an over-long spelling must fail coded, not silently).
    if (typeof input?.rawPath !== 'undefined' && (typeof input.rawPath !== 'string' || input.rawPath.length > 4096)) {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openFile requires rawPath as a string of at most 4096 characters.')
    }
    if (typeof input?.reveal !== 'undefined' && typeof input.reveal !== 'boolean') {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openFile requires reveal as a boolean.')
    }
    // POO-304 (P3 review): the binding call's own tab id — a present-but-
    // malformed shape fails coded here instead of silently disabling the
    // tab-gone guard inside the manager.
    if (typeof input?.tabId !== 'undefined' && (typeof input.tabId !== 'string' || !input.tabId.trim() || input.tabId.length > 128)) {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openFile requires tabId as a non-empty string of at most 128 characters.')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.openFile({
      workspaceId,
      sessionId: input.sessionId,
      ...(hasPath && pathValue !== null ? { path: pathValue } : {}),
      ...(typeof input.rawPath === 'string' && input.rawPath.trim() ? { rawPath: input.rawPath } : {}),
      ...(input.relativeToSession === true ? { relativeToSession: true } : {}),
      ...(hasRef ? { ref } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.reveal === true ? { reveal: true } : {}),
      ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
      activation: input.activation,
    })
  })

  server.handle(RPC_CHANNELS.browserArea.OPEN_NEW_TAB, async (ctx, input: { sessionId: string }) => {
    requireString(input?.sessionId, 'sessionId', 'openNewTab')
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    return manager.openNewTab({ workspaceId, sessionId: input.sessionId })
  })

  // ---------------------------------------------------------------------------
  // POO-265 U5 — canvas tabs (Spec D10)
  // ---------------------------------------------------------------------------

  /**
   * Structural shape of the canvas app payload (the trusted bundle-identity
   * gate below layers on top, same rule as the legacy `canvasPane.embed`).
   */
  const requireCanvasApp = (input: { app?: CanvasPaneApp }, op: string): CanvasPaneApp => {
    const app = input?.app
    if (!app || typeof app.appId !== 'string' || !app.appId || typeof app.title !== 'string' || typeof app.indexPath !== 'string' || !app.indexPath) {
      throw new CodedError('HANDLER_ERROR', `browserArea.${op} requires { sessionId, app: { appId, title, indexPath } }.`)
    }
    if (app.version !== undefined && (typeof app.version !== 'number' || !Number.isInteger(app.version) || app.version < 1)) {
      throw new CodedError('HANDLER_ERROR', `browserArea.${op} requires a positive integer app.version.`)
    }
    return app
  }

  server.handle(RPC_CHANNELS.browserArea.OPEN_CANVAS_TAB, async (ctx, input: BrowserAreaOpenCanvasTabRequest) => {
    requireString(input?.sessionId, 'sessionId', 'openCanvasTab')
    const app = requireCanvasApp(input, 'openCanvasTab')
    // U5 r1 (review Minor1): shape-check the appId like the legacy
    // canvasPane.embed gate (handlers/canvas.ts, one shared pattern). A
    // traversal appId must be refused BEFORE the bundle-identity comparison,
    // which a crafted appId could otherwise satisfy by naming the escape
    // path itself — and before any tab is created (no ghost tab).
    if (!CANVAS_APP_ID_PATTERN.test(app.appId)) {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openCanvasTab: invalid canvas app id shape.')
    }
    const workspaceId = await requireCallerWorkspace(ctx, input.sessionId)
    // Trusted bundle identity (the canvasPane.embed gate, POO-102): the
    // renderer names ids only — the directory comes from the calling
    // window's Workspace mapping and the path must resolve to exactly the
    // generated artifact for this app id, which must EXIST on disk (the pin
    // audit's existsSync discipline; r1 Minor1) — a missing bundle would only
    // leave a ghost tab that never loads. The genui trust-anchor module is
    // imported LAZILY: its dependency chain (webview-security et al) must
    // not join this file's module graph for every area RPC consumer.
    const { resolveTrustedSessionContext } = await import('./genui')
    const { existsSync } = await import('fs')
    const { resolve } = await import('path')
    const { dataPath } = resolveTrustedSessionContext(ctx, deps, input.sessionId)
    const bundlePath = resolve(dataPath, 'genui-apps', app.appId, 'index.html')
    if (resolve(app.indexPath) !== bundlePath) {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openCanvasTab: bundle identity mismatch.')
    }
    if (!existsSync(bundlePath)) {
      throw new CodedError('HANDLER_ERROR', 'browserArea.openCanvasTab: canvas bundle file is missing.')
    }
    return manager.openCanvasTab({ workspaceId, sessionId: input.sessionId, app })
  })

  server.handle(RPC_CHANNELS.browserArea.PIN_CANVAS_TAB, async (ctx, input: BrowserAreaPinCanvasTabRequest) => {
    requireString(input?.sessionId, 'sessionId', 'pinCanvasTab')
    const app = requireCanvasApp(input, 'pinCanvasTab')
    await requireCallerWorkspace(ctx, input.sessionId)
    // Forward into the EXISTING pin flow's audit leg — same validations, same
    // audit.jsonl line (genui.AUDIT_APP_PIN). Install + tab open stay with
    // GenUiAppPinBridge (renderer-side TabShell) — the flow is not changed.
    // Lazy import — see the openCanvasTab note on the module graph.
    const { auditGenUiAppPin } = await import('./genui')
    const { GENUI_PINNED_APP_ID_PREFIX } = await import('../../shared/types')
    return auditGenUiAppPin(ctx, deps, {
      sessionId: input.sessionId,
      appId: app.appId,
      title: app.title,
      indexPath: app.indexPath,
      version: app.version,
      pinnedAppId: `${GENUI_PINNED_APP_ID_PREFIX}${app.appId}`,
    })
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
    // U5: 「AI 正在使用的画布标签页」关闭前二次确认 — the same `session.
    // isProcessing` gate the legacy `canvasPane.destroy` used (Spec D4
    // 沿用现有文案). The manager applies it ONLY to canvas tabs.
    const session = await deps.sessionManager?.getSession(input.sessionId).catch(() => null)
    return manager.closeTab({ workspaceId, sessionId: input.sessionId, tabId: input.tabId, hostWindow, canvasAiActive: Boolean(session?.isProcessing) })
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
    // POO-341 r1 (review High-1): reopening a conversation is ONLY a
    // setActiveSession — no other call creates the session's area, so the
    // restart restore (APPTAB-05) must hook in here. When the session has no
    // area and a restorable persisted record, the manager creates the area
    // (which hydrates) and broadcasts it; conversations without a record
    // behave exactly as before (no area, no event). Wrapped in try/catch:
    // session activation must NEVER fail because of persistence trouble
    // (the manager method itself never throws either — belt and braces).
    try {
      manager.hydrateAreaForSession({ workspaceId, sessionId: input.sessionId })
    } catch (error) {
      mainLog.warn(`[browser-area] canvas tab restore on session activation failed session=${input.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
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
  // POO-265 U7: shortcut nudges — the host that renders the area reacts.
  manager.onFindRequested((payload) => {
    pushTyped(server, RPC_CHANNELS.browserArea.FIND_REQUESTED, { to: 'all' }, payload)
  })
  manager.onFocusAddressRequested((payload) => {
    pushTyped(server, RPC_CHANNELS.browserArea.FOCUS_ADDRESS, { to: 'all' }, payload)
  })
  // POO-585 (plan §2.4): the viewer zoom nudge — same broadcast surface, the
  // viewer host routes it through the viewer chrome registry.
  manager.onZoomRequested((payload) => {
    pushTyped(server, RPC_CHANNELS.browserArea.ZOOM_REQUESTED, { to: 'all' }, payload)
  })
  // POO-265 U8: sandbox-viewer fallbacks — chat-link opens (whose RPC result
  // also carries `status: 'fallback'`) and in-page trusted clicks (which have
  // no RPC caller at all) share this broadcast.
  manager.onFileFallback((payload) => {
    pushTyped(server, RPC_CHANNELS.browserArea.FILE_FALLBACK, { to: 'all' }, payload)
  })
}

// ---------------------------------------------------------------------------
// POO-265 U8 - trusted-click reports from the file-tab preload (Plan decision
// F, dispatch item 3)
// ---------------------------------------------------------------------------

/** Plain ipcMain channel (NOT an RPC channel): preload -> main, fire-and-forget. */
export const BROWSER_FILE_TAB_TRUSTED_CLICK_CHANNEL = 'browser-file-tab:trusted-click'

/** A frame belongs to a file tab only while its document is local. */
function frameBelongsToFileTab(frameUrl: string | null): boolean {
  if (!frameUrl) return false
  if (frameUrl === 'about:srcdoc' || frameUrl === 'about:blank') return true
  try {
    const parsed = new URL(frameUrl)
    return parsed.protocol === 'polo-file:' && parsed.hostname === 'local'
  } catch {
    return false
  }
}

/**
 * Register the trusted-click receiver. The file-tab preload (isolated world,
 * no contextBridge global) preventDefaults real user clicks on http(s) /
 * `polo-file:` anchors and reports them here; this handler validates the
 * sender ONCE, resolves the sender's WEBCONTENTS id to its live file-tab
 * INSTANCE id through the pane manager (r1 Major 1 — the manager's open
 * APIs key on the instance id space), and performs the follow-up exactly
 * once per report - the report IS the instruction, so no navigation
 * cross-check is needed:
 *
 *  - http(s)      -> a new WEB tab in the file tab's area (Spec D3), switched to;
 *  - `polo-file:` -> openFile in the same area (dedup / scope / viewer
 *    fallbacks flow through the same pipeline as chat-link opens).
 *
 * Script-initiated navigations and popups never have a trusted click record,
 * so the pure-deny will-navigate / setWindowOpenHandler / will-frame-navigate
 * rules stop them - this handler is the ONLY path off a file tab.
 */
export function registerBrowserFileTabClickIpc(deps: Pick<HandlerDeps, 'browserAreaManager'>): void {
  const manager = deps.browserAreaManager
  if (!manager) return

  ipcMain.on(BROWSER_FILE_TAB_TRUSTED_CLICK_CHANNEL, (event, payload) => {
    const senderId = event.sender?.id
    // Sender must be a REGISTERED file tab webContents (the registry-keyed
    // check - session equality is not proof of anything).
    if (!isRegisteredFileTabWebContents(senderId)) {
      mainLog.warn('[browser-area] trusted-click dropped: sender is not a registered file tab', String(senderId))
      return
    }
    // The reporting frame must belong to the tab: its document is local
    // (polo-file://local/..., about:srcdoc or about:blank). A destroyed
    // frame throws on .url - treat as foreign.
    let frameUrl: string | null = null
    try {
      frameUrl = event.senderFrame?.url ?? null
    } catch {
      frameUrl = null
    }
    if (!frameBelongsToFileTab(frameUrl)) {
      mainLog.warn('[browser-area] trusted-click dropped: sender frame is not a local document', frameUrl ?? 'unknown')
      return
    }
    // Payload shape.
    const url = typeof (payload as { url?: unknown })?.url === 'string' ? (payload as { url: string }).url : null
    if (!url) {
      mainLog.warn('[browser-area] trusted-click dropped: malformed payload')
      return
    }

    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      mainLog.warn('[browser-area] trusted-click dropped: invalid url')
      return
    }

    // r1 Major 1: the manager's open APIs key on the INSTANCE id (`browser-N`)
    // while the report's sender is a WEBCONTENTS id — the two id spaces were
    // conflated and every trusted click was dropped. Resolve through the pane
    // manager's narrow read-only query (file tabs only) before dispatching;
    // a registered webContents without a live file-tab instance is dropped.
    const instanceId = manager.fileTabInstanceIdForWebContents(senderId)
    if (!instanceId) {
      mainLog.warn('[browser-area] trusted-click dropped: no live file-tab instance for the sender webContents', String(senderId))
      return
    }

    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const handled = manager.openUrlForTab(instanceId, url)
      if (!handled) mainLog.warn('[browser-area] trusted-click http target lost its area', url)
      return
    }
    if (parsed.protocol === 'polo-file:') {
      if (parsed.hostname !== 'local') {
        // Protocol-relative hrefs resolve to a foreign host (P5 S14) - the
        // engine already refuses them; a report with such a URL is noise.
        mainLog.warn('[browser-area] trusted-click dropped: polo-file target with non-local host', url)
        return
      }
      const resolved = resolvePoloFileUrlPath(url)
      if (!resolved.ok) {
        mainLog.warn('[browser-area] trusted-click dropped: undecodable polo-file target', url)
        return
      }
      const handled = manager.openFileForTab(instanceId, resolved.path)
      if (!handled) mainLog.warn('[browser-area] trusted-click file target lost its area', url)
      return
    }
    mainLog.warn('[browser-area] trusted-click dropped: unsupported scheme', parsed.protocol)
  })
}
