/**
 * POO-468 — the renderer's display-name registry push (the mount point).
 *
 * The main process owns the reminder decision (system notifications still
 * fire after every window is closed) but has NO project names: Q9B wants the
 * notification titled with the project — so the renderer keeps pushing
 * `sessionId → {projectName, sessionName}` rows for as long as the window
 * lives. See display-names-registry-push.ts (the push ENGINE this mounts)
 * for the merge/tombstone contract (review m2).
 *
 * PERF (POO-467/468 首屏闭包预算闸): App.tsx mounts this hook on the first
 * screen, so this file keeps its STATIC import graph featherweight — react
 * + jotai's useStore only. The push plumbing (both atoms, the title
 * resolver, tombstone bookkeeping) loads through the dynamic `import()`
 * below on first mount; the subscription semantics (same jotai store the
 * Provider chain resolves) and the debounced-push behavior are unchanged.
 */
import { useEffect } from 'react'
import { useStore } from 'jotai'

export function useDisplayNamesRegistry(): void {
  const store = useStore()

  useEffect(() => {
    let dispose: (() => void) | undefined
    let cancelled = false
    void import('./display-names-registry-push')
      .then((module) => {
        if (cancelled) return
        dispose = module.startDisplayNameRegistryPush(store)
      })
      .catch((error: unknown) => {
        // A failed lazy load must surface, not vanish.
        console.error('Starting the display-name registry push failed:', error)
      })
    return () => {
      cancelled = true
      dispose?.()
    }
  }, [store])
}
