/**
 * POO-391 U4 — keep `uiZoomLevelAtom` in step with the main process.
 *
 * On mount the hook pulls the persisted level once (`uiZoom:get`, `null`
 * means never written) and writes it into the atom; a subscription on the
 * `uiZoom:changed` push then mirrors every later change — whether it came
 * from the settings page, the menu or ⌘ + / ⌘ − / ⌘0 in ANOTHER window —
 * so this window's 「界面大小」 display is always current.
 */

import { useEffect } from 'react'
import { useSetAtom } from 'jotai'
import { uiZoomLevelAtom } from '@/atoms/app-settings'

export function useUiZoomLevel(): void {
  const setZoomLevel = useSetAtom(uiZoomLevelAtom)

  useEffect(() => {
    let cancelled = false
    const api = window.electronAPI

    if (api?.getUiZoomLevel) {
      void api.getUiZoomLevel()
        .then((level) => {
          if (!cancelled) setZoomLevel(level)
        })
        .catch((error) => {
          console.warn('[useUiZoomLevel] initial zoom read failed:', error)
        })
    }

    // Repo-standard subscription shape: the exposed listener returns its own
    // unsubscribe, which doubles as the effect cleanup.
    const cleanup = api?.onUiZoomChange?.((level) => {
      setZoomLevel(level)
    })

    return () => {
      cancelled = true
      cleanup?.()
    }
  }, [setZoomLevel])
}
