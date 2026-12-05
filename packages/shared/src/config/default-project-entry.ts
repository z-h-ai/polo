import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJsonFileSync } from '../utils/files.ts';
import { CONFIG_DIR } from './paths.ts';
import {
  createProductSpaceContextKey,
  type AccountId,
  type ProductSpaceId,
} from '../product-spaces/index.ts';

/**
 * Default-project entry (POO-240 P1/P4).
 *
 * One command in the MAIN process decides, per device-local
 * "account × product space" scope, whether the member's first entry into a
 * space should CREATE a default project, or merely OBSERVE the projects that
 * already exist. The decision itself is a pure function (P1); the marker it
 * acts on is a top-level `preferences.json` key (P4), isolated by the same
 * versioned account/product-space context key as the home preferences.
 *
 * Marker discipline: `create` and `observe` both settle a marker, `abort`
 * never does — a failed list read must be retryable on the next entry, and a
 * settled marker is the only thing that keeps a member whose projects were
 * later all removed from getting a fresh default project.
 *
 * The marker is DEVICE-local: another device without a marker still creates
 * when that device sees an empty list (the server's same-name uniqueness is
 * the final arbiter — P4's multi-device boundary).
 */

export type DefaultProjectEntrySpaceKind = 'personal' | 'enterprise';

export type DefaultProjectEntryOrigin = 'created' | 'observed';

/** The settled per-scope marker persisted under the top-level preferences key. */
export interface DefaultProjectEntryMarker {
  version: 1;
  /** Epoch millis of the moment the marker was settled. */
  settledAt: number;
  origin: DefaultProjectEntryOrigin;
  /** `created`: the project this device created; `observed`: the earliest
   * `createdAt` project in the list (the personal side's migration target).
   * Null only when an `observed` list carried no projects at all. */
  defaultProjectId: string | null;
}

export type DefaultProjectEntryByContext = Record<string, DefaultProjectEntryMarker>;

export type DefaultProjectEntryListState = 'loaded' | 'failed' | 'unsupported';

export interface DefaultProjectEntryDecisionInput {
  spaceKind: DefaultProjectEntrySpaceKind;
  /** This device's settled marker for the scope, if any. */
  marker: DefaultProjectEntryMarker | null;
  listState: DefaultProjectEntryListState;
  /** Meaningful only when `listState` is `'loaded'`. */
  projectCount: number;
  /** Whether the committed space is writable right now. A read-only space
   * (enterprise `accessMode !== 'active'`) aborts WITHOUT a marker so the
   * member re-judges on the next entry after the restriction lifts — an
   * `observe` settle here would permanently deny them a default project. */
  spaceWritable: boolean;
}

export type DefaultProjectEntryDecision =
  | { action: 'create' }
  | { action: 'observe' }
  | { action: 'skip'; reason: 'marked' }
  | { action: 'abort'; reason: 'list-failed' | 'unsupported' | 'read-only' };

/**
 * POO-240 P1 — the pure decision table, shared verbatim by both space kinds
 * (`unsupported` only ever arises on the personal side, where the probe
 * reports the backend's lack of support; POO-269 D8 owns the probing, this
 * function only consumes its result).
 */
export function decideDefaultProjectEntry(
  input: DefaultProjectEntryDecisionInput,
): DefaultProjectEntryDecision {
  if (input.marker) return { action: 'skip', reason: 'marked' };
  if (input.listState === 'failed') return { action: 'abort', reason: 'list-failed' };
  if (input.listState === 'unsupported') return { action: 'abort', reason: 'unsupported' };
  // Read-only space: retryable abort — never a create attempt, never a
  // marker (correction to the Plan's original observe ruling).
  if (!input.spaceWritable) return { action: 'abort', reason: 'read-only' };
  return input.projectCount === 0 ? { action: 'create' } : { action: 'observe' };
}

const MAX_ADMIN_ENTITY_ID_LENGTH = 512;
const MAX_ESCAPED_ENTITY_ID_LENGTH = MAX_ADMIN_ENTITY_ID_LENGTH * 6;

// Derived from the exact production encoder the marker persists verbatim
// (same derivation as home-quick-access): the key is
// createProductSpaceContextKey(accountId, productSpaceId), persisted without
// any extra wrapper, so the skeleton plus two 6x-escaped 512-char entity IDs
// is the exact worst case.
const CONTEXT_KEY_SKELETON_LENGTH = createProductSpaceContextKey(
  '' as AccountId,
  '' as ProductSpaceId,
).length;

export const MAX_DEFAULT_PROJECT_ENTRY_CONTEXT_KEY_LENGTH =
  CONTEXT_KEY_SKELETON_LENGTH + (2 * MAX_ESCAPED_ENTITY_ID_LENGTH);

/** Same bound as the server's project id (`PmProjectIdSchema = nonBlank(512)`),
 * so a persisted marker can never hold an id the wire would refuse. */
const MAX_DEFAULT_PROJECT_ID_LENGTH = 512;

/**
 * Validates one persisted marker. Anything that is not a fully-formed v1
 * marker is discarded (an unparsable marker must behave like "no marker":
 * the next entry re-judges from the list, and the server's same-name
 * uniqueness keeps that safe).
 */
export function sanitizeDefaultProjectEntry(value: unknown): DefaultProjectEntryMarker | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Partial<DefaultProjectEntryMarker>;
  if (
    candidate.version !== 1
    || !Number.isFinite(candidate.settledAt)
    || (candidate.settledAt ?? -1) < 0
    || (candidate.origin !== 'created' && candidate.origin !== 'observed')
    || (candidate.defaultProjectId !== null && typeof candidate.defaultProjectId !== 'string')
    || (typeof candidate.defaultProjectId === 'string' && (
      candidate.defaultProjectId.length === 0
      || candidate.defaultProjectId.length > MAX_DEFAULT_PROJECT_ID_LENGTH
    ))
  ) {
    return null;
  }
  return {
    version: 1,
    settledAt: candidate.settledAt!,
    origin: candidate.origin,
    defaultProjectId: candidate.defaultProjectId,
  };
}

// The marker shares preferences.json with every other device-local
// preference, but resolves the file lazily (repo precedent:
// product-space-catalog-authority-internal's authorityPath) so tests can
// redirect POLO_AI_CONFIG_DIR per file regardless of module load order.
function preferencesFilePath(): string {
  const configDir = process.env.POLO_AI_CONFIG_DIR || CONFIG_DIR;
  return join(configDir, 'preferences.json');
}

interface StoredPreferences {
  defaultProjectEntry?: DefaultProjectEntryByContext;
  updatedAt?: number;
  [key: string]: unknown;
}

function loadStoredPreferences(): StoredPreferences {
  try {
    return readJsonFileSync<StoredPreferences>(preferencesFilePath());
  } catch {
    return {};
  }
}

function saveStoredPreferences(prefs: StoredPreferences): void {
  const filePath = preferencesFilePath();
  mkdirSync(dirname(filePath), { recursive: true });
  prefs.updatedAt = Date.now();
  writeFileSync(filePath, JSON.stringify(prefs, null, 2), 'utf-8');
}

/** The scope's settled marker, or null when absent/unparsable. */
export function getDefaultProjectEntry(contextKey: string): DefaultProjectEntryMarker | null {
  if (!contextKey) return null;
  const byContext = loadStoredPreferences().defaultProjectEntry;
  if (!byContext || !Object.prototype.hasOwnProperty.call(byContext, contextKey)) return null;
  return sanitizeDefaultProjectEntry(byContext[contextKey]);
}

/**
 * Settle the scope's marker (P4: `create` and `observe` both settle; `abort`
 * never reaches this). Throws on an unusable context key or marker — the
 * callers pass values they just derived, so a throw is a programming error.
 */
export function setDefaultProjectEntry(
  contextKey: string,
  marker: DefaultProjectEntryMarker,
): DefaultProjectEntryMarker {
  if (
    !contextKey
    || contextKey.length > MAX_DEFAULT_PROJECT_ENTRY_CONTEXT_KEY_LENGTH
  ) {
    throw new Error('Default project entry context is invalid');
  }
  const sanitized = sanitizeDefaultProjectEntry(marker);
  if (!sanitized) throw new Error('Default project entry marker is invalid');
  const current = loadStoredPreferences();
  saveStoredPreferences({
    ...current,
    defaultProjectEntry: {
      ...(current.defaultProjectEntry ?? {}),
      [contextKey]: sanitized,
    },
  });
  return sanitized;
}
