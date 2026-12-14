/**
 * POO-361: Polo AI UI-metadata keys in BOTH spellings — the canonical
 * underscored ones (`_displayName` / `_intent`) and the plain variants the
 * model sometimes emits (`displayName` / `intent`). Both spellings are
 * tolerated end-to-end: allowed through strict Pi tool schemas and stripped
 * before the upstream tool implementation runs (FB-RQZB-Y2D7: the plain
 * spellings used to fail `.strict()` validation with an opaque error).
 */
const POLO_AI_METADATA_KEYS = ['_displayName', '_intent', 'displayName', 'intent'] as const;

// No `type`: the metadata VALUES are display-only and tolerated in any
// shape (the strip below drops whatever arrives) — a `type: 'string'` entry
// here would newly reject `_intent: null` / `intent: 42` at schema level,
// before the tolerant strip could remove them. Review finding, 2026-12-14.
const POLO_AI_DISPLAY_NAME_SCHEMA = {
  description: 'Polo AI UI metadata: human-friendly action name for display only.',
};

const POLO_AI_INTENT_SCHEMA = {
  description: 'Polo AI UI metadata: concise tool-call intent for display only.',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneWithDescriptors<T extends object>(value: T): T {
  const clone = Object.create(Object.getPrototypeOf(value));
  Object.defineProperties(clone, Object.getOwnPropertyDescriptors(value));
  return clone;
}

function poloAiMetadataSchema(key: string): { description: string } {
  // Compare on the underscore-stripped name: `_intent` ends in lowercase
  // `intent`, so an `endsWith('Intent')` check never fires and `_intent`
  // used to get the display-name description. Review finding, 2026-12-14.
  const bare = key.replace(/^_+/, '');
  return bare === 'intent' ? POLO_AI_INTENT_SCHEMA : POLO_AI_DISPLAY_NAME_SCHEMA;
}

/**
 * Return a Pi tool schema that accepts Polo AI's root-level metadata fields
 * in both spellings.
 *
 * Pi validates tool arguments before Polo AI's pre-tool-use hook can strip
 * the metadata. Built-in Pi tools often use strict schemas with
 * `additionalProperties: false`, so we add those fields as optional root
 * properties at the adapter boundary. Unknown schema shapes are returned
 * unchanged, and upstream-defined properties win if Pi adds them later
 * (a third-party tool may legitimately declare `intent` as a real argument).
 */
export function allowPoloAiMetadataProperties<T>(schema: T): T {
  if (!isRecord(schema)) return schema;

  const properties = schema.properties;
  if (!isRecord(properties)) return schema;

  const nextSchema = cloneWithDescriptors(schema);
  const nextProperties = cloneWithDescriptors(properties);

  for (const key of POLO_AI_METADATA_KEYS) {
    if (!(key in nextProperties)) {
      nextProperties[key] = poloAiMetadataSchema(key);
    }
  }

  Object.defineProperty(nextSchema, 'properties', {
    value: nextProperties,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return nextSchema as T;
}

/**
 * Strip Polo AI-only metadata before invoking the upstream Pi tool
 * implementation. Root level only. With `declaredKeys` (the tool's own
 * parameter names), ONLY the undeclared metadata keys are stripped — a
 * third-party tool that declares `intent` keeps receiving it. Without it,
 * all four keys go (every built-in Pi tool declares none of them).
 */
export function stripPoloAiMetadata<T>(input: T, declaredKeys?: readonly string[]): T {
  if (!isRecord(input)) return input;

  const declared = declaredKeys ? new Set(declaredKeys) : null;
  const present = POLO_AI_METADATA_KEYS.filter(key =>
    key in input && (!declared || !declared.has(key)),
  );
  if (present.length === 0) return input;

  const cleanInput = { ...input };
  for (const key of present) delete cleanInput[key];

  return cleanInput as T;
}
