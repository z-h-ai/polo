/**
 * POO-565 Permission State Codec (D5 / D16 / D8)
 *
 * The ONLY place the legacy `'safe'` spelling exists at runtime. The
 * `PermissionMode` type is narrowed to `'ask' | 'allow-all'`; the plan-mode
 * read-only gate became a session-level overlay (`planMode: boolean`). This
 * module encodes/decodes the on-disk representation so existing session
 * headers, workspace/global defaults and automation records keep working
 * WITHOUT any data migration (D8: internal storage keys are not migrated).
 *
 * Encoding table (runtime state → disk shape):
 *
 * | runtime               | disk encoding                                        |
 * |-----------------------|------------------------------------------------------|
 * | ask + plan ON         | `permissionMode: 'safe'` (no `planMode` field)       |
 * | allow-all + plan ON   | `permissionMode: 'allow-all'` + `planMode: true`     |
 * | ask + plan OFF        | `permissionMode: 'ask'`                              |
 * | allow-all + plan OFF  | `permissionMode: 'allow-all'`                        |
 *
 * The written `'safe'` is byte-compatible with the pre-POO-565 semantics:
 * older app versions read it as the read-only explore mode, which is exactly
 * "ask base + plan overlay on" minus the overlay field they do not know.
 *
 * Adjudication A (裁决 A): sessions on the Claude (user-owned Anthropic key)
 * backend load a stored `'safe'` as plan OFF — no half support; the caller
 * passes the flag, this module stays pure.
 */

import {
  type PermissionGate,
  parsePermissionMode,
} from '../agent/mode-types.ts';

export interface EncodedPermissionState {
  permissionMode: 'safe' | 'ask' | 'allow-all';
  planMode?: true;
}

export interface DecodePermissionStateOptions {
  /**
   * Adjudication A: the stored header belongs to a Claude-backend session.
   * A `'safe'` on that backend decodes to `{ ask, plan OFF }` (the protective
   * intent degrades to per-change confirmation instead of half support).
   */
  claudeLegacySafeMeansPlanOff?: boolean;
}

/**
 * Decode the raw stored permission fields into the runtime gate.
 *
 * Returns null when the stored value is not a recognizable mode (the caller
 * then falls back to the workspace/global default chain). Legacy aliases
 * (`explore`, `execute`, `ask-to-edit`, …) decode like they always did, with
 * the read-only spellings carrying the plan overlay.
 */
export function decodePermissionState(
  raw: { permissionMode?: unknown; planMode?: unknown },
  options?: DecodePermissionStateOptions,
): PermissionGate | null {
  if (typeof raw?.permissionMode !== 'string') return null;
  const normalized = raw.permissionMode.trim().toLowerCase();

  const planModeRaw = raw.planMode;
  const planModeField = planModeRaw === true;

  if (normalized === 'safe' || normalized === 'explore') {
    // Adjudication A (裁决 A): Claude-backend sessions treat stored 'safe' as
    // plan OFF. POO-565 U7: the header decode runs before connection
    // resolution, so SessionManager applies the demotion at its restore seam
    // (applyClaudeLegacySafeAdjudication — a decoded {ask, plan ON} can only
    // have come from this branch). The flag stays available for callers that
    // DO know the backend at decode time.
    if (options?.claudeLegacySafeMeansPlanOff) {
      return { permissionMode: 'ask', planMode: false };
    }
    return { permissionMode: 'ask', planMode: true };
  }
  if (normalized === 'ask') {
    // The ask+ON combination is never produced by encode (it writes 'safe'),
    // so a stored 'ask' is plan OFF regardless of any stray planMode field.
    return { permissionMode: 'ask', planMode: false };
  }
  if (normalized === 'allow-all') {
    // New-format allow-all carries the overlay explicitly.
    return { permissionMode: 'allow-all', planMode: planModeField };
  }

  // Other legacy aliases (execute / ask-to-edit / …): base mode only.
  const legacy = parsePermissionMode(normalized);
  if (legacy) {
    return { permissionMode: legacy, planMode: false };
  }
  return null;
}

/**
 * Encode the runtime gate into the on-disk shape (see the table above).
 * Non-boolean `planMode` values are ignored by decode; encode only ever
 * writes `planMode: true` (never false) so old readers see the exact legacy
 * field set.
 */
export function encodePermissionState(gate: PermissionGate): EncodedPermissionState {
  const permissionMode = gate.permissionMode === 'allow-all' ? 'allow-all' : 'ask';
  if (gate.planMode === true) {
    if (permissionMode === 'ask') {
      // ask + plan ON → the legacy read-only spelling, NO planMode field.
      return { permissionMode: 'safe' };
    }
    // allow-all + plan ON → explicit new-format overlay.
    return { permissionMode: 'allow-all', planMode: true };
  }
  return { permissionMode };
}
