/**
 * use_tool Invocation Unwrapping (POO-356 Plan A Step 3a)
 *
 * The dispatcher entry `mcp__session__use_tool({ name, arguments })` is a
 * ENVELOPE around a real session tool. Every consumer that needs to see the
 * real inner tool — permission-mode classification, the pre-tool-use
 * pipeline, the executor, the UI event adapter — unwraps through this ONE
 * pure helper so the acceptance rules cannot drift between layers:
 *
 * - `input` must be a plain object (arrays, strings, null rejected).
 * - `name` must be a non-empty string; an optional `mcp__session__` prefix is
 *   stripped (bare and prefixed forms are the same tool, matching
 *   `canonicalLoadToolsName`).
 * - `use_tool` / `load_tools` are REJECTED as inner names — a dispatcher may
 *   never dispatch into itself (recursion guard: this is what bounds any
 *   recursive permission evaluation).
 * - `!isKnownSessionTool(bare)` is REJECTED — native Pi tools (Read, Bash)
 *   and external MCP tools (mcp__<source>__*) are not dispatchable; callers
 *   supply the predicate so visibility rules stay with the caller.
 * - `arguments` defaults to `{}` and must be a plain object when present —
 *   JSON strings (the classic model mistake), arrays and null are rejected
 *   WITHOUT ever being JSON.parse'd, mirroring the spike's no-silent-parse
 *   contract.
 *
 * All rejection messages are model-facing guidance mirroring the validated
 * POO-355 dispatcher spike wording (without the transport-specific `[ERROR]`
 * prefix, which callers add per surface).
 */

import { SESSION_TOOL_NAME_PREFIX } from './handlers/load-tools.ts';

/** Bare names a use_tool dispatch may NEVER target (recursion guard). */
const RECURSIVE_DISPATCH_TARGETS: ReadonlySet<string> = new Set(['use_tool', 'load_tools']);

export type UseToolUnwrapResult =
  | { ok: true; bareName: string; args: Record<string, unknown> }
  | {
    ok: false;
    reason: 'invalid-input' | 'invalid-name' | 'recursive' | 'not-session-tool' | 'invalid-arguments';
    message: string;
  };

/** Structural check: a plain JSON object (not an array, not null). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Unwrap a `mcp__session__use_tool` invocation into its inner session tool.
 *
 * @param input - the raw use_tool arguments (`{ name, arguments }`)
 * @param isKnownSessionTool - predicate over a BARE session tool name; only
 *   names it accepts can be dispatched.
 */
export function unwrapUseToolInvocation(
  input: unknown,
  isKnownSessionTool: (bareName: string) => boolean,
): UseToolUnwrapResult {
  const nameRequirement =
    'mcp__session__use_tool requires a JSON object input with a string "name" — the exact session tool name from <tool_catalog> (bare like "mermaid_validate" or prefixed like "mcp__session__mermaid_validate").';

  if (!isPlainObject(input)) {
    return { ok: false, reason: 'invalid-input', message: nameRequirement };
  }

  const rawName = input.name;
  if (typeof rawName !== 'string' || rawName.trim().length === 0) {
    return { ok: false, reason: 'invalid-name', message: nameRequirement };
  }

  const trimmed = rawName.trim();
  const bare = trimmed.startsWith(SESSION_TOOL_NAME_PREFIX)
    ? trimmed.slice(SESSION_TOOL_NAME_PREFIX.length)
    : trimmed;
  if (bare.length === 0) {
    return { ok: false, reason: 'invalid-name', message: nameRequirement };
  }

  // Recursion guard — also what bounds any recursive permission evaluation:
  // the inner name can never be use_tool (or load_tools) again.
  if (RECURSIVE_DISPATCH_TARGETS.has(bare)) {
    return {
      ok: false,
      reason: 'recursive',
      message: `Recursive dispatcher call rejected: "${bare}" must not be invoked via mcp__session__use_tool.`,
    };
  }

  if (!isKnownSessionTool(bare)) {
    return {
      ok: false,
      reason: 'not-session-tool',
      message: `"${rawName}" is not an available session tool here. Check the exact names in the <tool_catalog> block (or your native tool list).`,
    };
  }

  const rawArgs = input.arguments;
  if (rawArgs === undefined) {
    return { ok: true, bareName: bare, args: {} };
  }
  if (!isPlainObject(rawArgs)) {
    // Never JSON.parse a stringified payload — the model must re-send a real
    // object (measures real schema compliance, spike contract).
    const sentKind = Array.isArray(rawArgs)
      ? 'a JSON array'
      : rawArgs === null
        ? 'null'
        : typeof rawArgs === 'string'
          ? 'a JSON string'
          : `a ${typeof rawArgs} value`;
    return {
      ok: false,
      reason: 'invalid-arguments',
      message: `mcp__session__use_tool "arguments" must be a JSON OBJECT matching the target tool schema — you sent ${sentKind}. Re-send with a proper object for "${bare}".`,
    };
  }

  return { ok: true, bareName: bare, args: rawArgs };
}
