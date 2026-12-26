/**
 * POO-356 Plan A Step 3a — use_tool dispatcher entry + inline-schema delivery.
 *
 * Covers: registry visibility (includeUseTool fail-closed default, prefixed
 * proxy defs, Claude-facing default views), resident handling (the full
 * resident predicate superset of ON_DEMAND_RESIDENT_TOOL_NAMES, buildToolCatalog
 * never listing residents), handleLoadTools inline-schema output format (exact
 * spike format, supplements, markSchemaDelivered bookkeeping, non-leaking
 * unknowns, header-mode byte-identity), and the unwrapUseToolInvocation
 * rejection matrix.
 */

import { describe, expect, it } from 'bun:test';
import {
  buildToolCatalog,
  formatInlineToolSchemaEntry,
  getSessionSafeAllowedToolNames,
  getSessionSafeBlockedToolNames,
  getSessionToolDefs,
  getToolDefsAsJsonSchema,
  isOnDemandResidentBareName,
  ON_DEMAND_RESIDENT_TOOL_NAMES,
  SESSION_TOOL_DEFS,
  SESSION_TOOL_NAMES,
  USE_TOOL_TOOL_NAME,
  USE_TOOL_TOOL_NAME_PREFIXED,
  unwrapUseToolInvocation,
  UseToolSchema,
  type OnDemandToolsContext,
  type SessionToolContext,
} from './index.ts';
import { handleLoadTools, LOAD_TOOLS_TOOL_NAME } from './handlers/load-tools.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CATALOG = [
  { name: 'render_ui', description: 'Render an inline generative UI card (stat cards, tables, charts) in the chat.\n\nDetailed multi-paragraph usage notes.' },
  { name: 'get_session_info', description: 'Get detailed info about a session.' },
];

const SCHEMAS: Record<string, { description: string; inputSchema: Record<string, unknown> }> = {
  render_ui: {
    description: 'Render an inline generative UI card (stat cards, tables, charts) in the chat.\n\nDetailed multi-paragraph usage notes. HOST SUPPLEMENT.',
    inputSchema: { type: 'object', properties: { components: { type: 'array' } }, required: ['components'] },
  },
  get_session_info: {
    description: 'Get detailed info about a session. HOST SUPPLEMENT.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } } },
  },
};

interface InlineHarness {
  ctx: SessionToolContext;
  activated: string[][];
  delivered: string[][];
}

/** Host context with BOTH delivery modes' hooks mounted (deliveryMode selects). */
function makeInlineCtx(options?: { deliveryMode?: 'header' | 'inline-schema' }): InlineHarness {
  const activated: string[][] = [];
  const delivered: string[][] = [];
  const onDemand: OnDemandToolsContext = {
    getEligibleTools: () => CATALOG,
    activateTools: (names) => {
      activated.push([...names]);
      return { newlyActivated: [...names], alreadyActive: [] };
    },
    deliveryMode: options?.deliveryMode,
    getInlineToolSchema: (bareName) => SCHEMAS[bareName],
    markSchemaDelivered: (bareNames) => {
      delivered.push([...bareNames]);
    },
  };
  return {
    ctx: { onDemandTools: onDemand } as unknown as SessionToolContext,
    activated,
    delivered,
  };
}

function resultText(result: Awaited<ReturnType<typeof handleLoadTools>>): string {
  return result.content.map(c => c.text).join('\n');
}

// ---------------------------------------------------------------------------
// Registry visibility (includeUseTool)
// ---------------------------------------------------------------------------

describe('use_tool registry visibility (includeUseTool)', () => {
  it('is hidden by default in every filtered view (fail closed, like load_tools)', () => {
    expect(getSessionToolDefs().map(d => d.name)).not.toContain(USE_TOOL_TOOL_NAME);
    expect(getSessionToolDefs({ includeLoadTools: true, allowRequestUserInput: true }).map(d => d.name))
      .not.toContain(USE_TOOL_TOOL_NAME);
    expect(getSessionToolDefs({ includeUseTool: false }).map(d => d.name)).not.toContain(USE_TOOL_TOOL_NAME);
    expect(getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(d => d.name))
      .not.toContain(USE_TOOL_TOOL_NAME_PREFIXED);
    // Claude-facing default views contain NEITHER load_tools NOR use_tool.
    const claudeNames = getSessionToolDefs({ includeDeveloperFeedback: false }).map(d => d.name);
    expect(claudeNames).not.toContain(LOAD_TOOLS_TOOL_NAME);
    expect(claudeNames).not.toContain(USE_TOOL_TOOL_NAME);
    expect(getToolDefsAsJsonSchema({ prefix: 'mcp__session__', includeDeveloperFeedback: false }).map(d => d.name))
      .not.toContain(USE_TOOL_TOOL_NAME_PREFIXED);
  });

  it('appears only when includeUseTool is explicitly true, as a fail-closed backend tool', () => {
    const defs = getSessionToolDefs({ includeUseTool: true });
    const def = defs.find(d => d.name === USE_TOOL_TOOL_NAME);
    expect(def).toBeDefined();
    expect(def!.executionMode).toBe('backend');
    expect(def!.handler).toBeNull();
    // Fail-closed: the dispatcher itself must never join a safe-mode allowlist.
    expect(def!.safeMode).toBe('block');
    expect(def!.readOnly).toBe(false);

    expect(getToolDefsAsJsonSchema({ prefix: 'mcp__session__', includeUseTool: true }).map(d => d.name))
      .toContain(USE_TOOL_TOOL_NAME_PREFIXED);
    // And it is classified as BLOCKED in safe mode, never allowed.
    expect(getSessionSafeAllowedToolNames({ prefix: 'mcp__session__', includeUseTool: true }).has(USE_TOOL_TOOL_NAME_PREFIXED))
      .toBe(false);
    expect(getSessionSafeBlockedToolNames({ prefix: 'mcp__session__', includeUseTool: true }).has(USE_TOOL_TOOL_NAME_PREFIXED))
      .toBe(true);
  });

  it('the canonical registry entry mirrors the spike definition (name, schema fields, description)', () => {
    const def = SESSION_TOOL_DEFS.find(d => d.name === USE_TOOL_TOOL_NAME)!;
    // Description byte-identical to the POO-355 spike USE_TOOL_DEF.
    expect(def.description).toBe(
      'Invoke any session tool listed in <tool_catalog> by name. Call mcp__session__load_tools first if you have not seen its input JSON Schema in this session.'
    );
    // Zod contract from the locked Plan.
    expect(() => UseToolSchema.parse({ name: 'mermaid_validate', arguments: { code: 'graph LR; A-->B' } })).not.toThrow();
    expect(() => UseToolSchema.parse({ name: 'mermaid_validate' })).not.toThrow();
    expect(() => UseToolSchema.parse({})).toThrow(); // name required
    expect(() => UseToolSchema.parse({ name: '' })).toThrow(); // min(1)
    expect(() => UseToolSchema.parse({ name: 'x', arguments: 'not-an-object' })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Resident handling
// ---------------------------------------------------------------------------

describe('resident bare-name handling (isOnDemandResidentBareName)', () => {
  it('returns true exactly for load_tools, request_user_input and use_tool', () => {
    expect(isOnDemandResidentBareName(LOAD_TOOLS_TOOL_NAME)).toBe(true);
    expect(isOnDemandResidentBareName('request_user_input')).toBe(true);
    expect(isOnDemandResidentBareName(USE_TOOL_TOOL_NAME)).toBe(true);
    expect(isOnDemandResidentBareName('render_ui')).toBe(false);
    expect(isOnDemandResidentBareName('transform_data')).toBe(false);
    expect(isOnDemandResidentBareName('')).toBe(false);
  });

  it('superset of ON_DEMAND_RESIDENT_TOOL_NAMES, whose own contents/size are unchanged', () => {
    // The historical constant keeps its exact two members (existing consumers
    // and tests rely on it); the helper adds use_tool on top.
    expect([...ON_DEMAND_RESIDENT_TOOL_NAMES].sort()).toEqual(['load_tools', 'request_user_input']);
    for (const name of ON_DEMAND_RESIDENT_TOOL_NAMES) {
      expect(isOnDemandResidentBareName(name)).toBe(true);
    }
  });

  it('buildToolCatalog never lists any resident tool, including use_tool', () => {
    const catalog = buildToolCatalog([
      { name: LOAD_TOOLS_TOOL_NAME, description: 'resident loader' },
      { name: 'request_user_input', description: 'resident questions' },
      { name: USE_TOOL_TOOL_NAME, description: 'dispatcher entry' },
      ...CATALOG,
    ]);
    expect(catalog).not.toContain('- load_tools:');
    expect(catalog).not.toContain('- request_user_input:');
    expect(catalog).not.toContain('- use_tool:');
    expect(catalog).toContain('- get_session_info:');
    expect(catalog).toContain('- render_ui:');
  });

  it('POO-357: buildToolCatalog mode "dispatcher" keeps the resident exclusion and the spike wording', () => {
    const defs = [
      { name: LOAD_TOOLS_TOOL_NAME, description: 'resident loader' },
      { name: USE_TOOL_TOOL_NAME, description: 'dispatcher entry' },
      ...CATALOG,
    ];
    const catalog = buildToolCatalog(defs, { mode: 'dispatcher' });
    expect(catalog.startsWith('<tool_catalog>\n')).toBe(true);
    expect(catalog.endsWith('\n</tool_catalog>')).toBe(true);
    // GO_V1 spike header wording: catalog tools are NOT in the top-level tool
    // list — load, then invoke via use_tool; details in <dispatcher_instructions>.
    expect(catalog).toContain('The session tools below are NOT in your top-level tool list');
    expect(catalog).toContain('Load the ones you need with mcp__session__load_tools, then invoke them via mcp__session__use_tool — see <dispatcher_instructions>.');
    // NOT the native "call it directly by its name" wording.
    expect(catalog).not.toContain('ALREADY present in your available function/tool list');
    // Residents are still filtered in dispatcher mode.
    expect(catalog).not.toContain('- load_tools:');
    expect(catalog).not.toContain('- use_tool:');
    // Same entry lines (name + summary) as the native block.
    const native = buildToolCatalog(defs);
    const entryLines = (block: string) => block.split('\n').filter(line => line.startsWith('- '));
    expect(entryLines(catalog)).toEqual(entryLines(native));
    // Empty after filtering → '' in dispatcher mode too (never an empty block).
    expect(buildToolCatalog([{ name: USE_TOOL_TOOL_NAME, description: 'x' }], { mode: 'dispatcher' })).toBe('');
  });
});

// ---------------------------------------------------------------------------
// handleLoadTools — inline-schema (dispatcher) delivery
// ---------------------------------------------------------------------------

describe('handleLoadTools inline-schema delivery (dispatcher mode)', () => {
  it('delivers the exact spike format: header line, per-tool sections, single-line compact JSON schema', async () => {
    const { ctx, activated, delivered } = makeInlineCtx({ deliveryMode: 'inline-schema' });
    const result = await handleLoadTools(ctx, { tools: ['render_ui'] });
    expect(result.isError).toBe(false);

    const expectedSchema = JSON.stringify(SCHEMAS.render_ui!.inputSchema);
    expect(resultText(result)).toBe(
      [
        `Loaded 1 tool schema(s). Invoke via mcp__session__use_tool({ "name": "<inner tool name from the blocks below — e.g. "delegate" — NEVER "mcp__session__use_tool" itself>", "arguments": { ...that tool's arguments... } }).`,
        'Example: mcp__session__use_tool({ "name": "transform_data", "arguments": { "language": "python3", "script": "..." } }) — "name" is the tool YOU want to run, not the dispatcher.',
        `### render_ui`,
        `Description: ${SCHEMAS.render_ui!.description}`,
        'Input JSON Schema:',
        '```json',
        expectedSchema,
        '```',
      ].join('\n')
    );
    // The schema rides as ONE single-line compact JSON string.
    expect(expectedSchema).not.toContain('\n');
    // The host supplement (full description incl. supplement) is included.
    expect(resultText(result)).toContain('HOST SUPPLEMENT.');
    // NO activation into the header — but the delivery IS recorded for /compact re-emission.
    expect(activated).toEqual([]);
    expect(delivered).toEqual([['render_ui']]);
  });

  it('loads multiple tools in one call, accepting bare and prefixed names, deduplicated', async () => {
    const { ctx, delivered } = makeInlineCtx({ deliveryMode: 'inline-schema' });
    const result = await handleLoadTools(ctx, { tools: ['render_ui', 'mcp__session__get_session_info', 'render_ui'] });
    expect(result.isError).toBe(false);
    const text = resultText(result);
    expect(text).toContain('Loaded 2 tool schema(s).');
    expect(text).toContain('### render_ui');
    expect(text).toContain('### get_session_info');
    expect(delivered).toEqual([['render_ui', 'get_session_info']]);
  });

  it('query search uses the same ranking and auto-delivery cap, and reports the overflow count without names', async () => {
    const bigCatalog = Array.from({ length: 7 }, (_, i) => ({
      name: `search_tool_${i}`,
      description: `Search number ${i}: search things with this search tool.`,
    }));
    const schemas = Object.fromEntries(bigCatalog.map(t => [t.name, { description: t.description, inputSchema: { type: 'object' } as Record<string, unknown> }]));
    const activated: string[][] = [];
    const delivered: string[][] = [];
    const ctx = {
      onDemandTools: {
        getEligibleTools: () => bigCatalog,
        activateTools: (names: readonly string[]) => {
          activated.push([...names]);
          return { newlyActivated: [...names], alreadyActive: [] };
        },
        deliveryMode: 'inline-schema' as const,
        getInlineToolSchema: (bare: string) => schemas[bare],
        markSchemaDelivered: (names: readonly string[]) => {
          delivered.push([...names]);
        },
      },
    } as unknown as SessionToolContext;
    const result = await handleLoadTools(ctx, { query: 'search' });
    expect(result.isError).toBe(false);
    const text = resultText(result);
    expect(text).toContain('Loaded 5 tool schema(s).');
    expect(text).toContain('(2 further catalog match(es) beyond the auto-load limit were not loaded; call load_tools again if you need one of them.)');
    // Non-leaking: overflow NAMES are not listed in dispatcher mode.
    expect(text).not.toContain('search_tool_5');
    expect(text).not.toContain('search_tool_6');
    expect(activated).toEqual([]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toHaveLength(5);
  });

  it('skills keep their path and render AFTER the tool schemas (spike section order)', async () => {
    const { ctx } = makeInlineCtx({ deliveryMode: 'inline-schema' });
    const onDemand = (ctx as { onDemandTools: OnDemandToolsContext }).onDemandTools;
    onDemand.loadSkills = (slugs) => ({
      found: slugs.filter(s => s === 'real-skill').map(s => ({
        slug: s,
        name: 'Real Skill',
        description: 'Full skill description.',
        globs: ['**/*.md'],
        readPath: '/skills/real-skill/SKILL.md',
      })),
      missing: slugs.filter(s => s !== 'real-skill'),
    });
    const result = await handleLoadTools(ctx, { tools: ['get_session_info'], skills: ['real-skill', 'ghost-skill'] });
    expect(result.isError).toBe(false);
    const text = resultText(result);
    const schemaIndex = text.indexOf('### get_session_info');
    const skillsIndex = text.indexOf('Skill details for 1 skill(s).');
    expect(schemaIndex).toBeGreaterThan(-1);
    expect(skillsIndex).toBeGreaterThan(schemaIndex);
    expect(text).toContain('SKILL.md: /skills/real-skill/SKILL.md');
    expect(text).toContain('do not exist or are not available this turn: ghost-skill');
  });

  it('unknown names are non-leaking (echo only the model input) and residents are never deliverable', async () => {
    const { ctx } = makeInlineCtx({ deliveryMode: 'inline-schema' });
    const result = await handleLoadTools(ctx, { tools: ['deploy_to_production', 'load_tools', 'use_tool', 'request_user_input', 'get_session_info'] });
    const text = resultText(result);
    expect(result.isError).toBe(false);
    expect(text).toContain('Loaded 1 tool schema(s).');
    expect(text).toContain('### get_session_info');
    expect(text).toContain(
      'Not loaded — the following requested name(s) do not exist or are not available this turn: deploy_to_production, load_tools, use_tool, request_user_input.'
    );
    // No catalog name beyond the requested ones leaks through the failure echo.
    expect(text).not.toContain('### render_ui');
  });

  it('a request that matches NOTHING is an error with the spike wording, echoing nothing', async () => {
    const { ctx } = makeInlineCtx({ deliveryMode: 'inline-schema' });
    const result = await handleLoadTools(ctx, { tools: ['deploy_to_production'] });
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text).toContain('[ERROR] No matching loadable tool for this request. Check the exact names in the <tool_catalog> block.');
    expect(text).toContain('deploy_to_production'); // model's own input echoed back
    expect(text).not.toContain('render_ui');
    expect(text).not.toContain('get_session_info');

    const zeroQuery = await handleLoadTools(makeInlineCtx({ deliveryMode: 'inline-schema' }).ctx, { query: 'zzz-nothing-matches' });
    expect(zeroQuery.isError).toBe(true);
    expect(resultText(zeroQuery)).toContain('[ERROR] No matching loadable tool for this request.');
  });

  it('a missing host schema provider degrades fail-closed to unavailable (echo only)', async () => {
    const ctx = {
      onDemandTools: {
        getEligibleTools: () => CATALOG,
        activateTools: () => ({ newlyActivated: [], alreadyActive: [] }),
        deliveryMode: 'inline-schema' as const,
        // no getInlineToolSchema mounted
      },
    } as unknown as SessionToolContext;
    const result = await handleLoadTools(ctx, { tools: ['render_ui'] });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('No matching loadable tool');
    expect(resultText(result)).toContain('render_ui');
  });

  it('delivers each matched tool with exactly ONE getInlineToolSchema lookup (deliverability capture reused, POO-356 review)', async () => {
    const { ctx } = makeInlineCtx({ deliveryMode: 'inline-schema' });
    let lookups = 0;
    const onDemand = (ctx as { onDemandTools: OnDemandToolsContext }).onDemandTools;
    const realLookup = onDemand.getInlineToolSchema!;
    onDemand.getInlineToolSchema = (bare) => {
      lookups++;
      return realLookup(bare);
    };
    const result = await handleLoadTools(ctx, { tools: ['render_ui', 'get_session_info'] });
    expect(result.isError).toBe(false);
    expect(resultText(result)).toContain('Loaded 2 tool schema(s).');
    // One lookup per tool — the render loop reuses the deliverability capture
    // instead of querying the host a second time per tool.
    expect(lookups).toBe(2);
  });

  it('tools + query: names delivered via `tools` are never counted as inline overflow (POO-356 review, matches header mode)', async () => {
    // Seven matching candidates; overflow_tool_6 is delivered via the exact
    // `tools` argument first, so only overflow_tool_5 remains as overflow —
    // the count line must say 1, never 2.
    const bigCatalog = Array.from({ length: 7 }, (_, i) => ({
      name: `overflow_tool_${i}`,
      description: `Overflow candidate number ${i}: search things with this tool.`,
    }));
    const schemas = Object.fromEntries(bigCatalog.map(t => [t.name, { description: t.description, inputSchema: { type: 'object' } as Record<string, unknown> }]));
    const ctx = {
      onDemandTools: {
        getEligibleTools: () => bigCatalog,
        activateTools: () => ({ newlyActivated: [], alreadyActive: [] }),
        deliveryMode: 'inline-schema' as const,
        getInlineToolSchema: (bare: string) => schemas[bare],
        markSchemaDelivered: () => {},
      },
    } as unknown as SessionToolContext;
    const result = await handleLoadTools(ctx, { tools: ['overflow_tool_6'], query: 'overflow' });
    expect(result.isError).toBe(false);
    const text = resultText(result);
    expect(text).toContain('Loaded 6 tool schema(s).');
    expect(text).toContain('(1 further catalog match(es) beyond the auto-load limit');
    expect(text).not.toContain('(2 further');
    expect(text).toContain('### overflow_tool_6');
    expect(text).not.toContain('### overflow_tool_5');
  });
});

// ---------------------------------------------------------------------------
// handleLoadTools — header mode stays byte-identical
// ---------------------------------------------------------------------------

describe('handleLoadTools header mode byte-identity (no deliveryMode / header)', () => {
  const HEADER_CASES: Array<{ name: string; args: Record<string, unknown> }> = [
    { name: 'exact names', args: { tools: ['render_ui'] } },
    { name: 'unknown names', args: { tools: ['render_ui', 'deploy_to_production'] } },
    { name: 'keyword query', args: { query: 'sandbox session script render' } },
    { name: 'zero-match query', args: { query: 'zzz-nothing-matches' } },
    { name: 'dedupe', args: { tools: ['render_ui', 'render_ui'] } },
  ];

  for (const tc of HEADER_CASES) {
    it(`"${tc.name}" produces the same text with deliveryMode absent, 'header', and the hooks mounted`, async () => {
      const plain = makeInlineCtx();
      const explicit = makeInlineCtx({ deliveryMode: 'header' });
      const a = await handleLoadTools(plain.ctx, tc.args);
      const b = await handleLoadTools(explicit.ctx, tc.args);
      expect(resultText(b)).toBe(resultText(a));
      expect(b.isError).toBe(a.isError);
      // Activation bookkeeping still runs (schemas/hooks are inert in header mode).
      expect(plain.activated).toEqual(explicit.activated);
      expect(plain.delivered).toEqual([]);
      expect(explicit.delivered).toEqual([]);
    });
  }

  it('header mode still summarizes (never dumps the schema) and keeps the historical wording', async () => {
    const { ctx, activated } = makeInlineCtx();
    const result = await handleLoadTools(ctx, { tools: ['render_ui'] });
    expect(result.isError).toBe(false);
    const text = resultText(result);
    expect(text).toContain('Activated 1 tool(s) for the rest of this session.');
    expect(text).toContain('mcp__session__render_ui — Render an inline generative UI card');
    // One-line purpose summary, NOT the full schema dump.
    expect(text).not.toContain('Input JSON Schema:');
    expect(text).not.toContain('```json');
    expect(text).not.toContain('HOST SUPPLEMENT.');
    expect(activated).toEqual([['render_ui']]);
  });
});

// ---------------------------------------------------------------------------
// formatInlineToolSchemaEntry
// ---------------------------------------------------------------------------

describe('formatInlineToolSchemaEntry', () => {
  it('renders the exact spike block with a single-line schema', () => {
    const block = formatInlineToolSchemaEntry('mermaid_validate', 'Validate mermaid.', { type: 'object' });
    expect(block).toBe(
      [
        '### mermaid_validate',
        'Description: Validate mermaid.',
        'Input JSON Schema:',
        '```json',
        '{"type":"object"}',
        '```',
      ].join('\n')
    );
  });
});

// ---------------------------------------------------------------------------
// unwrapUseToolInvocation — full matrix
// ---------------------------------------------------------------------------

describe('unwrapUseToolInvocation', () => {
  const known = (bare: string) => SESSION_TOOL_NAMES.has(bare);

  it('accepts a valid bare-name dispatch with and without arguments', () => {
    expect(unwrapUseToolInvocation({ name: 'mermaid_validate', arguments: { code: 'graph LR; A-->B' } }, known))
      .toEqual({ ok: true, bareName: 'mermaid_validate', args: { code: 'graph LR; A-->B' } });
    expect(unwrapUseToolInvocation({ name: 'get_session_info' }, known))
      .toEqual({ ok: true, bareName: 'get_session_info', args: {} });
  });

  it('accepts the prefixed name and trims whitespace around it', () => {
    expect(unwrapUseToolInvocation({ name: 'mcp__session__mermaid_validate' }, known))
      .toMatchObject({ ok: true, bareName: 'mermaid_validate' });
    expect(unwrapUseToolInvocation({ name: '  mcp__session__get_session_info  ' }, known))
      .toMatchObject({ ok: true, bareName: 'get_session_info' });
    expect(unwrapUseToolInvocation({ name: '  render_ui  ' }, known))
      .toMatchObject({ ok: true, bareName: 'render_ui' });
  });

  it('rejects non-object and missing-name envelopes (invalid-input / invalid-name)', () => {
    for (const bad of [null, undefined, 'use_tool({})', 42, []]) {
      const res = unwrapUseToolInvocation(bad, known);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('invalid-input');
    }
    for (const bad of [{}, { name: '' }, { name: '   ' }, { name: 42 }, { name: null }]) {
      const res = unwrapUseToolInvocation(bad, known);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('invalid-name');
    }
  });

  it('rejects recursive dispatcher targets (use_tool / load_tools)', () => {
    for (const name of ['use_tool', 'load_tools', 'mcp__session__use_tool', 'mcp__session__load_tools']) {
      const res = unwrapUseToolInvocation({ name }, known);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('recursive');
        expect(res.message).toContain('Recursive dispatcher call rejected');
        expect(res.message).toContain(name.replace('mcp__session__', ''));
      }
    }
  });

  it('rejects non-session tools (native Pi tools and external MCP names) without leaking the catalog', () => {
    for (const name of ['Bash', 'Write', 'Edit', 'Read', 'mcp__github__search', 'deploy_to_production', 'Task', 'Glob']) {
      const res = unwrapUseToolInvocation({ name }, known);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('not-session-tool');
        expect(res.message).toContain(`"${name}" is not an available session tool here`);
      }
    }
  });

  it('rejects non-object arguments: JSON strings, arrays, null — never JSON.parse', () => {
    const stringified = unwrapUseToolInvocation({ name: 'mermaid_validate', arguments: '{"code":"graph LR; A-->B"}' }, known);
    expect(stringified.ok).toBe(false);
    if (!stringified.ok) {
      expect(stringified.reason).toBe('invalid-arguments');
      expect(stringified.message).toContain('you sent a JSON string');
      expect(stringified.message).toContain('Re-send with a proper object for "mermaid_validate"');
    }

    const array = unwrapUseToolInvocation({ name: 'mermaid_validate', arguments: [{ code: 'x' }] }, known);
    expect(array.ok).toBe(false);
    if (!array.ok) expect(array.reason).toBe('invalid-arguments');

    const nullArgs = unwrapUseToolInvocation({ name: 'mermaid_validate', arguments: null }, known);
    expect(nullArgs.ok).toBe(false);
    if (!nullArgs.ok) expect(nullArgs.reason).toBe('invalid-arguments');
  });

  it('rejects prototype-member names, a bare mcp__session__ prefix, and non-lowercase spellings (POO-356 review)', () => {
    // Prototype member names must never resolve through the known-set
    // predicate (a plain-object lookup would hand them the Object prototype).
    for (const name of ['__proto__', 'constructor']) {
      const res = unwrapUseToolInvocation({ name, arguments: {} }, known);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('not-session-tool');
        expect(res.message).toContain(`"${name}" is not an available session tool here`);
      }
    }

    // A BARE prefix strips to the EMPTY name — invalid-name, never an unnamed
    // tool that could fall through to some default target.
    for (const name of ['mcp__session__', '  mcp__session__  ']) {
      const res = unwrapUseToolInvocation({ name }, known);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('invalid-name');
    }

    // Matching is EXACT-CASE against the canonical (lowercase) registry: an
    // uppercase or mixed-case spelling of an eligible tool is NOT that tool.
    for (const name of ['RENDER_UI', 'Render_Ui', 'GET_SESSION_INFO']) {
      const res = unwrapUseToolInvocation({ name }, known);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('not-session-tool');
    }
    // And the prefixed variants behave identically to their bare forms.
    const prefixedUpper = unwrapUseToolInvocation({ name: 'mcp__session__RENDER_UI' }, known);
    expect(prefixedUpper.ok).toBe(false);
    if (!prefixedUpper.ok) expect(prefixedUpper.reason).toBe('not-session-tool');
  });

  it('every rejection carries a non-empty model-facing message', () => {
    const cases: unknown[] = [
      null,
      {},
      { name: 'use_tool' },
      { name: 'Bash' },
      { name: 'get_session_info', arguments: '{}' },
      { name: 'get_session_info', arguments: [] },
    ];
    for (const input of cases) {
      const res = unwrapUseToolInvocation(input, known);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.message.length).toBeGreaterThan(10);
    }
  });
});
