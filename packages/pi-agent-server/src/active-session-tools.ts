/**
 * Active session-tool registry write for the pi-agent-server subprocess.
 *
 * The interceptor's request-header filter reads a tri-state registry (see
 * packages/shared/src/pi-context-registry.ts — a side-effect-free module; this
 * package must never import unified-network-interceptor.ts, whose module top
 * level installs a global fetch proxy). This module owns the subprocess-side
 * write policy for a `prompt` message and lives apart from session-server.ts
 * so tests can exercise it without starting the server (session-server.ts runs
 * main() at module load).
 */

import { clearActiveSessionTools, mergeActiveSessionTools, setActiveSessionTools } from '../../shared/src/pi-context-registry.ts';

/**
 * Synchronously apply a `prompt` message's `activeSessionTools` field to the
 * registry. MUST run before the first `await` of a prompt turn so the registry
 * is settled before that turn's first model request is assembled.
 *
 * - Field present (an array): set the registry to that resident set together
 *   with the session-scope registered tool names. Names absent from the
 *   registered list are inert at filter time — the filter only ever drops
 *   tools that appear in the registered list.
 * - Field absent: clear the registry back to "unset" (no filtering), the same
 *   state every pre-U2a code path effectively ran in.
 */
export function applyPromptActiveSessionTools(
  activeSessionTools: readonly string[] | undefined,
  registeredSessionToolNames: readonly string[],
): void {
  if (Array.isArray(activeSessionTools)) {
    setActiveSessionTools(activeSessionTools, registeredSessionToolNames);
  } else {
    clearActiveSessionTools();
  }
}

/**
 * POO-349 U2b: synchronously merge a `tool_execute_response` message's
 * `activeSessionTools` field into the registry. MUST run inside the pending
 * guard and BEFORE `pending.resolve(...)` so the newly loaded tools are
 * already in the resident set when the model's next request of this turn is
 * assembled (the load_tools result and the registry write land atomically).
 *
 * - Field present and non-empty (an array): non-string and empty-string
 *   elements are dropped first (POO-349 review item 7 — a malformed element
 *   must never reach the registry); if anything valid remains, the names are
 *   tail-appended into the active set via mergeActiveSessionTools (never
 *   reorders existing entries).
 * - Field absent, empty, not an array, or containing nothing valid: no-op. A
 *   late/garbage response must never clear the registry and never open
 *   filtering from the unset state.
 *
 * Returns whether the registry changed.
 */
export function applyToolResponseActiveSessionTools(
  activeSessionTools: unknown,
  registeredSessionToolNames: readonly string[],
): boolean {
  if (!Array.isArray(activeSessionTools)) {
    return false;
  }
  const validNames = activeSessionTools.filter(
    (name): name is string => typeof name === 'string' && name.length > 0,
  );
  if (validNames.length === 0) {
    return false;
  }
  return mergeActiveSessionTools(validNames, registeredSessionToolNames);
}
