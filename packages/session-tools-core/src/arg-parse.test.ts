/**
 * POO-361 — tolerant session-tool argument parsing.
 *
 * Covers the metadata-key tolerance (both spellings, root level only,
 * declared keys win, non-string values still stripped) and the complete
 * rejection messages (every issue, unknown keys named, allowed keys listed).
 */

import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import {
  POLO_AI_METADATA_KEYS,
  parseSessionToolArgs,
  sessionToolDeclaredKeys,
  stripUndeclaredPoloAiMetadata,
} from './arg-parse.ts';

const SearchSchema = z.object({
  query: z.string().min(1),
  scope: z.enum(['files', 'facts']),
  limit: z.number().int().optional(),
}).strict();

describe('POLO_AI_METADATA_KEYS', () => {
  it('covers both spellings: canonical underscored and the plain variants', () => {
    expect([...POLO_AI_METADATA_KEYS]).toEqual(['_displayName', '_intent', 'displayName', 'intent']);
  });
});

describe('sessionToolDeclaredKeys', () => {
  it('lists the root keys of a zod object schema', () => {
    expect(sessionToolDeclaredKeys(SearchSchema)).toEqual(['query', 'scope', 'limit']);
  });

  it('returns [] defensively when there is no shape', () => {
    expect(sessionToolDeclaredKeys(undefined)).toEqual([]);
    expect(sessionToolDeclaredKeys(null)).toEqual([]);
    expect(sessionToolDeclaredKeys(z.string())).toEqual([]);
    expect(sessionToolDeclaredKeys({})).toEqual([]);
  });
});

describe('stripUndeclaredPoloAiMetadata', () => {
  it('strips all four keys when no declaredKeys are given', () => {
    const clean = stripUndeclaredPoloAiMetadata({
      _displayName: 'A', _intent: 'i', displayName: 'B', intent: 'j', query: 'q',
    });
    expect(clean).toEqual({ query: 'q' });
  });

  it('keeps keys the schema declares and strips only the undeclared ones', () => {
    const clean = stripUndeclaredPoloAiMetadata(
      { intent: 'real-arg', _intent: 'metadata', query: 'q' },
      ['intent', 'query'],
    );
    expect(clean).toEqual({ intent: 'real-arg', query: 'q' });
  });

  it('never touches nested objects and returns the input untouched when nothing matches', () => {
    const input = { query: 'q', inner: { intent: 'nested-business-data' } };
    expect(stripUndeclaredPoloAiMetadata(input, ['query'])).toBe(input);
  });
});

describe('parseSessionToolArgs — metadata tolerance', () => {
  it('succeeds when either plain spelling rides alone (metadata stripped, not passed to data)', () => {
    const withDisplayName = parseSessionToolArgs(SearchSchema, {
      query: 'q', scope: 'files', displayName: 'Search the files',
    });
    expect(withDisplayName.ok).toBe(true);
    if (withDisplayName.ok) {
      expect(withDisplayName.data).toEqual({ query: 'q', scope: 'files' });
    }

    const withIntent = parseSessionToolArgs(SearchSchema, {
      query: 'q', scope: 'files', intent: 'look up',
    });
    expect(withIntent.ok).toBe(true);
    if (withIntent.ok) {
      expect(withIntent.data).toEqual({ query: 'q', scope: 'files' });
    }
  });

  it('strips BOTH spellings when the plain and underscored forms appear together', () => {
    const result = parseSessionToolArgs(SearchSchema, {
      query: 'q', scope: 'facts', intent: 'j', _intent: 'canonical', displayName: 'B', _displayName: 'A',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toEqual({ query: 'q', scope: 'facts' });
      expect(Object.keys(result.data).sort()).toEqual(['query', 'scope']);
    }
  });

  it('nested unknown keys are reported without the ROOT allowed-keys list (review 2026-12-14)', () => {
    const NestedSchema = z.object({
      entries: z.array(z.object({ title: z.string(), body: z.string() }).strict()).min(1),
    }).strict();
    const result = parseSessionToolArgs(NestedSchema, {
      entries: [{ title: 't', body: 'b', extra: 1 }],
    });
    expect(result.ok).toBe(false);
    // The rejection names the nested path and the offending key…
    expect(result.ok === false && result.message).toContain('entries.0');
    expect(result.ok === false && result.message).toContain('extra');
    // …but NOT the root allowed-keys list, which would be wrong here.
    expect(result.ok === false && result.message).not.toContain('allowed keys');
    // Root-level rejections keep the list.
    const root = parseSessionToolArgs(SearchSchema, { query: 'q', scope: 'files', qury: 1 });
    expect(root.ok).toBe(false);
    expect(root.ok === false && root.message).toContain('allowed keys');
  });

  it('non-object args go to the schema as-is (the model sees the received type, not missing fields)', () => {
    const result = parseSessionToolArgs(SearchSchema, 'oops');
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toContain('Expected object');
  });

  it('strips metadata even when the value is not a string (display-only, never validated)', () => {
    const result = parseSessionToolArgs(SearchSchema, {
      query: 'q', scope: 'files', intent: 42, displayName: { nested: true },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toEqual({ query: 'q', scope: 'files' });
    }
  });

  it('declared keys win: a schema that declares `intent` keeps it as business data', () => {
    const DeclaresIntentSchema = z.object({
      intent: z.string(),
    }).strict();
    const result = parseSessionToolArgs(DeclaresIntentSchema, { intent: 'real argument' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.intent).toBe('real argument');
    }
    // …while the other metadata spellings are still stripped around it.
    const mixed = parseSessionToolArgs(DeclaresIntentSchema, { intent: 'real', _intent: 'meta' });
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      expect(mixed.data).toEqual({ intent: 'real' });
    }
  });

  it('only touches ROOT keys: nested objects keep their same-named keys', () => {
    const NestedSchema = z.object({
      outer: z.string(),
      inner: z.object({ intent: z.string(), displayName: z.string() }).strict(),
    }).strict();
    const result = parseSessionToolArgs(NestedSchema, {
      outer: 'a',
      intent: 'strip-me',
      _displayName: 'strip-me-too',
      inner: { intent: 'keep-me', displayName: 'keep-me' },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.inner).toEqual({ intent: 'keep-me', displayName: 'keep-me' });
    }
  });
});

describe('parseSessionToolArgs — rejection messages (rule 04)', () => {
  it('reports the missing required fields when stripping leaves nothing behind', () => {
    const result = parseSessionToolArgs(SearchSchema, { _displayName: 'A', _intent: 'i' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('invalid');
      expect(result.strippedMetadataKeys).toEqual(['_displayName', '_intent']);
      expect(result.message).toContain('query: Required');
      expect(result.message).toContain('scope: Required');
    }
  });

  it('names the unknown key AND the allowed-key list for a misspelled business key', () => {
    const result = parseSessionToolArgs(SearchSchema, { qury: 'x', scope: 'files' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('unknown_keys');
      expect(result.unknownKeys).toEqual(['qury']);
      expect(result.message).toContain('qury');
      expect(result.message).toContain('allowed keys');
      expect(result.message).toContain('query');
      expect(result.message).toContain('scope');
      expect(result.message).toContain('limit');
    }
  });

  it('aggregates EVERY issue into one message (unknown keys, bad enum, bad type)', () => {
    const result = parseSessionToolArgs(SearchSchema, {
      qury: 'x', extra: 1, scope: 'nope', limit: 'many',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('unknown_keys');
      expect(result.unknownKeys).toEqual(['qury', 'extra']);
      // Every issue rides, not just the first.
      expect(result.issues.length).toBeGreaterThanOrEqual(3);
      expect(result.message).toContain('scope');
      expect(result.message).toContain('limit');
      // One issue per line-item, joined into the single message.
      expect(result.message).toContain('; ');
    }
  });

  it('honors the declaredKeys override (refined schemas have no .shape)', () => {
    const result = parseSessionToolArgs(SearchSchema, { query: 'q', scope: 'files', intent: 'kept' }, {
      declaredKeys: ['query', 'scope', 'limit', 'intent'],
    });
    // `intent` declared via the override survives validation…
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.strippedMetadataKeys).toEqual([]);
      expect(result.message).toContain('intent');
    }
  });

  it('accepts null/undefined args as empty input', () => {
    expect(parseSessionToolArgs(SearchSchema, null).ok).toBe(false);
    expect(parseSessionToolArgs(SearchSchema, undefined).ok).toBe(false);
    const arr = parseSessionToolArgs(SearchSchema, ['nope']);
    expect(arr.ok).toBe(false);
  });
});
