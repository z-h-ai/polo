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
 * Semantics (POO-430 Fix-C — peek, don't clear):
 * - ONE intent at a time (the last click wins — an earlier pending intent
 *   is overwritten, never queued).
 * - `nonce` makes every enqueue a NEW object even for a repeated
 *   (projectId, intent) pair, so a subscriber's effect re-fires (a settings
 *   dialog opened and closed again from a second menu click must open again).
 * - `enqueuedAt` stamps the enqueue instant; `peekProjectPanelIntent` returns
 *   false for an intent older than `PROJECT_PANEL_INTENT_TTL_MS` (no action,
 *   atom untouched).
 * - `peekProjectPanelIntent` matches on projectId+intent and — on a hit —
 *   LEAVES the atom untouched (returns true — the caller opens its panel).
 *   The consume-on-read design left the intent defenseless against the
 *   landing race: ChatPage consumed+opened, then the project landing's
 *   remount/re-render dropped the panel state with nothing to recover from
 *   (the live-acceptance journey failed MEMBERS_PANEL_NOT_OPENED twice while
 *   the same state reproduced fine manually). Peeking lets every landing
 *   remount re-peek (the effect depends on the intent object) and re-open
 *   within the TTL.
 * - The TTL is enforced by a MODULE-LEVEL auto-clear timer armed at enqueue:
 *   10s after the (latest) enqueue the atom clears back to null whether it
 *   was acted on or not — the intent must never pop a panel on some LATER
 *   visit to that project. A repeat enqueue resets the timer (the last click
 *   wins the full window); `clearProjectPanelIntent` cancels it (an aborted
 *   entry leaves no residue AND no stale timer).
 * - `consumeProjectPanelIntent` (matched read REMOVES the intent) is kept
 *   for backward compatibility but NO consumer uses it anymore — the
 *   store-layer unit tests keep covering it.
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

/** POO-430 Fix-C: the module-level TTL auto-clear timer (one at a time —
 * ONE intent at a time, so ONE clock). Armed by every enqueue, reset when a
 * repeat enqueue overwrites the intent, cancelled by an explicit clear. */
let projectPanelIntentAutoClearTimer: ReturnType<typeof setTimeout> | null = null

function armProjectPanelIntentAutoClear(store: JotaiStore, nonce: number): void {
  if (projectPanelIntentAutoClearTimer !== null) clearTimeout(projectPanelIntentAutoClearTimer)
  projectPanelIntentAutoClearTimer = setTimeout(() => {
    projectPanelIntentAutoClearTimer = null
    // Only clear OUR intent: a nonce mismatch means the atom moved on (a
    // newer enqueue re-armed the clock; a manual store.set replaced it) and
    // must live out its own window.
    const pending = store.get(projectPanelIntentAtom)
    if (pending === null || pending.nonce !== nonce) return
    store.set(projectPanelIntentAtom, null)
  }, PROJECT_PANEL_INTENT_TTL_MS)
}

function cancelProjectPanelIntentAutoClear(): void {
  if (projectPanelIntentAutoClearTimer !== null) {
    clearTimeout(projectPanelIntentAutoClearTimer)
    projectPanelIntentAutoClearTimer = null
  }
}

/** Enqueues one intent (the last click wins). Call, then enter the project.
 * POO-430 Fix-B: `options.focus` rides along ('name' for 重命名).
 * POO-430 Fix-C: every enqueue (re-)arms the TTL auto-clear timer — 10s from
 * the LATEST enqueue the atom clears itself, consumed or not. */
export function enqueueProjectPanelIntent(
  store: JotaiStore,
  projectId: string,
  intent: ProjectPanelIntentKind,
  options?: { focus?: ProjectPanelIntentFocus },
): void {
  projectPanelIntentNonce += 1
  const nonce = projectPanelIntentNonce
  store.set(projectPanelIntentAtom, {
    projectId,
    intent,
    ...(options?.focus ? { focus: options.focus } : {}),
    nonce,
    enqueuedAt: Date.now(),
  })
  armProjectPanelIntentAutoClear(store, nonce)
}

/** Drops any pending intent (an aborted entry must leave no residue).
 * POO-430 Fix-C: also cancels the TTL auto-clear timer — no stale clock may
 * null out a LATER intent someone else enqueued after the abort. */
export function clearProjectPanelIntent(store: JotaiStore): void {
  cancelProjectPanelIntentAutoClear()
  store.set(projectPanelIntentAtom, null)
}

/**
 * The consumer side (POO-430 Fix-C): reads the pending intent WITHOUT
 * clearing it. Returns true when BOTH the project this surface is mounted
 * for AND the panel it hosts match AND the intent is still within
 * PROJECT_PANEL_INTENT_TTL_MS of its `enqueuedAt` — the caller opens its
 * panel. Any mismatch or an expired intent returns false with the atom
 * untouched (a mismatched project's tab never acts on — or destroys —
 * someone else's intent). Because nothing is consumed, the landing
 * remounts/re-renders that used to drop a consumed panel state re-peek and
 * re-open within the TTL; the auto-clear timer armed at enqueue is what
 * finally retires the intent so no LATER visit pops a stale panel.
 */
export function peekProjectPanelIntent(
  store: JotaiStore,
  projectId: string,
  intent: ProjectPanelIntentKind,
): boolean {
  const pending = store.get(projectPanelIntentAtom)
  if (pending === null || pending.projectId !== projectId || pending.intent !== intent) {
    return false
  }
  if (Date.now() - pending.enqueuedAt > PROJECT_PANEL_INTENT_TTL_MS) {
    return false
  }
  return true
}

/**
 * LEGACY (POO-430 Fix-C): the former consume-on-read consumer side. When the
 * pending intent matches BOTH the project this surface is mounted for AND
 * the panel it hosts, read it out and clear the atom (returns true — the
 * caller opens its panel). Any mismatch leaves the atom untouched (returns
 * false) so the rightful consumer still fires. A MATCHED but EXPIRED intent
 * (older than PROJECT_PANEL_INTENT_TTL_MS — POO-430 Fix-A) is dropped: the
 * atom is cleared and false is returned, so a stale intent never pops a
 * panel and never lingers.
 *
 * No production consumer uses this anymore (peek-without-clear superseded
 * it — the landing race needs the intent to survive its first read); it is
 * kept for backward compatibility and covered by the store-layer unit tests.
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
