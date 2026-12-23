/**
 * POO-467 — the bell's data plumbing (B1).
 *
 * Consumes the main-process notification-center aggregate (D9: the
 * authoritative bell state lives in the main process so the badge survives
 * window close) — one initial `getNotificationCenter` pull plus the
 * `sessions:notificationCenterChanged` push.
 *
 * PERF (POO-467/468 首屏闭包预算闸): this hook stays on the STATIC path —
 * the first-screen badge reads badgeCount/hasNeeds from it — so it carries
 * ONLY the badge-facing plumbing. The「正在进行」rows are a PANEL-only
 * concern (the snapshot carries just the running COUNT) and are synthesized
 * inside the lazy NotificationPanel (sessionMetaMapAtom is on the static
 * path anyway); the optimistic markSeen stays here because the badge drop
 * (eye rule / row click / 全部已读) reads the same snapshot.
 *
 * Capability-gated: a host without the new electronAPI members (older
 * preload, webui) renders the empty bell instead of crashing — the same
 * guard style as useNotifications' hasGuiChannels.
 */
import { useEffect, useState } from 'react'
import type { NotificationCenterSnapshot } from '@polo-ai/shared/protocol'
import type { ElectronAPI } from '../../shared/types'

const EMPTY_SNAPSHOT: NotificationCenterSnapshot = { needs: [], fresh: [], seen: [], runningCount: 0 }

export interface UseNotificationCenterResult {
  data: NotificationCenterSnapshot
  /** 未看新动态＋等你处理 — the badge number (spec rule 1; 正在跑不算). */
  badgeCount: number
  /** True while any session waits on the user (the badge turns red). */
  hasNeeds: boolean
  /** Panel rows seen (panel eye rule / row click / 全部已读). */
  markSeen: (sessionIds: string[]) => void
}

export function useNotificationCenter(): UseNotificationCenterResult {
  const [snapshot, setSnapshot] = useState<NotificationCenterSnapshot>(EMPTY_SNAPSHOT)

  useEffect(() => {
    const api = window.electronAPI as Partial<ElectronAPI> | undefined
    const pull = api?.getNotificationCenter
    const subscribe = api?.onNotificationCenterChanged
    if (typeof pull !== 'function' || typeof subscribe !== 'function') {
      return
    }
    let disposed = false
    void pull
      .call(api)
      .then((snap: NotificationCenterSnapshot) => {
        if (!disposed && snap) setSnapshot(snap)
      })
      .catch(() => {})
    const cleanup = subscribe.call(api, (snap: NotificationCenterSnapshot) => {
      if (snap) setSnapshot(snap)
    })
    return () => {
      disposed = true
      cleanup()
    }
  }, [])

  const markSeen = (sessionIds: string[]) => {
    if (sessionIds.length === 0) return
    // Optimistic panel update: the row dims at once; the push settles the rest
    // (badge, ledger, hasUnread) in the main process.
    setSnapshot((prev) => {
      const seenSet = new Set(sessionIds)
      return {
        ...prev,
        needs: prev.needs.filter((item) => !seenSet.has(item.sessionId)),
        fresh: prev.fresh.filter((item) => !seenSet.has(item.sessionId)),
        seen: [
          ...prev.fresh.filter((item) => seenSet.has(item.sessionId)).map((item) => ({ ...item, seenAt: Date.now() })),
          ...prev.seen,
        ],
      }
    })
    void window.electronAPI
      .markNotificationsSeen(sessionIds)
      .catch(() => {})
  }

  const badgeCount = snapshot.needs.length + snapshot.fresh.length
  return { data: snapshot, badgeCount, hasNeeds: snapshot.needs.length > 0, markSeen }
}
