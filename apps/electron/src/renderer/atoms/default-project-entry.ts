/**
 * POO-240 U3 (P5「判定中」状态的载体) — the FIRST-ENTRY default-project
 * evaluation state, keyed by the committed ProductSpace context key.
 *
 * This atom is the ONLY shared read point for "is the default-project entry
 * decision for THIS account × space still running?". POO-269's home project
 * section (D18) and POO-240's HomePage empty-state gate both read it; the
 * writer is the `useDefaultProjectEntry` hook alone.
 *
 * Key semantics (Plan P5):
 * - The key is `createProductSpaceContextKey(accountId, productSpaceId)` —
 *   the same composite shape the main-process marker and the per-context
 *   preferences use.
 * - Initial value `{}`: a MISSING key means this process has not evaluated
 *   that scope yet — read as "not evaluating" (never blocks the home
 *   empty state).
 * - Scope switches MERGE: an old key keeps its settled state; only the new
 *   scope's key flips to `pending`. Re-entering an old scope rewrites its
 *   key to `pending` (every entry re-probes).
 * - `origin` serves the later POO-240 P11 one-time "your history was placed
 *   here" notice (`observed` target); this unit only writes it correctly.
 */

import { atom } from 'jotai'

/** The settled outcomes. `timeout` is the renderer-side 45s guard (P5): the
 * command may still settle later, but a late result is dropped. */
export type DefaultProjectEntryOutcome = 'created' | 'none' | 'aborted' | 'timeout'

export type DefaultProjectEntryState =
  | { status: 'pending'; startedAt: number }
  | {
      status: 'settled'
      outcome: DefaultProjectEntryOutcome
      /** The default project when one is known (`created`, or `none` with a
       * target); null otherwise. */
      targetProjectId: string | null
      /** Why the default project exists — 'created' (auto-created) or
       * 'observed' (pre-existing projects) — for the P11 notice; null when
       * the outcome cannot vouch for one. */
      origin: 'created' | 'observed' | null
      settledAt: number
    }

/** Per-contextKey entry state. `{}` = nothing evaluated in this process. */
export const defaultProjectEntryStateAtom = atom<Record<string, DefaultProjectEntryState>>({})
