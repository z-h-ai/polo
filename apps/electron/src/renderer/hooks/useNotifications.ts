/**
 * Notifications Hook
 *
 * POO-468: the renderer's remaining notification duties after the reminder
 * decision moved to the MAIN process (notification-decider.ts):
 * - renders the dock/taskbar badge the main process drives (Canvas API);
 * - consumes `notification:navigate` clicks (system notification → session,
 *   now carrying the fresh event's messageId for the focusMessage deep link).
 *
 * The old renderer-side system-notification path (complete/permission/question
 * → showNotification with a "window focused → never send" gate) is GONE:
 * system notifications and the in-app nudge both originate in the main
 * process now, under the 「有没有在看那个对话」 rule the renderer cannot
 * judge authoritatively. The settings page's test notification keeps its own
 * direct showNotification call (its confirmation copy composes in the UI
 * language there).
 */

import { useEffect, useRef } from 'react'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'

interface UseNotificationsOptions {
  /** Callback to navigate to a session when a notification is clicked.
   *  POO-468: receives the fresh event's messageId (when present) so the
   *  navigation can deep link straight to that message. */
  onNavigateToSession?: (sessionId: string, messageId?: string) => void
}

interface UseNotificationsResult {
  /** True while this host has GUI notification channels (headless servers
   *  don't). Consumers gate their own subscriptions on it. */
  hasGuiChannels: boolean
}

export function useNotifications({
  onNavigateToSession,
}: UseNotificationsOptions): UseNotificationsResult {
  const onNavigateToSessionRef = useRef(onNavigateToSession)

  // Check once whether this server has GUI notification channels (headless servers don't)
  const hasGuiChannels = typeof window !== 'undefined'
    && typeof window.electronAPI?.isChannelAvailable === 'function'
    && window.electronAPI.isChannelAvailable(RPC_CHANNELS.notification.SHOW)

  // Keep ref updated
  useEffect(() => {
    onNavigateToSessionRef.current = onNavigateToSession
  }, [onNavigateToSession])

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

  return {
    hasGuiChannels,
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
