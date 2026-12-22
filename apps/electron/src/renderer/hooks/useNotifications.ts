/**
 * Notifications Hook
 *
 * POO-468: the reminder DECISION moved to the MAIN process
 * (notification-decider.ts) — for LOCAL sessions. This hook keeps the
 * renderer's remaining duties:
 * - renders the dock/taskbar badge the main process drives (Canvas API);
 * - consumes `notification:navigate` clicks (system notification → session,
 *   now carrying the fresh event's messageId for the focusMessage deep link).
 *
 * Review M1 (裁决: 优先保留改动前行为): a REMOTE workspace's sessions
 * (Connect remote) run on the remote server, whose `onReminderEvent` hook is
 * the default no-op — the main process never sees their events. For them
 * this hook restores the PRE-468 renderer fallback with the OLD gate
 * semantics (window unfocused → `notification:show`; the settings master
 * switch is enforced by the main process at its single send exit, same as
 * before this card). `remoteWorkspace` arms the fallback ONLY for a
 * remote-workspace window: a local window never arms it, so the main decider
 * and this fallback can never double-fire for the same session.
 *
 * The settings page's test notification keeps its own direct showNotification
 * call (its confirmation copy composes in the UI language there).
 */

import { useState, useEffect, useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { Session } from '../../shared/types'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'

interface UseNotificationsOptions {
  /** Callback to navigate to a session when a notification is clicked.
   *  POO-468: receives the fresh event's messageId (when present) so the
   *  navigation can deep link straight to that message. */
  onNavigateToSession?: (sessionId: string, messageId?: string) => void
  /** This window's workspace id — the fallback routes the system
   *  notification to it (main resolves the window again on click). */
  workspaceId?: string | null
  /** POO-468 review M1: true while THIS window shows a REMOTE workspace
   *  (`workspace.remoteServer` set — handler calls proxy over WebSocket).
   *  Arms the pre-468 fallback below. Local sessions MUST NOT arm it: their
   *  reminders are decided by the main process (notification-decider.ts),
   *  and a renderer-side notification would double-fire. */
  remoteWorkspace?: boolean
}

interface UseNotificationsResult {
  /** True while this host has GUI notification channels (headless servers
   *  don't). Consumers gate their own subscriptions on it. */
  hasGuiChannels: boolean
  /** POO-468 review M1: the pre-468 fallback — notify only while unfocused.
   *  A no-op unless `remoteWorkspace` armed it. */
  showSessionNotification: (session: Session, messagePreview?: string) => void
}

export function useNotifications({
  onNavigateToSession,
  workspaceId,
  remoteWorkspace = false,
}: UseNotificationsOptions): UseNotificationsResult {
  const onNavigateToSessionRef = useRef(onNavigateToSession)
  // Fire-time mirrors: the fallback runs inside long-lived event handlers,
  // so every gate reads the CURRENT value, never a stale closure.
  const workspaceIdRef = useRef(workspaceId)
  const remoteWorkspaceRef = useRef(remoteWorkspace)
  const isWindowFocusedRef = useRef(true)
  // POO-391 U2: notification copy is composed in the renderer, in the UI
  // language — the main process never localizes.
  const { t } = useTranslation()

  // Check once whether this server has GUI notification channels (headless servers don't)
  const hasGuiChannels = typeof window !== 'undefined'
    && typeof window.electronAPI?.isChannelAvailable === 'function'
    && window.electronAPI.isChannelAvailable(RPC_CHANNELS.notification.SHOW)

  // Keep refs updated
  useEffect(() => {
    onNavigateToSessionRef.current = onNavigateToSession
  }, [onNavigateToSession])
  useEffect(() => {
    workspaceIdRef.current = workspaceId
  }, [workspaceId])
  useEffect(() => {
    remoteWorkspaceRef.current = remoteWorkspace
  }, [remoteWorkspace])

  // Review M1: the fallback's old gate needs the window focus state. Only an
  // ARMED (remote-workspace) window subscribes — a local window costs nothing.
  useEffect(() => {
    if (!hasGuiChannels || !remoteWorkspace) return

    window.electronAPI.getWindowFocusState().then((focused: boolean) => {
      isWindowFocusedRef.current = focused
    }).catch(() => {})
    const cleanup = window.electronAPI.onWindowFocusChange((focused: boolean) => {
      isWindowFocusedRef.current = focused
    })

    return cleanup
  }, [hasGuiChannels, remoteWorkspace])

  // Subscribe to notification navigation (when user clicks a notification)
  useEffect(() => {
    if (!hasGuiChannels) return

    const cleanup = window.electronAPI.onNotificationNavigate((data) => {
      onNavigateToSessionRef.current?.(data.sessionId, data.messageId)
    })

    return cleanup
  }, [hasGuiChannels])

  // Subscribe to badge draw requests from main process
  // This uses Canvas API (only available in renderer) to draw badge on icon
  useEffect(() => {
    if (!hasGuiChannels) return

    const cleanup = window.electronAPI.onBadgeDraw(async (data) => {
      try {
        const badgedIconDataUrl = await drawBadgeOnIcon(data.iconDataUrl, data.count, data.accent ?? 'neutral')
        await window.electronAPI.setDockIconWithBadge(badgedIconDataUrl)
      } catch (error) {
        console.error('[Notifications] Failed to draw badge:', error)
      }
    })

    // Now that the Canvas listener is subscribed, request initial badge from main
    void window.electronAPI.refreshBadge()

    return cleanup
  }, [hasGuiChannels])

  // Subscribe to Windows taskbar overlay draw requests from main process
  useEffect(() => {
    if (!hasGuiChannels) return

    const cleanup = window.electronAPI.onBadgeDrawWindows(async (data) => {
      try {
        const overlayDataUrl = drawWindowsBadgeOverlay(data.count)
        await window.electronAPI.setDockIconWithBadge(overlayDataUrl)
      } catch (error) {
        console.error('[Notifications] Failed to draw Windows badge overlay:', error)
      }
    })

    return cleanup
  }, [hasGuiChannels])

  // Review M1: the pre-468 fallback for REMOTE-workspace sessions only.
  // Old gate semantics (kept, in order): armed-for-remote → window unfocused
  // → workspace present → GUI channels. The settings master switch is NOT
  // re-checked here — the main process enforces it at its single send exit
  // (notifications.ts showNotification), exactly as it did before POO-468.
  const showSessionNotification = useCallback((session: Session, messagePreview?: string) => {
    // Remote workspaces ONLY — the double-fire guard (see header).
    if (!remoteWorkspaceRef.current) return
    // Don't show notification if window is focused
    if (isWindowFocusedRef.current) return
    // Don't show if no workspace
    const wsId = workspaceIdRef.current
    if (!wsId) return
    // Don't show if server doesn't have GUI notification handlers
    if (!hasGuiChannels) return

    // Get session title for notification
    const title = session.name || t('chat.newConversationTitle')

    // Get message preview (truncate if needed)
    let body = messagePreview || t('chat.newMessageBody')
    if (body.length > 100) {
      body = body.substring(0, 97) + '...'
    }

    window.electronAPI.showNotification(title, body, wsId, session.id)
  }, [hasGuiChannels, t])

  return {
    hasGuiChannels,
    showSessionNotification,
  }
}

/**
 * Draw a badge onto an icon image using Canvas
 * Returns a data URL of the image with badge overlay
 * POO-467: `accent` — 'needs' (等你处理) keeps the alerting red; 'neutral'
 * (plain new activity) draws the quiet system gray.
 */
function drawBadgeOnIcon(iconDataUrl: string, count: number, accent: 'needs' | 'neutral' = 'neutral'): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      // Create canvas at icon size
      const canvas = document.createElement('canvas')
      const size = Math.max(img.width, img.height, 256) // Ensure at least 256px for quality
      canvas.width = size
      canvas.height = size
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        reject(new Error('Could not get canvas context'))
        return
      }

      // Draw the base icon centered
      const offsetX = (size - img.width) / 2
      const offsetY = (size - img.height) / 2
      ctx.drawImage(img, offsetX, offsetY, img.width, img.height)

      // Badge parameters
      const badgeRadius = size * 0.19  // Badge size relative to icon (increased for 22px on screen)
      // Position: 8px up and 8px to the right (relative to icon size)
      const offsetPx = (8 / 256) * size  // 8px at 256px icon size
      const badgeX = size - badgeRadius - (size * 0.05) + offsetPx  // Moved right
      const badgeY = badgeRadius + (size * 0.05) - offsetPx  // Moved up
      const text = count > 99 ? '99+' : count.toString()

      // Draw red badge circle with larger shadow (50% more blur)
      ctx.shadowColor = 'rgba(0, 0, 0, 0.4)'
      ctx.shadowBlur = size * 0.06
      ctx.shadowOffsetY = size * 0.015

      ctx.beginPath()
      ctx.arc(badgeX, badgeY, badgeRadius, 0, Math.PI * 2)
      ctx.fillStyle = accent === 'needs' ? '#FF3B30' : '#8E8E93'  // POO-467: red only while waiting on the user
      ctx.fill()

      // Reset shadow for text
      ctx.shadowColor = 'transparent'
      ctx.shadowBlur = 0
      ctx.shadowOffsetY = 0

      // Draw white text (regular weight)
      const fontSize = count > 99 ? badgeRadius * 0.65 : badgeRadius * 0.95
      ctx.font = `400 ${fontSize}px -apple-system, BlinkMacSystemFont, sans-serif`
      ctx.fillStyle = '#FFFFFF'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(text, badgeX, badgeY)

      resolve(canvas.toDataURL('image/png'))
    }
    img.onerror = () => reject(new Error('Failed to load icon image'))
    img.src = iconDataUrl
  })
}

/**
 * Draw Windows taskbar overlay badge icon (transparent background + red circle)
 */
function drawWindowsBadgeOverlay(count: number): string {
  const canvas = document.createElement('canvas')
  const size = 32
  canvas.width = size
  canvas.height = size

  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error('Could not get canvas context')
  }

  const text = count > 99 ? '99+' : count.toString()
  const badgeRadius = size * 0.46
  const badgeX = size / 2
  const badgeY = size / 2

  // Subtle shadow so overlay reads better on varied taskbar colors
  ctx.shadowColor = 'rgba(0, 0, 0, 0.35)'
  ctx.shadowBlur = 3
  ctx.shadowOffsetY = 1

  ctx.beginPath()
  ctx.arc(badgeX, badgeY, badgeRadius, 0, Math.PI * 2)
  ctx.fillStyle = '#FF3B30'
  ctx.fill()

  // Reset shadow for text
  ctx.shadowColor = 'transparent'
  ctx.shadowBlur = 0
  ctx.shadowOffsetY = 0

  const fontSize = count > 99 ? size * 0.34 : size * 0.48
  ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`
  ctx.fillStyle = '#FFFFFF'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, badgeX, badgeY)

  return canvas.toDataURL('image/png')
}
