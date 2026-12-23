/**
 * Notification Service
 *
 * Handles native OS notifications and app badge count.
 * - Shows notifications when new messages arrive (when app is not focused)
 * - Updates dock badge count with total unread messages
 * - Clicking notification navigates to the relevant session
 */

import { Notification, app, BrowserWindow, nativeImage } from 'electron'
import { join } from 'path'
import { readFileSync } from 'fs'
import { mainLog } from './logger'
import { RPC_CHANNELS } from '../shared/types'
// POO-391 U2: the switches are read at send time so a settings change takes
// effect on the very next notification — no restart.
import { getNotificationsEnabled, getNotificationSoundEnabled } from '@polo-ai/shared/config/storage'
import type { WindowManager } from './window-manager'
import type { EventSink } from '@polo-ai/server-core/transport'

type ClientResolver = (webContentsId: number) => string | undefined

let windowManager: WindowManager | null = null
let eventSink: EventSink | null = null
let clientResolver: ClientResolver | null = null
let baseIconPath: string | null = null
let baseIconDataUrl: string | null = null
let currentBadgeCount: number = 0
/** POO-467: the badge's WHY — redraw when the accent flips at equal count. */
let currentBadgeAccent: 'needs' | 'neutral' = 'neutral'
let instanceNumber: number | null = null  // Multi-instance dev: instance number for dock badge

// Electron macOS (upstream issue #21610): the UNUserNotificationCenter click
// response can only match a LIVE Notification instance. Ours were function-
// local, so once the banner timed out the object was garbage-collected —
// tapping the notification's entry in Notification Center then did nothing
// at all: no click event, not even an app activation (12-23 real-machine
// repro: banner clicks route fine, Notification-Center clicks were dead).
// Hold strong references for the center's lifetime (FIFO cap — old entries
// sink below the fold long before the cap). Clicked entries are released.
const liveNotifications: Electron.Notification[] = []
const MAX_LIVE_NOTIFICATIONS = 50

/**
 * Initialize the notification service with window manager reference
 */
export function initNotificationService(wm: WindowManager): void {
  windowManager = wm
}

/**
 * Set the event sink for notification broadcasts (called after server creation).
 *
 * When a resolver is provided we can route session navigation events to a
 * single client instead of broadcasting to every window in the workspace.
 */
export function setNotificationEventSink(sink: EventSink, resolver?: ClientResolver): void {
  eventSink = sink
  clientResolver = resolver ?? null
}

/**
 * POO-468: accessors for the reminder decider — it shares THIS module's sink
 * and client resolver so nudge pushes and click routes target clients the
 * same way (one wiring point in index.ts).
 */
export function getNotificationEventSink(): EventSink | null {
  return eventSink
}

export function getNotificationClientResolver(): ClientResolver | null {
  return clientResolver
}

/**
 * Show a native notification for a new message
 *
 * @param title - Notification title (e.g., session name)
 * @param body - Notification body (e.g., message preview)
 * @param workspaceId - Workspace ID for navigation
 * @param sessionId - Session ID for navigation
 * @param messageId - POO-468: the fresh event's message id — the click deep
 *   links straight to that message (same focusMessage contract as the bell).
 */
export function showNotification(
  title: string,
  body: string,
  workspaceId: string,
  sessionId: string,
  messageId?: string
): void {
  // POO-391 U2: this is the single exit for every notification (settings
  // confirmations, permission/question prompts, completions), so the master
  // switch is enforced here — not in individual handlers — and flipping the
  // toggle applies immediately.
  if (!getNotificationsEnabled()) {
    mainLog.info('Desktop notifications disabled in settings; skipping notification')
    return
  }

  if (!Notification.isSupported()) {
    mainLog.info('Notifications not supported on this platform')
    return
  }

  const notification = new Notification({
    title,
    body,
    // macOS-specific options
    silent: !getNotificationSoundEnabled(),
    // Use the app icon
    icon: undefined,  // Will use app icon by default on macOS
  })

  const releaseLive = () => {
    const idx = liveNotifications.indexOf(notification)
    if (idx > -1) liveNotifications.splice(idx, 1)
  }
  notification.on('click', () => {
    releaseLive()
    mainLog.info('Notification clicked:', { workspaceId, sessionId, messageId })
    console.error('[nt-click] clicked, ws=', workspaceId, 'sid=', sessionId, 'mid=', messageId ?? 'none')
    handleNotificationClick(workspaceId, sessionId, messageId)
  })
  notification.on('failed', (_event, error) => {
    releaseLive()
    console.error('[nt-click] FAILED:', error)
    mainLog.error('Notification failed:', error)
  })
  notification.on('show', () => {
    console.error('[nt-click] shown')
  })
  // Deliberately NO release on 'close': banner timeout is when the entry
  // lands in Notification Center, and center clicks need the reference alive.

  liveNotifications.push(notification)
  while (liveNotifications.length > MAX_LIVE_NOTIFICATIONS) liveNotifications.shift()

  notification.show()
  mainLog.info('Notification shown:', { title, sessionId })
}

/**
 * Handle notification click - focus window and navigate to session
 */
function handleNotificationClick(workspaceId: string, sessionId: string, messageId?: string): void {
  if (!windowManager) {
    mainLog.error('WindowManager not initialized for notification click')
    return
  }

  // POO-391 U2: notifications without navigation targets (e.g. the settings
  // confirmation) cannot address a session. Just focus the first main window —
  // never look one up by an empty workspace id (which would fail and fall
  // through to createWindow, opening a spurious window), never navigate.
  if (!workspaceId || !sessionId) {
    const [firstWindow] = windowManager.getMainWindowWebContents()
    if (firstWindow && !firstWindow.isDestroyed() && !firstWindow.webContents.isDestroyed()) {
      if (firstWindow.isMinimized()) {
        firstWindow.restore()
      }
      firstWindow.focus()
    }
    return
  }

  // Find or create window for this workspace
  const window = windowManager.getWindowByWorkspace(workspaceId)

  if (!window) {
    // Review m4 (POO-468): every Polo window is closed — the notification
    // click creates the window. A fresh renderer has NO listeners yet, so the
    // NAVIGATE push below would be silently lost (the click would focus but
    // never navigate). Hand main the route as an initialDeepLink instead:
    // the window manager completes it once the renderer is ready (the same
    // ready-to-show pipeline an external deep link uses). Session-level
    // focus only — the deep-link pipeline carries no focusMessage query.
    windowManager.createWindow({
      workspaceId,
      initialDeepLink: `poloai://allSessions/session/${sessionId}`,
    })
    return
  }

  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
    // Focus the window
    if (window.isMinimized()) {
      window.restore()
    }
    window.focus()

    // Send navigation event to renderer to open the session.
    // Prefer a single-client target to avoid cross-window navigation side effects.
    if (eventSink) {
      const clientId = clientResolver?.(window.webContents.id)
      if (clientId) {
        eventSink(RPC_CHANNELS.notification.NAVIGATE, { to: 'client', clientId }, {
          workspaceId,
          sessionId,
          messageId,
        })
      } else {
        eventSink(RPC_CHANNELS.notification.NAVIGATE, { to: 'workspace', workspaceId }, {
          workspaceId,
          sessionId,
          messageId,
        })
      }
    }
  }
}

/**
 * Initialize the base icon for badge overlay
 * Call this during app startup
 */
export function initBadgeIcon(iconPath: string): void {
  try {
    baseIconPath = iconPath
    // Read and cache the icon as base64 data URL
    const iconBuffer = readFileSync(iconPath)
    baseIconDataUrl = `data:image/png;base64,${iconBuffer.toString('base64')}`
    mainLog.info('Badge icon initialized:', iconPath)
  } catch (error) {
    mainLog.error('Failed to initialize badge icon:', error)
  }
}

/**
 * Update the app badge count (cross-platform)
 *
 * - macOS: Uses a canvas-based approach to draw the badge directly onto the dock icon.
 * - Windows: Uses taskbar overlay icon for badge display.
 * - Linux: Uses app.setBadgeCount() where supported (Unity, KDE).
 *
 * POO-467: `meta.hasNeeds` marks the 等你处理 (waiting-on-user) state — the
 * macOS dock badge renders red only then; otherwise a neutral gray. The
 * count itself already follows the 未看新动态＋等你处理 rule. Windows/Linux
 * keep their count-only behavior.
 *
 * @param count - Number to show on badge (0 to clear)
 */
export function updateBadgeCount(count: number, meta?: { hasNeeds?: boolean }): void {
  const accent = meta?.hasNeeds === true ? 'needs' as const : 'neutral' as const
  // Skip if nothing changed (count AND the red/neutral accent).
  if (count === currentBadgeCount && accent === currentBadgeAccent) {
    return
  }

  currentBadgeCount = count
  currentBadgeAccent = accent

  if (process.platform === 'darwin') {
    updateBadgeCountMacOS(count, accent)
  } else if (process.platform === 'win32') {
    updateBadgeCountWindows(count)
  } else if (process.platform === 'linux') {
    updateBadgeCountLinux(count)
  }
}

/**
 * Update badge count on macOS using dock icon overlay
 */
function updateBadgeCountMacOS(count: number, accent: 'needs' | 'neutral' = 'neutral'): void {
  try {
    if (count > 0) {
      // Draw badge onto icon using the renderer process (Canvas API)
      if (eventSink && baseIconDataUrl) {
        eventSink(RPC_CHANNELS.badge.DRAW, { to: 'all' }, { count, iconDataUrl: baseIconDataUrl, accent })
      }
    } else {
      // Reset to original icon (no badge)
      if (baseIconPath) {
        const originalIcon = nativeImage.createFromPath(baseIconPath)
        app.dock?.setIcon(originalIcon)
      }
    }
    mainLog.info('Badge count updated (macOS):', count)
  } catch (error) {
    mainLog.error('Failed to update badge count (macOS):', error)
  }
}

/**
 * Update badge count on Windows using taskbar overlay icon
 */
function updateBadgeCountWindows(count: number): void {
  try {
    if (count > 0) {
      // Draw overlay icon using the renderer process (Canvas API)
      if (eventSink) {
        eventSink(RPC_CHANNELS.badge.DRAW_WINDOWS, { to: 'all' }, { count })
      }
    } else {
      // Clear the overlay on all windows
      const windows = BrowserWindow.getAllWindows()
      for (const window of windows) {
        if (!window.isDestroyed()) {
          window.setOverlayIcon(null, '')
        }
      }
    }
    mainLog.info('Badge count updated (Windows):', count)
  } catch (error) {
    mainLog.error('Failed to update badge count (Windows):', error)
  }
}

/**
 * Update badge count on Linux using app.setBadgeCount (Unity/KDE)
 */
function updateBadgeCountLinux(count: number): void {
  try {
    // Electron's setBadgeCount works on Linux with Unity launcher and KDE
    app.setBadgeCount(count)
    mainLog.info('Badge count updated (Linux):', count)
  } catch (error) {
    mainLog.error('Failed to update badge count (Linux):', error)
  }
}

/**
 * Set the dock/taskbar icon with a pre-rendered badge image (cross-platform)
 * Called from IPC when renderer has drawn the badge
 */
export function setDockIconWithBadge(dataUrl: string): void {
  try {
    const icon = nativeImage.createFromDataURL(dataUrl)

    if (process.platform === 'darwin') {
      app.dock?.setIcon(icon)
      mainLog.info('Dock icon updated with badge (macOS)')
    } else if (process.platform === 'win32') {
      // On Windows, set the taskbar overlay icon
      const windows = BrowserWindow.getAllWindows()
      const window = windows[0]
      if (window && !window.isDestroyed()) {
        window.setOverlayIcon(icon, `${currentBadgeCount} notifications`)
        mainLog.info('Taskbar overlay updated with badge (Windows)')
      }
    }
  } catch (error) {
    mainLog.error('Failed to set dock/taskbar icon with badge:', error)
  }
}

/**
 * Clear the app dock badge
 */
export function clearBadgeCount(): void {
  updateBadgeCount(0)
}

/**
 * Check if any window is currently focused
 */
export function isAnyWindowFocused(): boolean {
  const focusedWindow = BrowserWindow.getFocusedWindow()
  return focusedWindow !== null && !focusedWindow.isDestroyed()
}

/**
 * Initialize instance badge for multi-instance development.
 *
 * When running from a numbered folder (e.g., polo-ai-1), this shows
 * a permanent badge on the dock icon to distinguish between instances.
 * Uses macOS dock.setBadge() for text-based badge display.
 *
 * @param number - Instance number (1, 2, etc.) or null for default instance
 */
export function initInstanceBadge(number: number): void {
  if (process.platform !== 'darwin') {
    // Instance badge only supported on macOS for now
    return
  }

  instanceNumber = number

  try {
    // Use dock.setBadge() for simple text badge
    // This shows the number in a red badge on the dock icon
    app.dock?.setBadge(String(number))
    mainLog.info(`Instance badge set: ${number}`)
  } catch (error) {
    mainLog.error('Failed to set instance badge:', error)
  }
}
