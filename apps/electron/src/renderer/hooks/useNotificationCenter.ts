/**
 * POO-467 — the bell's data plumbing (B1).
 *
 * Consumes the main-process notification-center aggregate (D9: the
 * authoritative bell state lives in the main process so the badge survives
 * window close) — one initial `getNotificationCenter` pull plus the
 * `sessions:notificationCenterChanged` push — and merges the renderer's
 * `sessionMetaMapAtom` isProcessing mirror into a「正在进行」group (the
 * snapshot only carries the running COUNT; the rows render from live
 * session metadata).
 *
 * Capability-gated: a host without the new electronAPI members (older
 * preload, webui) renders the empty bell instead of crashing — the same
 * guard style as useNotifications' hasGuiChannels.
 */
import { useEffect, useMemo, useState } from 'react'
import { useAtomValue } from 'jotai'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { getSessionTitle } from '@/utils/session'
import type { NotificationCenterItem, NotificationCenterSnapshot } from '@polo-ai/shared/protocol'
import type { ElectronAPI } from '../../shared/types'

const EMPTY_SNAPSHOT: NotificationCenterSnapshot = { needs: [], fresh: [], seen: [], runningCount: 0 }

export interface NotificationCenterData extends NotificationCenterSnapshot {
  /** 「正在进行」 rows, synthesized from the live session metadata mirror. */
  running: NotificationCenterItem[]
}

export interface UseNotificationCenterResult {
  data: NotificationCenterData
  /** 未看新动态＋等你处理 — the badge number (spec rule 1; 正在跑不算). */
  badgeCount: number
  /** True while any session waits on the user (the badge turns red). */
  hasNeeds: boolean
  /** Panel rows seen (panel eye rule / row click / 全部已读). */
  markSeen: (sessionIds: string[]) => void
}

export function useNotificationCenter(): UseNotificationCenterResult {
  const [snapshot, setSnapshot] = useState<NotificationCenterSnapshot>(EMPTY_SNAPSHOT)
  const sessionMetaMap = useAtomValue(sessionMetaMapAtom)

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

  // 「正在进行」: the renderer's isProcessing mirror is the live source (the
  // main-process count is only the badge-safe fallback for hosts without it).
  // POO-467 (m1 review): a conversation already listed as 等你处理 or 新动态
  // never gets a SECOND row here — one conversation is one row.
  const running = useMemo<NotificationCenterItem[]>(() => {
    const rows: NotificationCenterItem[] = []
    const claimed = new Set([...snapshot.needs, ...snapshot.fresh].map(item => item.sessionId))
    for (const meta of sessionMetaMap.values()) {
      if (!meta.isProcessing || meta.hidden || meta.isArchived) continue
      if (claimed.has(meta.id)) continue
      rows.push({
        sessionId: meta.id,
        workspaceId: meta.workspaceId,
        projectId: meta.projectId,
        title: getSessionTitle(meta),
        kind: 'running',
        summary: '',
        at: meta.lastMessageAt ?? 0,
      })
    }
    // Newest activity first.
    rows.sort((a, b) => b.at - a.at)
    return rows
  }, [sessionMetaMap, snapshot])

  const data = useMemo<NotificationCenterData>(
    () => ({ ...snapshot, running: running.length > 0 ? running : [] }),
    [snapshot, running],
  )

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

  const badgeCount = data.needs.length + data.fresh.length
  return { data, badgeCount, hasNeeds: data.needs.length > 0, markSeen }
}
