/**
 * Pure Pi context registry for session-tool request-header filtering (POO-348 U2a).
 *
 * This module MUST stay free of module-load side effects: it is imported by the
 * pi-agent-server subprocess (which must never load the fetch-patching
 * interceptor or the log-directory-creating interceptor-common.ts) and by its
 * unit tests. No fs access, no console logging, no fetch patching — only
 * globalThis state and pure helpers.
 *
 * Registry semantics (tri-state):
 * - unset (no state): no filtering at all. The default for every code path
 *   that never calls setActiveSessionTools, so existing requests are
 *   byte-for-byte unchanged.
 * - set with an empty active set: every tool in the registered session-scope
 *   list is dropped from request headers.
 * - set with a non-empty active set: only those session-scope tools are kept.
 *
 * The registered list is the EXPLICIT set of session-scope tool names — the
 * filter never infers session scope from a name prefix such as `mcp__session__`
 * (a pool tool from a source literally named "session" would otherwise be
 * misclassified).
 *
 * State hangs off globalThis under a Symbol.for key so independently bundled
 * copies of this module (the interceptor bundle preloaded into SDK subprocess
 * code vs. the pi-agent-server subprocess bundle) share one registry instance
 * within the same process.
 */

export type InterceptorAdapterName = 'anthropic' | 'openai' | 'openai-responses';

/** Filter state: the resident (active) set plus the session-scope registered list. */
export interface ActiveSessionToolFilterState {
  active: readonly string[];
  registered: readonly string[];
}

const ACTIVE_SESSION_TOOLS = Symbol.for('polo.pi.activeSessionTools');

type GlobalWithRegistry = typeof globalThis & {
  [ACTIVE_SESSION_TOOLS]?: ActiveSessionToolFilterState | null;
};

function readState(): ActiveSessionToolFilterState | null {
  return (globalThis as GlobalWithRegistry)[ACTIVE_SESSION_TOOLS] ?? null;
}

function dedupe(names: readonly string[]): string[] {
  return [...new Set(names)];
}

/**
 * Write the registry.
 *
 * - `active === null`: delete the state (back to "unset" — no filtering).
 * - otherwise: store `{ active, registered }`, both deduplicated. When
 *   `registeredSessionTools` is omitted, the previously stored registered list
 *   is kept (empty if the registry was unset).
 */
export function setActiveSessionTools(
  active: readonly string[] | null,
  registeredSessionTools?: readonly string[],
): void {
  if (active === null) {
    delete (globalThis as GlobalWithRegistry)[ACTIVE_SESSION_TOOLS];
    return;
  }
  const previous = readState();
  const registered = dedupe(registeredSessionTools ?? previous?.registered ?? []);
  (globalThis as GlobalWithRegistry)[ACTIVE_SESSION_TOOLS] = Object.freeze({
    active: Object.freeze(dedupe(active)),
    registered: Object.freeze(registered),
  });
}

/** Read the registry. Returns null when unset. */
export function getActiveSessionToolFilterState(): Readonly<ActiveSessionToolFilterState> | null {
  return readState();
}

/**
 * POO-349 U2b: atomically append newly activated session tools to the
 * registry's active set (tail-append, order-preserving).
 *
 * - Registry unset: NO-OP and returns false — a tool-result notification must
 *   never flip the "unset" (filtering disabled) state into "set".
 * - Otherwise: names from `additionalActive` that are not already active are
 *   appended STRICTLY at the end of `previous.active` (existing indices never
 *   move — this is what keeps the filtered request-header tail stable across
 *   turns). `registered` becomes `registeredSessionTools` when provided
 *   (deduplicated), else the previously stored list.
 *
 * Returns true when something changed (new activations or a registered-list
 * change), false when the call was a no-op.
 */
export function mergeActiveSessionTools(
  additionalActive: readonly string[],
  registeredSessionTools?: readonly string[],
): boolean {
  const previous = readState();
  if (!previous) return false;

  const existingActive = new Set(previous.active);
  const appended: string[] = [];
  for (const name of additionalActive) {
    if (!existingActive.has(name)) {
      appended.push(name);
      existingActive.add(name);
    }
  }

  const nextRegistered = dedupe(registeredSessionTools ?? previous.registered);
  const previousRegisteredSet = new Set(previous.registered);
  const registeredChanged = nextRegistered.length !== previous.registered.length
    || nextRegistered.some(name => !previousRegisteredSet.has(name));

  if (appended.length === 0 && !registeredChanged) return false;

  setActiveSessionTools([...previous.active, ...appended], nextRegistered);
  return true;
}

/** Equivalent to setActiveSessionTools(null). */
export function clearActiveSessionTools(): void {
  setActiveSessionTools(null);
}

/**
 * Map Pi API hint to adapter name. Lives here (not in the interceptor) so the
 * host subprocess can answer "would the interceptor handle this API?" without
 * loading the fetch-patching module. Mapping must stay in sync with the
 * interceptor's adapter set.
 */
export function resolveAdapterNameFromPiApiHint(piApiHint?: string): InterceptorAdapterName | undefined {
  if (!piApiHint) return undefined;
  if (piApiHint === 'anthropic-messages') return 'anthropic';
  if (piApiHint === 'openai-completions') return 'openai';
  if (piApiHint === 'openai-responses' || piApiHint === 'azure-openai-responses' || piApiHint === 'openai-codex-responses') {
    return 'openai-responses';
  }
  return undefined;
}

/** Whether the interceptor would handle a Pi API (i.e. it maps to an adapter). */
export function isPiApiSupportedByInterceptor(api?: string): boolean {
  return resolveAdapterNameFromPiApiHint(api) !== undefined;
}

/**
 * Filter `body.tools` in place per the registry (POO-348 U2a, reordered by
 * POO-349 U2b).
 *
 * - Registry unset: no-op (the body is returned untouched, same references).
 * - `body.tools` missing, not an array, or already empty: no-op.
 * - Partition rule (state set):
 *   1. `nonSessionKept` — tools NOT in the registered session-scope list
 *      (file, web, document tools and ALL pool tools, even names starting
 *      with `mcp__session__`), in their original relative order.
 *   2. `activeSessionKept` — registered session tools that are in the active
 *      set, taken STRICTLY in `state.active` order. `mergeActiveSessionTools`
 *      appends new activations at the tail of `state.active`, so a tool
 *      loaded mid-session is appended AFTER the previously active session
 *      tools and the pre-existing header tail never changes index.
 *   The kept array is `[...nonSessionKept, ...activeSessionKept]`. There is
 *   deliberately NO "nothing dropped" early return: even when every
 *   registered session tool is already active, the array is rebuilt in this
 *   order so activating the last session tool does not let the order snap
 *   back to the original interleaved layout mid-session.
 * - All tools filtered away (only possible when the array was non-empty):
 *   delete `body.tools` entirely instead of leaving `tools: []`, and delete
 *   `body.tool_choice` with it. An array that was already `[]` before
 *   filtering is left untouched.
 * - Cache-breakpoint migration (STRICT single-breakpoint invariant): pi-ai
 *   puts the prompt-cache breakpoint (`cache_control`) on the LAST tool
 *   object, and Anthropic OAuth endpoints reject bodies with more than 4 of
 *   them — so the filtered body must carry exactly one tool-level breakpoint.
 *   When the original last tool carried `cache_control` but does NOT end up
 *   last in the kept array (it was either filtered away or a newly appended
 *   session tool now sits after it):
 *   1. if the original carrier is still in the kept array, that slot is
 *      shallow-copied and its `cache_control` removed (the original object is
 *      never mutated);
 *   2. the NEW last tool is then given the breakpoint (shallow copy with a
 *      CLONE of the original `cache_control`, so a later in-place TTL upgrade
 *      cannot bleed into the original object) — unless it already carries one.
 */
export function filterSessionToolsInBody(
  body: Record<string, unknown>,
  getToolName: (tool: unknown) => string | undefined,
): void {
  const state = readState();
  if (!state) return;

  const tools = body.tools;
  if (!Array.isArray(tools) || tools.length === 0) return;

  const registered = new Set(state.registered);

  // Partition: non-session tools keep their original relative order;
  // registered session tools are indexed by name so they can be re-emitted
  // strictly in the registry's active order below.
  const nonSessionKept: unknown[] = [];
  const sessionToolsByName = new Map<string, unknown>();
  for (const tool of tools) {
    const name = getToolName(tool);
    if (name !== undefined && registered.has(name)) {
      sessionToolsByName.set(name, tool);
    } else {
      nonSessionKept.push(tool);
    }
  }

  const activeSessionKept: unknown[] = [];
  for (const name of state.active) {
    const tool = sessionToolsByName.get(name);
    if (tool !== undefined) {
      activeSessionKept.push(tool);
    }
  }

  const kept = [...nonSessionKept, ...activeSessionKept];

  if (kept.length === 0) {
    delete body.tools;
    delete body.tool_choice;
    return;
  }

  const originalLast = tools[tools.length - 1];
  const originalCacheControl =
    originalLast !== null && typeof originalLast === 'object'
      ? (originalLast as Record<string, unknown>).cache_control
      : undefined;

  if (originalCacheControl !== undefined) {
    const lastKept = kept[kept.length - 1];
    if (lastKept !== originalLast) {
      // The breakpoint carrier no longer ends the array. Step 1: strip its
      // breakpoint where it now sits (a pool tool that used to be last and is
      // now ahead of appended session tools) — shallow copy, original intact.
      const carrierIndex = kept.indexOf(originalLast);
      if (carrierIndex >= 0) {
        const stripped = { ...(kept[carrierIndex] as Record<string, unknown>) };
        delete stripped.cache_control;
        kept[carrierIndex] = stripped;
      }
      // Step 2: the new last tool carries the (cloned) breakpoint — unless it
      // already has one of its own.
      const newLastIndex = kept.length - 1;
      const newLast = kept[newLastIndex];
      if (newLast !== null && typeof newLast === 'object'
        && (newLast as Record<string, unknown>).cache_control === undefined) {
        const clonedCacheControl =
          originalCacheControl !== null && typeof originalCacheControl === 'object'
            ? { ...(originalCacheControl as Record<string, unknown>) }
            : originalCacheControl;
        kept[newLastIndex] = {
          ...(newLast as Record<string, unknown>),
          cache_control: clonedCacheControl,
        };
      }
    }
  }

  body.tools = kept;
}
