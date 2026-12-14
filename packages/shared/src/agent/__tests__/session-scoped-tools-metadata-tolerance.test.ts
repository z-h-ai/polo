/**
 * POO-361 — registryTool metadata tolerance on the Claude backend.
 *
 * The Claude SDK validates tool arguments INSIDE tool() with the zod schema
 * built from the raw shape — on a validation failure the handler below never
 * runs, so the plain-spelling UI metadata keys (`displayName` / `intent`)
 * must be allowed through AT THE SHAPE LEVEL. The handler then strips the
 * undeclared metadata keys before the canonical session-tools-core handler,
 * which must only ever see business args.
 *
 * Focused test: the SDK's `tool()` is mocked to CAPTURE what registryTool
 * hands it (shape + handler); everything else in the SDK stays real. No
 * network, no subprocess.
 */
import { describe, expect, it, beforeEach, afterEach, mock } from 'bun:test';

const sdk = await import('@anthropic-ai/claude-agent-sdk');

// Captures every registryTool() call: the widened raw shape + the SDK handler.
const capturedTools: Array<{
  name: string;
  shape: Record<string, unknown>;
  handler: (args: Record<string, unknown>, extra?: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;
}> = [];

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  tool: (
    name: string,
    _description: string,
    inputSchema: Record<string, unknown>,
    handler: (args: Record<string, unknown>, extra?: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>,
  ) => {
    capturedTools.push({ name, shape: inputSchema, handler });
    return { name, inputSchema, handler };
  },
}));

const { getSessionScopedTools, invalidateAllSessionToolsCaches } = await import('../session-scoped-tools.ts');
const { registerSessionScopedToolCallbacks, unregisterSessionScopedToolCallbacks } = await import('../session-scoped-tool-callback-registry.ts');
// The canonical (UNwidened) shape + the v3 metadata entries, for identity checks.
const { SESSION_TOOL_REGISTRY, POLO_AI_METADATA_SHAPE_ENTRIES } = await import('@polo-ai/session-tools-core');

const SESSION_ID = 'poo361-claude-metadata';

function sessionInfo(id: string) {
  return {
    id,
    name: 'n',
    labels: [],
    status: 'active',
    permissionMode: 'ask',
    createdAt: 0,
    isActive: true,
  };
}

function findCaptured(name: string) {
  const tool = capturedTools.find(t => t.name === name);
  expect(tool).toBeDefined();
  return tool!;
}

describe('POO-361 registryTool metadata tolerance (Claude backend)', () => {
  beforeEach(() => {
    invalidateAllSessionToolsCaches();
    capturedTools.length = 0;
    unregisterSessionScopedToolCallbacks(SESSION_ID);
  });

  afterEach(() => {
    unregisterSessionScopedToolCallbacks(SESSION_ID);
    invalidateAllSessionToolsCaches();
  });

  it('widens the raw shape ONCE per tool with the undeclared metadata keys; business keys survive untouched', () => {
    registerSessionScopedToolCallbacks(SESSION_ID, { getSessionInfoFn: (sid?: string) => sessionInfo(sid ?? SESSION_ID) }, 'poo361-owner');

    const server = getSessionScopedTools(SESSION_ID, '/tmp/poo361-workspace', 'poo361-ws');
    void server;

    const captured = findCaptured('get_session_info');
    const canonicalShape = SESSION_TOOL_REGISTRY.get('get_session_info')!.inputSchema.shape as Record<string, unknown>;

    // Every canonical business key keeps its ORIGINAL zod entry (same object).
    for (const [key, entry] of Object.entries(canonicalShape)) {
      expect(captured.shape[key]).toBe(entry);
    }
    // The four metadata keys were ADDED to the shape (none are declared)…
    for (const key of ['_displayName', '_intent', 'displayName', 'intent']) {
      expect(captured.shape[key]).toBe(POLO_AI_METADATA_SHAPE_ENTRIES[key]);
    }
    // …and the added entries are value-agnostic (z.unknown) — metadata
    // VALUES are display-only and were tolerated in any shape before
    // POO-361 (the SDK's strip mode dropped malformed ones silently); a
    // string-only entry would newly reject `intent: 42` / `_intent: null`
    // at schema level, before the tolerant parse could strip them
    // (review finding, 2026-12-14).
    for (const key of ['_displayName', '_intent', 'displayName', 'intent']) {
      const entry = POLO_AI_METADATA_SHAPE_ENTRIES[key]!;
      expect(entry.safeParse('any string').success).toBe(true);
      expect(entry.safeParse(42).success).toBe(true);
      expect(entry.safeParse(null).success).toBe(true);
      expect(entry.safeParse(undefined).success).toBe(true);
    }
  });

  it('plain-spelling metadata keys pass the SDK-level validation AND the handler receives ONLY business args', async () => {
    const received: Array<string | undefined> = [];
    registerSessionScopedToolCallbacks(SESSION_ID, {
      getSessionInfoFn: (sid) => {
        received.push(sid);
        return sessionInfo(sid ?? SESSION_ID);
      },
    }, 'poo361-owner');

    const server = getSessionScopedTools(SESSION_ID, '/tmp/poo361-workspace', 'poo361-ws');
    void server;

    const captured = findCaptured('get_session_info');
    // What the SDK would do after accepting the call: invoke the handler with
    // the model's args INCLUDING the plain-spelling metadata keys.
    const result = await captured.handler({
      sessionId: 's1',
      displayName: '会话详情',
      intent: '查一下会话',
      _displayName: 'canonical',
      _intent: 'canonical',
    });

    // The canonical handler ran (not a validation failure)…
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain('"id": "s1"');
    // …and the spy received the business arg ONLY — no metadata key leaked.
    expect(received).toEqual(['s1']);
  });

  it('handler strips nothing when the model sends clean args (no behavior change)', async () => {
    const received: Array<string | undefined> = [];
    registerSessionScopedToolCallbacks(SESSION_ID, {
      getSessionInfoFn: (sid) => {
        received.push(sid);
        return sessionInfo(sid ?? SESSION_ID);
      },
    }, 'poo361-owner');

    const server = getSessionScopedTools(SESSION_ID, '/tmp/poo361-workspace', 'poo361-ws');
    void server;

    const captured = findCaptured('get_session_info');
    const result = await captured.handler({ sessionId: 's2' });
    expect(result.isError).toBeFalsy();
    expect(received).toEqual(['s2']);
  });
});
