/**
 * Body-layer scope (POO-449 U1) — the React binding between the registry
 * (`../lib/body-layer-registry`) and the overlay components.
 *
 * `BodyLayerScopeProvider` marks the subtree whose body-level overlays are
 * owned by the surface owner: TabContent wraps `renderPolo()` (and ONLY it —
 * the home / settings surfaces render outside, so their layers register with
 * `scope: null` and are never owner-dismissed; the scope 误伤 guard).
 *
 * `useRegisterBodyLayer(open, close, label?)` is the ONE line an overlay
 * family adds: while `open` is true the close handle is registered into the
 * nearest provider's scope (or `null` without one). The close handle rides a
 * ref, so a component whose callback identity churns per render does not
 * re-register.
 */

import * as React from 'react'
import type { ReactNode } from 'react'
import {
  registerBodyLayer,
  type BodyLayerScope,
} from '../lib/body-layer-registry'

const BodyLayerScopeContext = React.createContext<BodyLayerScope | null>(null)

export interface BodyLayerScopeProviderProps {
  scope: string
  children: ReactNode
}

export function BodyLayerScopeProvider({ scope, children }: BodyLayerScopeProviderProps) {
  return (
    <BodyLayerScopeContext.Provider value={scope}>
      {children}
    </BodyLayerScopeContext.Provider>
  )
}

/**
 * Register this component's open overlay while `open` is true. Without a
 * provider above, the layer registers with `scope: null` (unowned — the
 * same no-provider contract the home page's dropdowns live under).
 */
export function useRegisterBodyLayer(open: boolean, close: () => void, label?: string): void {
  const scope = React.useContext(BodyLayerScopeContext)
  // The handle is read at dismiss time — re-renders must not re-register.
  const closeRef = React.useRef(close)
  closeRef.current = close
  const labelRef = React.useRef(label)
  labelRef.current = label

  React.useEffect(() => {
    if (!open) return
    return registerBodyLayer(() => closeRef.current(), { scope, label: labelRef.current ?? '' })
  }, [open, scope])
}
