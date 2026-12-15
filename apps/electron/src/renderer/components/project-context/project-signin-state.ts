import * as React from 'react'

/**
 * POO-383 U5 — the project sign-in-required state as a FIRST-CLASS module
 * store (Q11). Any project read whose failure classifies to `signinRequired`
 * marks the state; the surfaces (file page, members panel, file tab) render
 * the same `failure.signinRequired` copy off it instead of each guessing from
 * its own error shape.
 *
 * Clearing: a read that SUCCEEDS clears the state; a read STARTING for a
 * DIFFERENT scope (the user switched account / space / project) clears it —
 * the verdict belonged to the previous scope, not to the session. The stop
 * signal for in-flight polling (`isProjectSigninRequired`) ships in this
 * card; wiring it into the asset/facts poll structures is POO-384's job.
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

/** Clears the state — a read succeeded, or the surfaces otherwise recovered. */
export function clearProjectSigninRequired(): void {
  if (state.scopeKey === null) return
  write({ scopeKey: null, version: state.version + 1 })
}

/**
 * Scope-partitioned clearing: a read STARTING for `scopeKey` clears a verdict
 * that belonged to a DIFFERENT scope (切 scope 即清除), and refreshes nothing
 * when the mark is already this scope's.
 */
export function observeProjectScopeRead(scopeKey: string): void {
  if (state.scopeKey !== null && state.scopeKey !== scopeKey) clearProjectSigninRequired()
}

/** The stop signal for poll loops: true while a signin verdict is standing. */
export function isProjectSigninRequired(): boolean {
  return state.scopeKey !== null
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
 * Reactive read for the surfaces: true while any project read's failure
 * verdict says the admin session is gone.
 */
export function useProjectSigninRequired(): boolean {
  const snapshot = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return snapshot.scopeKey !== null
}
