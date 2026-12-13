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

import { clearActiveSessionTools, setActiveSessionTools } from '../../shared/src/pi-context-registry.ts';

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
