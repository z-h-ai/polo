/**
 * SurfaceLeaveDismiss (POO-449 U1) — the OWNER of the polo surface's
 * body-level overlays.
 *
 * Mounted inside TabContent next to the same visible fact that drives the
 * right-pane suspension (`poloSurfaceActive`, TabContent's
 * `activeType === 'polo' || 'project'`). On the true→false edge (⌘1, home
 * click, ⌘W, webapp/settings tab — every switch funnels through this one
 * expression) it closes every body layer registered into the
 * `polo-surface` scope.
 *
 * `useLayoutEffect` is load-bearing: the `close()` calls flush their state
 * updates and unmount the portals WITHIN the same commit, before the browser
 * paints the next (home) surface — the residue never shows for a frame.
 * `dismissBodyLayers` closes last-registered-first and try/catches each
 * close, so one misbehaving family cannot strand the rest.
 *
 * Dev-only audit: after the dismiss settles (setTimeout 0, past the
 * re-render that removes the portals) any body child outside the permanent
 * allowlist is a MISSED registration — warn, never fix (the families get
 * registered in U2; the harness asserts the same predicate in e2e).
 */

import { useLayoutEffect, useRef } from 'react'
import { dismissBodyLayers, POLO_SURFACE_SCOPE } from '@polo-ai/ui'
import { findLeftoverBodyLayers } from '@/lib/body-layer-audit'

export function SurfaceLeaveDismiss({ poloSurfaceActive }: { poloSurfaceActive: boolean }) {
  const wasActiveRef = useRef(poloSurfaceActive)

  useLayoutEffect(() => {
    const wasActive = wasActiveRef.current
    wasActiveRef.current = poloSurfaceActive
    if (!wasActive || poloSurfaceActive) return

    dismissBodyLayers(POLO_SURFACE_SCOPE)

    if (import.meta.env.DEV) {
      // The portals unmount in the commit this dismiss triggered; audit
      // after that lands, not inside it.
      window.setTimeout(() => {
        const leftovers = findLeftoverBodyLayers(document)
        if (leftovers.length > 0) {
          console.warn('[body-layers] left after leaving polo surface', leftovers)
        }
      }, 0)
    }
  }, [poloSurfaceActive])

  return null
}
