/**
 * POO-569 B0 — per-model compaction policy (D15).
 *
 * Polo used ONE global compaction reserve (the SDK default 16384) for every
 * model: the pre-send threshold sat at `window − 16384` and the summary
 * request capped at floor(0.8 × 16384) = 13107 regardless of whether the
 * model declares a 8k or a 1M-token window. Both knobs derive from the
 * ACTIVE model's metadata now:
 *
 *   maxOut          = override.maxOutputTokens ?? (model.maxTokens > 0 ? model.maxTokens : 32000)
 *   outReserve      = min(maxOut, max(21000, floor(window × 0.08)))
 *   threshold       = max(0, window − min(outReserve, window) − 13000)
 *   keepRecentTokens= 20000
 *   summaryReserve  = min(max(outReserve, 16384), maxOut, 32768)
 *
 * The TWO reserves are DIFFERENT values on purpose (plan 最易做错 #2):
 *  - The THRESHOLD the turn runtime (and the microcompact pressure trigger)
 *    consumes is the output reserve + a fixed 13000-token buffer — headroom
 *    for the NEXT reply plus protocol overhead.
 *  - The SDK-facing reserve (SettingsManager.getCompactionSettings()
 *    .reserveTokens, pinned in retry-policy.ts) is the SUMMARY reserve: the
 *    SDK derives its summary request cap from it (floor(0.8 × reserve),
 *    pi-coding-agent compaction.js:432-433). Feeding it the buffered
 *    threshold value would let summaries grow to 26k+ tokens on 1M-window
 *    models and slam the 300s compaction deadline — hence the hard 32768
 *    summaryReserve ceiling.
 *
 * No model (or a windowless one) yields `null` from deriveCompactionParams:
 * every consumer falls back to the pre-policy behaviour (SDK defaults /
 * settings-file values) — the rollback flag
 * TURN_RUNTIME_FLAGS.modelCompactionPolicy flips the same switch.
 *
 * Pure module: no I/O, no SDK imports, no flag reads — the callers own the
 * flag gating so this stays unit-testable in isolation (plan §测试映射 B0).
 */

/** The minimal model facts the policy needs (structural — no SDK types). */
export interface CompactionModelShape {
  id?: string;
  contextWindow?: number;
  maxTokens?: number;
}

/**
 * Per-model corrections on top of the model metadata. Exact id first, then
 * the longest `base-` prefix (the same resolution order as
 * custom-endpoint-models.ts supplementalOutputLimit). EMPTY on purpose: the
 * formulas cover the whole self-connect catalog and the managed gateway
 * windows arrive through the admin's models[].contextWindow (which the
 * worker's model object already carries). Add a row only when a model
 * misreports its metadata.
 */
export const COMPACTION_MODEL_OVERRIDES: Readonly<Record<string, { contextWindow?: number; maxOutputTokens?: number }>> = {};

/** Fixed protocol buffer under the pre-send threshold (plan §5 公式). */
export const COMPACTION_THRESHOLD_BUFFER_TOKENS = 13_000;

/** The cut point keeps this much recent transcript (SDK default, unchanged). */
export const COMPACTION_KEEP_RECENT_TOKENS = 20_000;

/** Floor and ceiling clamps from the plan §5 formula. */
const OUT_RESERVE_FLOOR_TOKENS = 21_000;
const OUT_RESERVE_WINDOW_RATIO = 0.08;
const UNREGISTERED_DEFAULT_MAX_OUTPUT = 32_000;
const SUMMARY_RESERVE_CEILING_TOKENS = 32_768;
const SUMMARY_RESERVE_FLOOR_TOKENS = 16_384;

/** The policy's verdict for one model. See the module header for the formula. */
export interface DerivedCompactionParams {
  contextWindow: number;
  maxOutputTokens: number;
  /** outReserve — the reply headroom the formula reserves. */
  outputReserveTokens: number;
  /**
   * The THRESHOLD in reserve form: `contextTokens > window − X` with
   * X = min(outReserve, window) + 13000 (identical to the plan's
   * max(0, window − min(outReserve, window) − 13000) for every judgment the
   * runtime makes — a negative right-hand side means "always near").
   */
  thresholdReserveTokens: number;
  keepRecentTokens: number;
  /** The SDK-facing reserve (summary request cap = floor(0.8 × this)). */
  summaryReserveTokens: number;
}

// ---------------------------------------------------------------------------
// POO-570 C2 — the summary focus instructions (总结尽力保留, D13/D14)
// ---------------------------------------------------------------------------

/**
 * POO-570 C2: the desktop's DEFAULT summary focus, appended by the SDK after
 * its summarization template ("Additional focus: …", compaction.js:437) on
 * every Pi compaction — three sentences, no template rewrite (不动总结模板):
 * the user's requirements quoted VERBATIM, every path/identifier kept exactly
 * as written, and the approved plan + saved-output paths preserved (they ride
 * the B1/B3 reinjection, and a summary that keeps their paths makes the
 * restore legible). The App SDK sessions carry their OWN
 * compaction.instructions — those are used AS-IS, never appended to.
 */
export const SUMMARY_FOCUS_INSTRUCTIONS = [
  'Quote the user\u2019s key requirements verbatim.',
  'Keep every file path, command and identifier exactly as written.',
  'Preserve the approved plan and the paths of files saved on disk.',
].join(' ');

/**
 * Merge the ONE-SHOT focus (the `/compact <一句话>` channel, D14) with the
 * session's base focus (App SDK instructions, else the desktop default).
 * Both non-empty parts survive, joined by a blank line — 合并不互相覆盖:
 * neither the user's one-shot sentence nor the base ever replaces the other.
 * Empty/whitespace parts drop out; nothing at all → undefined (the SDK sends
 * no "Additional focus" line, the pre-C2 shape).
 */
export function mergeSummaryInstructions(
  oneShot: string | undefined,
  base: string | undefined,
): string | undefined {
  const parts = [oneShot, base]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0);
  if (parts.length === 0) return undefined;
  return parts.join('\n\n');
}

/** Exact match first, then the longest `base-` prefix. */
export function resolveCompactionModelOverride(
  modelId: string | undefined,
): { contextWindow?: number; maxOutputTokens?: number } | undefined {
  if (!modelId) return undefined;
  const bare = modelId.startsWith('pi/') ? modelId.slice(3) : modelId;
  const exact = COMPACTION_MODEL_OVERRIDES[bare];
  if (exact) return exact;
  let best: { contextWindow?: number; maxOutputTokens?: number } | undefined;
  let bestLength = -1;
  for (const base of Object.keys(COMPACTION_MODEL_OVERRIDES)) {
    if (bare.startsWith(`${base}-`) && base.length > bestLength) {
      best = COMPACTION_MODEL_OVERRIDES[base];
      bestLength = base.length;
    }
  }
  return best;
}

/**
 * The per-model compaction params. `null` when there is no usable model
 * window (no model / window ≤ 0) — the caller falls back to the pre-policy
 * values (SDK defaults or the settings file).
 */
export function deriveCompactionParams(model: CompactionModelShape | null | undefined): DerivedCompactionParams | null {
  const override = resolveCompactionModelOverride(model?.id);
  const contextWindow = override?.contextWindow ?? model?.contextWindow ?? 0;
  if (!(contextWindow > 0)) return null;
  const maxOutputTokens = override?.maxOutputTokens
    ?? (typeof model?.maxTokens === 'number' && model.maxTokens > 0 ? model.maxTokens : UNREGISTERED_DEFAULT_MAX_OUTPUT);
  const outputReserveTokens = Math.min(
    maxOutputTokens,
    Math.max(OUT_RESERVE_FLOOR_TOKENS, Math.floor(contextWindow * OUT_RESERVE_WINDOW_RATIO)),
  );
  const thresholdReserveTokens = Math.min(outputReserveTokens, contextWindow) + COMPACTION_THRESHOLD_BUFFER_TOKENS;
  const summaryReserveTokens = Math.min(
    Math.max(outputReserveTokens, SUMMARY_RESERVE_FLOOR_TOKENS),
    maxOutputTokens,
    SUMMARY_RESERVE_CEILING_TOKENS,
  );
  return {
    contextWindow,
    maxOutputTokens,
    outputReserveTokens,
    thresholdReserveTokens,
    keepRecentTokens: COMPACTION_KEEP_RECENT_TOKENS,
    summaryReserveTokens,
  };
}
