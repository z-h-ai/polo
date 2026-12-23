/**
 * POO-468 — the `notification:nudge` push subscription (the hook half of the
 * in-app 轻提示), now its own LIGHT module.
 *
 * PERF (POO-467/468 首屏闭包预算闸): the toast itself — the sonner
 * `toast.custom` call, its lucide icons and the component module — loads
 * through a dynamic `import()` when the FIRST nudge arrives (the module
 * system caches it afterwards). App.tsx mounts this hook on the first screen,
 * so this file must keep its STATIC import graph cheap: react + the shared
 * payload types only. The subscription itself stays exactly as light as
 * before — one capability-gated `onNotificationNudge` subscribe.
 *
 * Shown while a Polo window HAS focus for 等你处理／没跑成 events the user is
 * not watching (N5-B: 做完了 only updates the badge — the main process never
 * even pushes a nudge for it). Copy is composed in the main process; the
 * toast's rendering contract (function form for sonner 2.x, per-event id
 * dedupe, 5000 ms duration, 去看看 deep link) lives in
 * NotificationNudgeToast.tsx next to the component it drives.
 */
import { useEffect, useRef } from 'react'
import type { ElectronAPI, NotificationNudgePayload } from '../../shared/types'

export function useNotificationNudge(onOpenSession: (sessionId: string, messageId?: string) => void): void {
  const onOpenSessionRef = useRef(onOpenSession)
  useEffect(() => {
    onOpenSessionRef.current = onOpenSession
  }, [onOpenSession])

  useEffect(() => {
    const api = window.electronAPI as Partial<ElectronAPI> | undefined
    const subscribe = api?.onNotificationNudge
    if (typeof subscribe !== 'function') return

    const cleanup = subscribe.call(api, (payload: NotificationNudgePayload) => {
      // First nudge pays the lazy chunk load (<200 ms local); repeats reuse
      // the cached module. A failed load must surface, not vanish.
      void import('@/components/app-shell/NotificationNudgeToast')
        .then((module) => module.showNotificationNudgeToast(payload, onOpenSessionRef.current))
        .catch((error: unknown) => {
          console.error('Showing the notification nudge failed:', error)
        })
    })

    return cleanup
  }, [])
}
