/**
 * Proxy Tool Registry (pi-agent-server subprocess)
 *
 * Maintains proxy tool definitions from the main process in two separate
 * scopes with explicit semantics:
 *
 * - `session` — REPLACED wholesale on every registration. The main process
 *   always sends the complete session-tool set; anything omitted (e.g.
 *   `request_user_input` on messaging/automation/headless turns) is removed.
 *   This is what makes the per-turn invocation-source capability bit
 *   fail-closed on the Pi path.
 * - `pool` — REPLACED wholesale as well (POO-639 D1). The only production
 *   sender (pi-agent.ts registerPoolToolsWithSubprocess) always sends the
 *   complete pool set derived from the McpClientPool, so omission IS
 *   removal: a disconnect, an expiry, or a user disabling the last source
 *   sends an EMPTY pool set, and the pool scope must actually clear — the
 *   old merge-by-name semantics never removed anything and kept "ghost"
 *   source tools alive on the Pi path forever.
 *
 * The effective tool list is the union of both scopes. Any mutation flags
 * `toolsChanged` so `handlePrompt` recreates the Pi session before the next
 * turn picks up the new set.
 */

export interface ProxyToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type ProxyToolScope = 'session' | 'pool';

export class ProxyToolRegistry {
  private sessionTools: ProxyToolDef[] = [];
  private poolTools: ProxyToolDef[] = [];
  private defs: ProxyToolDef[] = [];
  private changed = false;

  /**
   * Register tools for a scope. BOTH scopes replace the scope's tool set
   * (POO-639 D1): the sender owns the complete set for its domain, and an
   * empty pool set clears every source tool. Returns the number of
   * effective tools.
   */
  register(scope: ProxyToolScope, tools: ProxyToolDef[]): number {
    // Explicit replace in BOTH domains: the sender owns the complete set
    // for its scope; for `pool` an empty set means "all source tools gone"
    // and must actually remove them (merge-by-name would keep ghosts).
    if (scope === 'session') {
      this.sessionTools = [...tools];
    } else {
      this.poolTools = [...tools];
    }
    this.rebuild();
    return this.defs.length;
  }

  private rebuild(): void {
    const next = [...this.sessionTools, ...this.poolTools];
    const prev = this.defs;
    // A same-name tool whose description/schema was UPDATED must also count
    // as a change — otherwise handlePrompt keeps the stale Pi session and the
    // old schema survives until an unrelated name-level change happens.
    const shapeChanged = next.length !== prev.length
      || next.some((t, i) =>
        t.name !== prev[i]?.name
        || t.description !== prev[i]?.description
        || JSON.stringify(t.inputSchema) !== JSON.stringify(prev[i]?.inputSchema));
    if (shapeChanged) {
      this.changed = true;
    }
    this.defs = next;
  }

  /** Effective proxy tool definitions (session + pool). */
  get tools(): ProxyToolDef[] {
    return this.defs;
  }

  /**
   * Read-only snapshot of the session-scope tool names (pool tools excluded).
   * Returns a fresh array; mutating it does not affect the registry. Consumed
   * by the active-session-tools registry write (POO-348 U2a): the interceptor's
   * request-header filter only drops tools that appear in this explicit list,
   * never by name prefix.
   */
  get sessionToolNames(): string[] {
    return this.sessionTools.map(t => t.name);
  }

  /** Whether the effective set changed since the last consume. */
  get toolsChanged(): boolean {
    return this.changed;
  }

  /** Clear the changed flag (after the Pi session has been recreated). */
  markConsumed(): void {
    this.changed = false;
  }

  has(name: string): boolean {
    return this.defs.some(t => t.name === name);
  }
}
