import { describe, expect, it } from 'bun:test';
import { createEditToolDefinition } from '@mariozechner/pi-coding-agent';
import { allowPoloAiMetadataProperties, stripPoloAiMetadata } from './polo-ai-metadata-schema.ts';

describe('Polo AI metadata schema compatibility for Pi tools', () => {
  it('widens a strict Edit-like schema with optional Polo AI metadata properties', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              oldText: { type: 'string' },
              newText: { type: 'string' },
            },
            required: ['oldText', 'newText'],
          },
        },
      },
      required: ['path', 'edits'],
    };

    const widened = allowPoloAiMetadataProperties(schema);

    expect(widened).not.toBe(schema);
    expect(widened.additionalProperties).toBe(false);
    expect(widened.required).toEqual(schema.required);
    expect(widened.required).not.toContain('_displayName');
    expect(widened.required).not.toContain('_intent');
    expect(widened.properties._displayName).toBeDefined();
    expect(widened.properties._intent).toBeDefined();
    expect(widened.properties.path).toBe(schema.properties.path);
    expect(widened.properties.edits).toBe(schema.properties.edits);
  });

  it('widens the actual Pi Edit tool schema without making metadata required', () => {
    const editTool = createEditToolDefinition('/tmp');
    const widened = allowPoloAiMetadataProperties(editTool.parameters);
    const widenedSchema = widened as {
      additionalProperties?: unknown;
      properties: Record<string, unknown>;
      required?: string[];
    };

    expect(widenedSchema.additionalProperties).toBe(false);
    expect(widenedSchema.properties._displayName).toBeDefined();
    expect(widenedSchema.properties._intent).toBeDefined();
    expect(widenedSchema.required ?? []).not.toContain('_displayName');
    expect(widenedSchema.required ?? []).not.toContain('_intent');
  });

  // POO-361: the model sometimes emits the metadata WITHOUT the leading
  // underscore — both spellings must be allowed through the strict schema.
  it('widens all FOUR metadata keys (plain spellings included)', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string' },
      },
      required: ['path'],
    };

    const widened = allowPoloAiMetadataProperties(schema) as {
      properties: Record<string, unknown>;
    };

    expect(widened.properties._displayName).toBeDefined();
    expect(widened.properties._intent).toBeDefined();
    expect(widened.properties.displayName).toBeDefined();
    expect(widened.properties.intent).toBeDefined();
  });

  it('preserves upstream metadata properties if Pi defines them later', () => {
    const upstreamDisplayName = { type: 'string', description: 'upstream display name' };
    const upstreamIntent = { type: 'string', description: 'upstream intent' };
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        _displayName: upstreamDisplayName,
        _intent: upstreamIntent,
        path: { type: 'string' },
      },
      required: ['path'],
    };

    const widened = allowPoloAiMetadataProperties(schema);

    expect(widened.properties._displayName).toBe(upstreamDisplayName);
    expect(widened.properties._intent).toBe(upstreamIntent);
  });

  it('returns unknown schema shapes unchanged', () => {
    expect(allowPoloAiMetadataProperties(undefined)).toBeUndefined();
    expect(allowPoloAiMetadataProperties('schema')).toBe('schema');

    const noProperties = { type: 'string' };

    expect(allowPoloAiMetadataProperties(noProperties)).toBe(noProperties);
  });

  it('strips Polo AI metadata before upstream Pi tool execution', () => {
    const input = {
      _displayName: 'Edit Lines',
      _intent: 'Add punctuation',
      path: 'random',
      edits: [{ oldText: 'a', newText: 'b' }],
    };

    const clean = stripPoloAiMetadata(input);

    expect(clean).toEqual({
      path: 'random',
      edits: [{ oldText: 'a', newText: 'b' }],
    });
    expect(clean).not.toHaveProperty('_displayName');
    expect(clean).not.toHaveProperty('_intent');
    expect(input).toHaveProperty('_displayName', 'Edit Lines');
    expect(input).toHaveProperty('_intent', 'Add punctuation');
  });

  // POO-361: plain spellings are stripped too — and non-string values as
  // well (metadata is display-only, never validated).
  it('strips all FOUR metadata keys regardless of the value type', () => {
    const clean = stripPoloAiMetadata({
      displayName: 'Plain',
      intent: 42,
      nestedIntent: 'not-metadata',
      path: 'random',
    });

    expect(clean).toEqual({ nestedIntent: 'not-metadata', path: 'random' });
  });

  it('declaredKeys win: a tool that declares `intent` keeps it, the rest are stripped', () => {
    const clean = stripPoloAiMetadata(
      { intent: 'real-argument', _intent: 'metadata', displayName: 'metadata', path: 'random' },
      ['path', 'intent'],
    );

    expect(clean).toEqual({ intent: 'real-argument', path: 'random' });
  });

  it('returns the same input object when no metadata is present', () => {
    const input = { path: 'random' };
    expect(stripPoloAiMetadata(input)).toBe(input);
  });
});

it('poloAiMetadataSchema mapping: _intent/intent get the intent description, the display-name keys theirs (review 2026-12-14)', () => {
  // The mapping used to check endsWith('Intent') — `_intent` ends in
  // lowercase `intent`, so every key silently received the display-name
  // description. Lock the correct mapping here so a regression is visible.
  const schema = {
    type: 'object',
    properties: { path: { type: 'string' } },
    additionalProperties: false,
    required: ['path'],
  };
  const widened = allowPoloAiMetadataProperties(schema) as typeof schema & { properties: Record<string, { description?: string }> };
  expect(widened.properties._intent?.description).toContain('intent');
  expect(widened.properties.intent?.description).toContain('intent');
  expect(widened.properties._displayName?.description).toContain('display only');
  expect(widened.properties.displayName?.description).toContain('display only');
  expect(widened.properties._intent?.description).not.toBe(widened.properties._displayName?.description);
});
