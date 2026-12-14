/**
 * POO-196 R3 (adjudication D8, consensus P8): the project-members DRAWER is a
 * modal overlay, and Electron's native browser/canvas views are real
 * WebContentsViews layered ABOVE the window — CSS cannot cover them. While a
 * members drawer is open a flag asks the right-pane hosts to TEMPORARILY
 * withdraw the native views through their existing IPC visibility lifecycle
 * (`browserPane.unembed` / `canvasPane.hide`) WITHOUT destroying anything:
 * instances, URLs, canvas state and file-preview position all survive, and
 * closing the drawer restores them (re-embed / re-report bounds).
 *
 * POO-368 U2 (rule 04/05/06): the flag grows into a MULTI-SOURCE suspension
 * channel — one boolean per source + a derived summary — because 「切走
 * surface」「项目子视图 overlay」 must suspend the SAME native hosts through
 * the SAME IPC lifecycle as the drawer does. Per source:
 *
 * - source A `rightPaneNativeSuspendAtom` — the members drawer. The existing
 *   writer (useProjectMembersPanelHost) keeps writing this raw atom; nothing
 *   about the drawer's behavior changes (rule: 源 A 行为与现状一致).
 * - source B `rightPaneSurfaceHiddenSuspendAtom` — the polo/project surface
 *   is not visible (home / webapp / admin tab active; TabContent's exact
 *   `activeType !== 'polo' && activeType !== 'project'` hidden-class
 *   condition). Written by TabContent — the component that renders the
 *   hidden class — so the suspension can never disagree with what the user
 *   actually sees. While this source is up the pane FOLDS to zero width in
 *   the same frame (no spring, no empty chrome — the 残留 bug's root: the
 *   native views kept embedding over a hidden surface).
 * - source C `rightPaneProjectOverlaySuspendAtom` — the project sub-view
 *   overlays (skills / prompts view open, navState settings; rule 06). Same
 *   instant fold as source B. Written by AppShell, which owns those view
 *   flags as component state (not atoms — derivation would need a rewrite of
 *   AppShell state, out of U2 scope).
 *
 * Process-local, provider-store scoped (read with the ambient jotai store —
 * the same discipline as atoms/sidebar-browser.ts). This is a suspension
 * REASON, not a second instance manager: the embed/bounds lifecycle stays
 * owned by RightSidebarPane / CanvasPane; hosts react to
 * `rightPaneSuspendedAtom` (withdraw natives) and the surface sources fold
 * the pane body itself (visible=false, 0ms, no spring — and the resume frame
 * re-expands without an animation, same rule).
 */
import { atom } from 'jotai'

/**
 * Source A — the members drawer (modal overlay). Writable; the drawer host
 * owns the lifecycle (set on open, reset in the effect cleanup).
 */
export const rightPaneNativeSuspendAtom = atom(false)

/**
 * Source B — the polo/project surface is not visible (TabContent's hidden
 * class is up). Writable; TabContent writes it from the SAME expression its
 * hidden class uses, and the unmount cleanup resets it.
 */
export const rightPaneSurfaceHiddenSuspendAtom = atom(false)

/**
 * Source C — a project sub-view overlay is open (skills view, prompts view,
 * navState settings; rule 06). Writable; AppShell writes it from its overlay
 * flags, cleanup resets.
 */
export const rightPaneProjectOverlaySuspendAtom = atom(false)

/**
 * POO-368 U2 derived summary — ANY source suspends the native hosts: the
 * content slot unmounts (`RightSidebarPane`'s `{!suspended && …}` path) and
 * the unembed runs the area tab's park lifecycle (decision A: unembed of an
 * area tab parks in Main — nothing is destroyed).
 */
export const rightPaneSuspendedAtom = atom((get) =>
  get(rightPaneNativeSuspendAtom)
  || get(rightPaneSurfaceHiddenSuspendAtom)
  || get(rightPaneProjectOverlaySuspendAtom),
)

/**
 * POO-368 U2 (rule 04/06) — the INSTANT FOLD: only the surface sources fold
 * the pane body itself (visible=false, 0ms, no spring, no empty chrome; the
 * resume frame re-expands without an animation). The members drawer is a
 * modal overlay on top of an unchanged layout, so it deliberately keeps the
 * pane at its width (现状) and only withdraws the native views.
 */
export const rightPaneSurfaceFoldedAtom = atom((get) =>
  get(rightPaneSurfaceHiddenSuspendAtom) || get(rightPaneProjectOverlaySuspendAtom),
)

// ---------------------------------------------------------------------------
// POO-368 U2 (rule 02 C): the popout RETURN visibility branch.
//
// Main tears the carrier down identically wherever the user is — it has no
// renderer-surface fact (its nearest proxy, the workspace's current-session
// record, still holds the conversation while the user is on 首页). The
// renderer owns the branch: at the moment the mirror flips `popout → null`
// it knows BOTH facts — whether the polo/project surface is visible and
// whether the area's conversation is the one on screen. Owning → the existing
// presentation (pane re-embeds); foreign → silent (the suspension channel
// keeps the views parked) + a toast with a 「前往」 action.
//
// P2 (U2 复查): foreign is STRICTLY the spec's surfaces — 首页 / 别的项目 /
// 空间应用, the ones that HIDE the polo/project surface (source B). A project
// sub-view overlay (source C: skills / prompts / settings route) is a view
// INSIDE the owning project's surface — a return under it takes the owning
// branch (no toast, no 「前往」): the main window is already in front, the
// pane stays folded by source C until the overlay closes, then the Q6 resume
// restores it. Pure function so all three branches are pinned by tests.
// ---------------------------------------------------------------------------

export type RightPaneReturnVisibility = 'owning' | 'foreign'

export function resolveRightPaneReturnVisibility(input: {
  /** The polo/project surface is visible (source B down). */
  poloSurfaceVisible: boolean
  /** A project sub-view overlay is up (source C) — owning-branch treatment. */
  projectOverlayOpen: boolean
  /** The conversation currently selected in the shell (null on no selection). */
  selectedSessionId: string | null
  /** The conversation the returned area belongs to. */
  areaSessionId: string
}): RightPaneReturnVisibility {
  if (!input.poloSurfaceVisible) return 'foreign'
  // Overlay = a view inside the owning project's surface — never foreign
  // (checked BEFORE the session match: the surface under the overlay is the
  // area's home view regardless of which conversation is selected).
  if (input.projectOverlayOpen) return 'owning'
  if (input.selectedSessionId !== input.areaSessionId) return 'foreign'
  return 'owning'
}
