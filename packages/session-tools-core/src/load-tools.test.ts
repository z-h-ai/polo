import { describe, expect, it } from 'bun:test';
import {
  buildToolCatalog,
  getSessionToolDefs,
  getSessionSafeAllowedToolNames,
  getToolDefsAsJsonSchema,
  ON_DEMAND_RESIDENT_TOOL_NAMES,
  canonicalLoadToolsName,
  rankToolsByQuery,
  LOAD_TOOLS_TOOL_NAME,
  LOAD_TOOLS_QUERY_AUTO_ACTIVATE_LIMIT,
  type OnDemandToolsContext,
  type SessionToolContext,
} from './index.ts';
import { handleLoadTools } from './handlers/load-tools.ts';
import { SESSION_TOOL_DEFS } from './tool-defs.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CATALOG = [
  { name: 'render_ui', description: 'Render an inline generative UI card (stat cards, tables, charts) in the chat.\n\nDetailed multi-paragraph usage notes.' },
  { name: 'transform_data', description: 'Run a sandboxed script that transforms input files into one output file.' },
  { name: 'script_sandbox', description: 'Execute a sandboxed script and return its stdout.' },
  { name: 'goal_update', description: 'Report structured progress on the ACTIVE GOAL of this session.' },
  { name: 'get_session_info', description: 'Get detailed info about a session.' },
];

interface ActivationRecord {
  newlyActivated: string[];
  alreadyActive: string[];
}

/** Build a ctx whose onDemandTools activates against the given mutable set. */
function makeCtx(options?: { onDemand?: OnDemandToolsContext | null; active?: string[] }): {
  ctx: SessionToolContext;
  active: string[];
  activations: ActivationRecord[];
} {
  const active = options?.active ?? [];
  const activations: ActivationRecord[] = [];
  const defaultOnDemand: OnDemandToolsContext = {
      getEligibleTools: () => CATALOG,
      activateTools: (names) => {
        const newlyActivated: string[] = [];
        const alreadyActive: string[] = [];
        for (const name of names) {
          if (active.includes(name)) alreadyActive.push(name);
          else {
            active.push(name);
            newlyActivated.push(name);
          }
        }
        activations.push({ newlyActivated, alreadyActive });
        return { newlyActivated, alreadyActive };
      },
    };
  const onDemand: OnDemandToolsContext | null = options?.onDemand !== undefined
    ? options.onDemand
    : defaultOnDemand;
  return {
    ctx: { onDemandTools: onDemand ?? undefined } as unknown as SessionToolContext,
    active,
    activations,
  };
}

function resultText(result: Awaited<ReturnType<typeof handleLoadTools>>): string {
  return result.content.map(c => c.text).join('\n');
}

// ---------------------------------------------------------------------------
// Registry visibility (includeLoadTools)
// ---------------------------------------------------------------------------

describe('load_tools registry visibility', () => {
  it('is hidden by default (includeLoadTools absent) in every filtered view', () => {
    expect(getSessionToolDefs().map(d => d.name)).not.toContain(LOAD_TOOLS_TOOL_NAME);
    expect(getSessionToolDefs({ allowRequestUserInput: true }).map(d => d.name)).not.toContain(LOAD_TOOLS_TOOL_NAME);
    expect(getSessionSafeAllowedToolNames({ prefix: 'mcp__session__' }).has('mcp__session__load_tools')).toBe(false);
    expect(getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(d => d.name)).not.toContain('mcp__session__load_tools');
  });

  it('appears only when includeLoadTools is explicitly true', () => {
    const defs = getSessionToolDefs({ includeLoadTools: true });
    const def = defs.find(d => d.name === LOAD_TOOLS_TOOL_NAME);
    expect(def).toBeDefined();
    expect(def!.executionMode).toBe('registry');
    expect(def!.safeMode).toBe('allow');
    expect(def!.readOnly).toBe(true);
    expect(def!.handler).toBe(handleLoadTools);

    expect(getSessionSafeAllowedToolNames({ prefix: 'mcp__session__', includeLoadTools: true }).has('mcp__session__load_tools')).toBe(true);
    expect(getToolDefsAsJsonSchema({ prefix: 'mcp__session__', includeLoadTools: true }).map(d => d.name)).toContain('mcp__session__load_tools');
  });

  it('does not disturb the canonical registry declaration of any other tool', () => {
    // load_tools is a NEW entry; every pre-existing def stays untouched.
    const names = SESSION_TOOL_DEFS.map(d => d.name);
    for (const expected of ['SubmitPlan', 'config_validate', 'render_ui', 'request_user_input', 'transform_data']) {
      expect(names).toContain(expected);
    }
    expect(ON_DEMAND_RESIDENT_TOOL_NAMES.has(LOAD_TOOLS_TOOL_NAME)).toBe(true);
    expect(ON_DEMAND_RESIDENT_TOOL_NAMES.has('request_user_input')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Handler behavior
// ---------------------------------------------------------------------------

describe('handleLoadTools', () => {
  it('fails closed with a clear error when the host does not mount onDemandTools', async () => {
    const { ctx } = makeCtx({ onDemand: null });
    const result = await handleLoadTools(ctx, { tools: ['render_ui'] });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('not available in this session');
  });

  it('rejects a fully empty call with a hint plus the catalog size (no catalog leak)', async () => {
    const { ctx } = makeCtx();
    const result = await handleLoadTools(ctx, {});
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text).toContain('5');
    expect(text).not.toContain('render_ui');
    expect(text).not.toContain('transform_data');
  });

  it('activates exact names, accepting bare and mcp__session__-prefixed forms', async () => {
    const { ctx, active } = makeCtx();
    const result = await handleLoadTools(ctx, { tools: ['render_ui', 'mcp__session__transform_data'] });
    expect(result.isError).toBe(false);
    expect(active).toEqual(['render_ui', 'transform_data']);

    const text = resultText(result);
    expect(text).toContain('mcp__session__render_ui');
    expect(text).toContain('mcp__session__transform_data');
    // One-line purpose summary, NOT the full schema/description dump.
    expect(text).toContain('Render an inline generative UI card');
    expect(text).not.toContain('Detailed multi-paragraph usage notes');
  });

  it('reports out-of-catalog names as unavailable without leaking catalog names', async () => {
    const { ctx } = makeCtx();
    const result = await handleLoadTools(ctx, { tools: ['render_ui', 'deploy_to_production'] });
    expect(result.isError).toBe(false);
    const text = resultText(result);
    expect(text).toContain('deploy_to_production');
    expect(text).toContain('not available');
    expect(text).toContain('mcp__session__render_ui');
    // No other catalog names are revealed by the failure path.
    expect(text).not.toContain('script_sandbox');
    expect(text).not.toContain('goal_update');
  });

  it('deduplicates repeated requested names and never reorders already-active tools', async () => {
    const { ctx, active, activations } = makeCtx({ active: ['script_sandbox'] });
    const result = await handleLoadTools(ctx, { tools: ['script_sandbox', 'render_ui', 'script_sandbox'] });
    expect(result.isError).toBe(false);
    expect(active).toEqual(['script_sandbox', 'render_ui']);
    expect(activations[0]!.newlyActivated).toEqual(['render_ui']);
    expect(activations[0]!.alreadyActive).toEqual(['script_sandbox']);
    expect(resultText(result)).toContain('Already active');
  });

  it('query search ranks by hits, activates at most 5, and lists the overflow', async () => {
    // Seven catalog entries all mentioning the keyword — only 5 may
    // auto-activate; the rest are listed by name for a precise follow-up.
    const bigCatalog = Array.from({ length: 7 }, (_, i) => ({
      name: `search_tool_${i}`,
      description: `Search number ${i}: search things with this search tool.`,
    }));
    const activated: string[] = [];
    const ctx = {
      onDemandTools: {
        getEligibleTools: () => bigCatalog,
        activateTools: (names: readonly string[]) => {
          activated.push(...names);
          return { newlyActivated: [...names], alreadyActive: [] };
        },
      },
    } as unknown as SessionToolContext;
    const result = await handleLoadTools(ctx, { query: 'search' });
    expect(result.isError).toBe(false);
    expect(activated).toHaveLength(LOAD_TOOLS_QUERY_AUTO_ACTIVATE_LIMIT);
    const text = resultText(result);
    expect(text).toContain('auto-activation limit');
    expect(text).toContain('search_tool_5');
    expect(text).toContain('search_tool_6');

    // Plain fixture: query activates at most the limit even when everything matches.
    const { ctx: smallCtx, active: smallActive } = makeCtx();
    const smallResult = await handleLoadTools(smallCtx, { query: 'sandbox session script render' });
    expect(smallResult.isError).toBe(false);
    expect(smallActive.length).toBeLessThanOrEqual(LOAD_TOOLS_QUERY_AUTO_ACTIVATE_LIMIT);
  });

  it('rankToolsByQuery orders by hit count desc then stable name order, case-insensitively', () => {
    const ranked = rankToolsByQuery(CATALOG, 'SANDBOX Script');
    expect(ranked[0]!.name).toBe('script_sandbox');
    expect(ranked.map(r => r.name)).toContain('transform_data');
    // Stability: same input → same order.
    const again = rankToolsByQuery(CATALOG, 'SANDBOX Script');
    expect(again.map(r => r.name)).toEqual(ranked.map(r => r.name));
  });

  // POO-350 U3: the placeholder is gone — hosts that DO provide
  // `onDemandTools.loadSkills` get real skill details (positive cases live in
  // the shared package's skill-catalog-on-demand.test.ts). Hosts that do NOT
  // (U2b-era) keep a friendly degradation, no longer an error when tools were
  // requested alongside.
  it('degrades skills-only requests to a friendly not-available error when the host has no loadSkills', async () => {
    const { ctx } = makeCtx();
    const result = await handleLoadTools(ctx, { skills: ['my-skill'] });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('not available in this session');
  });

  it('appends a batch-loading tip and ignores skills when tools were also requested', async () => {
    const { ctx } = makeCtx();
    const result = await handleLoadTools(ctx, { tools: ['render_ui'], skills: ['my-skill'] });
    expect(result.isError).toBe(false);
    const text = resultText(result);
    expect(text).toContain('single load_tools call');
    expect(text).toContain('skill slugs were ignored');
  });

  it('U3: with a host-provided loadSkills, skills return as text and never touch the activation set', async () => {
    const { ctx, active, activations } = makeCtx({
      onDemand: {
        getEligibleTools: () => CATALOG,
        activateTools: (names) => {
          const newlyActivated = [...names];
          for (const name of names) if (!active.includes(name)) active.push(name);
          activations.push({ newlyActivated, alreadyActive: [] });
          return { newlyActivated, alreadyActive: [] };
        },
        loadSkills: (slugs) => ({
          found: slugs.filter(s => s === 'real-skill').map(s => ({
            slug: s,
            name: 'Real Skill',
            description: 'Full description.',
            globs: ['**/*.md'],
            readPath: '/skills/real-skill/SKILL.md',
          })),
          missing: slugs.filter(s => s !== 'real-skill'),
        }),
      },
    });
    const result = await handleLoadTools(ctx, { skills: ['real-skill', 'ghost-skill'] });
    expect(result.isError).toBe(false);
    const text = resultText(result);
    expect(text).toContain('real-skill (Real Skill): Full description.');
    expect(text).toContain('Matching globs: **/*.md');
    expect(text).toContain('/skills/real-skill/SKILL.md');
    expect(text).toContain('do not exist or are not available this turn: ghost-skill');
    expect(text).not.toContain('not available in this session');
    // Skills ride as TEXT only: no tool name was ever activated (the handler
    // does call activateTools with an empty list — recorded as empty).
    expect(active).toEqual([]);
    expect(activations.every(record => record.newlyActivated.length === 0 && record.alreadyActive.length === 0)).toBe(true);
  });

  it('a non-empty query with ZERO matches reports the no-match explicitly (review item 6)', async () => {
    const { ctx } = makeCtx();
    const result = await handleLoadTools(ctx, { query: 'zzz-nothing-matches' });
    expect(result.isError).toBe(false);
    const text = resultText(result);
    expect(text).toContain('No eligible tools matched query "zzz-nothing-matches"');

    // A punctuation-only query tokenizes to zero tokens → also zero matches,
    // never a bare generic Tip. The echoed query is the model's own input, so
    // no catalog name leaks.
    const punct = await handleLoadTools(makeCtx().ctx, { query: '!!!。。。' });
    expect(punct.isError).toBe(false);
    expect(resultText(punct)).toContain('No eligible tools matched query');
    expect(resultText(punct)).not.toContain('render_ui');
    expect(resultText(punct)).not.toContain('transform_data');
  });

  it('tools + query: queryOverflow never re-lists names already activated via tools (review item 6)', async () => {
    // Seven candidates, all matching; stable code-point order puts tool_6 in
    // the overflow slice, but it was activated via the exact `tools` argument
    // first — the overflow line must not double-list it.
    const bigCatalog = Array.from({ length: 7 }, (_, i) => ({
      name: `overflow_tool_${i}`,
      description: `Overflow candidate number ${i}: search things with this tool.`,
    }));
    const activated: string[] = [];
    const ctx = {
      onDemandTools: {
        getEligibleTools: () => bigCatalog,
        activateTools: (names: readonly string[]) => {
          activated.push(...names);
          return { newlyActivated: [...names], alreadyActive: [] };
        },
      },
    } as unknown as SessionToolContext;
    const result = await handleLoadTools(ctx, { tools: ['overflow_tool_6'], query: 'overflow' });
    expect(result.isError).toBe(false);

    const text = resultText(result);
    const overflowLine = text.split('\n').find(line => line.includes('auto-activation limit'));
    expect(overflowLine).toBeDefined();
    expect(overflowLine).toContain('overflow_tool_5');
    expect(overflowLine).not.toContain('overflow_tool_6');
    // Activated exactly once, via the exact-name argument, ahead of the
    // query's auto-activation batch.
    expect(activated).toEqual([
      'overflow_tool_6',
      'overflow_tool_0',
      'overflow_tool_1',
      'overflow_tool_2',
      'overflow_tool_3',
      'overflow_tool_4',
    ]);
  });
});

// ---------------------------------------------------------------------------
// canonicalLoadToolsName
// ---------------------------------------------------------------------------

describe('canonicalLoadToolsName', () => {
  it('strips the mcp__session__ prefix and trims whitespace', () => {
    expect(canonicalLoadToolsName('render_ui')).toBe('render_ui');
    expect(canonicalLoadToolsName('mcp__session__render_ui')).toBe('render_ui');
    expect(canonicalLoadToolsName('  mcp__session__render_ui ')).toBe('render_ui');
    expect(canonicalLoadToolsName('mcp__other__thing')).toBe('mcp__other__thing');
  });
});

// ---------------------------------------------------------------------------
// buildToolCatalog
// ---------------------------------------------------------------------------

describe('buildToolCatalog', () => {
  it('returns an empty string when no on-demand tools remain after filtering', () => {
    expect(buildToolCatalog([])).toBe('');
    expect(buildToolCatalog([{ name: 'load_tools', description: 'resident' }, { name: 'request_user_input', description: 'resident' }])).toBe('');
  });

  it('excludes the resident core and any explicit excludeNames', () => {
    const catalog = buildToolCatalog(
      [{ name: 'load_tools', description: 'x' }, ...CATALOG, { name: 'request_user_input', description: 'x' }],
      { excludeNames: ['goal_update'] },
    );
    // No ENTRY lines for the residents (the header instructions legitimately
    // mention load_tools as the loading entry).
    expect(catalog).not.toContain('- load_tools:');
    expect(catalog).not.toContain('- request_user_input:');
    expect(catalog).not.toContain('goal_update');
    expect(catalog).toContain('render_ui');
  });

  it('sorts by name in locale-independent code-point order regardless of input order', () => {
    const a = buildToolCatalog([...CATALOG]);
    const b = buildToolCatalog([...CATALOG].reverse());
    expect(a).toBe(b);

    const lineOrder = a.split('\n').filter(line => line.startsWith('- ')).map(line => line.split(':')[0]!);
    expect(lineOrder).toEqual([...lineOrder].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
    expect(lineOrder[0]).toBe('- get_session_info');
  });

  it('renders one line per tool wrapped in the <tool_catalog> block with loading instructions', () => {
    const catalog = buildToolCatalog(CATALOG);
    expect(catalog.startsWith('<tool_catalog>')).toBe(true);
    expect(catalog.endsWith('</tool_catalog>')).toBe(true);
    expect(catalog).toContain('load_tools');
    const lines = catalog.split('\n');
    const entryLines = lines.filter(line => line.startsWith('- '));
    expect(entryLines).toHaveLength(CATALOG.length);
    for (const line of entryLines) {
      expect(line).toMatch(/^- [a-z_]+: .+/);
    }
  });

  it('truncates long descriptions to a one-liner', () => {
    const longDescription = `${'x'.repeat(400)}. Second sentence.`;
    const catalog = buildToolCatalog([{ name: 'chatty_tool', description: longDescription }]);
    expect(catalog).toContain('chatty_tool');
    const entryLine = catalog.split('\n').find(line => line.startsWith('- chatty_tool'))!;
    expect(entryLine.length).toBeLessThan(200);
    expect(entryLine).toContain('…');
    expect(catalog).not.toContain('Second sentence');
    expect(catalog).toContain('ALREADY present in your available function/tool list, call it directly without calling load_tools');
  });

  it('POO-357: mode "native" is the default and is byte-identical to the pre-3b block', () => {
    // Existing callers/tests stay byte-identical: omitting mode === 'native'.
    expect(buildToolCatalog([...CATALOG])).toBe(buildToolCatalog([...CATALOG], { mode: 'native' }));
    expect(buildToolCatalog([...CATALOG], {})).toBe(buildToolCatalog([...CATALOG], { mode: 'native' }));
    expect(buildToolCatalog([...CATALOG], { mode: 'native' })).toContain('loaded on demand');
    // excludeNames keeps working in both modes.
    expect(buildToolCatalog([...CATALOG], { excludeNames: ['render_ui'], mode: 'dispatcher' }))
      .not.toContain('- render_ui:');
  });

  it('POO-357: mode "dispatcher" swaps the header wording for the fixed-header dispatcher protocol', () => {
    const catalog = buildToolCatalog([...CATALOG], { mode: 'dispatcher' });
    expect(catalog.startsWith('<tool_catalog>\n')).toBe(true);
    expect(catalog.endsWith('\n</tool_catalog>')).toBe(true);
    expect(catalog).toContain('The session tools below are NOT in your top-level tool list');
    expect(catalog).toContain('mcp__session__use_tool — see <dispatcher_instructions>.');
    expect(catalog).not.toContain('loaded on demand');
    expect(catalog).not.toContain('ALREADY present in your available function/tool list');
    // Entry lines are unchanged — only the wording around them differs.
    const native = buildToolCatalog([...CATALOG]);
    expect(catalog.split('\n').filter(line => line.startsWith('- ')))
      .toEqual(native.split('\n').filter(line => line.startsWith('- ')));
    // Sorting / residency filtering are shared with the native mode.
    const reversed = buildToolCatalog([...CATALOG].reverse(), { mode: 'dispatcher' });
    expect(reversed).toBe(catalog);
  });
});
