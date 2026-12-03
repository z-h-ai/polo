import { getDismissibleLayerBridge } from './dismissible-layer-bridge'

/**
 * Overlay Detection Utilities
 *
 * Detects whether any overlay (dialog, drawer, menu, popover, etc.) is currently open.
 * Used to prevent escape key from triggering chat interrupt when overlays should handle it.
 */

/**
 * CSS selectors for overlay content elements.
 * These are the actual visible content elements, not the portals or roots.
 * Uses data-slot attributes from our UI components (shadcn/radix pattern).
 *
 * Exported so other outside-click guards (FX4 N5: PanelStackContainer's
 * floating session-list overlay) reuse the SAME exclusion list instead of
 * forking a diverging copy.
 */
export const OVERLAY_SELECTORS = [
  // Dialogs (modals)
  '[data-slot="dialog-content"]',
  '[role="dialog"]',
  '[role="alertdialog"]',

  // Drawers (slide-in panels)
  '[data-slot="drawer-content"]',

  // Dropdown menus
  '[data-slot="dropdown-menu-content"]',

  // Context menus (right-click)
  '[data-slot="context-menu-content"]',

  // Popovers
  '[data-slot="popover-content"]',

  // Select dropdowns
  '[data-slot="select-content"]',

  // Command palette (when open inside a dialog, the dialog selector catches it)
  // But standalone command menus would need: '[data-slot="command"]'

  // Inline menus (@mention, /slash, #label autocomplete)
  '[data-inline-menu]',

  // Dialog-mode islands (from @polo-ai/ui Island primitive)
  '[data-ca-island-dialog="true"][data-state="open"]',
]

/**
 * Check if any overlay is currently open in the DOM.
 * Returns true if an overlay is detected, false otherwise.
 *
 * This is used by the Escape key handler to determine whether
 * the escape should trigger chat interrupt or be handled by the overlay.
 */
export function hasOpenOverlay(): boolean {
  const bridge = getDismissibleLayerBridge()
  if (bridge?.hasOpenLayers()) {
    return true
  }

  const selector = OVERLAY_SELECTORS.join(', ')
  return document.querySelector(selector) !== null
}

/**
 * Like `hasOpenOverlay()`, but ignores a specific dismissible-layer ID (e.g.
 * `'session-list-overlay'` itself) so a floating overlay's hover-leave timer
 * stays suppressed when a portaled child menu/dialog is open, without treating
 * the floating overlay's own registration as an external overlay.
 */
export function hasOpenOverlayExcluding(excludedLayerId: string): boolean {
  const bridge = getDismissibleLayerBridge()
  const topLayer = bridge?.getTopLayer()
  if (topLayer && topLayer.id !== excludedLayerId) {
    return true
  }

  const selector = OVERLAY_SELECTORS.join(', ')
  return document.querySelector(selector) !== null
}
