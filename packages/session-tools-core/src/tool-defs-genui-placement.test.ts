import { describe, it, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { SessionToolContext } from './context.ts';
import { handleRenderUi } from './handlers/render-ui.ts';
import {
  GenUIPlacementSchema,
  RenderUiSchema,
  RENDER_UI_MAX_PAYLOAD_BYTES,
  TOOL_DESCRIPTIONS,
} from './tool-defs.ts';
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

  it('rejects values outside the enum (including unknown keys)', () => {
    expect(RenderUiSchema.safeParse({ components: [STAT_CARD], placement: 'beside' }).success).toBe(false);
    expect(RenderUiSchema.safeParse({ components: [STAT_CARD], placement: '' }).success).toBe(false);
    expect(RenderUiSchema.safeParse({ components: [STAT_CARD], placement: 1 }).success).toBe(false);
  });

  it('survives parsing into the same placement value (not stripped)', () => {
    const parsed = RenderUiSchema.parse({ components: [STAT_CARD], placement: 'after-reply' });
    expect(parsed.placement).toBe('after-reply');
  });

  it('GenUIPlacementSchema alone is optional and enum-bound', () => {
    expect(GenUIPlacementSchema.safeParse('before-reply').success).toBe(true);
    expect(GenUIPlacementSchema.safeParse(undefined).success).toBe(true);
    expect(GenUIPlacementSchema.safeParse('above').success).toBe(false);
  });
});

describe('dynamic component-subset schemas carry placement too', () => {
  it('buildRenderUiSchemaForComponentTypes accepts placement', () => {
    const schema = buildRenderUiSchemaForComponentTypes(['stat-card'])!;
    expect(schema.safeParse({ components: [STAT_CARD], placement: 'after-reply' }).success).toBe(true);
    expect(schema.safeParse({ components: [STAT_CARD], placement: 'nope' }).success).toBe(false);
  });

  it('buildRenderUiJsonSchemaForComponentTypes exposes the enum', () => {
    const jsonSchema = buildRenderUiJsonSchemaForComponentTypes(['stat-card'])!;
    const placement = (jsonSchema as { properties?: Record<string, { enum?: string[] }> }).properties?.placement;
    expect(placement).toBeDefined();
    expect(placement!.enum).toEqual(['before-reply', 'after-reply']);
  });
});

describe('TOOL_DESCRIPTIONS.render_ui documents the position contract', () => {
  it('contains the POO-372 placement sentence', () => {
    expect(TOOL_DESCRIPTIONS.render_ui).toContain(
      '- Cards have a default position: data cards render above your final reply, `action-buttons` and `form` below it. Pass `"placement": "before-reply"` or `"after-reply"` to place the whole call on that side instead — for example `after-reply` for a chart your reply introduces as "below".',
    );
  });

  it('keeps the pre-existing rules intact', () => {
    expect(TOOL_DESCRIPTIONS.render_ui).toContain('Render 1-8 interactive UI cards inline in the chat with declarative JSON components.');
    expect(TOOL_DESCRIPTIONS.render_ui).toContain('Keep the payload small: skeleton inline, data in files. Payloads over 4096 bytes are rejected.');
    expect(TOOL_DESCRIPTIONS.render_ui).toContain('Give every component a unique stable "id" — reusing an id in a later call updates that card in place.');
    expect(TOOL_DESCRIPTIONS.render_ui).toContain('View-state operations (filter/sort/group, chart legend/range) are handled client-side by the cards; reserve action-buttons for semantic follow-ups that need the model.');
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
