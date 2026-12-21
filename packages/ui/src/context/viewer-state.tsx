/**
 * Viewer-state context (POO-449 U4) — the React binding between the
 * module-level store (`../lib/viewer-state`) and viewer components.
 *
 * `ViewerStateKeyProvider` names the state bucket for its subtree — the
 * file-tab host provides it (stable per tab, so a viewer's page/zoom survive
 * the pane's unmount on 「回首页」 and come back on remount). Viewers read
 * through `useViewerViewState()` to restore, and write through
 * `useUpdateViewerViewState()` as the user navigates. Without a provider the
 * hooks are no-ops (read empty, writes dropped) — same no-provider contract
 * as the body-layer scope.
 */

import * as React from 'react'
import type { ReactNode } from 'react'
import {
  readViewerViewState,
  writeViewerViewState,
  type ViewerViewState,
} from '../lib/viewer-state'

const ViewerStateKeyContext = React.createContext<string | null>(null)

export interface ViewerStateKeyProviderProps {
  /** The state bucket key — stable across the viewer's unmounts. */
  stateKey: string
  children: ReactNode
}

export function ViewerStateKeyProvider({ stateKey, children }: ViewerStateKeyProviderProps) {
  return (
    <ViewerStateKeyContext.Provider value={stateKey}>
      {children}
    </ViewerStateKeyContext.Provider>
  )
}

/**
 * The viewer state recorded under the nearest provider's key. Restores on
 * remount: read this to seed the viewer's own state on first render.
 */
export function useViewerViewState(): Readonly<ViewerViewState> {
  const stateKey = React.useContext(ViewerStateKeyContext)
  return readViewerViewState(stateKey)
}

/** Merge a patch into the nearest provider's bucket (no-op without one). */
export function useUpdateViewerViewState(): (patch: Partial<ViewerViewState>) => void {
  const stateKey = React.useContext(ViewerStateKeyContext)
  return React.useCallback(
    (patch: Partial<ViewerViewState>) => {
      writeViewerViewState(stateKey, patch)
    },
    [stateKey],
  )
}
