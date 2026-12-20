import { Menu, app, shell, BrowserWindow, dialog } from 'electron'
import { i18n } from '@polo-ai/shared/i18n'
import { RPC_CHANNELS, type BroadcastEventMap } from '../shared/types'
import type { NewWindowRequestSource } from '../shared/types'
import { EDIT_MENU, VIEW_MENU, WINDOW_MENU } from '../shared/menu-schema'
import type { MenuItem } from '../shared/menu-schema'
import type { WindowManager } from './window-manager'
import { createMainWindowWithOutcome } from './new-window-launch'
import type { EventSink } from '@polo-ai/server-core/transport'
import { mainLog, isDebugMode } from './logger'
import { runTerminalCommandDialog } from './terminal-command-dialog'
import { getTerminalIntegrationErrorMessage, getTerminalIntegrationStatusMessage } from '../shared/terminal-integration'
import { resetZoom, stepZoom } from './ui-zoom'

type ClientResolver = (webContentsId: number) => string | undefined

// Store references for rebuilding menu
let cachedWindowManager: WindowManager | null = null
let cachedEventSink: EventSink | null = null
let cachedClientResolver: ClientResolver | null = null
let terminalCommandDialog: Promise<void> | null = null

function openTerminalCommandDialog(): Promise<void> {
  if (terminalCommandDialog) return terminalCommandDialog
  terminalCommandDialog = runTerminalCommandDialog({
    terminalOptions: {
      platform: process.platform,
      homeDir: process.env.POLO_AI_TERMINAL_HOME,
      shell: process.env.SHELL,
      resourcesPath: process.resourcesPath,
      appExecutable: process.execPath,
      appVersion: app.getVersion(),
    },
    copy: {
      title: i18n.t('dialog.terminalCommand.title'),
      description: i18n.t('dialog.terminalCommand.description'),
      enableDetail: i18n.t('dialog.terminalCommand.enableDetail'),
      enable: i18n.t('settings.terminalFeatures.install'),
      repair: i18n.t('settings.terminalFeatures.repair'),
      disable: i18n.t('settings.terminalFeatures.uninstall'),
      close: i18n.t('common.close'),
      retry: i18n.t('common.retry'),
      newTerminal: i18n.t('settings.terminalFeatures.newTerminalHint'),
      failedTitle: i18n.t('dialog.terminalCommand.failedTitle'),
    },
    showMessageBox: options => dialog.showMessageBox(options),
    formatStatus: status => getTerminalIntegrationStatusMessage(status, i18n.t),
    formatError: error => getTerminalIntegrationErrorMessage(error, i18n.t),
    logError: error => mainLog.error('[terminal-command] failed', error),
  }).finally(() => { terminalCommandDialog = null })
  return terminalCommandDialog
}

// POO-391 U6 (裁决 7): the app-menu「检查更新…」click reports back natively —
// the item grays out (label「检查中…」) while the check runs, then a
// dialog tells the outcome (up to date / new version / check failed).
let menuCheckInProgress = false

async function runMenuCheckForUpdates(): Promise<void> {
  if (menuCheckInProgress) return
  menuCheckInProgress = true
  try {
    // Rebuild so the item renders disabled「检查中…」(the flag is read at
    // template build time).
    await rebuildMenu()
    const { checkForUpdates } = await import('./auto-update')
    const { getAutoUpdateEnabled } = await import('@polo-ai/shared/config')
    const info = await checkForUpdates({ autoDownload: getAutoUpdateEnabled() })
    const message = info.downloadState === 'error' && !info.available
      ? i18n.t('settings.about.menuCheckFailed')
      : !info.available
        ? i18n.t('settings.about.menuCheckUpToDate')
        : i18n.t('settings.about.menuCheckUpdateAvailable', { version: info.latestVersion })
    const options: Electron.MessageBoxOptions = {
      type: 'info',
      title: i18n.t('settings.about.checkForUpdates'),
      message,
      buttons: [i18n.t('common.ok')],
    }
    const focused = BrowserWindow.getFocusedWindow()
    if (focused) {
      await dialog.showMessageBox(focused, options)
    } else {
      await dialog.showMessageBox(options)
    }
  } finally {
    menuCheckInProgress = false
    await rebuildMenu()
  }
}

/**
 * Creates and sets the application menu for macOS.
 * Includes only relevant items for the Polo AI app.
 *
 * Call rebuildMenu() when update state changes to refresh the menu.
 */
export function createApplicationMenu(windowManager: WindowManager, sink?: EventSink, resolver?: ClientResolver): void {
  cachedWindowManager = windowManager
  cachedEventSink = sink ?? null
  cachedClientResolver = resolver ?? null
  installWebviewMenuShortcutForwarding()
  rebuildMenu()
}

/**
 * Set the event sink and client resolver after server creation.
 * Called separately from createApplicationMenu since the server may not exist at menu init time.
 */
export function setMenuEventSink(sink: EventSink, resolver: ClientResolver): void {
  cachedEventSink = sink
  cachedClientResolver = resolver
}

/**
 * Rebuilds the application menu with current update state.
 * Call this when update availability changes.
 *
 * On Windows/Linux: Menu is hidden - all functionality is in the Polo AI logo menu.
 * On macOS: Native menu is required by Apple guidelines, so we keep it synced.
 */
export async function rebuildMenu(): Promise<void> {
  if (!cachedWindowManager) return

  const windowManager = cachedWindowManager
  const isMac = process.platform === 'darwin'

  // On Windows/Linux, hide the native menu entirely: the TopBar avatar menu
  // (WorkbenchAccountMenu, POO-117) is the cross-platform application menu, so
  // a native menu bar would only duplicate it. macOS keeps the native menu
  // because Apple guidelines require it; both surfaces run the same handlers
  // via the menu broadcast channels.
  if (!isMac) {
    Menu.setApplicationMenu(null)
    return
  }

  // Get current update state
  const { getUpdateInfo, installUpdate } = await import('./auto-update')
  const updateInfo = getUpdateInfo()
  const updateReady = updateInfo.available && updateInfo.downloadState === 'ready'

  // Build the update menu item based on state
  const updateMenuItem: Electron.MenuItemConstructorOptions = updateReady
    ? {
        label: i18n.t("menu.installUpdateVersion", { version: updateInfo.latestVersion }),
        click: async () => {
          await installUpdate()
        }
      }
    : {
        // POO-391 U6 (裁决 7): the click reports its outcome natively; while a
        // check runs the item grays out as「检查中…」.
        label: menuCheckInProgress
          ? i18n.t('common.checking')
          : i18n.t("menu.checkForUpdatesEllipsis"),
        enabled: !menuCheckInProgress,
        click: async () => {
          await runMenuCheckForUpdates()
        }
      }

  const template: Electron.MenuItemConstructorOptions[] = [
    // App menu (macOS only)
    ...(isMac ? [{
      label: 'Polo AI',
      submenu: [
        { role: 'about' as const, label: i18n.t('menu.aboutPoloAi') },
        updateMenuItem,
        { type: 'separator' as const },
        {
          label: i18n.t("menu.settings"),
          accelerator: 'CmdOrCtrl+,',
          registerAccelerator: false,  // Action registry handles the keyboard shortcut
          click: () => sendToRenderer(RPC_CHANNELS.menu.OPEN_SETTINGS)
        },
        { type: 'separator' as const },
        { role: 'hide' as const, label: i18n.t('menu.hidePoloAi') },
        { role: 'hideOthers' as const },
        { role: 'unhide' as const },
        { type: 'separator' as const },
        { role: 'quit' as const, label: i18n.t('menu.quitPoloAi') }
      ]
    }] : []),

    // File menu
    {
      label: i18n.t("menu.file"),
      submenu: [
        {
          label: i18n.t("menu.newChat"),
          accelerator: 'CmdOrCtrl+N',
          registerAccelerator: false,  // Action registry handles the keyboard shortcut
          click: () => sendToRenderer(RPC_CHANNELS.menu.NEW_CHAT)
        },
        {
          label: i18n.t("menu.newWindow"),
          accelerator: 'CmdOrCtrl+Shift+N',
          registerAccelerator: false,  // Action registry handles the keyboard shortcut
          click: () => { void openNewMainWindowFromMain('native_menu') }
        },
        { type: 'separator' as const },
        // POO-392 U4 / POO-289: on macOS ⌘W belongs to the TAB STRIP, not the
        // window. The old `role:'close'` leaf registered the native ⌘W
        // accelerator, so the key never reached the renderer and always
        // closed the whole window. Now: the Close Tab leaf is declared with
        // `registerAccelerator: false` — ⌘W reaches the page and TabShell's
        // own keydown closes the ACTIVE tab (home/permanent tabs are
        // idempotent no-ops) — while the leaf's CLICK relays the same intent
        // through the menu broadcast channel. Closing the window moves to
        // ⌘⇧W (role 'close'). Non-mac keeps `role:'quit'` (the native menu
        // is never built there; the branch exists only for the shared
        // template shape).
        ...(isMac ? [
          {
            label: i18n.t('menu.closeTab'),
            accelerator: 'CmdOrCtrl+W',
            registerAccelerator: false,  // ⌘W reaches the page; TabShell closes the active tab
            click: () => sendToRenderer(RPC_CHANNELS.menu.CLOSE_TAB)
          },
          {
            label: i18n.t('menu.closeWindow'),
            accelerator: 'CmdOrCtrl+Shift+W',
            role: 'close' as const
          }
        ] : [{ role: 'quit' as const }])
      ]
    },

    // Edit menu (from shared schema)
    {
      label: i18n.t(EDIT_MENU.labelKey),
      submenu: EDIT_MENU.items.flatMap(toElectronMenuItem),
    },

    // View menu (from shared schema + dev-only items)
    {
      label: i18n.t(VIEW_MENU.labelKey),
      submenu: [
        ...VIEW_MENU.items.flatMap(toElectronMenuItem),
        // Dev tools — available in dev mode or when started with --debug
        ...(!app.isPackaged || isDebugMode ? [
          { type: 'separator' as const },
          ...(!app.isPackaged ? [
            {
              label: i18n.t("menu.reload"),
              accelerator: 'CmdOrCtrl+R',
              click: (_menuItem: Electron.MenuItem, window: Electron.BaseWindow | undefined) => {
                const browserWindow = window instanceof BrowserWindow ? window : BrowserWindow.getFocusedWindow()
                if (!browserWindow) return
                const views = browserWindow.getBrowserViews()
                if (views.length > 0) {
                  views[0].webContents.reload()
                } else {
                  browserWindow.webContents.reload()
                }
              }
            },
            {
              label: i18n.t("menu.forceReload"),
              accelerator: 'CmdOrCtrl+Shift+R',
              click: (_menuItem: Electron.MenuItem, window: Electron.BaseWindow | undefined) => {
                const browserWindow = window instanceof BrowserWindow ? window : BrowserWindow.getFocusedWindow()
                if (!browserWindow) return
                const views = browserWindow.getBrowserViews()
                if (views.length > 0) {
                  views[0].webContents.reloadIgnoringCache()
                } else {
                  browserWindow.webContents.reloadIgnoringCache()
                }
              }
            },
          ] : []),
          { role: 'toggleDevTools' as const },
        ] : [])
      ]
    },

    // Window menu (from shared schema + macOS-specific items)
    {
      label: i18n.t(WINDOW_MENU.labelKey),
      submenu: [
        ...WINDOW_MENU.items.flatMap(toElectronMenuItem),
        ...(isMac ? [
          { type: 'separator' as const },
          { role: 'front' as const }
        ] : [])
      ]
    },

    // Debug menu (development only)
    ...(!app.isPackaged ? [{
      label: i18n.t("menu.debug"),
      submenu: [
        {
          label: i18n.t("menu.checkForUpdates"),
          click: async () => {
            const { checkForUpdates } = await import('./auto-update')
            const info = await checkForUpdates({ autoDownload: true })
            mainLog.info('[debug-menu] Update check result:', info)
          }
        },
        {
          label: i18n.t("menu.installUpdate"),
          click: async () => {
            const { installUpdate } = await import('./auto-update')
            try {
              await installUpdate()
            } catch (err) {
              mainLog.error('[debug-menu] Install failed:', err)
            }
          }
        },
        { type: 'separator' as const },
        {
          label: i18n.t("menu.resetToDefaults"),
          click: async () => {
            const { dialog } = await import('electron')
            await dialog.showMessageBox({
              type: 'info',
              message: i18n.t("menu.resetToDefaultsTitle"),
              detail: i18n.t("menu.resetToDefaultsDetail"),
              buttons: [i18n.t("common.ok")]
            })
          }
        }
      ]
    }] : []),

    // Help menu
    {
      label: i18n.t("menu.help"),
      submenu: [
        ...(app.isPackaged ? [{
          label: i18n.t('menu.terminalCommand'),
          click: () => { void openTerminalCommandDialog() },
        }] : []),
        {
          label: i18n.t("menu.helpAndDocs"),
          click: () => shell.openExternal('https://app.polo.z-h-ai.com/docs')
        },
        {
          label: i18n.t("menu.keyboardShortcuts"),
          accelerator: 'CmdOrCtrl+/',
          registerAccelerator: false,  // Action registry handles the keyboard shortcut
          click: () => sendToRenderer(RPC_CHANNELS.menu.KEYBOARD_SHORTCUTS)
        }
      ]
    }
  ]

  const menu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(menu)
}

/** Menu channels that are main→renderer push events in BroadcastEventMap */
type MenuBroadcastChannel = Extract<keyof BroadcastEventMap, `menu:${string}`>

/**
 * POO-265 U6 (decision G): the renderer a menu push targets — the FOCUSED
 * window, or its OWNING main window when the focused window is an AUX window
 * (a browser-area independent window or a canvas popup hosts no conversation
 * UI and must never become the menu's target renderer). Exported for tests.
 */
export function resolveMenuTargetWindow(
  focused: BrowserWindow | null,
  getOwnerMainWindow: (webContentsId: number) => BrowserWindow | null,
): BrowserWindow | null {
  if (!focused || focused.isDestroyed()) return null
  const owner = getOwnerMainWindow(focused.webContents.id)
  return owner && !owner.isDestroyed() ? owner : focused
}

/**
 * Sends an event to the focused renderer window via the RPC event sink.
 * (U6: an aux focused window forwards to its owning main window — see
 * {@link resolveMenuTargetWindow}.)
 */
function sendToRenderer(channel: MenuBroadcastChannel): void {
  if (!cachedEventSink || !cachedClientResolver) return
  const win = resolveMenuTargetWindow(
    BrowserWindow.getFocusedWindow(),
    (webContentsId) => cachedWindowManager?.getOwnerMainWindowFor?.(webContentsId) ?? null,
  )
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    const clientId = cachedClientResolver(win.webContents.id)
    if (clientId) {
      cachedEventSink(channel, { to: 'client', clientId })
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// New main window (POO-117 P117-05/P117-07)
//
// File > New Window and the webview ⌘⇧N forwarder used to no-op silently when
// the focused window had no workspace mapping. Both now share the outcome-
// checked launcher; a failure is pushed back to the ORIGINATING window's
// renderer so the user always gets visible feedback, never a dead click.
// ─────────────────────────────────────────────────────────────────────────────

async function openNewMainWindowFromMain(source: NewWindowRequestSource): Promise<void> {
  const windowManager = cachedWindowManager
  const originWindow = BrowserWindow.getFocusedWindow()
  const originClientId = originWindow && !originWindow.isDestroyed() && cachedClientResolver
    ? cachedClientResolver(originWindow.webContents.id) ?? null
    : null
  const result = windowManager
    ? await windowManager.createNewMainWindow(originWindow?.webContents.id ?? -1, source)
    : await createMainWindowWithOutcome({ createWindow: null, waitForWorkbenchReady: async () => false, log: mainLog }, { source })
  if (result.ok || !originClientId || !cachedEventSink) return
  cachedEventSink(
    RPC_CHANNELS.menu.NEW_WINDOW_FAILED,
    { to: 'client', clientId: originClientId },
    result.reason ?? 'create_failed',
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Webview menu-shortcut forwarding (F7)
//
// The menu accelerators below are declared with `registerAccelerator: false`:
// the renderer action registry owns the keyboard side via its capture-phase
// window keydown listener. But when focus is inside a <webview> guest, the
// keydown never reaches the host renderer, so those shortcuts go dead. The
// main process forwards the same combos from the guest's
// before-input-event to the host renderer (newWindow stays in main — it needs
// WindowManager access). POO-392 fix2 (M3): ⌘W joined the set — with the
// Close Tab leaf's accelerator unregistered, a guest-focused ⌘W used to be a
// dead key; it now forwards `menu:closeTab` and TabShell closes the active
// tab through the managed close. ⇧⌘W stays excluded (it is the registered
// Close WINDOW accelerator and must close the window, not forward).
// ─────────────────────────────────────────────────────────────────────────────

/** Structural subset of Electron's `Input` payload from before-input-event. */
export interface WebviewShortcutInput {
  type: string
  key: string
  control: boolean
  meta: boolean
  shift: boolean
  alt: boolean
}

/** The menu action a forwarded webview shortcut should trigger. */
export type WebviewMenuShortcutAction =
  | 'newChat'
  | 'newWindow'
  | 'openSettings'
  | 'closeTab'
  | 'toggleSessionList'
  | 'toggleSidebar'
  | 'keyboardShortcuts'

/**
 * Pure matcher for the renderer-owned menu accelerators. CmdOrCtrl
 * semantics: meta on macOS, control on Windows/Linux — the opposite cmd/ctrl
 * modifier, alt, or an unexpected shift disqualifies the combo. Only keyDown
 * events match (keyUp/rawKeyDown must not re-trigger an action). POO-392
 * fix2 (M3): ⌘W forwards the Close Tab leaf's relay (the accelerator itself
 * is unregistered, so a guest-focused ⌘W was dead); the shift guard above
 * keeps ⇧⌘W on the registered Close Window role.
 */
export function matchWebviewMenuShortcut(input: WebviewShortcutInput): WebviewMenuShortcutAction | null {
  if (input.type !== 'keyDown') return null
  const isMac = process.platform === 'darwin'
  const mod = isMac ? input.meta : input.control
  const foreignMod = isMac ? input.control : input.meta
  if (!mod || foreignMod || input.alt) return null
  const key = input.key.toLowerCase()
  if (input.shift) return key === 'n' ? 'newWindow' : null
  switch (key) {
    case 'n': return 'newChat'
    case 'w': return 'closeTab'
    case ',': return 'openSettings'
    case '.': return 'toggleSessionList'
    case 'b': return 'toggleSidebar'
    case '/': return 'keyboardShortcuts'
    default: return null
  }
}

let webviewShortcutForwardingInstalled = false

/** Broadcast channel for each forwarded action (newWindow is handled in main). */
const WEBVIEW_SHORTCUT_CHANNELS: Record<Exclude<WebviewMenuShortcutAction, 'newWindow'>, MenuBroadcastChannel> = {
  newChat: RPC_CHANNELS.menu.NEW_CHAT,
  closeTab: RPC_CHANNELS.menu.CLOSE_TAB,
  openSettings: RPC_CHANNELS.menu.OPEN_SETTINGS,
  toggleSessionList: RPC_CHANNELS.menu.TOGGLE_SESSION_LIST,
  toggleSidebar: RPC_CHANNELS.menu.TOGGLE_SIDEBAR,
  keyboardShortcuts: RPC_CHANNELS.menu.KEYBOARD_SHORTCUTS,
}

// ─────────────────────────────────────────────────────────────────────────────
// Browser-AREA shortcuts (POO-265 U7, Plan decision J)
//
// The area's keyboard surface lives in the MAIN process `before-input-event`
// (a pre-filter: `preventDefault()` stops the key from reaching the page AND
// the menu accelerators — probe P2). The renderer only reports whether focus
// is inside the area root; it never intercepts the keys itself (a DOM keydown
// handler cannot beat ⌘W's `role:'close'`).
// ─────────────────────────────────────────────────────────────────────────────

/** The area action a matched combo triggers (Spec D12 / D4). */
export type BrowserAreaShortcutAction =
  | 'closeTab'
  | 'restoreClosedTab'
  | 'find'
  | 'focusAddress'
  | 'zoomIn'
  | 'zoomOut'
  | 'zoomReset'

/**
 * POO-265 U7 (decision J, 画布 guest): an area shortcut typed inside a
 * `<webview>` guest is dispatched ONLY when the guest's host is a REGISTERED
 * canvas carrier — the app tabs (`WebAppView`) and the payment center keep
 * today's behavior untouched (their guests never reach the dispatcher).
 * U6U7 r1: the lookup returns the COMPOUND target (workspaceId + sessionId —
 * decision B discipline; the registration knows both), and the SAME lookup
 * answers for the canvas carrier PAGE itself (the `browserView` branch in
 * the web-contents-created handler below maps its own webContents id).
 */
export interface CanvasShortcutTarget {
  workspaceId: string | null
  sessionId: string
}

/**
 * U6U7 r1: the page a canvas shortcut ZOOMS — the `<webview>` guest (or, for
 * the carrier-page listener, the carrier page itself). Structural on purpose:
 * the real Electron WebContents passes as-is, tests may pass doubles.
 */
export type CanvasGuestZoomTarget = { setZoomFactor?: (factor: number) => void; getZoomFactor?: () => number } | null | undefined

let canvasCarrierHostLookup: ((hostWebContentsId: number) => CanvasShortcutTarget | null) | null = null
let canvasGuestShortcutDispatcher: ((target: CanvasShortcutTarget, action: BrowserAreaShortcutAction, guestWebContents?: CanvasGuestZoomTarget | null) => void) | null = null

export function setCanvasGuestShortcutWiring(
  lookup: (hostWebContentsId: number) => CanvasShortcutTarget | null,
  dispatcher: (target: CanvasShortcutTarget, action: BrowserAreaShortcutAction, guestWebContents?: CanvasGuestZoomTarget | null) => void,
): void {
  canvasCarrierHostLookup = lookup
  canvasGuestShortcutDispatcher = dispatcher
}

/**
 * Pure matcher for the browser-area shortcuts. CmdOrCtrl semantics: meta on
 * macOS, control on Windows/Linux; the opposite modifier or alt disqualifies.
 * Only keyDown matches (keyUp/rawKeyDown must not re-trigger). ⌘⇧T requires
 * shift; ⌘W forbids it; `⌘+` matches BOTH `=` and `+` — `=` is the unshifted
 * key on most layouts, and a real keyboard's ⌘⇧= / Ctrl++ reports `+` WITH
 * shift (final review F2), so the shift branch admits `+` alone; every other
 * zoom combo forbids shift. Kept structurally identical
 * to {@link matchWebviewMenuShortcut} (same口径 as the P2 probe).
 */
export function matchBrowserAreaShortcut(input: WebviewShortcutInput): BrowserAreaShortcutAction | null {
  if (input.type !== 'keyDown') return null
  const isMac = process.platform === 'darwin'
  const mod = isMac ? input.meta : input.control
  const foreignMod = isMac ? input.control : input.meta
  if (!mod || foreignMod || input.alt) return null
  const key = input.key.toLowerCase()
  if (input.shift) {
    // F2: the `+` glyph IS shifted `=` on most layouts — a real keyboard's
    // ⌘⇧= / Ctrl++ reports `{key:'+', shift:true}` and must still zoom in.
    // Every other shifted combo stays inert (⌘W / ⌘F / ⌘L / ⌘- / ⌘0 forbid
    // shift; `=` WITH shift is not a real keyboard shape for zoom-in).
    if (key === '+') return 'zoomIn'
    return key === 't' ? 'restoreClosedTab' : null
  }
  switch (key) {
    case 'w': return 'closeTab'
    case 'f': return 'find'
    case 'l': return 'focusAddress'
    case '+':
    case '=': return 'zoomIn'
    case '-': return 'zoomOut'
    case '0': return 'zoomReset'
    default: return null
  }
}

/**
 * POO-265 U6/U7: perform one forwarded menu action from a NON-main renderer
 * (the carrier's entry renderer has no action registry). The focused window
 * is the aux renderer itself, so {@link sendToRenderer}'s aux→owner rule
 * delivers the push to the OWNING main window; `newWindow` stays in main.
 */
export function dispatchWebviewMenuShortcutAction(action: WebviewMenuShortcutAction): void {
  if (action === 'newWindow') {
    void openNewMainWindowFromMain('webview_shortcut')
    return
  }
  sendToRenderer(WEBVIEW_SHORTCUT_CHANNELS[action])
}

/**
 * Installs the webview before-input-event listener exactly once (module-level
 * flag guards double registration). Called from createApplicationMenu(); safe
 * to call repeatedly.
 */
function installWebviewMenuShortcutForwarding(): void {
  if (webviewShortcutForwardingInstalled) return
  webviewShortcutForwardingInstalled = true
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'browserView') {
      // U6U7 r1 (decision J): the canvas carrier PAGE itself. Keyboard focus
      // can sit on the carrier page (the guest is still loading), where the
      // guest listener never fires and ⌘W was unblocked. The registration
      // (registerGenUiCarrier) maps the carrier view's own webContents id,
      // so the SAME lookup resolves it — consulted lazily at KEY time, which
      // also keeps every OTHER browserView (BPM page views, parked views)
      // untouched: their ids are not registered, nothing is swallowed.
      contents.on('before-input-event', (event, input) => {
        const areaAction = matchBrowserAreaShortcut(input)
        if (!areaAction) return
        const carrier = canvasCarrierHostLookup?.(contents.id) ?? null
        if (!carrier) return
        event.preventDefault()
        try {
          canvasGuestShortcutDispatcher?.(carrier, areaAction, contents as CanvasGuestZoomTarget)
        } catch (error) {
          mainLog.warn(`[menu] canvas carrier-page shortcut dispatch failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      })
      return
    }
    if (contents.getType() !== 'webview') return
    contents.on('before-input-event', (event, input) => {
      // U7 (decision J): the AREA shortcuts on a canvas carrier's guest. The
      // guest's keys never reach the host window (P2) — match here and
      // dispatch, but ONLY for guests whose host view is a registered canvas
      // carrier; every other `<webview>` (app tabs, payment center) keeps
      // today's behavior exactly.
      const areaAction = matchBrowserAreaShortcut(input)
      if (areaAction) {
        const hostId = (contents as unknown as { hostWebContents?: { id: number } }).hostWebContents?.id
        const carrierTarget = hostId !== undefined ? canvasCarrierHostLookup?.(hostId) ?? null : null
        if (carrierTarget) {
          event.preventDefault()
          try {
            // U6U7 r1: relay the GUEST webContents so the zoom actions reach
            // the page the user sees (the previous wiring dropped it, making
            // ⌘= / ⌘− / ⌘0 dead keys on canvas guests — menu.ts:519 already
            // swallows the combos here, so nothing else handled them).
            canvasGuestShortcutDispatcher?.(carrierTarget, areaAction, contents as CanvasGuestZoomTarget)
          } catch (error) {
            mainLog.warn(`[menu] canvas guest shortcut dispatch failed: ${error instanceof Error ? error.message : String(error)}`)
          }
          return
        }
        // Not a canvas guest: fall through — unhandled combos keep the
        // page's own meaning (no preventDefault).
      }
      const action = matchWebviewMenuShortcut(input)
      if (!action) return
      // Swallow the keystroke so the guest page never also reacts to it.
      event.preventDefault()
      if (action === 'newWindow') {
        // Same outcome-checked path as the File > New Window click; failures
        // are surfaced in the originating window instead of dropping silently.
        void openNewMainWindowFromMain('webview_shortcut')
        return
      }
      sendToRenderer(WEBVIEW_SHORTCUT_CHANNELS[action])
    })
  })
}

/**
 * Converts a MenuItem from the shared schema to Electron MenuItemConstructorOptions.
 */
function toElectronMenuItem(item: MenuItem): Electron.MenuItemConstructorOptions | Electron.MenuItemConstructorOptions[] {
  if (item.type === 'separator') {
    return { type: 'separator' }
  }

  if (item.type === 'role') {
    // POO-391 U4: the three zoom roles become explicit items. Electron's
    // `zoom-changed` event only fires for gesture zoom (F6), so the native
    // roles' zooming can never be persisted; these clicks run the same
    // ui-zoom executor as the menu.ZOOM_* RPC handlers (apply to all main
    // windows, persist, broadcast). The action registry's zoom handlers are
    // disabled on macOS, so there is no double-step. Windows/Linux keep the
    // renderer registry → RPC path (the native menu is null there).
    if (item.role === 'zoomIn' || item.role === 'zoomOut' || item.role === 'resetZoom') {
      const zoomClick = item.role === 'zoomIn'
        ? () => stepZoom('in')
        : item.role === 'zoomOut'
          ? () => stepZoom('out')
          : () => resetZoom()
      // POO-391 review-A H1: Electron 39 only accepts a STRING accelerator —
      // the array cast below it used to register an empty native keyEquivalent,
      // leaving every zoom-in shortcut (⌘+, ⇧⌘=, ⌘=) dead on macOS.
      const accelerator = item.role === 'zoomIn'
        ? 'CmdOrCtrl+Plus'
        : item.role === 'zoomOut' ? 'CmdOrCtrl+-' : 'CmdOrCtrl+0'
      const zoomItem: Electron.MenuItemConstructorOptions = {
        label: i18n.t(item.labelKey),
        accelerator,
        click: zoomClick,
      }
      if (item.role !== 'zoomIn') return zoomItem
      // Zoom-in additionally registers CmdOrCtrl+= on a HIDDEN twin item —
      // `=` is the unshifted `+` key on most layouts (same dual-shape as the
      // area shortcuts). One accelerator per item; the twin shares the click.
      const equalsItem: Electron.MenuItemConstructorOptions = {
        label: i18n.t(item.labelKey),
        accelerator: 'CmdOrCtrl+=',
        visible: false,
        click: zoomClick,
      }
      return [zoomItem, equalsItem]
    }
    // Use Electron's built-in role - it handles accelerators automatically
    return { role: item.role as Electron.MenuItemConstructorOptions['role'] }
  }

  if (item.type === 'action') {
    return {
      label: i18n.t(item.labelKey),
      accelerator: item.shortcut,
      registerAccelerator: false,  // Action registry handles the keyboard shortcut
      click: () => sendToRenderer(item.ipcChannel as MenuBroadcastChannel),
    }
  }

  // Should never reach here
  return { type: 'separator' }
}
