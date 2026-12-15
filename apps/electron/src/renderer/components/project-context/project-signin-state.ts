import * as React from 'react'

/**
 * POO-383 U5 — the project sign-in-required state as a FIRST-CLASS module
 * store (Q11). Any project read whose failure classifies to `signinRequired`
 * marks the state; the surfaces (file page, members panel, file tab) render
 * the same `failure.signinRequired` copy off it instead of each guessing from
 * its own error shape.
 *
 * Clearing (POO-383 review F6): the verdict is scope-partitioned — the store
 * records the scope key the mark came from, and ONLY a success (or a read
 * STARTING) for THAT SAME scope key clears it. 「任一读成功清」 was a blind
 * clear: a success on any other scope wiped a verdict it knew nothing about.
 * Both stores mark and clear under the SAME key per project
 * (`acct::workspace::space::project` — see project-members-store.ts), so a
 * members success clears the capabilities side's standing verdict for the
 * same project and vice versa. A read STARTING for a DIFFERENT scope still
 * clears unconditionally (切 scope 即清除): the verdict belonged to the
 * previous scope, not to the session. The stop signal for in-flight polling
 * (`isProjectSigninRequired(scopeKey)`) ships in this card; wiring it into
 * the asset/facts poll structures is POO-384's job.
 *
 * Module-level external store, same discipline as the capabilities store.
 */

interface SigninStateSnapshot {
  /** The scope key the verdict came from; null = not marked. */
  scopeKey: string | null
  version: number
}

let state: SigninStateSnapshot = { scopeKey: null, version: 0 }
const listeners = new Set<() => void>()

function write(next: SigninStateSnapshot): void {
  state = next
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // Subscriber errors stay subscriber-local; the store keeps serving.
    }
  }
}

/**
 * Marks the sign-in-required state for one scope. Idempotent for the same
 * scope (a second signin failure does not churn the snapshot).
 */
export function markProjectSigninRequired(scopeKey: string | null): void {
  if (state.scopeKey === scopeKey) return
  write({ scopeKey, version: state.version + 1 })
}

/**
 * Scope-compared clear (review F6): only the scope whose verdict is STANDING
 * clears it. A success on any other scope is a no-op — it must not wipe a
 * verdict it knows nothing about (the old blind clear let any store's success
 * erase any store's mark).
 */
export function clearProjectSigninRequired(scopeKey: string | null): void {
  if (state.scopeKey === null || state.scopeKey !== scopeKey) return
  write({ scopeKey: null, version: state.version + 1 })
}

/**
 * Scope-partitioned clearing: a read STARTING for `scopeKey` clears a verdict
 * that belonged to a DIFFERENT scope (切 scope 即清除), and refreshes nothing
 * when the mark is already this scope's. Deliberately UNCONDITIONAL across
 * scopes — the user switched scope, so the previous scope's verdict no longer
 * describes this session.
 */
export function observeProjectScopeRead(scopeKey: string): void {
  if (state.scopeKey !== null && state.scopeKey !== scopeKey) {
    write({ scopeKey: null, version: state.version + 1 })
  }
}

/** The stop signal for poll loops (POO-384): true while a signin verdict is
 * standing FOR THIS scope — another scope's verdict never gates this one. */
export function isProjectSigninRequired(scopeKey: string): boolean {
  return state.scopeKey !== null && state.scopeKey === scopeKey
}

/** Test seam: reset the module store (per-file isolation). */
export function resetProjectSigninStateForTests(): void {
  state = { scopeKey: null, version: 0 }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): SigninStateSnapshot {
  return state
}

/**
 * Reactive read for the surfaces: true while ANY standing scope's verdict
 * says the admin session is gone. Scope-specific gating (poll loops) reads
 * the pure `isProjectSigninRequired(scopeKey)` instead.
 */
export function useProjectSigninRequired(): boolean {
  const snapshot = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return snapshot.scopeKey !== null
}
