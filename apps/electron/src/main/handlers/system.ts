import { resolve } from 'path'
import { join } from 'path'
import { homedir } from 'os'
import { execSync } from 'child_process'
import { RPC_CHANNELS, isValidPoloUuid } from '@polo-ai/shared/protocol'
import type { SessionDisplayNameRegistry } from '@polo-ai/shared/protocol'
import { getGitBashPath, setGitBashPath, clearGitBashPath } from '@polo-ai/shared/config'
import { CredentialStorageError, getCredentialManager } from '@polo-ai/shared/credentials'
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'
import { classifyExternalUrl, formatBlockedUrlError } from '@polo-ai/shared/utils/url-safety'
import { isUsableGitBashPath, validateGitBashPath } from '@polo-ai/server-core/services'
import { validateFilePath, getWorkspaceAllowedDirs } from '@polo-ai/server-core/handlers'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from './handler-deps'
import { createMainWindowWithOutcome } from '../new-window-launch'
import { mainLog } from '../logger'
import { describeDeepLinkForLog } from '../deep-link-log'
import { resetZoom, setUiZoomBridge, setZoomLevel, stepZoom } from '../ui-zoom'
import { captureCircleReturnAccountView, getCircleReturnCandidateStore } from '../circle-return-candidate-store'
import {
  pushTyped,
  requestClientOpenExternal,
  requestClientOpenPath,
  requestClientShowInFolder,
  requestClientOpenFileDialog,
} from '@polo-ai/server-core/transport'

export const CORE_HANDLED_CHANNELS = [
  RPC_CHANNELS.theme.GET_SYSTEM_PREFERENCE,
  RPC_CHANNELS.system.VERSIONS,
  RPC_CHANNELS.system.HOME_DIR,
  RPC_CHANNELS.system.IS_DEBUG_MODE,
  RPC_CHANNELS.debug.LOG,
  RPC_CHANNELS.shell.OPEN_URL,
  RPC_CHANNELS.shell.OPEN_FILE,
  RPC_CHANNELS.shell.SHOW_IN_FOLDER,
  RPC_CHANNELS.releaseNotes.GET,
  RPC_CHANNELS.releaseNotes.GET_LATEST_VERSION,
  RPC_CHANNELS.git.GET_BRANCH,
  RPC_CHANNELS.gitbash.CHECK,
  RPC_CHANNELS.gitbash.BROWSE,
  RPC_CHANNELS.gitbash.SET_PATH,
] as const

export const GUI_HANDLED_CHANNELS = [
  RPC_CHANNELS.update.CHECK,
  RPC_CHANNELS.update.GET_INFO,
  RPC_CHANNELS.update.INSTALL,
  RPC_CHANNELS.update.DISMISS,
  RPC_CHANNELS.update.GET_DISMISSED,
  // POO-391 U6:「自动更新」toggle + manual download when it is off
  RPC_CHANNELS.update.GET_AUTO_UPDATE_ENABLED,
  RPC_CHANNELS.update.SET_AUTO_UPDATE_ENABLED,
  RPC_CHANNELS.update.DOWNLOAD,
  RPC_CHANNELS.badge.REFRESH,
  RPC_CHANNELS.badge.SET_ICON,
  RPC_CHANNELS.window.GET_FOCUS_STATE,
  RPC_CHANNELS.notification.SHOW,
  // POO-468: the renderer's display-name registry — the reminder decider's
  // only project-name source (Q9B). Local-only, in-memory.
  RPC_CHANNELS.sessions.REGISTER_DISPLAY_NAMES,
  RPC_CHANNELS.notification.GET_ENABLED,
  RPC_CHANNELS.notification.SET_ENABLED,
  RPC_CHANNELS.notification.GET_SOUND_ENABLED,
  RPC_CHANNELS.notification.SET_SOUND_ENABLED,
  RPC_CHANNELS.notification.GET_SUPPORT,
  RPC_CHANNELS.menu.QUIT,
  RPC_CHANNELS.menu.NEW_WINDOW,
  RPC_CHANNELS.window.GET_LAUNCH_CONTEXT,
  RPC_CHANNELS.window.REPORT_WORKBENCH_READY,
  RPC_CHANNELS.menu.MINIMIZE,
  RPC_CHANNELS.menu.MAXIMIZE,
  RPC_CHANNELS.menu.ZOOM_IN,
  RPC_CHANNELS.menu.ZOOM_OUT,
  RPC_CHANNELS.menu.ZOOM_RESET,
  // POO-391 U4: persisted UI zoom (「界面大小」) — main-process only channels.
  RPC_CHANNELS.uiZoom.GET,
  RPC_CHANNELS.uiZoom.SET,
  RPC_CHANNELS.menu.TOGGLE_DEV_TOOLS,
  RPC_CHANNELS.menu.UNDO,
  RPC_CHANNELS.menu.REDO,
  RPC_CHANNELS.menu.CUT,
  RPC_CHANNELS.menu.COPY,
  RPC_CHANNELS.menu.PASTE,
  RPC_CHANNELS.menu.SELECT_ALL,
  // Circle web→desktop return bridge (POO-70 B1): pending-candidate reads
  // consume/cancel on the Main-process store; never workspace-proxied.
  RPC_CHANNELS.circleReturn.GET_PENDING,
  RPC_CHANNELS.circleReturn.ACK,
  RPC_CHANNELS.circleReturn.CANCEL,
  // Credential store recovery (POO-225): the device's own credential file is
  // inspected, backed up and rebuilt in the Main process; never
  // workspace-proxied, and a thin client never sees the channels (renderer
  // hides the reset entry).
  RPC_CHANNELS.credentials.BACKUP_AND_RESET,
  RPC_CHANNELS.credentials.INSPECT_STORE,
  // Error reporting toggle (POO-222 K4): reads and writes this device's
  // config and gates this device's reporting transport; never proxied.
  RPC_CHANNELS.errorReporting.GET_ENABLED,
  RPC_CHANNELS.errorReporting.SET_ENABLED,
] as const

export const HANDLED_CHANNELS = [
  ...CORE_HANDLED_CHANNELS,
  ...GUI_HANDLED_CHANNELS,
] as const

export function registerSystemCoreHandlers(server: RpcServer, deps: HandlerDeps): void {
  const windowManager = deps.windowManager

  // Get system theme preference (dark = true, light = false)
  server.handle(RPC_CHANNELS.theme.GET_SYSTEM_PREFERENCE, async () => {
    return deps.platform.systemDarkMode?.() ?? false
  })

  // Get runtime versions (previously handled locally in preload via process.versions)
  server.handle(RPC_CHANNELS.system.VERSIONS, async () => {
    return {
      node: process.versions.node,
      chrome: process.versions.chrome,
      electron: process.versions.electron,
    }
  })

  // Get user's home directory
  server.handle(RPC_CHANNELS.system.HOME_DIR, async () => {
    return homedir()
  })

  // Check if running in debug mode (from source)
  server.handle(RPC_CHANNELS.system.IS_DEBUG_MODE, async () => {
    return !deps.platform.isPackaged
  })

  // Release notes
  server.handle(RPC_CHANNELS.releaseNotes.GET, async () => {
    const { getCombinedReleaseNotes } = require('@polo-ai/shared/release-notes') as typeof import('@polo-ai/shared/release-notes')
    return getCombinedReleaseNotes()
  })

  server.handle(RPC_CHANNELS.releaseNotes.GET_LATEST_VERSION, async () => {
    const { getLatestReleaseVersion } = require('@polo-ai/shared/release-notes') as typeof import('@polo-ai/shared/release-notes')
    return getLatestReleaseVersion()
  })

  // Get git branch for a directory (returns null if not a git repo or git unavailable)
  server.handle(RPC_CHANNELS.git.GET_BRANCH, async (_ctx, dirPath: string) => {
    try {
      const branch = execSync('git rev-parse --abbrev-ref HEAD', {
        cwd: dirPath,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 5000,
      }).trim()
      return branch || null
    } catch {
      return null
    }
  })

  // Git Bash detection and configuration (Windows only)
  server.handle(RPC_CHANNELS.gitbash.CHECK, async () => {
    const platform = process.platform as 'win32' | 'darwin' | 'linux'

    if (platform !== 'win32') {
      return { found: true, path: null, platform }
    }

    const commonPaths = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe'),
      join(process.env.PROGRAMFILES || '', 'Git', 'bin', 'bash.exe'),
    ]

    const persistedPath = getGitBashPath()
    if (persistedPath) {
      if (await isUsableGitBashPath(persistedPath)) {
        process.env.CLAUDE_CODE_GIT_BASH_PATH = persistedPath.trim()
        return { found: true, path: persistedPath, platform }
      }
      clearGitBashPath()
    }

    for (const bashPath of commonPaths) {
      if (await isUsableGitBashPath(bashPath)) {
        process.env.CLAUDE_CODE_GIT_BASH_PATH = bashPath
        setGitBashPath(bashPath)
        return { found: true, path: bashPath, platform }
      }
    }

    try {
      const result = execSync('where bash', {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 5000,
      }).trim()
      const firstPath = result.split('\n')[0]?.trim()
      if (firstPath && firstPath.toLowerCase().includes('git') && await isUsableGitBashPath(firstPath)) {
        process.env.CLAUDE_CODE_GIT_BASH_PATH = firstPath
        setGitBashPath(firstPath)
        return { found: true, path: firstPath, platform }
      }
    } catch {
      // where command failed
    }

    delete process.env.CLAUDE_CODE_GIT_BASH_PATH
    return { found: false, path: null, platform }
  })

  server.handle(RPC_CHANNELS.gitbash.BROWSE, async (ctx) => {
    const result = await requestClientOpenFileDialog(server, ctx.clientId, {
      title: 'Select bash.exe',
      filters: [{ name: 'Executable', extensions: ['exe'] }],
      properties: ['openFile'],
      defaultPath: 'C:\\Program Files\\Git\\bin',
    })

    if (result.canceled || result.filePaths.length === 0) {
      return null
    }

    return result.filePaths[0]
  })

  server.handle(RPC_CHANNELS.gitbash.SET_PATH, async (_ctx, bashPath: string) => {
    const validation = await validateGitBashPath(bashPath)
    if (!validation.valid) {
      return { success: false, error: validation.error }
    }

    setGitBashPath(validation.path)
    process.env.CLAUDE_CODE_GIT_BASH_PATH = validation.path
    return { success: true }
  })

  // Debug logging from renderer -> main log file (fire-and-forget, no response)
  server.handle(RPC_CHANNELS.debug.LOG, async (_ctx, ...args: unknown[]) => {
    deps.platform.logger.info('[renderer]', ...args)
  })

  // Shell operations - open URL in external browser (or handle poloai:// internally)
  server.handle(RPC_CHANNELS.shell.OPEN_URL, async (ctx, url: string, options?: { origin?: 'internal' }) => {
    try {
      const classification = classifyExternalUrl(url)
      if (classification.kind === 'dangerous') {
        deps.platform.logger.info('[OPEN_URL] Received request', { classification: classification.kind })
        throw new Error(formatBlockedUrlError(classification))
      }

      // Handle poloai:// URLs internally via deep link handler (GUI only)
      if (classification.kind === 'internal-deeplink') {
        const logContext = describeDeepLinkForLog(url)
        deps.platform.logger.info('[OPEN_URL] Received internal deep link', logContext)
        if (!windowManager) return
        const { handleDeepLink } = await import('../deep-link')
        const resolver = (wcId: number) => windowManager.getClientIdForWindow(wcId)
        // POO-433: origin is OPT-IN from the renderer — only a call that
        // explicitly passed `{ origin: 'internal' }` as openUrl's second
        // argument (the app's OWN assembled URLs: EditPopover's mode=allow-all
        // new-session, the sidebar new-window new-session) is forwarded as
        // internal so the protocol-source permission clamp in handleDeepLink
        // does not downgrade it. Everything else — no second argument, an
        // unknown value — is a PROTOCOL-source URL (markdown links in chat
        // content, externally given URLs passed through) and keeps the default
        // 'external' origin. Browser pages have no preload and cannot reach
        // this RPC, so they can never claim internal.
        const deepLinkOrigin = options?.origin === 'internal' ? { origin: 'internal' as const } : undefined
        const result = await handleDeepLink(url, windowManager, server.push.bind(server), resolver, ctx.clientId, undefined, deepLinkOrigin)
        deps.platform.logger.info('[OPEN_URL] Deep link result', logContext, { success: result.success })
        return
      }

      deps.platform.logger.info('[OPEN_URL] Received request', { classification: classification.kind })
      const result = await requestClientOpenExternal(server, ctx.clientId, url)
      if (!result.opened) {
        deps.platform.logger.error(`[OPEN_URL] Client capability failed: ${result.error}`)
        throw new Error(`Cannot open URL on client: ${result.error}`)
      }
    } catch (error) {
      if (classifyExternalUrl(url).kind === 'internal-deeplink') {
        deps.platform.logger.error(
          '[OPEN_URL] Internal deep link failed',
          describeDeepLinkForLog(url),
        )
        throw new Error('Failed to open URL: Failed to handle deep link')
      }
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('openUrl error:', message)
      throw new Error(`Failed to open URL: ${message}`)
    }
  })

  server.handle(RPC_CHANNELS.shell.OPEN_FILE, async (ctx, path: string) => {
    try {
      const expanded = path.startsWith('~') ? path.replace(/^~/, homedir()) : path
      const absolutePath = resolve(expanded)
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      const safePath = await validateFilePath(absolutePath, getWorkspaceAllowedDirs(workspaceId))
      const result = await requestClientOpenPath(server, ctx.clientId, safePath)
      if (result.error) throw new Error(result.error)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('openFile error:', message)
      throw new Error(`Failed to open file: ${message}`)
    }
  })

  server.handle(RPC_CHANNELS.shell.SHOW_IN_FOLDER, async (ctx, path: string) => {
    try {
      const expanded = path.startsWith('~') ? path.replace(/^~/, homedir()) : path
      const absolutePath = resolve(expanded)
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      const safePath = await validateFilePath(absolutePath, getWorkspaceAllowedDirs(workspaceId))
      await requestClientShowInFolder(server, ctx.clientId, safePath)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('showInFolder error:', message)
      throw new Error(`Failed to show in folder: ${message}`)
    }
  })
}

export function registerSystemGuiHandlers(server: RpcServer, deps: HandlerDeps): void {
  const { sessionManager } = deps
  const windowManager = deps.windowManager

  // Auto-update handlers
  // POO-391 U6: a manual check downloads only when the「自动更新」toggle is on
  // (toggle on → behavior verbatim; toggle off → found updates stay
  // 'available' until the user clicks download).
  server.handle(RPC_CHANNELS.update.CHECK, async () => {
    const { checkForUpdates } = await import('../auto-update')
    const { getAutoUpdateEnabled } = await import('@polo-ai/shared/config')
    return checkForUpdates({ autoDownload: getAutoUpdateEnabled() })
  })

  server.handle(RPC_CHANNELS.update.GET_INFO, async () => {
    const { getUpdateInfo } = await import('../auto-update')
    return getUpdateInfo()
  })

  server.handle(RPC_CHANNELS.update.INSTALL, async () => {
    const { installUpdate } = await import('../auto-update')
    return installUpdate()
  })

  server.handle(RPC_CHANNELS.update.DISMISS, async (_ctx, version: string) => {
    const { setDismissedUpdateVersion } = await import('@polo-ai/shared/config')
    setDismissedUpdateVersion(version)
  })

  server.handle(RPC_CHANNELS.update.GET_DISMISSED, async () => {
    const { getDismissedUpdateVersion } = await import('@polo-ai/shared/config')
    return getDismissedUpdateVersion()
  })

  // POO-391 U6:「自动更新」toggle. Persist the config key and re-apply the
  // updater mode (autoDownload + autoInstallOnAppQuit) in the same breath; a
  // download already in flight is not canceled — quit-install just turns off.
  server.handle(RPC_CHANNELS.update.GET_AUTO_UPDATE_ENABLED, async () => {
    const { getAutoUpdateEnabled } = await import('@polo-ai/shared/config')
    return getAutoUpdateEnabled()
  })

  server.handle(RPC_CHANNELS.update.SET_AUTO_UPDATE_ENABLED, async (_ctx, enabled: boolean) => {
    const { setAutoUpdateEnabled } = await import('@polo-ai/shared/config')
    const { setAutoUpdateMode } = await import('../auto-update')
    setAutoUpdateEnabled(enabled)
    setAutoUpdateMode(enabled)
  })

  server.handle(RPC_CHANNELS.update.DOWNLOAD, async () => {
    const { downloadUpdate } = await import('../auto-update')
    return downloadUpdate()
  })

  // Menu actions from renderer (for unified Polo AI menu)
  server.handle(RPC_CHANNELS.menu.QUIT, async () => {
    deps.platform.quit?.()
  })

  // POO-117 P117-05/P117-07: the request reports an observable outcome instead
  // of silently returning when the window manager or the caller's workspace
  // mapping is missing — the renderer surfaces failures to the user.
  server.handle(RPC_CHANNELS.menu.NEW_WINDOW, async (ctx) => {
    if (windowManager) return windowManager.createNewMainWindow(ctx.webContentsId ?? -1, 'renderer')
    return createMainWindowWithOutcome({ createWindow: null, waitForWorkbenchReady: async () => false, log: mainLog }, { source: 'renderer' })
  })

  server.handle(RPC_CHANNELS.window.GET_LAUNCH_CONTEXT, ctx => windowManager?.getWindowLaunchContext(ctx.webContentsId ?? -1) ?? null)
  server.handle(RPC_CHANNELS.window.REPORT_WORKBENCH_READY, (ctx, context) => windowManager?.reportWorkbenchReady(ctx.webContentsId ?? -1, context) ?? false)

  server.handle(RPC_CHANNELS.menu.MINIMIZE, async (ctx) => {
    if (!windowManager) return
    const win = windowManager.getWindowByWebContentsId(ctx.webContentsId!)
    win?.minimize()
  })

  server.handle(RPC_CHANNELS.menu.MAXIMIZE, async (ctx) => {
    if (!windowManager) return
    const win = windowManager.getWindowByWebContentsId(ctx.webContentsId!)
    if (win) {
      if (win.isMaximized()) {
        win.unmaximize()
      } else {
        win.maximize()
      }
    }
  })

  // POO-391 U4: all zoom paths run through the single ui-zoom executor —
  // apply to every MAIN window (aux windows untouched), persist to config
  // and broadcast `uiZoom:changed`, so menu/shortcut/settings changes stay
  // in sync across windows and restarts. Wire the bridge once here, next to
  // the menu/notification sinks' consumers.
  setUiZoomBridge({
    broadcast: (level) => { pushTyped(server, RPC_CHANNELS.uiZoom.CHANGED, { to: 'all' }, level) },
    getMainWindows: () => windowManager?.getMainWindowWebContents() ?? [],
  })

  server.handle(RPC_CHANNELS.menu.ZOOM_IN, async () => {
    stepZoom('in')
  })

  server.handle(RPC_CHANNELS.menu.ZOOM_OUT, async () => {
    stepZoom('out')
  })

  server.handle(RPC_CHANNELS.menu.ZOOM_RESET, async () => {
    resetZoom()
  })

  server.handle(RPC_CHANNELS.uiZoom.GET, async () => {
    const { getUiZoomLevel } = await import('@polo-ai/shared/config/storage')
    return getUiZoomLevel()
  })

  server.handle(RPC_CHANNELS.uiZoom.SET, async (_ctx, level: number) => {
    return setZoomLevel(level)
  })

  server.handle(RPC_CHANNELS.menu.TOGGLE_DEV_TOOLS, async (ctx) => {
    if (!windowManager) return
    const win = windowManager.getWindowByWebContentsId(ctx.webContentsId!)
    win?.webContents.toggleDevTools()
  })

  server.handle(RPC_CHANNELS.menu.UNDO, async (ctx) => {
    if (!windowManager) return
    const win = windowManager.getWindowByWebContentsId(ctx.webContentsId!)
    win?.webContents.undo()
  })

  server.handle(RPC_CHANNELS.menu.REDO, async (ctx) => {
    if (!windowManager) return
    const win = windowManager.getWindowByWebContentsId(ctx.webContentsId!)
    win?.webContents.redo()
  })

  server.handle(RPC_CHANNELS.menu.CUT, async (ctx) => {
    if (!windowManager) return
    const win = windowManager.getWindowByWebContentsId(ctx.webContentsId!)
    win?.webContents.cut()
  })

  server.handle(RPC_CHANNELS.menu.COPY, async (ctx) => {
    if (!windowManager) return
    const win = windowManager.getWindowByWebContentsId(ctx.webContentsId!)
    win?.webContents.copy()
  })

  server.handle(RPC_CHANNELS.menu.PASTE, async (ctx) => {
    if (!windowManager) return
    const win = windowManager.getWindowByWebContentsId(ctx.webContentsId!)
    win?.webContents.paste()
  })

  server.handle(RPC_CHANNELS.menu.SELECT_ALL, async (ctx) => {
    if (!windowManager) return
    const win = windowManager.getWindowByWebContentsId(ctx.webContentsId!)
    win?.webContents.selectAll()
  })

  // Notifications
  server.handle(RPC_CHANNELS.notification.SHOW, async (_ctx, title: string, body: string, workspaceId: string, sessionId: string) => {
    const { showNotification } = await import('../notifications')
    showNotification(title, body, workspaceId, sessionId)
  })

  // POO-468: the renderer's display-name registry (sessionId → project/session
  // names) — the reminder decider's only project-name source (Q9B title).
  // In-memory snapshot replace; survives window close by design. Field
  // validation happens inside setSessionDisplayNames.
  server.handle(RPC_CHANNELS.sessions.REGISTER_DISPLAY_NAMES, async (_ctx, registry: SessionDisplayNameRegistry) => {
    const { setSessionDisplayNames } = await import('../notification-decider')
    setSessionDisplayNames(registry)
  })

  server.handle(RPC_CHANNELS.notification.GET_ENABLED, async () => {
    const { getNotificationsEnabled } = await import('@polo-ai/shared/config/storage')
    return getNotificationsEnabled()
  })

  server.handle(RPC_CHANNELS.notification.SET_ENABLED, async (_ctx, enabled: boolean) => {
    const { setNotificationsEnabled } = await import('@polo-ai/shared/config/storage')
    setNotificationsEnabled(enabled)
    // POO-391 U2: no main-process confirmation here — the renderer shows the
    // "notifications on" confirmation in the UI language once the write lands.
  })

  // POO-391 U2: notification sound toggle (read live by showNotification).
  server.handle(RPC_CHANNELS.notification.GET_SOUND_ENABLED, async () => {
    const { getNotificationSoundEnabled } = await import('@polo-ai/shared/config/storage')
    return getNotificationSoundEnabled()
  })

  server.handle(RPC_CHANNELS.notification.SET_SOUND_ENABLED, async (_ctx, enabled: boolean) => {
    const { setNotificationSoundEnabled } = await import('@polo-ai/shared/config/storage')
    setNotificationSoundEnabled(enabled)
  })

  // POO-391 U2: whether this device supports system notifications at all —
  // the settings page grays the toggles out when it doesn't.
  server.handle(RPC_CHANNELS.notification.GET_SUPPORT, async () => {
    const { Notification } = await import('electron')
    return Notification.isSupported()
  })

  // Error reporting toggle (POO-222 K4, OBS-RPT-02). The apply + persist pair
  // matters: the transport gate is a module-level state, so the change is in
  // effect for every event captured after this resolves — nothing needs a
  // restart, and turning it off purges the offline queue. The gate is
  // applied first (POO-227): a failed persist must not leave the user's
  // "off" unapplied — and the error still reaches the caller.
  server.handle(RPC_CHANNELS.errorReporting.GET_ENABLED, async () => {
    const { getErrorReportingEnabled } = await import('@polo-ai/shared/config/storage')
    return getErrorReportingEnabled()
  })

  server.handle(RPC_CHANNELS.errorReporting.SET_ENABLED, async (_ctx, enabled: boolean) => {
    if (typeof enabled !== 'boolean') {
      throw new Error('setErrorReportingEnabled expects a boolean')
    }
    const { setErrorReportingEnabled } = await import('@polo-ai/shared/config/storage')
    const { applyErrorReportingToggle } = await import('../error-reporting')
    applyErrorReportingToggle(enabled)
    setErrorReportingEnabled(enabled)
  })

  // Badge and window focus
  server.handle(RPC_CHANNELS.badge.REFRESH, async () => {
    try {
      await sessionManager.waitForInit()
    } catch {
      // continue
    }
    sessionManager.refreshBadge()
  })

  server.handle(RPC_CHANNELS.badge.SET_ICON, async (_ctx, dataUrl: string) => {
    const { setDockIconWithBadge } = await import('../notifications')
    setDockIconWithBadge(dataUrl)
  })

  server.handle(RPC_CHANNELS.window.GET_FOCUS_STATE, async () => {
    const { isAnyWindowFocused } = require('../notifications')
    return isAnyWindowFocused()
  })

  // ── Circle web→desktop return bridge (POO-70 B1, P70-RETURN-BRIDGE-02/03) ─
  // The Main-process candidate store is the single pending holder. Delivery is
  // gated by the trusted account mirror (A4 anchors) and NEVER consumes: the
  // candidate stays readable until ack/cancel/logout so a late subscriber can
  // still fetch the original target after an event/read race. The ids only
  // ADDRESS a page — object/permission re-verification happens through the C1
  // memberCircles trusted bridge; there is no join/pay/auth action here.
  server.handle(RPC_CHANNELS.circleReturn.GET_PENDING, async () => {
    const accountView = captureCircleReturnAccountView()
    if (accountView.status === 'transition') {
      // Fail closed during an in-flight account transition (logout/replacement):
      // deliver and mutate nothing — same boundary as the C1 request fence.
      return { status: 'unavailable', reason: 'session_unavailable' } as const
    }
    return getCircleReturnCandidateStore().getPending(accountView)
  })

  server.handle(RPC_CHANNELS.circleReturn.ACK, async (_ctx, candidateId: string) => {
    if (!isValidPoloUuid(candidateId)) return { status: 'not_found' } as const
    return getCircleReturnCandidateStore().ack(candidateId)
  })

  server.handle(RPC_CHANNELS.circleReturn.CANCEL, async (_ctx, candidateId: string) => {
    if (!isValidPoloUuid(candidateId)) return { status: 'not_found' } as const
    return getCircleReturnCandidateStore().cancel(candidateId)
  })

  // ── Credential store recovery (POO-225 OBS-REC-01/02) ─
  // Backs up the device's unreadable credential file as a timestamped sibling
  // and rebuilds an empty store, under the cross-process write lock. The
  // outcome uses the admin error shape ({ success, errorCode }) so the
  // renderer picks copy by code, never by message text. A thin client has no
  // handler for this channel: its credentials live on the remote server.
  server.handle(RPC_CHANNELS.credentials.BACKUP_AND_RESET, async () => {
    try {
      const result = await getCredentialManager().backupAndResetStore()
      mainLog.info(`[Credentials] store backed up and reset (${result.backups.length} backup(s))`)
      // POO-222 K4: outcome only — counts, never the backup paths or contents.
      writeDiagEvent({ event: 'credential_store_reset', ok: true, backupCount: result.backups.length })
      return { success: true, backups: result.backups }
    } catch (error) {
      const errorCode = error instanceof CredentialStorageError
        ? error.errorCode
        : 'LOCAL_CREDENTIAL_WRITE_FAILED'
      const backups = error instanceof CredentialStorageError ? [...error.backups] : []
      mainLog.warn('[Credentials] backup and reset failed:', error instanceof Error ? error.message : String(error))
      writeDiagEvent({ event: 'credential_store_reset', ok: false, errorCode, backupCount: backups.length })
      return { success: false, errorCode, backups }
    }
  })

  // POO-225 OBS-REC-02: the login page's startup probe reads the device's own
  // file through this local-only channel (credentials.HEALTH_CHECK may be
  // answered by a workspace server, whose store is not the one to reset).
  // `unreadable` is the only state that offers the reset above; a failed
  // inspection rejects and the page shows no entry.
  server.handle(RPC_CHANNELS.credentials.INSPECT_STORE, async () => {
    const status = await getCredentialManager().inspectStore()
    if (status.status === 'unreadable') mainLog.warn('[Credentials] store unreadable at startup probe')
    return status
  })
}

export function registerSystemHandlers(server: RpcServer, deps: HandlerDeps): void {
  registerSystemCoreHandlers(server, deps)
  registerSystemGuiHandlers(server, deps)
}
