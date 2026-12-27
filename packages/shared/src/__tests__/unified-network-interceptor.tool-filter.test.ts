import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
// POO-551: interceptor-common 现在跟随 POLO_AI_CONFIG_DIR 解析 CONFIG_FILE，
// fixture 必须写同一条路径，不再读写本机真实的 ~/.polo-ai。
import { CONFIG_DIR } from '../config/paths.ts';

// POO-348 U2a — session-tool request-header filter, tri-state registry,
// cache-breakpoint migration, empty-array protection and adapter plumbing.
// Mirrors unified-network-interceptor.schema.test.ts's setup: disable the
// module-level fetch-proxy install, then dynamically import the module.

let anthropicAdapter: typeof import('../unified-network-interceptor.ts').anthropicAdapter;
let openAiAdapter: typeof import('../unified-network-interceptor.ts').openAiAdapter;
let openAiResponsesAdapter: typeof import('../unified-network-interceptor.ts').openAiResponsesAdapter;
let upgradePromptCacheTtl: typeof import('../unified-network-interceptor.ts').upgradePromptCacheTtl;
let resolveAdapterNameFromPiApiHint: typeof import('../unified-network-interceptor.ts').resolveAdapterNameFromPiApiHint;
let registry: typeof import('../pi-context-registry.ts');
let _resetConfigCacheForTesting: typeof import('../interceptor-common.ts')._resetConfigCacheForTesting;

// ---------------------------------------------------------------------------
// Config handling (same pattern as the schema test: save once, restore once)
// ---------------------------------------------------------------------------

const configDir = CONFIG_DIR;
const configFile = join(configDir, 'config.json');
let savedConfig: string | null = null;

function writeConfig(extra: Record<string, unknown>): void {
  mkdirSync(configDir, { recursive: true });
  const existing = savedConfig ? JSON.parse(savedConfig) as Record<string, unknown> : {};
  writeFileSync(configFile, JSON.stringify({ ...existing, richToolDescriptions: true, ...extra }));
  _resetConfigCacheForTesting();
}

/** Run `fn` with a temporary config overlay, restoring the baseline after. */
function withConfig(extra: Record<string, unknown>, fn: () => void): void {
  writeConfig({ ...extra });
  try {
    fn();
  } finally {
    writeConfig({});
  }
}

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

// Session-scope registered tool names (as sent by the host's session-scope
// registration). A = resident (active), B/C = session tools not resident.
const TOOL_A = 'ctx_lookup_orders';
const TOOL_B = 'ctx_audit_archive';
const TOOL_C = 'ctx_draft_reply';
const REGISTERED = [TOOL_A, TOOL_B, TOOL_C];

interface ToolSchema {
  type: 'object';
  properties: Record<string, unknown>;
  required: string[];
}

type AnthropicTool = { name: string; description: string; input_schema: ToolSchema; cache_control?: Record<string, unknown> };
type OpenAiTool = { type: 'function'; function: { name: string; parameters: ToolSchema }; cache_control?: Record<string, unknown> };
type ResponsesTool = { type: 'function'; name: string; description: string; parameters: ToolSchema };

function schema(): ToolSchema {
  return { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
}

function anthropicTool(name: string, cacheControl?: Record<string, unknown>): AnthropicTool {
  return {
    name,
    description: `anthropic tool ${name}`,
    input_schema: schema(),
    ...(cacheControl !== undefined ? { cache_control: cacheControl } : {}),
  };
}

function openAiTool(name: string, cacheControl?: Record<string, unknown>): OpenAiTool {
  return {
    type: 'function',
    function: { name, parameters: schema() },
    ...(cacheControl !== undefined ? { cache_control: cacheControl } : {}),
  };
}

function responsesTool(name: string): ResponsesTool {
  return { type: 'function', name, description: `responses tool ${name}`, parameters: schema() };
}

function anthropicBody(toolNames: string[]): Record<string, unknown> {
  return {
    model: 'claude-sonnet-4',
    max_tokens: 128,
    tools: toolNames.map(name => anthropicTool(name)),
    messages: [{ role: 'user', content: 'hi' }],
  };
}

function openAiBody(toolNames: string[]): Record<string, unknown> {
  return {
    model: 'gpt-test',
    tools: toolNames.map(name => openAiTool(name)),
    messages: [{ role: 'user', content: 'hi' }],
  };
}

function responsesBody(toolNames: string[]): Record<string, unknown> {
  return {
    model: 'gpt-test',
    tools: toolNames.map(name => responsesTool(name)),
    input: [{ role: 'user', content: 'hi' }],
  };
}

function toolNames(body: Record<string, unknown>): string[] {
  return (body.tools as Array<Record<string, unknown>>).map(t => {
    const fn = t.function as { name?: string } | undefined;
    return (fn?.name ?? t.name) as string;
  });
}

describe('unified-network-interceptor session-tool request-header filter (POO-348 U2a)', () => {
  beforeAll(async () => {
    process.env.POLO_AI_INTERCEPTOR_DISABLE_AUTO_INSTALL = '1';
    ({
      anthropicAdapter,
      openAiAdapter,
      openAiResponsesAdapter,
      upgradePromptCacheTtl,
      resolveAdapterNameFromPiApiHint,
    } = await import('../unified-network-interceptor.ts'));
    registry = await import('../pi-context-registry.ts');
    ({ _resetConfigCacheForTesting } = await import('../interceptor-common.ts'));

    try {
      savedConfig = existsSync(configFile) ? readFileSync(configFile, 'utf-8') : null;
    } catch {
      savedConfig = null;
    }
    writeConfig({});
  });

  afterAll(() => {
    registry.clearActiveSessionTools();
    if (savedConfig !== null) {
      writeFileSync(configFile, savedConfig);
    } else {
      try { unlinkSync(configFile); } catch { /* ignore */ }
    }
    _resetConfigCacheForTesting();
  });

  afterEach(() => {
    registry.clearActiveSessionTools();
  });

  // -------------------------------------------------------------------------
  // 1. Per-protocol filtering + metadata injection on the survivors
  // POO-349 U2b: kept tools are re-emitted as [...nonSession, ...activeSession]
  // — active session tools trail the non-session tools in state.active order.
  // -------------------------------------------------------------------------

  describe('per-protocol filtering', () => {
    it('anthropic: drops non-resident session tools, keeps resident + non-session, injects metadata into kept tools', () => {
      registry.setActiveSessionTools([TOOL_A], REGISTERED);
      const body = anthropicBody(['read', TOOL_A, TOOL_B, 'mcp__other__search']);

      const returned = anthropicAdapter.addMetadataToTools(body);

      expect(returned).toBe(body);
      expect(toolNames(body)).toEqual(['read', 'mcp__other__search', TOOL_A]);
      const resident = (body.tools as Array<AnthropicTool>).find(t => t.name === TOOL_A)!;
      expect(resident.input_schema.properties._intent).toBeDefined();
      expect(resident.input_schema.properties._displayName).toBeDefined();
      expect(resident.input_schema.required).toContain('_intent');
      expect(resident.input_schema.required).toContain('_displayName');
    });

    it('openai chat completions: same filtering with function.name tool shape', () => {
      registry.setActiveSessionTools([TOOL_A], REGISTERED);
      const body = openAiBody(['read', TOOL_A, TOOL_B, 'mcp__other__search']);

      const returned = openAiAdapter.addMetadataToTools(body);

      expect(returned).toBe(body);
      expect(toolNames(body)).toEqual(['read', 'mcp__other__search', TOOL_A]);
      const resident = (body.tools as Array<OpenAiTool>).find(t => t.function.name === TOOL_A)!;
      expect(resident.function.parameters.properties._intent).toBeDefined();
      expect(resident.function.parameters.required).toContain('_displayName');
    });

    it('openai responses: same filtering with top-level name tool shape', () => {
      registry.setActiveSessionTools([TOOL_A], REGISTERED);
      const body = responsesBody(['read', TOOL_A, TOOL_B, 'mcp__other__search']);

      const returned = openAiResponsesAdapter.addMetadataToTools(body);

      expect(returned).toBe(body);
      expect(toolNames(body)).toEqual(['read', 'mcp__other__search', TOOL_A]);
      const resident = (body.tools as Array<ResponsesTool>).find(t => t.name === TOOL_A)!;
      expect(resident.parameters.properties._intent).toBeDefined();
      expect(resident.parameters.required).toContain('_displayName');
    });
  });

  // -------------------------------------------------------------------------
  // 2. Tri-state registry
  // -------------------------------------------------------------------------

  describe('tri-state registry', () => {
    it('unset: filter function leaves the body untouched (same array reference and content)', () => {
      expect(registry.getActiveSessionToolFilterState()).toBeNull();
      const tools = [anthropicTool('read'), anthropicTool(TOOL_B)];
      const body: Record<string, unknown> = { tools };

      registry.filterSessionToolsInBody(body, tool => (tool as AnthropicTool).name);

      expect(body.tools).toBe(tools);
      expect(body.tools).toEqual([anthropicTool('read'), anthropicTool(TOOL_B)]);
    });

    it('unset: all three adapters return the same body with the same tools reference and unchanged content', () => {
      // Tools pre-carry the metadata fields so the adapters' injection pass
      // cannot alter content — isolating the "unset = no filtering" contract.
      const withMeta = (tool: AnthropicTool): AnthropicTool => ({
        ...tool,
        input_schema: {
          ...tool.input_schema,
          properties: { ...(tool.input_schema.properties as Record<string, unknown>), _intent: { type: 'string' }, _displayName: { type: 'string' } },
          required: ['_displayName', '_intent', 'path'],
        },
      });
      const anthropicTools = [anthropicTool('read'), anthropicTool(TOOL_B)].map(withMeta);
      const anthropicBodyObj: Record<string, unknown> = { tools: anthropicTools };
      const anthropicSnapshot = JSON.parse(JSON.stringify(anthropicTools));
      expect(anthropicAdapter.addMetadataToTools(anthropicBodyObj)).toBe(anthropicBodyObj);
      expect(anthropicBodyObj.tools).toBe(anthropicTools);
      expect(anthropicBodyObj.tools).toEqual(anthropicSnapshot);

      const openAiTools: OpenAiTool[] = [openAiTool('read'), openAiTool(TOOL_B)].map(tool => ({
        ...tool,
        function: {
          ...tool.function,
          parameters: {
            ...tool.function.parameters,
            properties: { ...(tool.function.parameters.properties as Record<string, unknown>), _intent: { type: 'string' }, _displayName: { type: 'string' } },
            required: ['_displayName', '_intent', 'path'],
          },
        },
      }));
      const openAiBodyObj: Record<string, unknown> = { tools: openAiTools };
      const openAiSnapshot = JSON.parse(JSON.stringify(openAiTools));
      expect(openAiAdapter.addMetadataToTools(openAiBodyObj)).toBe(openAiBodyObj);
      expect(openAiBodyObj.tools).toBe(openAiTools);
      expect(openAiBodyObj.tools).toEqual(openAiSnapshot);

      const responsesTools: ResponsesTool[] = [responsesTool('read'), responsesTool(TOOL_B)].map(tool => ({
        ...tool,
        parameters: {
          ...tool.parameters,
          properties: { ...(tool.parameters.properties as Record<string, unknown>), _intent: { type: 'string' }, _displayName: { type: 'string' } },
          required: ['_displayName', '_intent', 'path'],
        },
      }));
      const responsesBodyObj: Record<string, unknown> = { tools: responsesTools };
      const responsesSnapshot = JSON.parse(JSON.stringify(responsesTools));
      expect(openAiResponsesAdapter.addMetadataToTools(responsesBodyObj)).toBe(responsesBodyObj);
      expect(responsesBodyObj.tools).toBe(responsesTools);
      expect(responsesBodyObj.tools).toEqual(responsesSnapshot);
    });

    it('empty active set filters out every registered session tool, keeping non-session tools', () => {
      registry.setActiveSessionTools([], REGISTERED);
      const body = anthropicBody([TOOL_A, TOOL_B, TOOL_C, 'read', 'mcp__other__search']);

      anthropicAdapter.addMetadataToTools(body);

      expect(toolNames(body)).toEqual(['read', 'mcp__other__search']);
    });

    it('non-empty active set keeps only the specified session tools (active tools trail non-session tools in active order)', () => {
      registry.setActiveSessionTools([TOOL_A, TOOL_C], REGISTERED);
      const body = anthropicBody([TOOL_A, TOOL_B, TOOL_C, 'read']);

      anthropicAdapter.addMetadataToTools(body);

      expect(toolNames(body)).toEqual(['read', TOOL_A, TOOL_C]);
    });

    it('clearing back to unset immediately restores no-filtering', () => {
      registry.setActiveSessionTools([], REGISTERED);
      const filteredBody = anthropicBody([TOOL_A, 'read']);
      anthropicAdapter.addMetadataToTools(filteredBody);
      expect(toolNames(filteredBody)).toEqual(['read']);

      registry.clearActiveSessionTools();
      const restoredBody = anthropicBody([TOOL_A, 'read']);
      anthropicAdapter.addMetadataToTools(restoredBody);
      expect(toolNames(restoredBody)).toEqual([TOOL_A, 'read']);
    });

    it('setActiveSessionTools with no registered argument keeps the previously stored list', () => {
      registry.setActiveSessionTools([TOOL_A], REGISTERED);
      registry.setActiveSessionTools([TOOL_B]);
      expect(registry.getActiveSessionToolFilterState()).toEqual({
        active: [TOOL_B],
        registered: REGISTERED,
      });
    });
  });

  // -------------------------------------------------------------------------
  // 3. MCP pool source literally named "session"
  // -------------------------------------------------------------------------

  it('a pool source named "session" is never filtered by its mcp__session__ prefix', () => {
    registry.setActiveSessionTools([TOOL_A], REGISTERED);
    const body = anthropicBody(['mcp__session__external_op', TOOL_B]);

    anthropicAdapter.addMetadataToTools(body);

    // mcp__session__external_op is not in the registered session list → kept.
    expect(toolNames(body)).toEqual(['mcp__session__external_op']);
  });

  // -------------------------------------------------------------------------
  // 4. Cache-breakpoint migration
  // -------------------------------------------------------------------------

  describe('cache-breakpoint migration', () => {
    const EPHEMERAL = { type: 'ephemeral' };

    it('anthropic: dropped last tool migrates its cache_control to a shallow copy of the new last tool', () => {
      registry.setActiveSessionTools([TOOL_A], REGISTERED);
      const keep1 = anthropicTool('read');
      const keep2 = anthropicTool('web_fetch');
      const droppedLast = anthropicTool(TOOL_B, EPHEMERAL);
      const body: Record<string, unknown> = { tools: [keep1, keep2, droppedLast] };

      anthropicAdapter.addMetadataToTools(body);

      const tools = body.tools as Array<Record<string, unknown>>;
      expect(tools.map(t => t.name)).toEqual(['read', 'web_fetch']);
      expect(tools[0]).toBe(keep1); // untouched elements keep their references
      expect(tools[1]).not.toBe(keep2); // new last is a shallow copy
      expect((keep2 as AnthropicTool).cache_control).toBeUndefined(); // original object untouched
      expect(tools[1]!.cache_control).toEqual(EPHEMERAL);
      expect((droppedLast as AnthropicTool).cache_control).toEqual(EPHEMERAL); // dropped tool unmutated
    });

    it('openai chat completions: same migration for the Anthropic-compatible cache path', () => {
      registry.setActiveSessionTools([TOOL_A], REGISTERED);
      const keep = openAiTool('read');
      const droppedLast = openAiTool(TOOL_B, EPHEMERAL);
      const body: Record<string, unknown> = { tools: [keep, droppedLast] };

      openAiAdapter.addMetadataToTools(body);

      const tools = body.tools as Array<OpenAiTool>;
      expect(toolNames(body)).toEqual(['read']);
      expect(tools[0]).not.toBe(keep);
      expect(keep.cache_control).toBeUndefined();
      expect(tools[0]!.cache_control).toEqual(EPHEMERAL);
    });

    it('post-filter upgradePromptCacheTtl result matches the "last tool originally carried the breakpoint" case', () => {
      withConfig({ extendedPromptCache: true }, () => {
        registry.setActiveSessionTools([TOOL_A], REGISTERED);

        // Case 1: the breakpoint sits on a session tool that gets filtered.
        const migratedBody = anthropicBody(['read', 'web_fetch', TOOL_B]);
        ((migratedBody.tools as Array<AnthropicTool>)[2]!).cache_control = EPHEMERAL;
        anthropicAdapter.addMetadataToTools(migratedBody);
        upgradePromptCacheTtl(migratedBody);

        // Case 2 (control): the breakpoint sits on the (kept) last tool.
        const controlBody = anthropicBody(['read', 'web_fetch']);
        ((controlBody.tools as Array<AnthropicTool>)[1]!).cache_control = EPHEMERAL;
        upgradePromptCacheTtl(controlBody);

        const migrated = (migratedBody.tools as Array<AnthropicTool>).at(-1)!;
        const control = (controlBody.tools as Array<AnthropicTool>).at(-1)!;
        expect(migrated.name).toBe('web_fetch');
        expect(migrated.cache_control).toEqual(control.cache_control);
        expect(migrated.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
        expect(control.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
      });
    });

    it('does not overwrite a new last tool that already carries cache_control', () => {
      registry.setActiveSessionTools([TOOL_A], REGISTERED);
      const existingControl = { type: 'ephemeral', ttl: '5m' };
      const keep = anthropicTool('read', existingControl);
      const droppedLast = anthropicTool(TOOL_B, EPHEMERAL);
      const body: Record<string, unknown> = { tools: [keep, droppedLast] };

      anthropicAdapter.addMetadataToTools(body);

      const tools = body.tools as Array<AnthropicTool>;
      expect(tools[0]).toBe(keep); // same reference — no copy, no overwrite
      expect(tools[0]!.cache_control).toBe(existingControl);
    });

    it('does not migrate when the dropped tool is not the last one', () => {
      registry.setActiveSessionTools([TOOL_A], REGISTERED);
      const dropped = anthropicTool(TOOL_B, EPHEMERAL);
      const last = anthropicTool('web_fetch');
      const body: Record<string, unknown> = { tools: [dropped, last] };

      anthropicAdapter.addMetadataToTools(body);

      const tools = body.tools as Array<AnthropicTool>;
      expect(tools.map(t => t.name)).toEqual(['web_fetch']);
      expect(tools[0]).toBe(last);
      expect(last.cache_control).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // 5. Empty-array protection
  // -------------------------------------------------------------------------

  describe('empty-array protection', () => {
    it('non-empty tools filtered to empty → body.tools and body.tool_choice are deleted', () => {
      registry.setActiveSessionTools([], REGISTERED);
      const body = anthropicBody([TOOL_A, TOOL_B]);
      body.tool_choice = { type: 'auto' };

      anthropicAdapter.addMetadataToTools(body);

      expect('tools' in body).toBe(false);
      expect('tool_choice' in body).toBe(false);
    });

    it('an originally empty tools array is left untouched and tool_choice is kept', () => {
      registry.setActiveSessionTools([], REGISTERED);
      const tools: unknown[] = [];
      const body: Record<string, unknown> = { tools, tool_choice: { type: 'auto' } };

      const returned = openAiAdapter.addMetadataToTools(body);

      expect(returned).toBe(body);
      expect(body.tools).toBe(tools);
      expect(body.tools).toEqual([]);
      expect(body.tool_choice).toEqual({ type: 'auto' });
    });

    it('unset registry never deletes tools or tool_choice', () => {
      const tools: unknown[] = [];
      const body: Record<string, unknown> = { tools, tool_choice: { type: 'auto' } };
      expect(openAiAdapter.addMetadataToTools(body)).toBe(body);
      expect(body.tools).toBe(tools);
      expect(body.tool_choice).toEqual({ type: 'auto' });
    });
  });

  // -------------------------------------------------------------------------
  // 6. Scale: header size depends only on the resident set
  // -------------------------------------------------------------------------

  it('40 vs 120 registered session tools with the same resident set produce identical filtered headers', () => {
    const base = ['read', 'bash', 'web_fetch', 'mcp__github__search'];
    const sessionNames = (count: number): string[] =>
      Array.from({ length: count }, (_, i) => `ctx_session_tool_${String(i).padStart(3, '0')}`);
    const resident = sessionNames(40).slice(0, 10);

    const names40 = sessionNames(40);
    const names120 = sessionNames(120);

    registry.setActiveSessionTools(resident, names40);
    const body40 = anthropicBody([...base, ...names40]);
    anthropicAdapter.addMetadataToTools(body40);

    registry.setActiveSessionTools(resident, names120);
    const body120 = anthropicBody([...base, ...names120]);
    anthropicAdapter.addMetadataToTools(body120);

    const tools40 = body40.tools as Array<AnthropicTool>;
    const tools120 = body120.tools as Array<AnthropicTool>;
    expect(tools40.map(t => t.name)).toEqual([...base, ...resident]);
    expect(tools120.map(t => t.name)).toEqual([...base, ...resident]);
    expect(tools40.length).toBe(tools120.length);
    // Same count AND same serialized size — growing the directory does not
    // grow the request header while the resident set is unchanged.
    expect(JSON.stringify(tools40).length).toBe(JSON.stringify(tools120).length);
    expect(tools40).toEqual(tools120);
  });

  // -------------------------------------------------------------------------
  // 7. Adapter hint resolution (re-exported unchanged) + support predicate
  // -------------------------------------------------------------------------

  describe('adapter hint resolution', () => {
    it('resolveAdapterNameFromPiApiHint keeps its mapping via the interceptor module export', () => {
      expect(resolveAdapterNameFromPiApiHint('anthropic-messages')).toBe('anthropic');
      expect(resolveAdapterNameFromPiApiHint('openai-completions')).toBe('openai');
      expect(resolveAdapterNameFromPiApiHint('openai-responses')).toBe('openai-responses');
      expect(resolveAdapterNameFromPiApiHint('azure-openai-responses')).toBe('openai-responses');
      expect(resolveAdapterNameFromPiApiHint('openai-codex-responses')).toBe('openai-responses');
      expect(resolveAdapterNameFromPiApiHint(undefined)).toBeUndefined();
      expect(resolveAdapterNameFromPiApiHint('')).toBeUndefined();
      expect(resolveAdapterNameFromPiApiHint('google-generative-ai')).toBeUndefined();
      expect(resolveAdapterNameFromPiApiHint('bedrock-converse-stream')).toBeUndefined();
    });

    it('isPiApiSupportedByInterceptor is true exactly for the supported Pi APIs', () => {
      expect(registry.isPiApiSupportedByInterceptor('anthropic-messages')).toBe(true);
      expect(registry.isPiApiSupportedByInterceptor('openai-completions')).toBe(true);
      expect(registry.isPiApiSupportedByInterceptor('openai-responses')).toBe(true);
      expect(registry.isPiApiSupportedByInterceptor('azure-openai-responses')).toBe(true);
      expect(registry.isPiApiSupportedByInterceptor('openai-codex-responses')).toBe(true);
      expect(registry.isPiApiSupportedByInterceptor(undefined)).toBe(false);
      expect(registry.isPiApiSupportedByInterceptor('google-generative-ai')).toBe(false);
      expect(registry.isPiApiSupportedByInterceptor('bedrock-converse-stream')).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // 8. Cross-copy state sharing via the Symbol.for key
  // -------------------------------------------------------------------------

  it('a second bundled copy writing the Symbol.for key directly is read live', () => {
    const KEY = Symbol.for('polo.pi.activeSessionTools');
    const holder = globalThis as unknown as Record<PropertyKey, unknown>;

    // Simulate another inlined bundle copy writing the registry directly.
    holder[KEY] = { active: ['ctx_resident_a'], registered: ['ctx_resident_a', 'ctx_other_b'] };

    expect(registry.getActiveSessionToolFilterState()).toEqual({
      active: ['ctx_resident_a'],
      registered: ['ctx_resident_a', 'ctx_other_b'],
    });

    const tools = [anthropicTool('ctx_resident_a'), anthropicTool('ctx_other_b')];
    const body: Record<string, unknown> = { tools };
    registry.filterSessionToolsInBody(body, tool => (tool as AnthropicTool).name);
    expect(toolNames(body)).toEqual(['ctx_resident_a']);

    // Live unset from the other copy's perspective is honored too.
    delete holder[KEY];
    expect(registry.getActiveSessionToolFilterState()).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Ordering: filtering happens before metadata injection / cache handling
  // -------------------------------------------------------------------------

  it('filtering runs before metadata injection (injected schema belongs to the post-filter array)', () => {
    registry.setActiveSessionTools([TOOL_A], REGISTERED);
    const droppedLast = anthropicTool(TOOL_B);
    const body: Record<string, unknown> = { tools: [anthropicTool(TOOL_A), droppedLast] };

    anthropicAdapter.addMetadataToTools(body);

    const tools = body.tools as Array<AnthropicTool>;
    expect(tools.length).toBe(1);
    // Metadata was injected into the surviving tool only — proof the filter
    // ran first (otherwise the dropped tool would have been enriched too).
    expect(tools[0]!.input_schema.properties._intent).toBeDefined();
    expect((droppedLast.input_schema.properties as Record<string, unknown>)._intent).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // POO-349 U2b: tail-append ordering + strict single cache breakpoint
  // -------------------------------------------------------------------------

  describe('tail-append ordering (U2b)', () => {
    it('a newly activated session tool is appended after the existing tail; earlier tools keep their positions', () => {
      // Turn 1: only TOOL_A resident. Header tail: [...nonSession, TOOL_A].
      registry.setActiveSessionTools([TOOL_A], REGISTERED);
      const read = anthropicTool('read');
      const body1: Record<string, unknown> = { tools: [read, anthropicTool(TOOL_A), anthropicTool(TOOL_B), anthropicTool(TOOL_C)] };
      anthropicAdapter.addMetadataToTools(body1);
      expect(toolNames(body1)).toEqual(['read', TOOL_A]);

      // Turn 2: TOOL_B loaded mid-session — appended AFTER TOOL_A; the
      // 'read' and TOOL_A entries keep their relative order (and 'read' even
      // keeps its object reference).
      registry.mergeActiveSessionTools([TOOL_B], REGISTERED);
      expect(registry.getActiveSessionToolFilterState()).toEqual({
        active: [TOOL_A, TOOL_B],
        registered: REGISTERED,
      });
      const read2 = anthropicTool('read');
      const body2: Record<string, unknown> = { tools: [read2, anthropicTool(TOOL_A), anthropicTool(TOOL_B), anthropicTool(TOOL_C)] };
      anthropicAdapter.addMetadataToTools(body2);
      expect(toolNames(body2)).toEqual(['read', TOOL_A, TOOL_B]);
      expect((body2.tools as unknown[])[0]).toBe(read2);
    });

    it('activating 100% of the session tools does not snap the order back to the original interleaved layout', () => {
      registry.setActiveSessionTools([TOOL_A, TOOL_B, TOOL_C], REGISTERED);
      const body = anthropicBody(['read', TOOL_A, 'web_fetch', TOOL_B, TOOL_C]);

      anthropicAdapter.addMetadataToTools(body);

      // NOT ['read', TOOL_A, 'web_fetch', TOOL_B, TOOL_C] — every registered
      // session tool is active, yet the kept array stays
      // [...nonSession, ...activeSession] so the header layout is stable
      // across the 0% → 100% activation range.
      expect(toolNames(body)).toEqual(['read', 'web_fetch', TOOL_A, TOOL_B, TOOL_C]);
    });
  });

  describe('single cache-breakpoint migration when the carrier pool tool stays (U2b)', () => {
    const EPHEMERAL = { type: 'ephemeral' };

    it('a last-position pool tool with cache_control keeps exactly one breakpoint: stripped where it sits, re-attached to the appended session tool', () => {
      // Registered session TOOL_B was just loaded; the header's original last
      // tool is a (non-session) pool tool carrying the prompt-cache breakpoint
      // (host registration order is session tools first, pool tools last).
      registry.setActiveSessionTools([TOOL_B], REGISTERED);
      const read = anthropicTool('read');
      const poolTool = anthropicTool('mcp__other__search', EPHEMERAL);
      const sessionTool = anthropicTool(TOOL_B);
      const body: Record<string, unknown> = { tools: [read, sessionTool, poolTool] };

      anthropicAdapter.addMetadataToTools(body);

      const tools = body.tools as Array<AnthropicTool>;
      // Order: session tool appended after the pool tool.
      expect(tools.map(t => t.name)).toEqual(['read', 'mcp__other__search', TOOL_B]);
      // Exactly ONE tool-level breakpoint remains, on the new last tool.
      const carriers = tools.filter(t => t.cache_control !== undefined);
      expect(carriers).toHaveLength(1);
      expect(carriers[0]!.name).toBe(TOOL_B);
      expect(carriers[0]!.cache_control).toEqual(EPHEMERAL);
      // The stripped slot is a shallow copy — the original pool tool object
      // was never mutated, and 'read' keeps its reference.
      expect(poolTool.cache_control).toEqual(EPHEMERAL);
      expect(tools[0]).toBe(read);
      expect(tools[1]).not.toBe(poolTool);
      // The re-attached breakpoint is a CLONE: mutating it later (e.g. an
      // in-place TTL upgrade) must not touch the original carrier's object.
      expect(carriers[0]!.cache_control).not.toBe(poolTool.cache_control);
    });

    it('post-filter upgradePromptCacheTtl upgrades only the migrated breakpoint (single tool-level carrier)', () => {
      withConfig({ extendedPromptCache: true }, () => {
        registry.setActiveSessionTools([TOOL_B], REGISTERED);
        const poolTool = anthropicTool('mcp__other__search', EPHEMERAL);
        const body: Record<string, unknown> = {
          tools: [anthropicTool('read'), anthropicTool(TOOL_B), poolTool],
        };

        anthropicAdapter.addMetadataToTools(body);
        upgradePromptCacheTtl(body);

        const tools = body.tools as Array<AnthropicTool>;
        expect(tools.filter(t => t.cache_control !== undefined)).toHaveLength(1);
        expect(tools[2]!.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
        // The clone isolation held: the original pool tool's own object still
        // carries the untouched 5m value.
        expect(poolTool.cache_control).toEqual(EPHEMERAL);
      });
    });
  });

  describe('mergeActiveSessionTools (U2b)', () => {
    it('is a strict no-op in the unset state — never opens filtering from a tool response', () => {
      expect(registry.getActiveSessionToolFilterState()).toBeNull();

      expect(registry.mergeActiveSessionTools([TOOL_A], REGISTERED)).toBe(false);
      expect(registry.getActiveSessionToolFilterState()).toBeNull();

      // Also with an empty list and no registered argument.
      expect(registry.mergeActiveSessionTools([], ['ctx_x'])).toBe(false);
      expect(registry.getActiveSessionToolFilterState()).toBeNull();
    });

    it('appends only the not-yet-active names, strictly at the tail, and reports whether anything changed', () => {
      registry.setActiveSessionTools([TOOL_A], REGISTERED);

      expect(registry.mergeActiveSessionTools([TOOL_B, TOOL_A, TOOL_C], REGISTERED)).toBe(true);
      expect(registry.getActiveSessionToolFilterState()).toEqual({
        active: [TOOL_A, TOOL_B, TOOL_C], // existing indices unchanged, new names in arrival order
        registered: REGISTERED,
      });

      // Second merge with the same names: no-op → false, state identical.
      expect(registry.mergeActiveSessionTools([TOOL_C, TOOL_B], REGISTERED)).toBe(false);
      expect(registry.getActiveSessionToolFilterState()).toEqual({
        active: [TOOL_A, TOOL_B, TOOL_C],
        registered: REGISTERED,
      });
    });

    it('concurrent/interleaved loads from parallel tool responses union deterministically (first activation wins position)', () => {
      registry.setActiveSessionTools([TOOL_A], REGISTERED);
      registry.mergeActiveSessionTools([TOOL_B], REGISTERED);
      registry.mergeActiveSessionTools([TOOL_C], REGISTERED);
      expect(registry.getActiveSessionToolFilterState()!.active).toEqual([TOOL_A, TOOL_B, TOOL_C]);

      // A fresh registry: parallel completions arriving in either order
      // still produce the union with arrival order, never a clobber.
      registry.setActiveSessionTools([], REGISTERED);
      registry.mergeActiveSessionTools([TOOL_B, TOOL_C], REGISTERED);
      registry.mergeActiveSessionTools([TOOL_A, TOOL_B], REGISTERED);
      expect(registry.getActiveSessionToolFilterState()!.active).toEqual([TOOL_B, TOOL_C, TOOL_A]);
    });

    it('updates the registered list when a new one is supplied, and keeps the previous one when omitted', () => {
      registry.setActiveSessionTools([TOOL_A], [TOOL_A, TOOL_B]);
      registry.mergeActiveSessionTools([TOOL_B], [TOOL_A, TOOL_B, TOOL_C]);
      expect(registry.getActiveSessionToolFilterState()).toEqual({
        active: [TOOL_A, TOOL_B],
        registered: [TOOL_A, TOOL_B, TOOL_C],
      });

      // Omitted registered argument keeps the stored list.
      registry.mergeActiveSessionTools([TOOL_C]);
      expect(registry.getActiveSessionToolFilterState()).toEqual({
        active: [TOOL_A, TOOL_B, TOOL_C],
        registered: [TOOL_A, TOOL_B, TOOL_C],
      });
    });
  });
});
