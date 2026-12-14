/**
 * POO-361: tolerant argument parsing for session tools.
 *
 * Polo asks the model to attach two UI-only metadata fields to every tool
 * call (`_displayName` / `_intent`; the network interceptor injects them as
 * REQUIRED leading properties into every MCP tool schema). Models sometimes
 * emit the same fields WITHOUT the leading underscore. Everything downstream
 * (interceptor response side, both backends' strip points) only recognised
 * the underscored spellings, so the plain variants reached the tools' strict
 * (`unrecognized_keys`) argument validation and failed the whole call with
 * an opaque `invalid arguments` the model could not act on (FB-RQZB-Y2D7:
 * the model retried identical args 10× in ~30s).
 *
 * This module is the registry handlers' shared parse step:
 * - strip undeclared UI-metadata keys (both spellings, ROOT level only)
 *   before strict validation — declared keys keep their meaning (rule 02);
 * - keep strict validation intact afterwards (rule 03);
 * - turn failures into a COMPLETE, model-actionable message (every issue,
 *   unknown keys named, allowed keys listed at the ROOT level) — never a
 *   bare `invalid arguments` (rule 04). The use_tool dispatcher gate and
 *   the Pi subprocess wrapper strip independently before their own
 *   validation layers; hosts without those layers rely on this parse.
 */

import type { SessionToolArgsRejectedInfo } from './context.ts';

/** Polo AI UI-metadata keys in both spellings (underscored = canonical). */
export const POLO_AI_METADATA_KEYS = ['_displayName', '_intent', 'displayName', 'intent'] as const;

/**
 * POO-361: optional-string entries for the metadata keys, built with THIS
 * package's zod instance. Backends that widen a raw shape (the Claude SDK's
 * `tool()` takes a ZodRawShape) must add entries from the SAME zod install
 * as the canonical schemas — the SDK rejects a shape whose entries mix zod
 * versions ("Mixed Zod versions detected"), and other packages resolve a
 * different `zod` than this package does.
 */
/**
 * Structural view of a zod object schema — enough for parse + declared-key
 * introspection without tying callers to a concrete zod class.
 */
export interface SessionToolArgsSchema<T> {
  safeParse(input: unknown): {
    success: boolean;
    data?: T;
    error?: {
      issues: Array<{ path: PropertyKey[]; message: string; code?: string; keys?: string[] }>;
    };
  };
}

export type ParsedSessionToolArgs<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      /** Complete reason covering EVERY issue — built for the model to fix. */
      message: string;
      kind: SessionToolArgsRejectedInfo['kind'];
      unknownKeys: string[];
      issues: string[];
      /** UI-metadata keys stripped before validation (both spellings). */
      strippedMetadataKeys: string[];
    };

/** Declared root keys of a zod object schema (defensive: [] without a shape). */
export function sessionToolDeclaredKeys(schema: unknown): string[] {
  const shape = (schema as { shape?: unknown } | null | undefined)?.shape;
  if (!shape || typeof shape !== 'object') return [];
  return Object.keys(shape as Record<string, unknown>);
}

/** Root-level copy of `input` minus the undeclared UI-metadata keys. */
export function stripUndeclaredPoloAiMetadata(
  input: Record<string, unknown>,
  declaredKeys?: readonly string[],
): Record<string, unknown> {
  const declared = declaredKeys ? new Set(declaredKeys) : null;
  const stripped: string[] = [];
  for (const key of POLO_AI_METADATA_KEYS) {
    if (key in input && (!declared || !declared.has(key))) stripped.push(key);
  }
  if (stripped.length === 0) return input;
  const clean = { ...input };
  for (const key of stripped) delete clean[key];
  return clean;
}

/** Format one issue as `path: message` (`args` when the path is empty). */
function formatIssue(issue: { path: PropertyKey[]; message: string }): string {
  const path = issue.path.map(String).join('.');
  return `${path || 'args'}: ${issue.message}`;
}

/**
 * Parse one session tool's arguments: strip undeclared UI-metadata keys,
 * then run the strict schema. On failure, report every issue with unknown
 * keys named and allowed keys listed. Nested objects are never touched and
 * metadata values are not validated — they are display-only (rule 01).
 */
export function parseSessionToolArgs<T>(
  schema: SessionToolArgsSchema<T>,
  args: unknown,
  opts?: {
    /** Override the declared-key set (use when the schema is refined and has no `.shape`). */
    declaredKeys?: readonly string[];
  },
): ParsedSessionToolArgs<T> {
  const declared = new Set(opts?.declaredKeys ?? sessionToolDeclaredKeys(schema));
  // Absent args mean "no arguments"; anything else non-object goes to the
  // schema AS-IS so the model sees `Expected object, received string`-type
  // reasons instead of a misleading list of missing fields.
  const source = args === null || args === undefined
    ? {}
    : args && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : args;
  let working: unknown = source;
  let stripped: string[] = [];
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const record = source as Record<string, unknown>;
    stripped = Object.keys(record).filter(
      key => (POLO_AI_METADATA_KEYS as readonly string[]).includes(key) && !declared.has(key),
    );
    if (stripped.length > 0) {
      const clean: Record<string, unknown> = { ...record };
      for (const key of stripped) delete clean[key];
      working = clean;
    }
  }

  const parsed = schema.safeParse(working);
  if (parsed.success && parsed.data !== undefined) {
    return { ok: true, data: parsed.data };
  }

  const rawIssues = parsed.success ? [] : (parsed.error?.issues ?? []);
  const issues = rawIssues.map(formatIssue);
  const unknownKeys: string[] = [];
  const parts = rawIssues.map((issue) => {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys ?? []) unknownKeys.push(String(key));
      // The allowed-keys list is derived from the ROOT schema, so it is only
      // truthful for root-level rejections; a nested strict object rejects
      // against ITS OWN keys (review finding, 2026-12-14 — the root list
      // used to be appended to nested paths and mislead the model).
      const allowed = issue.path.length === 0 ? [...declared] : [];
      return allowed.length > 0
        ? `${formatIssue(issue)} (allowed keys: ${allowed.join(', ')})`
        : formatIssue(issue);
    }
    return formatIssue(issue);
  });
  return {
    ok: false,
    message: parts.join('; ') || 'args failed validation',
    kind: unknownKeys.length > 0 ? 'unknown_keys' : 'invalid',
    unknownKeys,
    issues,
    strippedMetadataKeys: stripped,
  };
}
