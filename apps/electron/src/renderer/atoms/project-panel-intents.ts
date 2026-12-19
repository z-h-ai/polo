/**
 * POO-430 U3 — the one-shot panel intents the home card menu hands to the
 * surfaces that live INSIDE a project tab.
 *
 * The home card's ⋯ menu enqueues an intent (「项目设置」/「成员」) and then
 * enters the project through the same lightweight entry a plain card click
 * uses — the intent has to survive that navigation and be picked up by the
 * page the entry lands on: the project tab sidebar opens its settings dialog
 * (ProjectTabSidebar), the chat page opens the members panel (ChatPage). A
 * module-level one-shot map (the POO-430 U2 landing-target idiom) would work,
 * but the CONSUMERS are React components that re-render freely — an atom is
 * the house idiom for exactly this "event waiting for its consumer" state
 * (see atoms/project-entry.ts).
 *
 * Semantics:
 * - ONE intent at a time (the last click wins — an earlier unconsumed intent
 *   is overwritten, never queued).
 * - `nonce` makes every enqueue a NEW object even for a repeated
 *   (projectId, intent) pair, so a subscriber's effect re-fires (a settings
 *   dialog opened and closed again from a second menu click must open again).
 * - `enqueuedAt` stamps the enqueue instant; a consumer that observes an
 *   intent older than `PROJECT_PANEL_INTENT_TTL_MS` drops it (consume clears
 *   the atom, no action) — an intent whose entry landed with no mounted
 *   consumer must not pop a panel on some LATER visit to that project.
 * - `consumeProjectPanelIntent` matches on projectId+intent: the matched read
 *   REMOVES the intent (exactly-once); a mismatch (another project, another
 *   panel, or null) leaves the atom untouched so the rightful consumer still
 *   sees it. The project tab that is ALREADY open is therefore the consumer
 *   of its own intent and a sibling tab never steals it.
 * - `clearProjectPanelIntent` drops whatever is pending — the home caller
 *   uses it when an entry aborted AFTER the intent was enqueued (the
 *   enqueue rides the success path, and a null lightweight entry must not
 *   leave a residue).
 */

import { atom } from 'jotai'
import type { useStore } from 'jotai'

type JotaiStore = ReturnType<typeof useStore>

/** The panel a home-card menu item wants opened inside the entered project. */
export type ProjectPanelIntentKind = 'settings' | 'members'

/**
 * POO-430 Fix-B (review): the settings panel's optional focus hint. 'name'
 * = the「重命名」menu item — the settings dialog opens with the NAME input
 * focused; absent = plain「项目设置」— no autofocus. Members never carries a
 * focus hint.
 */
export type ProjectPanelIntentFocus = 'name'

export interface ProjectPanelIntent {
  /** The PROJECT id (the POO-205 entity — the same id the directory cards,
   * the active-project bus ref and the session binding all carry). */
  projectId: string
  intent: ProjectPanelIntentKind
  /** POO-430 Fix-B: where the opened settings dialog should put the focus
   * ('name' = the name input); absent = no autofocus. */
  focus?: ProjectPanelIntentFocus
  /** Monotonic identity of THIS enqueue — a new nonce is a new event even
   * for the same (projectId, intent) pair (see the module header). */
  nonce: number
  /** Epoch ms of the enqueue (POO-430 Fix-A): the TTL clock consumers drop
   * stale intents against. */
  enqueuedAt: number
}

/**
 * How long an unconsumed intent stays actionable (POO-430 Fix-A review):
 * the entry it rides lands within a second or two in practice; past ten
 * seconds the consumer that was supposed to open the panel either never
 * mounted or has long been torn down — the intent is residue, not signal.
 */
export const PROJECT_PANEL_INTENT_TTL_MS = 10_000

/** The pending intent, or null when nothing is waiting. Default null. */
export const projectPanelIntentAtom = atom<ProjectPanelIntent | null>(null)

let projectPanelIntentNonce = 0

/** Enqueues one intent (the last click wins). Call, then enter the project.
 * POO-430 Fix-B: `options.focus` rides along ('name' for 重命名). */
export function enqueueProjectPanelIntent(
  store: JotaiStore,
  projectId: string,
  intent: ProjectPanelIntentKind,
  options?: { focus?: ProjectPanelIntentFocus },
): void {
  projectPanelIntentNonce += 1
  store.set(projectPanelIntentAtom, {
    projectId,
    intent,
    ...(options?.focus ? { focus: options.focus } : {}),
    nonce: projectPanelIntentNonce,
    enqueuedAt: Date.now(),
  })
}

/** Drops any pending intent (an aborted entry must leave no residue). */
export function clearProjectPanelIntent(store: JotaiStore): void {
  store.set(projectPanelIntentAtom, null)
}

/**
 * The consumer side: when the pending intent matches BOTH the project this
 * surface is mounted for AND the panel it hosts, read it out and clear the
 * atom (returns true — the caller opens its panel). Any mismatch leaves the
 * atom untouched (returns false) so the rightful consumer still fires. A
 * MATCHED but EXPIRED intent (older than PROJECT_PANEL_INTENT_TTL_MS —
 * POO-430 Fix-A) is dropped: the atom is cleared and false is returned, so
 * a stale intent never pops a panel and never lingers.
 */
export function consumeProjectPanelIntent(
  store: JotaiStore,
  projectId: string,
  intent: ProjectPanelIntentKind,
): boolean {
  const pending = store.get(projectPanelIntentAtom)
  if (pending === null || pending.projectId !== projectId || pending.intent !== intent) {
    return false
  }
  store.set(projectPanelIntentAtom, null)
  if (Date.now() - pending.enqueuedAt > PROJECT_PANEL_INTENT_TTL_MS) {
    return false
  }
  return true
}
