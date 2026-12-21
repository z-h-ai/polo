import { atom } from 'jotai'

/**
 * POO-391 U0: shared navigation intents for the settings surface.
 *
 * Both atoms are one-shot requests owned by the settings hosts (the settings
 * tab in TabShell and MainContentPanel's settings navigator); the consumer
 * clears the atom after acting on it.
 */

/** One-shot "open subpage X and reveal section Y" intent (POO-391: old
 * `settings/diagnostics` deep links land on `about` with the diagnostics
 * section expanded). `subpage` is a settings page ID, `section` a page-local
 * section ID (e.g. `'diagnostics'`). */
export const settingsRevealAtom = atom<{ subpage: string; section: string } | null>(null)

/** Request to leave the settings surface. The host calls the guard instead of
 * leaving immediately; the guard decides whether the leave proceeds and is
 * responsible for clearing itself and replaying the leave after confirmation. */
export interface SettingsLeaveIntent {
  kind: 'subpage' | 'close' | 'back'
  /** Target subpage ID when `kind` is `'subpage'`; the settings subpage being
   * left for context on `'close'`/`'back'`. */
  subpage?: string
}

/** Unsaved-changes guard, one at a time (POO-391 U5 proxy dirty check is the
 * first registrant). `null` = nothing to protect — leave proceeds verbatim. */
export type SettingsLeaveGuard = (leave: SettingsLeaveIntent) => void

/**
 * Base store for the guard — do not use directly. Writes go through
 * settingsLeaveGuardAtom so a guard FUNCTION is stored verbatim: a plain
 * primitive-atom set would treat a function argument as a jotai updater and
 * immediately CALL it with the previous value.
 */
const baseSettingsLeaveGuardAtom = atom<SettingsLeaveGuard | null>(null)

export const settingsLeaveGuardAtom = atom(
  (get) => get(baseSettingsLeaveGuardAtom),
  (_get, set, guard: SettingsLeaveGuard | null) => {
    // One indirection so the guard lands in storage as a VALUE, not an update.
    set(baseSettingsLeaveGuardAtom, () => guard)
  },
)

/**
 * POO-391 U0: compact (<768px) settings-tab drill state. Lives here — not in
 * the component — so a leave guard can REPLAY an intercepted 返回 (kind
 * `'back'`) through a plain atom write after the user confirms; the settings
 * hosts are frozen after U0, so the replay path must be atom-only. `true`
 * shows the drilled-in page, `false` the category list. The host re-seeds it
 * from the viewport on mount and drops it on unmount, matching the local
 * state lifetime it replaces.
 */
export const settingsTabDrilledAtom = atom<boolean>(false)
