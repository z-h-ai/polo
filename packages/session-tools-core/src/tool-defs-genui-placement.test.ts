import { describe, it, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { validateToolArguments } from '@mariozechner/pi-ai';
import type { SessionToolContext } from './context.ts';
import { handleRenderUi } from './handlers/render-ui.ts';
import {
  buildToolCatalog,
  GenUIPlacementSchema,
  getToolDefsAsJsonSchema,
  RenderUiSchema,
  RENDER_UI_MAX_PAYLOAD_BYTES,
  TOOL_DESCRIPTIONS,
} from './tool-defs.ts';
import { summarizeDescription } from './handlers/load-tools.ts';
import {
  buildRenderUiJsonSchemaForComponentTypes,
  buildRenderUiSchemaForComponentTypes,
} from './genui-schema.ts';

// POO-372 — the optional render_ui `placement` field: schema surface (static
// canonical schema + dynamic per-component subsets + JSON Schema forms), the
// tool description contract, and the handler pass-through. Position
// SEMANTICS on the render side live in packages/ui
// (genui-placement.test.ts / genui-card-reply-order.isolated.ts).

const STAT_CARD = { id: 's1', type: 'stat-card', label: 'Total', value: 42 } as const;

describe('RenderUiSchema placement field', () => {
  it('accepts both enum values and passes without the field', () => {
    expect(RenderUiSchema.safeParse({ components: [STAT_CARD], placement: 'before-reply' }).success).toBe(true);
    expect(RenderUiSchema.safeParse({ components: [STAT_CARD], placement: 'after-reply' }).success).toBe(true);
    expect(RenderUiSchema.safeParse({ components: [STAT_CARD] }).success).toBe(true);
  });

  it('falls back to the default on values outside the enum (invalid → undefined, components intact)', () => {
    // POO-372 review fix: the contract is "omitted OR invalid → the
    // renderer's type-based default", so any non-enum value must parse
    // successfully into `placement: undefined` — never a whole-call rejection.
    const invalidValues = ['below', 'AFTER-REPLY', true, null, ''];
    for (const schema of [RenderUiSchema, buildRenderUiSchemaForComponentTypes(['stat-card'])!]) {
      for (const value of invalidValues) {
        const parsed = schema.safeParse({ components: [STAT_CARD], placement: value });
        expect(parsed.success).toBe(true);
        if (parsed.success) {
          expect(parsed.data.placement).toBeUndefined();
          // The components payload itself is preserved (schema defaults aside).
          expect(parsed.data.components).toHaveLength(1);
          expect(parsed.data.components[0].id).toBe(STAT_CARD.id);
          expect(parsed.data.components[0].type).toBe('stat-card');
        }
      }
    }
  });

  it('strips unknown top-level keys instead of rejecting the call', () => {
    const parsed = RenderUiSchema.safeParse({ components: [STAT_CARD], placement: 'after-reply', someUnknownKey: 1 });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.placement).toBe('after-reply');
      expect((parsed.data as Record<string, unknown>).someUnknownKey).toBeUndefined();
    }
  });

  it('survives parsing into the same placement value (not stripped)', () => {
    const parsed = RenderUiSchema.parse({ components: [STAT_CARD], placement: 'after-reply' });
    expect(parsed.placement).toBe('after-reply');
  });

  it('GenUIPlacementSchema alone is optional and falls back to undefined on invalid values', () => {
    expect(GenUIPlacementSchema.safeParse('before-reply').success).toBe(true);
    expect(GenUIPlacementSchema.safeParse(undefined).success).toBe(true);
    const invalid = GenUIPlacementSchema.safeParse('above');
    expect(invalid.success).toBe(true);
    if (invalid.success) {
      expect(invalid.data).toBeUndefined();
    }
  });
});

describe('dynamic component-subset schemas carry placement too', () => {
  it('buildRenderUiSchemaForComponentTypes accepts placement and falls back on invalid values', () => {
    const schema = buildRenderUiSchemaForComponentTypes(['stat-card'])!;
    expect(schema.safeParse({ components: [STAT_CARD], placement: 'after-reply' }).success).toBe(true);
    const invalid = schema.safeParse({ components: [STAT_CARD], placement: 'nope' });
    expect(invalid.success).toBe(true);
    if (invalid.success) {
      expect(invalid.data.placement).toBeUndefined();
    }
  });

  it('buildRenderUiJsonSchemaForComponentTypes exposes the enum', () => {
    const jsonSchema = buildRenderUiJsonSchemaForComponentTypes(['stat-card'])!;
    const placement = (jsonSchema as { properties?: Record<string, { enum?: string[] }> }).properties?.placement;
    expect(placement).toBeDefined();
    expect(placement!.enum).toEqual(['before-reply', 'after-reply']);
  });
});

describe('model-facing JSON Schema shape (zodToJsonSchema $refStrategy none)', () => {
  // POO-372 review fix: `.catch(undefined)` must be invisible to the model —
  // the JSON Schema the provider sees must stay `type: 'string'` +
  // `enum: ['before-reply','after-reply']` with placement NOT required,
  // for BOTH the static canonical schema and the dynamic per-component subsets.
  it('static RenderUiSchema converts with the same enum shape and placement not required', () => {
    // Same `as never` rationale as genui-schema.ts: the union schema's deep
    // generic chains blow up TS instantiation depth in zodToJsonSchema's call.
    const jsonSchema = zodToJsonSchema(RenderUiSchema as never, { $refStrategy: 'none' }) as {
      properties?: Record<string, { type?: string; enum?: string[] }>;
      required?: string[];
    };
    const placement = jsonSchema.properties?.placement;
    expect(placement).toBeDefined();
    expect(placement!.type).toBe('string');
    expect(placement!.enum).toEqual(['before-reply', 'after-reply']);
    expect(jsonSchema.required ?? []).not.toContain('placement');
    expect(jsonSchema.required).toContain('components');
  });

  it('dynamic buildRenderUiSchemaForComponentTypes converts with the same enum shape and placement not required', () => {
    const jsonSchema = zodToJsonSchema(buildRenderUiSchemaForComponentTypes(['stat-card']) as never, { $refStrategy: 'none' }) as {
      properties?: Record<string, { type?: string; enum?: string[] }>;
      required?: string[];
    };
    const placement = jsonSchema.properties?.placement;
    expect(placement).toBeDefined();
    expect(placement!.type).toBe('string');
    expect(placement!.enum).toEqual(['before-reply', 'after-reply']);
    expect(jsonSchema.required ?? []).not.toContain('placement');
  });
});

describe('SDK argument validation is the real gate for placement (pi-ai validateToolArguments)', () => {
  // POO-372 real-device finding (deepseek-flash): `validateToolArguments` runs
  // on the MODEL-side JSON Schema BEFORE the tool handler executes — it, not
  // the zod schema, is the production gate. The schema below must be the exact
  // one generated for the model by getToolDefsAsJsonSchema
  // (zodToJsonSchema with $refStrategy 'none', top-level additionalProperties
  // stripped), so these tests pin the shipped behavior, not a hand-written copy.
  const renderUiTool = () => {
    const def = getToolDefsAsJsonSchema({ allowRenderUi: true }).find(d => d.name === 'render_ui')!;
    return {
      name: def.name,
      description: def.description,
      parameters: def.inputSchema,
    } as unknown as Parameters<typeof validateToolArguments>[0];
  };
  const toolCall = (args: Record<string, unknown>) =>
    ({ type: 'toolCall', id: 'poo372-probe', name: 'render_ui', arguments: args }) as const;
  const card = { id: 's1', type: 'stat-card', label: 'Total', value: 42 };

  it('accepts a call-level placement and the validated arguments keep its value', () => {
    const args = validateToolArguments(renderUiTool(), toolCall({ components: [card], placement: 'after-reply' }));
    expect(args.placement).toBe('after-reply');
  });

  it('accepts a call without placement', () => {
    const args = validateToolArguments(renderUiTool(), toolCall({ components: [card] }));
    expect(args.placement).toBeUndefined();
  });

  it('rejects an invalid top-level placement value before the handler runs', () => {
    // The enum stays in the model-facing JSON Schema, so 'below' never reaches
    // the handler — the SDK throws first (zod `.catch` is defense in depth).
    expect(() =>
      validateToolArguments(renderUiTool(), toolCall({ components: [card], placement: 'below' })),
    ).toThrow('Validation failed for tool');
  });

  it('rejects placement nested inside a component object (additionalProperties: false)', () => {
    // The exact real-device failure: the model wrote placement into a
    // component, and this SDK gate rejected the whole call with
    // `components.0: must not have additional properties` before the handler.
    expect(() =>
      validateToolArguments(
        renderUiTool(),
        toolCall({ components: [{ ...card, placement: 'after-reply' }], placement: 'after-reply' }),
      ),
    ).toThrow('must not have additional properties');
  });
});

describe('TOOL_DESCRIPTIONS.render_ui documents the position contract', () => {
  it('contains the POO-372 placement sentence (call-level argument, never inside a component)', () => {
    expect(TOOL_DESCRIPTIONS.render_ui).toContain(
      '- Cards have a default position: data cards render above your final reply, `action-buttons` and `form` below it. To place a whole call on the other side, set the call-level argument `"placement": "before-reply"` or `"after-reply"` next to `components` — never inside a component object. Example: `{"components":[...],"placement":"after-reply"}` for a chart your reply introduces as "below".',
    );
    expect(TOOL_DESCRIPTIONS.render_ui).toContain('next to `components`');
    expect(TOOL_DESCRIPTIONS.render_ui).toContain('never inside a component object');
    expect(TOOL_DESCRIPTIONS.render_ui).toContain('describe its real position');
    expect(TOOL_DESCRIPTIONS.render_ui).toContain('call buttons and forms "below", data cards "above"');
  });

  it('keeps the pre-existing rules intact', () => {
    // POO-592: the first sentence now names the content moment (decide /
    // choose / confirm / act); the old pin ("Render 1-8 interactive UI cards
    // inline in the chat with declarative JSON components.") pinned the
    // pre-POO-592 copy — proven outdated by the red evidence in
    // .pipeline/baseline-red/poo592-placement-old-pin-red.log.
    expect(TOOL_DESCRIPTIONS.render_ui).toContain(
      'Render 1-8 interactive UI cards inline in the chat with declarative JSON components, for moments when the user should decide, choose, confirm or act on data.',
    );
    expect(TOOL_DESCRIPTIONS.render_ui).toContain('Keep the payload small: skeleton inline, data in files. Payloads over 4096 bytes are rejected.');
    expect(TOOL_DESCRIPTIONS.render_ui).toContain('Give every component a unique stable "id" — reusing an id in a later call updates that card in place.');
    expect(TOOL_DESCRIPTIONS.render_ui).toContain('View-state operations (filter/sort/group, chart legend/range) are handled client-side by the cards; reserve action-buttons for semantic follow-ups that need the model.');
  });

  it('POO-592 GG-01: the first sentence carries the content-moment trigger and survives summarizeDescription untruncated (≤160 chars)', () => {
    const summary = summarizeDescription(TOOL_DESCRIPTIONS.render_ui);
    // Untruncated: the summary IS the full first sentence (no "…" suffix), so
    // the catalog row, the load_tools result line and the Claude top-level
    // description all carry the same wording from this one source.
    expect(summary).toBe(
      'Render 1-8 interactive UI cards inline in the chat with declarative JSON components, for moments when the user should decide, choose, confirm or act on data.',
    );
    expect(summary.length).toBeLessThanOrEqual(160);
    // No mid-sentence abbreviation that summarizeDescription would treat as a
    // sentence boundary ("e.g. " etc. would cut the trigger off the catalog row).
    expect(summary.slice(0, -1)).not.toMatch(/[.!?。](\s|$)/);
  });

  it('POO-592 GG-01: the two data-display sentences stay in the full description unchanged', () => {
    expect(TOOL_DESCRIPTIONS.render_ui).toContain('Use this instead of plain text when the answer is actionable or data-dense.');
    expect(TOOL_DESCRIPTIONS.render_ui).toContain('Prefer datatable/spreadsheet blocks for static display; prefer render_ui when the user should act.');
  });

  it('POO-592 GG-01: the catalog row for render_ui carries the new trigger; the generate_app row does not regress', () => {
    const catalog = buildToolCatalog([{ name: 'render_ui', description: TOOL_DESCRIPTIONS.render_ui }]);
    expect(catalog).toContain(
      '- render_ui: Render 1-8 interactive UI cards inline in the chat with declarative JSON components, for moments when the user should decide, choose, confirm or act on data.',
    );
    const appCatalog = buildToolCatalog([{ name: 'generate_app', description: TOOL_DESCRIPTIONS.generate_app }]);
    expect(appCatalog).toContain(
      '- generate_app: Create an app for the user: one self-contained HTML file shown in the conversation.',
    );
  });
});

describe('handleRenderUi with placement', () => {
  let rootDir: string;
  let sessionDir: string;
  let dataDir: string;

  function ctx(overrides: Partial<SessionToolContext> = {}): SessionToolContext {
    return {
      sessionId: 'test-session',
      workspacePath: rootDir,
      sourcesPath: join(rootDir, 'sources'),
      skillsPath: join(rootDir, 'skills'),
      plansFolderPath: join(sessionDir, 'plans'),
      callbacks: {
        onPlanSubmitted: () => {},
        onAuthRequest: () => {},
      },
      fs: {
        exists: () => false,
        readFile: () => '',
        readFileBuffer: () => Buffer.from(''),
        writeFile: () => {},
        isDirectory: () => false,
        readdir: () => [],
        stat: () => ({ size: 0, isDirectory: () => false }),
      },
      loadSourceConfig: () => null,
      sessionPath: sessionDir,
      dataPath: dataDir,
      ...overrides,
    };
  }

  // Minimal fixture: no data-table in these payloads, so no data/ files needed.
  const mkRoot = () => {
    rootDir = mkdtempSync(join(tmpdir(), 'render-ui-placement-'));
    sessionDir = join(rootDir, 'session');
    dataDir = join(sessionDir, 'data');
    mkdirSync(dataDir, { recursive: true });
  };

  it('accepts a payload with placement and the ack text stays component-only', async () => {
    mkRoot();
    try {
      const result = await handleRenderUi(ctx(), {
        components: [{ id: 'chart', type: 'stat-card', label: 'Total', value: 42 }],
        placement: 'after-reply',
      } as Parameters<typeof handleRenderUi>[1]);

      expect(result.isError).toBe(false);
      const text = result.content[0]?.text ?? '';
      expect(text).toContain('Rendered 1 UI card component(s):');
      expect(text).toContain('stat-card "chart"');
      // Placement is a renderer-side hint: the ack text must not grow.
      expect(text).not.toContain('placement');
      expect(text).toContain('Reusing a component id in a later render_ui call updates that card in place.');
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('renders the cards when placement is invalid (fallback, not an isError)', async () => {
    // POO-372 review fix: an invalid placement value must degrade to the
    // default position at the handler level too — cards go out, no
    // `[genui:invalid-type]` whole-call rejection.
    mkRoot();
    try {
      for (const placement of ['below', 'AFTER-REPLY', true, null, '']) {
        const result = await handleRenderUi(ctx(), {
          components: [{ id: 'chart', type: 'stat-card', label: 'Total', value: 42 }],
          placement,
        } as Parameters<typeof handleRenderUi>[1]);

        expect(result.isError).toBe(false);
        const text = result.content[0]?.text ?? '';
        expect(text).toContain('Rendered 1 UI card component(s):');
        expect(text).toContain('stat-card "chart"');
        expect(text).not.toContain('[genui:invalid-type]');
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps the 4096-byte cap on components — placement does not raise it', async () => {
    // The cap measures JSON.stringify({ components }) only, before and after
    // POO-372; a components array that fits stays valid WITH placement.
    const tightComponents = [{
      id: 'tight',
      type: 'alert' as const,
      severity: 'info' as const,
      message: 'x'.repeat(RENDER_UI_MAX_PAYLOAD_BYTES - 120),
    }];
    const fits = JSON.stringify({ components: tightComponents }).length;
    expect(fits).toBeLessThanOrEqual(RENDER_UI_MAX_PAYLOAD_BYTES);

    const withPlacement = RenderUiSchema.safeParse({ components: tightComponents, placement: 'after-reply' });
    expect(withPlacement.success).toBe(true);

    // And the same cap still rejects over-limit payloads even when placement
    // is present.
    const overComponents = [{
      id: 'big',
      type: 'alert' as const,
      severity: 'info' as const,
      message: 'x'.repeat(RENDER_UI_MAX_PAYLOAD_BYTES + 1),
    }];
    const over = RenderUiSchema.safeParse({ components: overComponents, placement: 'after-reply' });
    expect(over.success).toBe(false);
    if (!over.success) {
      expect(JSON.stringify(over.error.issues)).toContain('exceeds');
    }
  });
});
