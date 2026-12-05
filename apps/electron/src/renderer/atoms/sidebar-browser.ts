/**
 * POO-135: right-sidebar browser state — the armed element picker and the
 * per-session draft of picked web element references, plus the LEGACY
 * sidebar-slot atoms.
 *
 * POO-265 U4b: the sidebar slot itself moved to the browser AREA mirror
 * (atoms/browser-area.ts); the selection atoms below are retired from the
 * product surface — their remaining readers are the legacy-chain harness
 * hosts (poo159 / poo-batch / product-closure) and, for `rightPaneTabAtom`,
 * the canvas chain until U5 folds it away (GenUiCanvasBridge /
 * use-canvas-pane-sync write it).
 *
 * Process-local by design (same discipline as atoms/canvas-pane.ts): the
 * sidebar is a workspace affordance, browser instance truth lives in Main
 * (mirrored via browser-pane.ts / browser-area.ts), and draft references die
 * with the session unless the user sends them.
 */

import { atom } from 'jotai'
import { atomFamily } from 'jotai/utils'
import type { WebElementReference } from '../../shared/types'

/** Which content the unified right pane shows when both types are open. */
export type RightPaneTab = 'canvas' | 'browser'

/**
 * Whether the sidebar's browser slot is open at all. Legacy — the area world
 * derives visibility from the area mirror; kept for the U9 harness hosts.
 */
export const sidebarBrowserOpenAtom = atom(false)

/**
 * Which browser instance the legacy sidebar slot shows. Null = let the UI
 * fall back to the first visible instance. Kept for the U9 harness hosts.
 */
export const sidebarBrowserInstanceIdAtom = atom<string | null>(null)

/** Canvas/browser tab selection for the unified pane header (legacy; the
 * canvas chain writes it until U5). */
export const rightPaneTabAtom = atom<RightPaneTab>('canvas')

export interface ElementPickingActivity {
  instanceId: string
  /** Chat the picked elements will be added to (fixed at arm time). */
  targetSessionId: string
  /** Session that was selected when picking started (for cancel toasts). */
  originSessionId: string
}

/** The one armed element picker, or null. Arming a second picker cancels none implicitly — Main owns per-instance state. */
export const activeElementPickingAtom = atom<ElementPickingActivity | null>(null)

/** Per-session draft of picked web element references (point-in-time snapshots). */
export const elementDraftRefsAtomFamily = atomFamily((_sessionId: string) =>
  atom<WebElementReference[]>([]),
)
