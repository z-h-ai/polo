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
 * Filter `body.tools` in place per the registry.
 *
 * - Registry unset: no-op (the body is returned untouched, same references).
 * - `body.tools` missing, not an array, or already empty: no-op.
 * - Drop rule: a tool whose name is in the registered session-scope list AND
 *   not in the active set is dropped. Everything else is kept — file, web,
 *   document tools and ALL pool tools (even names starting with
 *   `mcp__session__`), because only the explicit registered list counts.
 * - Nothing dropped: no-op (the original array object is kept).
 * - All tools dropped (only possible when the array was non-empty): delete
 *   `body.tools` entirely instead of leaving `tools: []`, and delete
 *   `body.tool_choice` with it. An array that was already `[]` before
 *   filtering is left untouched.
 * - Cache-breakpoint migration: pi-ai puts the prompt-cache breakpoint
 *   (`cache_control`) on the LAST tool object. If that tool was dropped, the
 *   breakpoint would vanish and every subsequent request would re-send the
 *   whole header as an uncached prefix. So when the dropped last tool carried
 *   `cache_control`, the kept array is non-empty, and the new last tool has no
 *   `cache_control` of its own, the new last tool is shallow-copied with the
 *   dropped breakpoint attached (original tool objects outside the new array
 *   are never mutated; other array elements keep their original references).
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
  const active = new Set(state.active);

  const kept: unknown[] = [];
  let droppedCount = 0;
  let droppedLastToolCacheControl: unknown;

  for (let index = 0; index < tools.length; index++) {
    const tool = tools[index];
    const name = getToolName(tool);
    if (name === undefined || !registered.has(name) || active.has(name)) {
      kept.push(tool);
      continue;
    }
    droppedCount++;
    if (index === tools.length - 1 && tool !== null && typeof tool === 'object') {
      droppedLastToolCacheControl = (tool as Record<string, unknown>).cache_control;
    }
  }

  if (droppedCount === 0) return;

  if (kept.length === 0) {
    delete body.tools;
    delete body.tool_choice;
    return;
  }

  if (droppedLastToolCacheControl !== undefined) {
    const lastKeptIndex = kept.length - 1;
    const lastKept = kept[lastKeptIndex];
    if (lastKept !== null && typeof lastKept === 'object'
      && (lastKept as Record<string, unknown>).cache_control === undefined) {
      const clonedCacheControl =
        droppedLastToolCacheControl !== null && typeof droppedLastToolCacheControl === 'object'
          ? { ...(droppedLastToolCacheControl as Record<string, unknown>) }
          : droppedLastToolCacheControl;
      kept[lastKeptIndex] = {
        ...(lastKept as Record<string, unknown>),
        cache_control: clonedCacheControl,
      };
    }
  }

  body.tools = kept;
}
