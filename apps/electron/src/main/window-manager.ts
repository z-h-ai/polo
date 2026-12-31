import { BrowserWindow, shell, nativeTheme, Menu, app } from 'electron'
import { windowLog } from './logger'
import { join, resolve, sep } from 'path'
import { existsSync } from 'fs'
import { release } from 'os'
import { fileURLToPath } from 'url'
import { getWorkspaceByNameOrId } from '@polo-ai/shared/config'
import { classifyExternalUrl, formatBlockedUrlError } from '@polo-ai/shared/utils/url-safety'
import { RPC_CHANNELS, type WindowCloseRequestSource } from '../shared/types'
import type { SavedWindow } from './window-state'
import { describeDeepLinkForLog, describeUrlForLog } from './deep-link-log'
import { installWebviewSecurityHandlers, setWebviewScopeResolver } from './webview-security'
import { installPaymentCenterPolicy } from './payment-center'
import { installAdminConsolePolicy } from './admin-console'
import { createMainWindowWithOutcome, type LaunchableWindow } from './new-window-launch'
import { applyPersistedZoomOnLoad } from './ui-zoom'
import type { WorkbenchWindowContext, NewWindowRequestSource, NewWindowResult } from '../shared/types'
import { captureTrustedSessionScope, getAccountTransitionEpoch, getTrustedAccountGeneration, isAccountTransitionInProgress } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import { isSwitchInProgress, isRuntimeOfflineReadOnly, isRuntimeProductSpaceRestricted } from '@polo-ai/server-core/runtime/product-space-executions'
// POO-486: the connector auth window navigates ONLY within the same official
// domains the drivers' URL whitelist gates — reuse the exact predicates so
// the window can never be pointed anywhere else.
import { isAllowedFeishuAuthUrl } from './connectors/feishu-driver'
import { isAllowedDingtalkAuthUrl } from './connectors/dingtalk-driver'
// POO-663 U6 (FCONN-05): the create page's prefilled bot name («<user>的飞书
// CLI») gets a silent suffix rewrite after the page loads.
import { applyFeishuBotNameDefault } from './connectors/feishu-bot-name'

/**
 * POO-486: connector help/guide pages ride the same Polo-owned window. The
 * allowlist is its own tiny const — these are DOCUMENTATION hosts, not
 * authorization hosts, so the drivers' auth predicates deliberately do not
 * cover them.
 */
const CONNECTOR_GUIDE_URL_DOMAINS = ['work.weixin.qq.com']

export function isAllowedConnectorGuideUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return CONNECTOR_GUIDE_URL_DOMAINS.some(domain => host === domain || host.endsWith(`.${domain}`))
  } catch {
    return false
  }
}

// Vite dev server URL for hot reload
const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL

// Center the 14px macOS window controls in the 48px unified workbench bar.
// Keep this shared between window creation and visibility restoration because
// setWindowButtonVisibility() may reset Electron's custom position.
const MAC_TRAFFIC_LIGHT_POSITION = { x: 18, y: 17 }

/**
 * Get the appropriate background material for Windows transparency effects
 * - Windows 11 (build 22000+): Mica effect
 * - Windows 10 1809+ (build 17763+): Acrylic effect
 * - Older versions: No transparency
 */
function getWindowsBackgroundMaterial(): 'mica' | 'acrylic' | undefined {
  if (process.platform !== 'win32') return undefined

  // os.release() returns "10.0.xxxxx" where xxxxx is the build number
  const buildNumber = parseInt(release().split('.')[2] || '0', 10)

  if (buildNumber >= 22000) {
    windowLog.info('Windows 11 detected (build ' + buildNumber + '), using Mica')
    return 'mica'
  } else if (buildNumber >= 17763) {
    windowLog.info('Windows 10 1809+ detected (build ' + buildNumber + '), using Acrylic')
    return 'acrylic'
  }

  windowLog.info('Older Windows detected (build ' + buildNumber + '), no transparency')
  return undefined
}


interface ManagedWindow {
  window: BrowserWindow
  workspaceId: string
  launchContext?: WorkbenchWindowContext
  workbenchContext?: WorkbenchWindowContext
  /**
   * POO-135 验收修复 (SB-CANVAS-OUT): aux windows (canvas popup) join the map
   * only so webview scope resolution maps them to a workspace; the workspace
   * title policy never retitles them and they don't count as main windows.
   */
  aux?: boolean
  /**
   * POO-265 U6: for an AUX window, the MAIN window it belongs to (the
   * workspace's host at registration time). Menu shortcuts and renderer
   * pushes aimed at an aux window forward here.
   */
  ownerWindow?: BrowserWindow | null
  /** POO-265 U6: true for a browser-area independent-window carrier. */
  areaPopout?: boolean
}

export interface CreateWindowOptions {
  /** The workspace to open (empty string for onboarding) */
  workspaceId: string
  /** Whether to open in focused mode (smaller window, no sidebars) */
  focused?: boolean
  /** Deep link URL to navigate to after window loads (without ?window= param) */
  initialDeepLink?: string
  /**
   * POO-433 (BUG-002): where `initialDeepLink` entered main. Only handleDeepLink
   * knows the origin of the link it clamped/forwarded, so it passes it here;
   * the payload below carries it to the renderer. Anything else (the
   * app-internal "open session in new window" handler) omits it and defaults
   * to `'external'`.
   */
  initialDeepLinkOrigin?: 'external' | 'internal'
  /** Full URL to restore from saved state (preserves route/query params) */
  restoreUrl?: string
  launchContext?: WorkbenchWindowContext
  showWhenReady?: boolean
}

export class WindowManager {
  private auxiliaryRenderers = new Map<number, { workspaceId: string | null; host: BrowserWindow }>()
  /**
   * POO-486: the dedicated connector authorization windows (飞书/钉钉), keyed
   * by connector id. Today-style UX — the pairing page opens in a SMALL
   * SELF-OWNED window instead of hijacking the user's browser tabs, and Polo
   * closes it itself the moment the connect session settles (the driver keeps
   * polling auth status server-side, so no callback scheme is needed to
   * detect "done"). The auth partition is persistent and connector-local:
   * repeat connects keep the provider login state (Today's shared-login
   * behavior), and the user's own browser profile is never touched.
   */
  private connectorAuthWindows = new Map<string, BrowserWindow>()
  /**
   * POO-577 U4: the optional close interceptor per connector auth window
   * (feishu/dingtalk/wecom). When set, a user/page `close` request on the
   * window is first ASKED: a guard answering `true | 'blocked'` takes the
   * close over (preventDefault + hide — the window vanishes at once, the
   * connect verdict stays with the connect flow), a guard answering `false`
   * (or a throwing guard — fail-open, the user wins) lets the window close
   * exactly as before. Guards never fire on destroy() (the settle/quit
   * paths) — only on genuine close requests.
   *
   * POO-577 复审 3: each registration carries a TOKEN — disarming and the
   * settle-path cleanup only take effect when the registered guard is STILL
   * the caller's own. A residual session whose settle runs late must never
   * tear down a NEW session's guard/window.
   */
  private connectorAuthCloseGuards = new Map<string, { guard: () => boolean | 'blocked'; token: object }>()
  /**
   * POO-577 二轮 4⑥: connectors whose window was hidden BY THE CLOSE GUARD
   * while the page was still loading — the pending `ready-to-show` must not
   * resurrect the window the flow just hid (the verdict owns the visibility
   * until the settle, or the user/focus asks for it back). Cleared by any
   * deliberate show (focus / re-open) and by every teardown.
   */
  private connectorAuthGuardHidden = new Set<string>()
  /**
   * POO-663 U4 (FCONN-08): connectors whose auth window is being SWAPPED by
   * the connect flow itself (the create→login auto-chain). A close delivered
   * while this flag is set is OURS (the swap's teardown), never the user's —
   * the close handler's first line passes through WITHOUT consulting the
   * close guard, so a system step can never be judged a cancel. `destroy()`
   * fires no `close` event in Electron (only `closed`), so this is defense in
   * depth in production; its real job is pinning "our close is not a cancel"
   * in tests (and any Electron variant that does deliver close on destroy).
   * Cleared by the next open (both branches), the settle close, and the quit
   * close-all — the set can never outlive the swap.
   */
  private connectorAuthSwapping = new Set<string>()
  private windows: Map<number, ManagedWindow> = new Map()  // webContents.id → ManagedWindow
  private focusedModeWindows: Set<number> = new Set()  // webContents.id of windows in focused mode
  private pendingCloseTimeouts: Map<number, NodeJS.Timeout> = new Map()  // Fallback timeouts for window close
  private eventSink: ((channel: string, target: import('@polo-ai/shared/protocol').PushTarget, ...args: any[]) => void) | null = null
  private clientResolver: ((wcId: number) => string | undefined) | null = null
  private keyboardCloseIntents: Set<number> = new Set()  // webContents.id flagged by Cmd/Ctrl+W before close
  private keyboardCloseIntentTimeouts: Map<number, NodeJS.Timeout> = new Map()  // Auto-clear stale keyboard-close intents
  private appQuitting = false  // Skip layered close interception during app quit
  private webviewSecurityInitialized = false
  private newWindowRequests = new Map<number, Promise<NewWindowResult>>()
  private workbenchReadyListeners = new Map<number, Set<() => void>>()
  // POO-467 整合修复 (失焦＝不看了): windows currently holding focus, kept in
  // sync by the per-window focus/blur/closed handlers below. The session
  // layer's attention set is fed from here (setWindowFocusListener) — the
  // set updates UNCONDITIONALLY, so focus changes that fire before the
  // server bootstrap wires the listener are never lost (the wiring seeds the
  // session layer from getFocusedWindowIds).
  private focusedWindows: Set<number> = new Set()  // webContents.id of focused windows
  private windowFocusListener: ((webContentsId: number, focused: boolean) => void) | null = null

  getWindowLaunchContext(webContentsId: number): WorkbenchWindowContext | null {
    return this.windows.get(webContentsId)?.launchContext ?? null
  }

  /** A renderer may acknowledge only its own managed window and Main's trusted scope. */
  reportWorkbenchReady(webContentsId: number, context: WorkbenchWindowContext | null): boolean {
    const managed = this.windows.get(webContentsId)
    if (!managed || managed.window.isDestroyed()) return false
    managed.workbenchContext = undefined
    if (!context || typeof context !== 'object') return false
    const trusted = captureTrustedSessionScope()
    const expected = managed.launchContext
    if (!trusted || isAccountTransitionInProgress() || isSwitchInProgress() || isRuntimeOfflineReadOnly()
      || isRuntimeProductSpaceRestricted(context.productSpaceId)
      || context.accountId !== trusted.accountId || context.productSpaceId !== trusted.productSpaceId
      || (expected && (expected.accountId !== context.accountId || expected.productSpaceId !== context.productSpaceId))
      || managed.window.webContents.isLoadingMainFrame()) return false
    managed.workbenchContext = { accountId: trusted.accountId, productSpaceId: trusted.productSpaceId }
    // The one-time launch constraint must not prevent subsequent legitimate space switches.
    managed.launchContext = undefined
    for (const listener of this.workbenchReadyListeners.get(webContentsId) ?? []) listener()
    return true
  }

  private waitForWorkbenchReady(window: LaunchableWindow, signal: AbortSignal): Promise<boolean> {
    const id = window.webContents.id
    return new Promise(resolve => {
      const managed = this.windows.get(id)
      if (!managed || window.isDestroyed() || signal.aborted) { resolve(false); return }
      const listeners = this.workbenchReadyListeners.get(id) ?? new Set<() => void>()
      this.workbenchReadyListeners.set(id, listeners)
      const finish = (ready: boolean) => {
        listeners.delete(onReady)
        if (listeners.size === 0) this.workbenchReadyListeners.delete(id)
        signal.removeEventListener('abort', onAbort)
        managed.window.removeListener('closed', onClosed)
        resolve(ready)
      }
      const onReady = () => finish(true)
      const onAbort = () => finish(false)
      const onClosed = () => finish(false)
      listeners.add(onReady)
      signal.addEventListener('abort', onAbort, { once: true })
      managed.window.once('closed', onClosed)
      if (managed.workbenchContext) finish(true)
    })
  }

  /** All three entry points share a per-origin in-flight request and verified identity. */
  async createNewMainWindow(originWebContentsId: number, source: NewWindowRequestSource): Promise<NewWindowResult> {
    const existing = this.newWindowRequests.get(originWebContentsId)
    if (existing) return existing
    const origin = this.windows.get(originWebContentsId)
    const context = origin?.workbenchContext
    const accountGeneration = getTrustedAccountGeneration()
    const transitionEpoch = getAccountTransitionEpoch()
    const isContextCurrent = () => {
      const trusted = captureTrustedSessionScope()
      return Boolean(context && trusted && origin && this.windows.get(originWebContentsId) === origin
        && origin.workbenchContext?.accountId === context.accountId
        && origin.workbenchContext.productSpaceId === context.productSpaceId
        && trusted.accountId === context.accountId && trusted.productSpaceId === context.productSpaceId
        && getTrustedAccountGeneration() === accountGeneration && getAccountTransitionEpoch() === transitionEpoch
        && !isAccountTransitionInProgress() && !isSwitchInProgress() && !isRuntimeOfflineReadOnly()
        && !isRuntimeProductSpaceRestricted(context.productSpaceId))
    }
    const request = createMainWindowWithOutcome({
      createWindow: options => this.createWindow(options),
      waitForWorkbenchReady: (window, signal) => this.waitForWorkbenchReady(window, signal),
      isContextCurrent,
      log: windowLog,
    }, { workspaceId: origin?.workspaceId, launchContext: context, source })
    this.newWindowRequests.set(originWebContentsId, request)
    try { return await request }
    finally { if (this.newWindowRequests.get(originWebContentsId) === request) this.newWindowRequests.delete(originWebContentsId) }
  }

  /**
   * Set the event sink and client resolver for pushing events via the RPC server
   * instead of webContents.send. Called after server creation.
   */
  setRpcEventSink(
    sink: (channel: string, target: import('@polo-ai/shared/protocol').PushTarget, ...args: any[]) => void,
    resolver: (wcId: number) => string | undefined
  ): void {
    this.eventSink = sink
    this.clientResolver = resolver
  }

  /** Return current RPC event sink, if transport has been initialized. */
  getRpcEventSink(): ((channel: string, target: import('@polo-ai/shared/protocol').PushTarget, ...args: any[]) => void) | null {
    return this.eventSink
  }

  /** Resolve a window's current clientId from transport handshake state. */
  getClientIdForWindow(webContentsId: number): string | undefined {
    return this.clientResolver?.(webContentsId)
  }

  /** Push an event to a specific window via the RPC event sink. Falls back to webContents.send. */
  private pushToWindow(window: BrowserWindow, channel: string, ...args: any[]): void {
    if (this.eventSink && this.clientResolver) {
      const clientId = this.clientResolver(window.webContents.id)
      if (clientId) {
        this.eventSink(channel, { to: 'client', clientId }, ...args)
        return
      }
    }
    // Fallback: direct webContents.send (used before WS handshake completes)
    if (!window.isDestroyed() && !window.webContents.isDestroyed() && window.webContents.mainFrame) {
      window.webContents.send(channel, ...args)
    }
  }

  private isRendererAppUrl(url: string): boolean {
    if (VITE_DEV_SERVER_URL) {
      try {
        const parsed = new URL(url)
        const devServer = new URL(VITE_DEV_SERVER_URL)
        if (parsed.origin === devServer.origin) return true
      } catch {
        // Fall through to file:// handling below.
      }
    }

    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'file:') return false

      const filePath = resolve(fileURLToPath(parsed))
      const rendererRoot = resolve(join(__dirname, 'renderer'))
      return filePath === join(rendererRoot, 'index.html') || filePath.startsWith(rendererRoot + sep)
    } catch {
      return false
    }
  }

  /**
   * POO-486 U2: Main-side entries (the Feishu connector opening the device-code
   * authorization page) go through the SAME classified funnel as renderer
   * opens — one choke point for URL safety, no raw shell.openExternal calls.
   */
  openExternalUrl(url: string, context: string): void {
    this.openExternalFromRenderer(url, context)
  }

  private openExternalFromRenderer(url: string, context: string, sourceWindow?: BrowserWindow): void {
    const classification = classifyExternalUrl(url)

    if (classification.kind === 'dangerous') {
      windowLog.warn(
        `[url-safety] Blocked ${context}: ${formatBlockedUrlError(classification)}`,
        describeUrlForLog(url),
      )
      return
    }

    if (classification.kind === 'internal-deeplink') {
      if (!sourceWindow) {
        windowLog.warn(
          `[url-safety] Blocked ${context}: internal deep link has no target window`,
          describeDeepLinkForLog(url),
        )
        return
      }

      void import('./deep-link').then(async ({ handleDeepLink }) => {
        const result = await handleDeepLink(
          url,
          this,
          this.eventSink ?? undefined,
          this.clientResolver ?? undefined,
          this.clientResolver?.(sourceWindow.webContents.id),
        )
        if (!result.success) {
          windowLog.warn(
            `[url-safety] Blocked ${context}: unsupported internal deep link`,
            describeDeepLinkForLog(url),
          )
        }
      }).catch(() => {
        windowLog.warn(
          `[url-safety] Failed to route internal deep link from ${context}`,
          describeDeepLinkForLog(url),
        )
      })
      return
    }

    // POO-486: connector help/guide pages (e.g. the WeCom modal's「如何获取
    // Bot ID」doc) are part of the CONNECT flow — they open in Polo's own
    // window like every authorization surface, never hijacking the user's
    // browser (and never depending on the OS open funnel being healthy).
    if (isAllowedConnectorGuideUrl(url)) {
      this.openConnectorAuthWindow(url, 'guide')
      return
    }

    void shell.openExternal(url).catch(() => {
      windowLog.warn(
        `[url-safety] Failed to open external URL from ${context}`,
        describeUrlForLog(url),
      )
    })
  }

  /**
   * POO-486 — the connector authorization page opens in a dedicated,
   * Polo-owned compact window (the Today pattern): never the user's browser,
   * closed BY Polo when the connect session settles. One window per
   * connector. POO-663 U4: the Feishu create→authorize auto-chain no longer
   * navigates the SAME window — the flow first SWAPS it
   * (`swapConnectorAuthWindow`: destroy the stale create page, guard kept),
   * and the login page's URL lands here fresh (map empty → a NEW window,
   * default bounds, fronted on its first ready-to-show). A same-window
   * `loadURL` remains for re-issued pages of a LIVE stage (the driver's
   * automatic re-issue after a lapsed page). The persistent
   * `connector-auth` partition keeps the provider login state across
   * connects (system-browser-like), while staying fully separate from both
   * the user's browser profile and Polo's webview partitions.
   */
  openConnectorAuthWindow(url: string, connectorId: 'feishu' | 'dingtalk' | 'wecom' | 'guide'): void {
    const allowed =
      connectorId === 'feishu'
        ? isAllowedFeishuAuthUrl
        : connectorId === 'dingtalk'
          ? isAllowedDingtalkAuthUrl
          // wecom (ai/qc/* wizard) and guide pages live on work.weixin.qq.com
          : isAllowedConnectorGuideUrl
    // The drivers already whitelist-gate every URL handed here; the window's
    // navigation guard re-checks so nothing inside the session can steer it
    // off the official domains.
    if (!allowed(url)) {
      windowLog.warn(`[connector-auth] Refused non-official ${connectorId} auth URL`, describeUrlForLog(url))
      return
    }
    // POO-663 U4: the URL was admitted — the swap is over for this connector
    // (both branches clear; a refused URL leaves the flag for the real one).
    this.connectorAuthSwapping.delete(connectorId)
    const existing = this.connectorAuthWindows.get(connectorId)
    if (existing && !existing.isDestroyed()) {
      void existing.loadURL(url)
      if (existing.isMinimized()) existing.restore()
      this.connectorAuthGuardHidden.delete(connectorId)
      existing.show()
      existing.focus()
      return
    }
    const title =
      connectorId === 'feishu'
        ? '连接飞书 · Polo'
        : connectorId === 'dingtalk'
          ? '连接钉钉 · Polo'
          : connectorId === 'wecom'
            ? '连接企业微信 · Polo'
            : '帮助 · Polo'
    const win = new BrowserWindow({
      width: 480,
      height: 680,
      show: false,
      title,
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        partition: 'persist:connector-auth',
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    })
    win.webContents.on('will-navigate', (event, navUrl) => {
      if (!allowed(navUrl)) {
        windowLog.warn(`[connector-auth] Blocked ${connectorId} window navigation off official domains`, describeUrlForLog(navUrl))
        event.preventDefault()
      }
    })
    // Popups (OAuth helper windows etc.) fold back into the same window when
    // official; everything else is denied outright.
    win.webContents.setWindowOpenHandler(({ url: popupUrl }) => {
      if (allowed(popupUrl)) {
        void win.loadURL(popupUrl)
      } else {
        windowLog.warn(`[connector-auth] Blocked ${connectorId} window popup`, describeUrlForLog(popupUrl))
      }
      return { action: 'deny' }
    })
    win.on('closed', () => {
      if (this.connectorAuthWindows.get(connectorId) === win) this.connectorAuthWindows.delete(connectorId)
    })
    // POO-663 U6 (FCONN-05): the Feishu create page prefills the bot's name
    // from a template that reads「<用户名>的飞书 CLI」— rewrite the suffix to
    // Polo's own branding after the page loads. ONLY the feishu window, and
    // BOTH main-frame load signals (dom-ready fires first for a fast改名,
    // did-finish-load re-runs it idempotently for a late-filled input;
    // did-fail-load is deliberately NOT used — a subframe abort fires it and
    // its URL gate is the real protection). The gate + swallow make a Feishu
    // page redesign a silent no-op: the bot keeps Feishu's default name and
    // the connect proceeds (R1).
    if (connectorId === 'feishu') {
      const applyBotName = (): void => {
        void applyFeishuBotNameDefault(win.webContents)
      }
      win.webContents.on('dom-ready', applyBotName)
      win.webContents.on('did-finish-load', applyBotName)
    }
    // POO-577 U4: a close REQUEST may be taken over by the connect flow's
    // guard (close-guard verdict: hide now, decide within the flow's own
    // window). destroy() bypasses this handler by design — the settle and
    // quit paths always win.
    win.on('close', (event) => {
      // POO-663 U4 (FCONN-08): the flow's OWN swap teardown is never a user
      // close — no guard consultation, no verdict, the close proceeds.
      if (this.connectorAuthSwapping.has(connectorId)) return
      const registration = this.connectorAuthCloseGuards.get(connectorId)
      if (!registration) return
      let verdict: boolean | 'blocked' = false
      try {
        verdict = registration.guard()
      } catch {
        // A broken guard must never trap the user's window — fail open.
        verdict = false
      }
      if (verdict === true || verdict === 'blocked') {
        event.preventDefault()
        // 二轮 4⑥: remember the guard hide — the page's pending
        // ready-to-show must not resurrect the window (the verdict loop's
        // visibility check decides from here).
        this.connectorAuthGuardHidden.add(connectorId)
        win.hide()
      }
    })
    // POO-577 U4 (CFLOW-01): the FIRST show fronts the window — show +
    // focus + moveTop, once. No always-on-top residency (interface decision
    // 2026-12-28): later windows the user raises keep their natural stacking.
    win.once('ready-to-show', () => {
      // 二轮 4⑥: a window the guard just hid (the page self-closed before
      // its first paint) stays hidden — the verdict loop owns the visibility.
      if (this.connectorAuthGuardHidden.has(connectorId)) return
      win.show()
      win.focus()
      win.moveTop()
    })
    this.connectorAuthWindows.set(connectorId, win)
    void win.loadURL(url)
  }

  /**
   * POO-577 U4 (CFLOW-08): bring the connector's auth window to the front
   * WITHOUT reloading it — the「重新打开授权页」click while a connect flow is
   * live must never navigate the page (a mid-flow reload can drop a half
   * shown QR / device code). Also un-hides a window hidden by the close
   * guard's verdict wait. False when no live window exists (the caller may
   * then re-open one from the known URL).
   */
  focusConnectorAuthWindow(connectorId: 'feishu' | 'dingtalk' | 'wecom' | 'guide'): boolean {
    const win = this.connectorAuthWindows.get(connectorId)
    if (!win || win.isDestroyed()) return false
    if (win.isMinimized()) win.restore()
    this.connectorAuthGuardHidden.delete(connectorId)
    win.show()
    win.focus()
    win.moveTop()
    return true
  }

  /**
   * POO-577 U4: register the close interceptor for the connector's auth
   * window; returns the ownership TOKEN — pass it to
   * `removeConnectorAuthCloseGuard` to disarm (only this registration).
   * See the field doc on `connectorAuthCloseGuards` for the exact contract.
   */
  setConnectorAuthCloseGuard(connectorId: 'feishu' | 'dingtalk' | 'wecom', guard: () => boolean | 'blocked'): object {
    const token: object = { connectorId }
    this.connectorAuthCloseGuards.set(connectorId, { guard, token })
    return token
  }

  /**
   * POO-577 复审 3: disarm ONLY when the registered guard is still the
   * caller's own (token match). Answers true when this call removed it —
   * the settle path uses that to decide whether the window is still ITS
   * window (a residual restart may have re-armed a newer session's).
   */
  removeConnectorAuthCloseGuard(connectorId: 'feishu' | 'dingtalk' | 'wecom', token: object): boolean {
    const registration = this.connectorAuthCloseGuards.get(connectorId)
    if (!registration || registration.token !== token) return false
    this.connectorAuthCloseGuards.delete(connectorId)
    return true
  }

  /**
   * POO-577 复审 3: whether THIS token's guard is the one currently
   * registered for the connector (the ownership probe behind the settle
   * path's "is this still my window" decision).
   */
  hasConnectorAuthCloseGuard(connectorId: 'feishu' | 'dingtalk' | 'wecom', token: object): boolean {
    const registration = this.connectorAuthCloseGuards.get(connectorId)
    return Boolean(registration && registration.token === token)
  }

  /**
   * POO-577 U4: whether the connector's auth window exists and is on screen.
   * The close-guard verdict loop polls it — a window the user (or the
   * driver's automatic page re-issue) brought BACK aborts the pending
   * verdict; only a hidden window counts as "the user closed it".
   */
  isConnectorAuthWindowVisible(connectorId: 'feishu' | 'dingtalk' | 'wecom' | 'guide'): boolean {
    const win = this.connectorAuthWindows.get(connectorId)
    if (!win || win.isDestroyed()) return false
    return win.isVisible()
  }

  /**
   * POO-577 复审 2: destroy the connector's auth window but KEEP its guard
   * registration — the close-guard verdicts (已授权 / 到上限取消) use this;
   * the flow's own settle path still owns the guard and disarms it through
   * the token in its `.finally`.
   */
  destroyConnectorAuthWindow(connectorId: 'feishu' | 'dingtalk' | 'wecom'): void {
    const win = this.connectorAuthWindows.get(connectorId)
    this.connectorAuthWindows.delete(connectorId)
    // The window is gone — a fresh open (e.g. the 补开页) starts clean; a
    // stale guard-hidden mark must not suppress its first show.
    this.connectorAuthGuardHidden.delete(connectorId)
    if (win && !win.isDestroyed()) win.destroy()
  }

  /**
   * POO-663 U4 (FCONN-01): the connect flow's own window swap (the Feishu
   * create stage settled — the stale create page has nothing left to show;
   * the login page's URL re-opens a FRESH window through
   * `openConnectorAuthWindow`). Conservative teardown (派发方定案): the
   * guard registration SURVIVES (`destroyConnectorAuthWindow`, not
   * `closeConnectorAuthWindow`) so the NEW window's user close is still
   * judged by the SAME session's guard — a manual close after the swap must
   * still cancel (FCONN-08 后半). The swap flag is set FIRST (before any
   * teardown) so even a close delivered during the destroy can never be
   * judged a cancel; it is cleared by the next open/close/close-all.
   */
  swapConnectorAuthWindow(connectorId: 'feishu' | 'dingtalk' | 'wecom'): void {
    this.connectorAuthSwapping.add(connectorId)
    this.destroyConnectorAuthWindow(connectorId)
  }

  /**
   * Close the connector's auth window — called when the connect session
   * settles (connected / cancelled / failed). No-op when nothing is open.
   * Clears the guard registration too (the settle-path semantics); the
   * ownership-aware cleanup rides `removeConnectorAuthCloseGuard`.
   */
  closeConnectorAuthWindow(connectorId: 'feishu' | 'dingtalk' | 'wecom'): void {
    const win = this.connectorAuthWindows.get(connectorId)
    this.connectorAuthWindows.delete(connectorId)
    this.connectorAuthCloseGuards.delete(connectorId)
    this.connectorAuthGuardHidden.delete(connectorId)
    // POO-663 U4: the settle close ends any pending swap state too.
    this.connectorAuthSwapping.delete(connectorId)
    if (win && !win.isDestroyed()) win.destroy()
  }

  /**
   * POO-577 U4-F: destroy EVERY connector auth window at once (the quit
   * path). destroy() skips the close event, so even guarded windows go down
   * immediately — quitting must never leave an auth window behind.
   */
  closeAllConnectorAuthWindows(): void {
    for (const [connectorId, win] of this.connectorAuthWindows) {
      this.connectorAuthWindows.delete(connectorId)
      this.connectorAuthCloseGuards.delete(connectorId)
      this.connectorAuthGuardHidden.delete(connectorId)
      if (!win.isDestroyed()) win.destroy()
    }
    // POO-663 U4: the quit path clears every pending swap state at once.
    this.connectorAuthSwapping.clear()
  }

  private setupWebviewSecurity(): void {
    if (this.webviewSecurityInitialized) return
    this.webviewSecurityInitialized = true
    setWebviewScopeResolver({
      getWorkspaceForWebContentsId: webContentsId => this.getWorkspaceForWindow(webContentsId) ?? null,
    })
    // POO-259: inject the payment center gate policy (configured admin
    // origin + partition index registrar) BEFORE the gate is installed —
    // with no admin origin configured the gate fails closed for payment
    // partitions.
    installPaymentCenterPolicy({
      getWorkspaceForWindow: webContentsId => this.getWorkspaceForWindow(webContentsId) ?? null,
    })
    // POO-326 U5: inject the embedded admin console gate policy (configured
    // admin origin + save-dialog download installer) the same way — with no
    // admin origin configured the gate fails closed for admin partitions.
    installAdminConsolePolicy()
    installWebviewSecurityHandlers()
  }

  /**
   * Apply the window-title policy across all managed windows:
   *   1 window  → app name ("Polo AI") on the lone window
   *   ≥2 windows → workspace name on each window, app-name fallback when the
   *                workspace can't be resolved (e.g. onboarding window).
   *
   * Called after createWindow() registers a new window and after the closed
   * handler removes one, so titles always reflect the current window count.
   * Renderer-driven page-title-updated events are suppressed in createWindow
   * so these setTitle() calls aren't clobbered by the static <title> tag.
   */
  private refreshWindowTitles(): void {
    const defaultTitle = app.getName()
    const mainWindows = Array.from(this.windows.values()).filter((m) => !m.aux)
    const showWorkspaceName = mainWindows.length > 1
    for (const { window, workspaceId } of mainWindows) {
      if (window.isDestroyed()) continue
      let title = defaultTitle
      if (showWorkspaceName && workspaceId) {
        try {
          const ws = getWorkspaceByNameOrId(workspaceId)
          if (ws?.name) title = ws.name
        } catch (err) {
          windowLog.warn('refreshWindowTitles: workspace lookup failed', { workspaceId, err })
        }
      }
      window.setTitle(title)
    }
  }

  /**
   * Create a new window for a workspace
   * @param options - Window creation options
   */
  createWindow(options: CreateWindowOptions): BrowserWindow {
    this.setupWebviewSecurity()

    const { workspaceId, focused = false, initialDeepLink, initialDeepLinkOrigin, restoreUrl } = options

    // Load platform-specific app icon
    // In packaged app, resources are at dist/resources/ (same level as __dirname)
    // In dev, resources are at ../resources/ (sibling of dist/)
    const getIconPath = () => {
      const iconName = process.platform === 'darwin' ? 'icon.icns'
        : process.platform === 'win32' ? 'icon.ico'
        : 'icon.png'
      return [
        join(__dirname, 'resources', iconName),
        join(__dirname, '../resources', iconName),
      ].find(p => existsSync(p)) ?? join(__dirname, '../resources', iconName)
    }

    const iconPath = getIconPath()
    const iconExists = existsSync(iconPath)

    if (!iconExists) {
      windowLog.warn('App icon not found at:', iconPath)
    }

    // Use smaller window size for focused mode (single session view)
    const windowWidth = focused ? 900 : 1400
    const windowHeight = focused ? 700 : 900

    // Platform-specific window options
    const isMac = process.platform === 'darwin'
    const isWindows = process.platform === 'win32'
    const windowsBackgroundMaterial = getWindowsBackgroundMaterial()

    const window = new BrowserWindow({
      width: windowWidth,
      height: windowHeight,
      minWidth: 800,
      minHeight: 600,
      show: false, // Don't show until ready-to-show event (faster perceived startup)
      title: '',
      icon: iconExists ? iconPath : undefined,
      // macOS-specific: hidden title bar with inset traffic lights
      ...(isMac && {
        titleBarStyle: 'hiddenInset',
        trafficLightPosition: MAC_TRAFFIC_LIGHT_POSITION,
        vibrancy: 'under-window',
        visualEffectState: 'active',
      }),
      // Windows: use native frame with Mica/Acrylic transparency (Windows 10/11)
      ...(isWindows && {
        frame: true, // Keep native frame for better UX
        autoHideMenuBar: true, // Menu is null on Windows, this is just for safety
        // Note: Don't use transparent:true with backgroundMaterial - it hides the window frame
        ...(windowsBackgroundMaterial && {
          backgroundMaterial: windowsBackgroundMaterial,
        }),
      }),
      // Linux: use native frame
      ...(!isMac && !isWindows && {
        frame: true,
        autoHideMenuBar: true,
      }),
      webPreferences: {
        preload: join(__dirname, 'bootstrap-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        webviewTag: true
      }
    })

    // Show window when first paint is ready (faster perceived startup)
    window.once('ready-to-show', () => {
      if (options.showWhenReady !== false && !window.isDestroyed()) window.show()
    })

    // Open external links in default browser, but never hand known-dangerous
    // schemes directly to shell.openExternal. Markdown normal-clicks go through
    // OPEN_URL; middle-clicks/window.open/top-navigation land here.
    window.webContents.setWindowOpenHandler((details) => {
      this.openExternalFromRenderer(details.url, 'window-open', window)
      return { action: 'deny' }
    })

    // Handle external navigation attempts from renderer WebContents
    window.webContents.on('will-navigate', (event, url) => {
      // Allow only the actual app shell (file:// in prod, Vite dev server in dev).
      // Any other navigation is treated as an external URL and goes through the
      // same URL-safety classifier used by OPEN_URL.
      if (this.isRendererAppUrl(url)) return

      event.preventDefault()
      this.openExternalFromRenderer(url, 'will-navigate', window)
    })

    // POO-196 review R-4: SUB-frame navigation never fires `will-navigate`, so
    // a sandboxed iframe — the project HTML preview renders untrusted shared
    // files in one — could navigate ITSELF (`<meta http-equiv="refresh">` or
    // `location.href=`, no script needed for the former) out to a remote page.
    // The landing document would drop the injected CSP, sit inside the app
    // renderer and render arbitrary remote content (in-app phishing surface).
    // Nothing in this app legitimately navigates a sub-frame across origins,
    // so non-app sub-frame navigation is blocked outright (main-frame attempts
    // stay with `will-navigate` above, which routes them to the user's
    // browser). Chosen over a preview-only webContents/webRequest allowlist:
    // one global sub-frame guard is a smaller surface than per-preview wiring
    // and covers every future embedded-frame consumer.
    //
    // `about:` stays open: a srcdoc preview's own document commits as
    // `about:srcdoc`, and the event fires for that initial load too. Blocking
    // it would blank every preview; a meta-refresh escape always lands on an
    // http(s) URL, so the allow-list gap cannot carry the R-4 vector.
    window.webContents.on('will-frame-navigate', (details) => {
      if (details.isMainFrame) return
      if (this.isRendererAppUrl(details.url)) return
      if (details.url.startsWith('about:')) return
      details.preventDefault()
    })

    // Enable right-click context menu in development
    if (!app.isPackaged) {
      window.webContents.on('context-menu', (_event, params) => {
        Menu.buildFromTemplate([
          { label: 'Inspect Element', click: () => window.webContents.inspectElement(params.x, params.y) },
          { type: 'separator' },
          { label: 'Cut', role: 'cut', enabled: params.editFlags.canCut },
          { label: 'Copy', role: 'copy', enabled: params.editFlags.canCopy },
          { label: 'Paste', role: 'paste', enabled: params.editFlags.canPaste },
        ]).popup()
      })
    }

    // The renderer's index.html ships with `<title>Polo AI</title>`, so
    // without this Electron auto-syncs every window's title back to that on
    // load — clobbering the workspace-name policy applied below. Suppress the
    // default sync so setTitle() calls from refreshWindowTitles() stick.
    window.on('page-title-updated', (event) => {
      event.preventDefault()
    })

    // Store the window mapping BEFORE loadURL — bootstrap preload uses
    // __get-workspace-id (via sendSync) which reads this map during eval.
    const webContentsId = window.webContents.id
    this.windows.set(webContentsId, { window, workspaceId, launchContext: options.launchContext })
    window.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) return
      const managed = this.windows.get(webContentsId)
      if (managed) managed.workbenchContext = undefined
    })

    // Apply window-title policy now that the map size reflects this window —
    // covers both the new window and any existing windows that should switch
    // from app name → workspace name as the count crosses 1 → 2.
    this.refreshWindowTitles()
    // POO-265 U7: the area shortcut listener attaches to every main window.
    this.notifyMainWindowCreated(window)

    // POO-391 U4: apply (or first-run adopt) the persisted UI zoom once this
    // window's document has finished loading — Chromium does not reliably
    // keep `file://` per-origin zoom across launches, so the level is
    // applied explicitly. createWindow only builds MAIN windows (aux windows
    // register via registerAuxWindow and never zoom).
    // POO-391 review-A: wrapped — a throw here (e.g. a broken persisted
    // value) is logged and swallowed so it can never block window load, the
    // same promise ui-zoom.ts makes for bad config data.
    window.webContents.once('did-finish-load', () => {
      try {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          applyPersistedZoomOnLoad(window.webContents)
        }
      } catch (error) {
        windowLog.error(`[window-manager] applyPersistedZoomOnLoad failed (window load continues): ${error instanceof Error ? error.message : String(error)}`)
      }
    })

    // Track focused mode state for persistence
    if (focused) {
      this.focusedModeWindows.add(webContentsId)
    }

    // Load the renderer - use restoreUrl if provided, otherwise build from options
    if (restoreUrl) {
      // Restore from saved URL - need to adapt for dev vs prod
      if (VITE_DEV_SERVER_URL) {
        // In dev mode, replace the base URL but keep the path and query
        try {
          const savedUrl = new URL(restoreUrl)
          const devUrl = new URL(VITE_DEV_SERVER_URL)
          // Preserve pathname and search from saved URL, use dev server host
          devUrl.pathname = savedUrl.pathname
          devUrl.search = savedUrl.search
          window.loadURL(devUrl.toString())
        } catch {
          // Fallback if URL parsing fails
          windowLog.warn(
            'Failed to parse restoreUrl, using default',
            describeUrlForLog(restoreUrl),
          )
          const params = new URLSearchParams({ workspaceId, ...(focused && { focused: 'true' }) }).toString()
          window.loadURL(`${VITE_DEV_SERVER_URL}?${params}`)
        }
      } else {
        // In prod, always extract query params and load from current __dirname.
        // Never load file:// URLs directly — the path may be stale (e.g. Linux AppImage
        // mounts to a different /tmp dir on each launch). See #13.
        try {
          const savedUrl = new URL(restoreUrl)
          const query: Record<string, string> = {}
          savedUrl.searchParams.forEach((value, key) => { query[key] = value })
          window.loadFile(join(__dirname, 'renderer/index.html'), { query })
        } catch {
          window.loadFile(join(__dirname, 'renderer/index.html'), { query: { workspaceId } })
        }
      }
    } else {
      // Build URL from options
      const query: Record<string, string> = { workspaceId }
      if (focused) {
        query.focused = 'true' // Open in focused mode (no sidebars)
      }

      if (VITE_DEV_SERVER_URL) {
        const params = new URLSearchParams(query).toString()
        window.loadURL(`${VITE_DEV_SERVER_URL}?${params}`)
      } else {
        window.loadFile(join(__dirname, 'renderer/index.html'), { query })
      }
    }

    // Fallback: if the renderer fails to load (e.g. stale path, disk error),
    // recover gracefully by loading the default state instead of showing a white screen. See #13.
    // In dev mode, retry the Vite dev server (it may not be ready yet) instead of falling back
    // to file:// which doesn't exist during development.
    let failLoadRetries = 0
    // POO-394 (FB-XZGU-CYQ2): only a REAL MAIN-frame load failure may trigger
    // the recovery below. Sub-frame failures bubble into this handler too —
    // notably the project HTML preview's sandboxed iframe, whose empty→real
    // srcdoc swap cancels the frame's own first about:srcdoc load with
    // net::ERR_ABORTED; treating that as a renderer failure reloaded the
    // whole app to Home. -3 = a superseded/aborted load, not a failure, in
    // any frame. Same filter discipline as the guarded shutdown dialogs.
    window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return
      windowLog.warn('Failed to load renderer:', errorCode, errorDescription)
      if (VITE_DEV_SERVER_URL && failLoadRetries < 5) {
        failLoadRetries++
        windowLog.info(`Retrying Vite dev server (attempt ${failLoadRetries}/5)...`)
        setTimeout(() => {
          if (window.isDestroyed()) return
          const params = new URLSearchParams({ workspaceId }).toString()
          window.loadURL(`${VITE_DEV_SERVER_URL}?${params}`)
        }, 1000)
      } else {
        if (!window.isDestroyed()) window.loadFile(join(__dirname, 'renderer/index.html'), { query: { workspaceId } })
      }
    })

    // If an initial deep link was provided, navigate to it after the window is ready
    if (initialDeepLink) {
      window.once('ready-to-show', () => {
        // Import parseDeepLink dynamically to avoid circular dependency
        import('./deep-link').then(({ parseDeepLink }) => {
          const target = parseDeepLink(initialDeepLink)
          if (target && (target.view || target.action || target.joinToken)) {
            // Wait a bit for React to mount and register IPC listeners
            setTimeout(() => {
              this.pushToWindow(window, RPC_CHANNELS.deeplink.NAVIGATE, {
                view: target.view,
                action: target.action,
                actionParams: target.actionParams,
                callbackId: target.callbackId,
                joinToken: target.joinToken,
                // POO-433 (BUG-002): the origin the link entered main with —
                // the renderer reads it to clamp the default permission of
                // external new-session links without an explicit mode.
                // Unlabeled (e.g. the app-internal open-session-in-new-window
                // handler) fails safe as 'external'.
                origin: initialDeepLinkOrigin ?? 'external',
              })
            }, 100)
          }
        })
      })
    }

    // Listen for system theme changes and notify this window's renderer
    const themeHandler = () => {
      this.pushToWindow(window, RPC_CHANNELS.theme.SYSTEM_CHANGED, nativeTheme.shouldUseDarkColors)
    }
    nativeTheme.on('updated', themeHandler)

    // Handle focus/blur to broadcast window focus state
    window.on('focus', () => {
      // POO-467 整合修复 (失焦＝不看了): feed the session layer's attention
      // set (window-manager's own tracking is unconditional — the listener
      // may not be wired yet during bootstrap).
      this.focusedWindows.add(webContentsId)
      this.windowFocusListener?.(webContentsId, true)
      this.pushToWindow(window, RPC_CHANNELS.window.FOCUS_STATE, true)
    })
    window.on('blur', () => {
      this.focusedWindows.delete(webContentsId)
      this.windowFocusListener?.(webContentsId, false)
      this.pushToWindow(window, RPC_CHANNELS.window.FOCUS_STATE, false)
    })

    // Detect Cmd/Ctrl+W before close events so renderer can distinguish close source.
    // Intent is short-lived to avoid stale classification.
    // POO-392 fix2 (M2b): on macOS ⇧⌘W is the explicit Close WINDOW
    // accelerator (File > Close Window, role 'close' — the tab-strip owns
    // plain ⌘W). A shift-held ⌘W keydown is therefore NOT flagged as a
    // keyboard "close the active tab" intent: the close event falls back to
    // the default source ('window-button'), i.e. a user-explicit window close
    // the renderer honors directly instead of the layered keyboard dismissal.
    window.webContents.on('before-input-event', (_event, input) => {
      if (!input || input.type !== 'keyDown') return
      const key = input.key?.toLowerCase?.()
      if (key !== 'w') return

      const isCloseShortcut = process.platform === 'darwin'
        ? (!!input.meta && !input.shift)
        : !!input.control

      if (!isCloseShortcut) return

      const wcId = window.webContents.id
      this.keyboardCloseIntents.add(wcId)
      const existingTimeout = this.keyboardCloseIntentTimeouts.get(wcId)
      if (existingTimeout) clearTimeout(existingTimeout)

      this.keyboardCloseIntentTimeouts.set(wcId, setTimeout(() => {
        this.keyboardCloseIntentTimeouts.delete(wcId)
        this.keyboardCloseIntents.delete(wcId)
      }, 500))
    })

    // Handle window close request (traffic-light button, menu close, Cmd/Ctrl+W)
    // and send source metadata so renderer can decide layered dismiss vs direct close.
    window.on('close', (event) => {
      // During app quit, bypass layered close behavior and allow native close flow.
      // This preserves expected Cmd+Q semantics (quit app instead of closing overlays/panels first).
      if (this.appQuitting) {
        return
      }

      // Check if renderer is ready (mainFrame exists) - if not, allow close directly
      if (!window.webContents.isDestroyed() && window.webContents.mainFrame) {
        event.preventDefault()
        const wcId = window.webContents.id
        let source: WindowCloseRequestSource = 'window-button'
        if (this.keyboardCloseIntents.has(wcId)) {
          source = 'keyboard-shortcut'
          this.keyboardCloseIntents.delete(wcId)
          const keyboardIntentTimeout = this.keyboardCloseIntentTimeouts.get(wcId)
          if (keyboardIntentTimeout) {
            clearTimeout(keyboardIntentTimeout)
            this.keyboardCloseIntentTimeouts.delete(wcId)
          }
        }

        // Send close request to renderer - it will either close a modal/panel or confirm close.
        this.pushToWindow(window, RPC_CHANNELS.window.CLOSE_REQUESTED, { source })

        // Fallback timeout: if IPC fails (e.g., on Hyprland/Wayland), force close after 3s.
        // Reset timeout on each attempt so active users closing modals aren't interrupted.
        const existingTimeout = this.pendingCloseTimeouts.get(wcId)
        if (existingTimeout) clearTimeout(existingTimeout)

        this.pendingCloseTimeouts.set(wcId, setTimeout(() => {
          this.pendingCloseTimeouts.delete(wcId)
          if (!window.isDestroyed()) window.destroy()
        }, 3000))
      }
      // If renderer not ready, allow default close behavior
    })

    // Handle window closed - clean up theme listener and internal state
    window.on('closed', () => {
      // Clean up any pending close timeout to prevent memory leaks
      const timeout = this.pendingCloseTimeouts.get(webContentsId)
      if (timeout) {
        clearTimeout(timeout)
        this.pendingCloseTimeouts.delete(webContentsId)
      }

      // Clean up short-lived keyboard-close intent tracking.
      const keyboardIntentTimeout = this.keyboardCloseIntentTimeouts.get(webContentsId)
      if (keyboardIntentTimeout) {
        clearTimeout(keyboardIntentTimeout)
        this.keyboardCloseIntentTimeouts.delete(webContentsId)
      }
      this.keyboardCloseIntents.delete(webContentsId)

      nativeTheme.removeListener('updated', themeHandler)
      this.windows.delete(webContentsId)
      this.focusedModeWindows.delete(webContentsId)
      // POO-467 整合修复 (attention vs ownership): a closed window loses its
      // ATTENTION — the session layer treats its viewing tokens as unwatched
      // (spec :84: 关窗后跑完也要提醒). The tokens themselves STAY
      // registered: the ownership return chain (P0-1 gated handback / quit
      // fallback) is untouched.
      this.focusedWindows.delete(webContentsId)
      this.windowFocusListener?.(webContentsId, false)
      // Re-apply window-title policy — surviving windows revert from workspace
      // name back to app name when the count drops from 2 → 1.
      this.refreshWindowTitles()
      windowLog.info(`Window closed for workspace ${workspaceId}`)
    })

    windowLog.info(`Created window for workspace ${workspaceId} (focused: ${focused})`)
    return window
  }

  /**
   * Get window by webContents.id (used by IPC handlers instead of BrowserWindow.fromId)
   */
  getWindowByWebContentsId(wcId: number): BrowserWindow | null {
    const managed = this.windows.get(wcId)
    return managed?.window ?? null
  }

  /**
   * Get window by workspace ID (returns first match - for backwards compatibility)
   * POO-265 U6 (decision G): AUX windows are excluded — a notification or
   * sidebar-host lookup must never resolve to an area independent window; it
   * would steal the workspace's main-window role.
   */
  getWindowByWorkspace(workspaceId: string): BrowserWindow | null {
    for (const managed of this.windows.values()) {
      if (managed.workspaceId === workspaceId && !managed.aux && !managed.window.isDestroyed()) {
        return managed.window
      }
    }
    return null
  }

  /**
   * Get ALL windows for a workspace (main window + tab content windows)
   * Used for broadcasting events to all windows showing the same workspace
   */
  getAllWindowsForWorkspace(workspaceId: string): BrowserWindow[] {
    const windows: BrowserWindow[] = []
    for (const managed of this.windows.values()) {
      if (managed.workspaceId === workspaceId && !managed.window.isDestroyed()) {
        windows.push(managed.window)
      }
    }
    // Debug: log registered workspaces when lookup fails
    if (windows.length === 0 && this.windows.size > 0) {
      const registered = Array.from(this.windows.values()).map(m => m.workspaceId)
      windowLog.warn(`No windows for workspace '${workspaceId}', have: [${registered.join(', ')}]`)
    }
    return windows
  }

  /**
   * Get workspace ID for a window (by webContents.id)
   */
  getWorkspaceForWindow(webContentsId: number): string | null {
    const managed = this.windows.get(webContentsId)
    return managed?.workspaceId ?? this.auxiliaryRenderers.get(webContentsId)?.workspaceId ?? null
  }

  /**
   * POO-467 整合修复 (失焦＝不看了): subscribe to window focus/blur/closed
   * transitions — the session layer's attention set (the bell's
   * 「所属窗口有焦点」 half) is driven from here. Wired after the server
   * bootstrap in index.ts; events that fired before wiring were still
   * recorded in {@link focusedWindows}, so the wiring seeds from
   * {@link getFocusedWindowIds} and nothing is lost. Pass null to detach.
   */
  setWindowFocusListener(listener: ((webContentsId: number, focused: boolean) => void) | null): void {
    this.windowFocusListener = listener
  }

  /** POO-467 整合修复: snapshot of the currently focused window ids. */
  getFocusedWindowIds(): number[] {
    return [...this.focusedWindows]
  }

  /**
   * Mark whether the app is in quit flow.
   * When true, window close events bypass layered close interception.
   */
  setAppQuitting(isQuitting: boolean): void {
    this.appQuitting = isQuitting
  }

  /**
   * POO-265 U6 r1 (review Minor): is `app.quit()` in flight? Same flag as
   * {@link setAppQuitting} — no second quit flag. The browser-area carrier's
   * `close` intercept reads it so a carrier alive during an update quit does
   * not cancel the quit via preventDefault.
   */
  isAppQuitting(): boolean {
    return this.appQuitting
  }

  /**
   * Close window by webContents.id (triggers close event which may be intercepted)
   */
  closeWindow(webContentsId: number): void {
    const managed = this.windows.get(webContentsId)
    if (managed && !managed.window.isDestroyed()) {
      managed.window.close()
    }
  }

  /**
   * Force close window by webContents.id (bypasses close event interception).
   * Used when renderer confirms the close action (no modals to close).
   */
  forceCloseWindow(webContentsId: number): void {
    // Clear any pending close timeout since renderer confirmed
    const timeout = this.pendingCloseTimeouts.get(webContentsId)
    if (timeout) {
      clearTimeout(timeout)
      this.pendingCloseTimeouts.delete(webContentsId)
    }

    const managed = this.windows.get(webContentsId)
    if (managed && !managed.window.isDestroyed()) {
      // Remove close listener temporarily to avoid infinite loop,
      // then destroy the window directly
      managed.window.destroy()
    }
  }

  /**
   * Cancel a pending close request (renderer handled it by closing a modal/panel).
   * Clears the fallback timeout so the window stays open.
   */
  cancelPendingClose(webContentsId: number): void {
    const timeout = this.pendingCloseTimeouts.get(webContentsId)
    if (timeout) {
      clearTimeout(timeout)
      this.pendingCloseTimeouts.delete(webContentsId)
    }
  }

  /**
   * Close window for a specific workspace
   */
  closeWindowForWorkspace(workspaceId: string): void {
    const window = this.getWindowByWorkspace(workspaceId)
    if (window && !window.isDestroyed()) {
      window.close()
    }
  }

  /**
   * Update the workspace ID for an existing window (for in-window switching)
   * @param webContentsId - The webContents.id of the window
   * @param workspaceId - The new workspace ID
   * @returns true if window was found and updated, false otherwise
   */
  updateWindowWorkspace(webContentsId: number, workspaceId: string): boolean {
    const managed = this.windows.get(webContentsId)
    if (managed) {
      const oldWorkspaceId = managed.workspaceId
      managed.workspaceId = workspaceId
      // Re-apply window-title policy so in-window workspace switches update
      // the titlebar immediately (relevant when ≥2 windows are open).
      this.refreshWindowTitles()
      windowLog.info(`Updated window ${webContentsId} from workspace ${oldWorkspaceId} to ${workspaceId}`)
      return true
    }
    // Window not found - log for debugging
    windowLog.warn(`Cannot update workspace for unknown window ${webContentsId}, registered: [${Array.from(this.windows.keys()).join(', ')}]`)
    return false
  }

  /**
   * Register an existing window with a workspace ID
   * Used for re-registration when window mapping is lost (e.g., after refresh)
   * @param window - The BrowserWindow to register
   * @param workspaceId - The workspace ID to associate with
   */
  registerWindow(window: BrowserWindow, workspaceId: string): void {
    const webContentsId = window.webContents.id
    this.windows.set(webContentsId, { window, workspaceId })
    // Re-apply window-title policy after re-registration (e.g. post-refresh).
    this.refreshWindowTitles()
    windowLog.info(`Registered window ${webContentsId} for workspace ${workspaceId}`)
  }

  /**
   * POO-135 验收修复 (SB-CANVAS-OUT): register a non-main window (canvas
   * popup) so webview scope resolution maps it to the owning workspace.
   * Skips the workspace title policy and main-window counting on purpose —
   * a canvas popup always shows its own app name.
   *
   * POO-265 U6 (decision G): `options.ownerWindow` records the MAIN window the
   * aux window belongs to (menu pushes aimed at an aux window forward there)
   * and `options.areaPopout` marks a browser-area independent-window carrier
   * (the U7 host-shortcut listener and the parking-window host rules read it).
   */
  registerAuxWindow(
    window: BrowserWindow,
    workspaceId: string | null,
    options?: { ownerWindow?: BrowserWindow | null; areaPopout?: boolean },
  ): void {
    const webContentsId = window.webContents.id
    const owner = options?.ownerWindow && !options.ownerWindow.isDestroyed() ? options.ownerWindow : null
    this.windows.set(webContentsId, {
      window,
      workspaceId: workspaceId ?? '',
      aux: true,
      ...(owner ? { ownerWindow: owner } : {}),
      ...(options?.areaPopout ? { areaPopout: true } : {}),
    })
    windowLog.info(`Registered aux window ${webContentsId} for workspace ${workspaceId ?? '(none)'}${options?.areaPopout ? ' (area popout)' : ''}`)
  }

  /**
   * POO-265 U6 (decision G): the MAIN window an aux window belongs to — null
   * for a main window's own webContents or an unregistered id.
   */
  getOwnerMainWindowFor(webContentsId: number): BrowserWindow | null {
    const managed = this.windows.get(webContentsId)
    if (!managed?.aux) return null
    const owner = managed.ownerWindow
    return owner && !owner.isDestroyed() ? owner : null
  }

  /** POO-265 U7: every live managed MAIN window (aux windows excluded). */
  getMainWindowWebContents(): BrowserWindow[] {
    return Array.from(this.windows.values())
      .filter((managed) => !managed.aux && !managed.window.isDestroyed())
      .map((managed) => managed.window)
  }

  /** POO-265 U7: is this webContents id a managed MAIN window's renderer? */
  isManagedMainWindowWebContents(webContentsId: number): boolean {
    const managed = this.windows.get(webContentsId)
    return Boolean(managed && !managed.aux && !managed.window.isDestroyed())
  }

  /** POO-265 U7: observe future main windows (single listener — POO-265 owns it). */
  private mainWindowCreatedListener: ((win: BrowserWindow) => void) | null = null

  onMainWindowCreated(callback: (win: BrowserWindow) => void): () => void {
    // Single slot: U7's area shortcut listener is the only consumer.
    this.mainWindowCreatedListener = callback
    return () => {
      if (this.mainWindowCreatedListener === callback) this.mainWindowCreatedListener = null
    }
  }

  private notifyMainWindowCreated(win: BrowserWindow): void {
    try {
      this.mainWindowCreatedListener?.(win)
    } catch (error) {
      windowLog.warn('mainWindowCreated listener failed', { err: error })
    }
  }

  registerAuxRenderer(webContentsId: number, host: BrowserWindow, workspaceId: string | null): void {
    if (host.isDestroyed()) throw new Error('Canvas host is gone')
    this.auxiliaryRenderers.set(webContentsId, { host, workspaceId })
  }

  unregisterAuxRenderer(webContentsId: number): void {
    this.auxiliaryRenderers.delete(webContentsId)
  }

  /** Remove an aux window registration (popup closed). */
  unregisterAuxWindow(webContentsId: number): void {
    if (this.windows.delete(webContentsId)) {
      windowLog.info(`Unregistered aux window ${webContentsId}`)
    }
  }

  /**
   * Get all managed windows
   */
  getAllWindows(): ManagedWindow[] {
    return Array.from(this.windows.values()).filter(m => !m.window.isDestroyed())
  }

  /**
   * Focus existing window for workspace or create new one
   */
  focusOrCreateWindow(workspaceId: string): BrowserWindow {
    const existing = this.getWindowByWorkspace(workspaceId)
    if (existing) {
      if (existing.isMinimized()) {
        existing.restore()
      }
      existing.focus()
      return existing
    }
    return this.createWindow({ workspaceId })
  }

  /**
   * Get window states for persistence (includes bounds and focused mode)
   * Used by window-state.ts to save/restore windows.
   *
   * POO-265 U6 r1 (review M1): AUX windows are excluded — a carrier window
   * registered here carries `workspaceId` and would otherwise be persisted as
   * a `type: 'main'` entry, so the next launch would restore a DUPLICATE main
   * window for that workspace (createInitialWindows builds one window per
   * saved entry).
   */
  getWindowStates(): SavedWindow[] {
    return this.getAllWindows().filter(managed => !managed.aux).map(managed => {
      const webContentsId = managed.window.webContents.id
      const isFocused = this.focusedModeWindows.has(webContentsId)
      const url = managed.window.webContents.getURL()
      return {
        type: 'main' as const,
        workspaceId: managed.workspaceId,
        bounds: managed.window.getBounds(),
        ...(isFocused && { focused: true }),
        ...(url && { url }),
      }
    })
  }

  /**
   * Check if any windows are open
   */
  hasWindows(): boolean {
    return this.getAllWindows().length > 0
  }

  /**
   * Get the currently focused window
   */
  getFocusedWindow(): BrowserWindow | null {
    const focused = BrowserWindow.getFocusedWindow()
    if (focused && !focused.isDestroyed()) {
      return focused
    }
    return null
  }

  /**
   * Get the last active window (most recently used)
   * Falls back to any available window if none focused
   */
  getLastActiveWindow(): BrowserWindow | null {
    // First try focused window
    const focused = this.getFocusedWindow()
    if (focused) {
      return focused
    }

    // Fall back to any available window
    const allWindows = this.getAllWindows()
    if (allWindows.length > 0) {
      return allWindows[0].window
    }

    return null
  }

  /**
   * Show or hide macOS traffic light buttons (close/minimize/maximize).
   * Used to hide them when fullscreen overlays are open to prevent accidental clicks.
   * No-op on non-macOS platforms.
   */
  setTrafficLightsVisible(webContentsId: number, visible: boolean): void {
    if (process.platform !== 'darwin') return

    const managed = this.windows.get(webContentsId)
    if (managed && !managed.window.isDestroyed()) {
      managed.window.setWindowButtonVisibility(visible)
      // Re-apply custom traffic light position after showing buttons
      // setWindowButtonVisibility can reset position to default, so we need
      // to restore the custom position using the modern setWindowButtonPosition API
      if (visible) {
        managed.window.setWindowButtonPosition(MAC_TRAFFIC_LIGHT_POSITION)
      }
    }
  }
}
