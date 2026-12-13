import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyPromptActiveSessionTools, applyToolResponseActiveSessionTools } from './active-session-tools.ts';
import {
  clearActiveSessionTools,
  filterSessionToolsInBody,
  getActiveSessionToolFilterState,
  setActiveSessionTools,
} from '../../shared/src/pi-context-registry.ts';

// POO-348 U2a — subprocess-side write policy for the interceptor's session-tool
// registry. The pure helper is tested directly; the session-server.ts wiring
// (handleAdmittedPrompt before its first await, handleInit reset) is asserted
// structurally against the source, because session-server.ts runs main() at
// module load and cannot be imported by a test.

const SESSION_SERVER_SOURCE = readFileSync(join(import.meta.dir, 'session-server.ts'), 'utf-8');

/** Extract the source of a top-level function up to the next declaration. */
function extractFunctionSource(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = source.slice(start + signature.length);
  let end = rest.length;
  for (const marker of ['\nasync function ', '\nfunction ', '\nconst ', '\n// ====']) {
    const index = rest.indexOf(marker);
    if (index > 0) end = Math.min(end, index);
  }
  // Drop line comments so comment prose can't be mistaken for code tokens
  // (e.g. the word "await" inside an explanatory comment).
  return rest
    .slice(0, end)
    .split('\n')
    .map(line => {
      const commentIndex = line.indexOf('//');
      return commentIndex >= 0 ? line.slice(0, commentIndex) : line;
    })
    .join('\n');
}

afterEach(() => {
  clearActiveSessionTools();
});

describe('applyPromptActiveSessionTools (prompt message registry write)', () => {
  it('prompt with activeSessionTools sets the registry with deduplicated active and registered lists', () => {
    applyPromptActiveSessionTools(['ctx_a', 'ctx_a', 'ctx_b'], ['ctx_a', 'ctx_b', 'ctx_c']);

    expect(getActiveSessionToolFilterState()).toEqual({
      active: ['ctx_a', 'ctx_b'],
      registered: ['ctx_a', 'ctx_b', 'ctx_c'],
    });
  });

  it('prompt without the field clears the registry back to unset', () => {
    applyPromptActiveSessionTools(['ctx_a'], ['ctx_a']);
    expect(getActiveSessionToolFilterState()).not.toBeNull();

    applyPromptActiveSessionTools(undefined, ['ctx_a']);
    expect(getActiveSessionToolFilterState()).toBeNull();
  });

  it('names absent from the session registered list are inert at filter time', () => {
    // The host sent a resident set mentioning a name the subprocess never
    // registered as session-scoped; the filter must neither keep nor drop
    // extra tools because of it — only the explicit registered list counts.
    applyPromptActiveSessionTools(['ctx_unknown'], ['ctx_known']);
    const known = { name: 'ctx_known', input_schema: { type: 'object' } };
    const poolToolFromSourceNamedSession = { name: 'mcp__session__external_op', input_schema: { type: 'object' } };
    const body: Record<string, unknown> = { tools: [known, poolToolFromSourceNamedSession] };

    filterSessionToolsInBody(body, tool => (tool as { name?: string }).name);

    // ctx_known is registered but not in the active set → dropped; the pool
    // tool is not in the registered list → kept despite its mcp__session__ name.
    expect((body.tools as Array<{ name?: string }>).map(t => t.name))
      .toEqual(['mcp__session__external_op']);
  });

  it('repeated prompts replace the active set wholesale', () => {
    applyPromptActiveSessionTools(['ctx_a'], ['ctx_a', 'ctx_b']);
    applyPromptActiveSessionTools(['ctx_b'], ['ctx_a', 'ctx_b']);
    expect(getActiveSessionToolFilterState()).toEqual({
      active: ['ctx_b'],
      registered: ['ctx_a', 'ctx_b'],
    });
  });
});

describe('applyToolResponseActiveSessionTools (tool_execute_response registry merge, POO-349 U2b)', () => {
  it('appends newly activated tools to the existing active set (union, tail-append)', () => {
    applyPromptActiveSessionTools(['ctx_a'], ['ctx_a', 'ctx_b', 'ctx_c']);

    expect(applyToolResponseActiveSessionTools(['ctx_b', 'ctx_a', 'ctx_c'], ['ctx_a', 'ctx_b', 'ctx_c'])).toBe(true);
    expect(getActiveSessionToolFilterState()).toEqual({
      active: ['ctx_a', 'ctx_b', 'ctx_c'],
      registered: ['ctx_a', 'ctx_b', 'ctx_c'],
    });
  });

  it('interleaved (parallel) responses merge into a deterministic union without clobbering each other', () => {
    applyPromptActiveSessionTools(['ctx_a'], ['ctx_a', 'ctx_b', 'ctx_c']);

    // Two parallel load_tools completions land out of order — the second
    // arrives "first". Each merge only appends its own new names; neither
    // replaces the set wholesale.
    expect(applyToolResponseActiveSessionTools(['ctx_c'], ['ctx_a', 'ctx_b', 'ctx_c'])).toBe(true);
    expect(getActiveSessionToolFilterState()!.active).toEqual(['ctx_a', 'ctx_c']);
    expect(applyToolResponseActiveSessionTools(['ctx_b', 'ctx_c'], ['ctx_a', 'ctx_b', 'ctx_c'])).toBe(true);
    expect(getActiveSessionToolFilterState()!.active).toEqual(['ctx_a', 'ctx_c', 'ctx_b']);
  });

  it('is a no-op in the unset state — a late response must never open filtering', () => {
    expect(getActiveSessionToolFilterState()).toBeNull();
    expect(applyToolResponseActiveSessionTools(['ctx_a'], ['ctx_a'])).toBe(false);
    expect(getActiveSessionToolFilterState()).toBeNull();
  });

  it('is a no-op for a missing field, an empty array, and a non-array value', () => {
    applyPromptActiveSessionTools(['ctx_a'], ['ctx_a']);

    expect(applyToolResponseActiveSessionTools(undefined, ['ctx_a'])).toBe(false);
    expect(applyToolResponseActiveSessionTools([], ['ctx_a'])).toBe(false);
    expect(applyToolResponseActiveSessionTools('ctx_a', ['ctx_a'])).toBe(false);
    expect(applyToolResponseActiveSessionTools(null, ['ctx_a'])).toBe(false);
    expect(getActiveSessionToolFilterState()).toEqual({
      active: ['ctx_a'],
      registered: ['ctx_a'],
    });
  });
});

describe('session-server wiring (structural, source-level)', () => {
  it('handleAdmittedPrompt writes the registry before its first await', () => {
    const body = extractFunctionSource(SESSION_SERVER_SOURCE, 'async function handleAdmittedPrompt(');

    const applyIndex = body.indexOf('applyPromptActiveSessionTools(msg.activeSessionTools');
    expect(applyIndex).toBeGreaterThanOrEqual(0);

    const firstAwaitIndex = body.indexOf('await ');
    expect(firstAwaitIndex).toBeGreaterThanOrEqual(0);
    expect(applyIndex).toBeLessThan(firstAwaitIndex);

    // It is the very first statement of the admitted-prompt handler.
    expect(applyIndex).toBeLessThan(body.indexOf('currentUserMessage'));
  });

  it('handleToolExecuteResponse merges activeSessionTools inside the pending guard and before pending.resolve', () => {
    const body = extractFunctionSource(SESSION_SERVER_SOURCE, 'function handleToolExecuteResponse(');

    const guardIndex = body.indexOf('const pending = pendingToolExecutions.get(msg.requestId)');
    const applyIndex = body.indexOf('applyToolResponseActiveSessionTools(msg.activeSessionTools');
    const resolveIndex = body.indexOf('pending.resolve(msg.result)');

    // All three load-bearing statements are present...
    expect(guardIndex).toBeGreaterThanOrEqual(0);
    expect(applyIndex).toBeGreaterThanOrEqual(0);
    expect(resolveIndex).toBeGreaterThanOrEqual(0);
    // ...the merge runs only after the pending guard (late responses after an
    // abort can never touch the registry)...
    expect(applyIndex).toBeGreaterThan(guardIndex);
    expect(body.indexOf('if (pending)')).toBeGreaterThanOrEqual(0);
    expect(applyIndex).toBeGreaterThan(body.indexOf('if (pending)'));
    // ...and it is atomic with the resolve: the registry already carries the
    // newly loaded tools when the awaiting tool call continues this turn.
    expect(applyIndex).toBeLessThan(resolveIndex);
  });

  it('the tool_execute_response message type declares the optional activeSessionTools field', () => {
    expect(SESSION_SERVER_SOURCE).toContain("'tool_execute_response'; requestId: string; result: { content: string; isError: boolean }; activeSessionTools?: string[]");
  });

  it('handleInit resets the registry to unset', () => {
    // Functional half: the exact primitive handleInit calls returns to unset.
    setActiveSessionTools(['ctx_a'], ['ctx_a']);
    expect(getActiveSessionToolFilterState()).not.toBeNull();
    clearActiveSessionTools();
    expect(getActiveSessionToolFilterState()).toBeNull();

    // Wiring half: handleInit's source actually performs that call.
    const handleInitBody = extractFunctionSource(SESSION_SERVER_SOURCE, 'async function handleInit(');
    expect(handleInitBody).toContain('clearActiveSessionTools()');
  });

  it('the subprocess imports the pure registry module, not the interceptor', () => {
    expect(SESSION_SERVER_SOURCE).toContain("from '../../shared/src/pi-context-registry.ts'");
    // No import edge into the fetch-patching module (mentions in comments are fine).
    expect(SESSION_SERVER_SOURCE).not.toMatch(/from\s*['"][^'"]*unified-network-interceptor/);
    expect(SESSION_SERVER_SOURCE).not.toMatch(/import\s*\(\s*['"][^'"]*unified-network-interceptor/);
  });

  it('the prompt message type declares the optional activeSessionTools field', () => {
    expect(SESSION_SERVER_SOURCE).toContain('activeSessionTools?: string[]');
  });
});
