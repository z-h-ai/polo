/**
 * StoplightContext
 *
 * Provides stoplight (macOS traffic lights) compensation state to child components.
 * When true, PanelHeader will automatically add left padding to avoid overlapping
 * with the red/yellow/green window controls.
 *
 * Used by MainContentPanel to propagate focused mode state to all pages without
 * requiring each page to handle it explicitly.
 */

import { createContext, useContext } from 'react'

/**
 * Left inset that clears the macOS traffic lights in a focused standalone
 * window (`trafficLightPosition` {x:18, y:17} → buttons span x 18..78).
 * POO-393 U1 retired the frameless project-tab compensation that also rode
 * this constant, and POO-393 review notes the project-skills/prompts overlay
 * top bars CANNOT reach it either: they mount OUTSIDE the only
 * StoplightProvider (MainContentPanel's), so their `useCompensateForStoplight`
 * always reads the `false` default and their padding branches are dead. The
 * constant is de facto PanelHeader-in-focused-windows only.
 */
export const STOPLIGHT_LEFT_INSET = 84

const StoplightContext = createContext(false)

export const StoplightProvider = StoplightContext.Provider

/**
 * Hook to check if stoplight compensation should be applied.
 * Returns true when the content is in focused mode and needs to avoid
 * overlapping with macOS traffic lights.
 */
export function useCompensateForStoplight(): boolean {
  return useContext(StoplightContext)
}
