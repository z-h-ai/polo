/**
 * Body-layer registry (POO-449 U1) — the bookkeeping half of the
 * "leaving the polo surface closes its body-level overlays" mechanism.
 *
 * Every overlay family that portals to `document.body` registers ONE entry
 * while it is open (via `useRegisterBodyLayer`, see
 * `../context/body-layer-scope`); the OWNER (`SurfaceLeaveDismiss` in the
 * electron renderer) calls `dismissBodyLayers` when the polo/project surface
 * deactivates, so a ⌘1 / home click can never leave a menu or dialog
 * composited over the next surface. Pure TypeScript, no React — the React
 * binding lives in the context module.
 *
 * Scope discipline (the 误伤 guard): only layers whose React host sits
 * inside the `BodyLayerScopeProvider` (`polo-surface`) are owned by the
 * dismiss. Home / settings / app-root layers render outside the provider,
 * register with `scope: null`, and survive the dismiss untouched.
 */

/** `null` = registered outside any scope provider → never owner-dismissed. */
export type BodyLayerScope = string | null

export interface BodyLayerEntry {
  id: number
  scope: BodyLayerScope
  label: string
  close: () => void
}

/** The polo/project surface's scope — the only scope the owner dismisses. */
export const POLO_SURFACE_SCOPE = 'polo-surface'

interface RegistryState {
  entries: BodyLayerEntry[]
  nextId: number
}

// Module-level singleton — one registry per JS context (the standalone
// carrier window is its own context and owns its own layers).
const registry: RegistryState = { entries: [], nextId: 1 }

/**
 * Register one open body-level layer. Returns the unregister function (the
 * React binding calls it from its effect cleanup; dismissing also removes
 * entries, so a stale unregister is a harmless no-op).
 */
export function registerBodyLayer(
  close: () => void,
  opts: { scope?: BodyLayerScope; label?: string } = {},
): () => void {
  const entry: BodyLayerEntry = {
    id: registry.nextId++,
    scope: opts.scope ?? null,
    label: opts.label ?? '',
    close,
  }
  registry.entries.push(entry)
  return () => {
    const index = registry.entries.indexOf(entry)
    if (index !== -1) registry.entries.splice(index, 1)
  }
}

/**
 * Close every layer in `scope`, LAST-REGISTERED FIRST (the visual stack is
 * unwound top-down, like Escs). Each `close()` is individually try/caught —
 * one failing family must not strand the rest open. Entries are removed
 * BEFORE their close runs, so the same tick never double-closes a layer
 * whose `close()` synchronously re-enters the registry. Returns the number
 * of closes that completed without throwing.
 */
export function dismissBodyLayers(scope: BodyLayerScope): number {
  const targets = registry.entries.filter((entry) => entry.scope === scope)
  let closed = 0
  for (let i = targets.length - 1; i >= 0; i--) {
    const entry = targets[i]
    if (!entry) continue
    const index = registry.entries.indexOf(entry)
    if (index !== -1) registry.entries.splice(index, 1)
    try {
      entry.close()
      closed++
    } catch {
      // A throwing close must not block the remaining layers (the React
      // binding still unregisters through its own cleanup afterwards).
    }
  }
  return closed
}

/** Snapshot of the live registrations — no argument = every scope. */
export function listBodyLayers(scope?: BodyLayerScope): readonly BodyLayerEntry[] {
  if (scope === undefined) return [...registry.entries]
  return registry.entries.filter((entry) => entry.scope === scope)
}

/** Test isolation: wipe the module singleton (registries survive between
 * bun test files only within one process — component tests reset here). */
export function resetBodyLayersForTests(): void {
  registry.entries = []
  registry.nextId = 1
}
