/**
 * POO-585 (plan §1-③) — the AREA HOST side of the zoom nudge routing.
 *
 * Main's `dispatchAreaShortcut` re-routes ⌘+/−/0 for built-in-viewer file
 * tabs onto the `browser-area:zoom-requested` broadcast (the old
 * `bpm.setTabZoom` acts on a hidden about:blank pageView and does nothing for
 * a viewer). The carriers that own a viewer chrome registry (RightSidebarPane
 * and the U6 standalone carrier) pass this hook's callback as
 * `useBrowserAreaSync({ onZoomRequested })` — the sync hook already applies
 * the dual-id filter (workspace context + session) exactly like the ⌘F find
 * nudge, so what lands here is a nudge FOR THIS AREA. The hook resolves the
 * target against the area's ACTIVE tab (pure `resolveZoomRequestTarget`) and
 * forwards the action to the registry (`requestZoom`); a `'none'` target is a
 * no-op — the nudge dies here rather than reaching a viewer that must not
 * step (rendered documents keep Main's setTabZoom; web/canvas never emit).
 */

import { useCallback, useRef } from 'react'
import type { ViewerChromeRegistry } from '@polo-ai/ui'
import type { BrowserAreaTabInfo } from '../../shared/types'
import { resolveZoomRequestTarget } from '../components/browser/zoom-request-target'

/** The nudge payload shape the sync hook forwards (BrowserAreaZoomNudgePayload minus the routing ids). */
export interface AreaZoomNudge {
  action: 'zoomIn' | 'zoomOut' | 'zoomReset'
}

/**
 * A stable `onZoomRequested` callback over the area's registry + active tab.
 * Both inputs ride refs (the sync hook keeps its callback off stale closures,
 * but the carriers re-render on every mirror broadcast — identity stability
 * here keeps the sync hook's subscription effect from re-arming per render).
 */
export function useAreaViewViewerZoom(
  registry: ViewerChromeRegistry | null,
  activeTab: BrowserAreaTabInfo | null | undefined,
): (nudge: AreaZoomNudge) => void {
  const registryRef = useRef(registry)
  registryRef.current = registry
  const activeTabRef = useRef(activeTab)
  activeTabRef.current = activeTab
  return useCallback((nudge: AreaZoomNudge) => {
    // The ACTIVE tab decides — the shortcut fired on the area's focused
    // surface, never on a background tab.
    if (resolveZoomRequestTarget(activeTabRef.current) === 'none') return
    registryRef.current?.requestZoom(nudge.action)
  }, [])
}
