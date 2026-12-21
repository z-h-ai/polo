/**
 * Thinking Level Configuration
 *
 * Six-tier thinking system for extended reasoning:
 * - OFF: No extended thinking (disabled)
 * - Low: Light reasoning, faster responses
 * - Medium: Balanced speed and reasoning (legacy pre-POO-435 default — a
 *   stored 'medium' counts as "unspecified"; the built-in default is now
 *   {@link DEFAULT_THINKING_LEVEL}, i.e. `max`)
 * - High: Deep reasoning for complex tasks
 * - XHigh: Extra-high reasoning — Anthropic's recommended level for Opus 4.7 agentic/coding work
 * - Max: Maximum effort reasoning
 *
 * Session-level setting with workspace defaults.
 *
 * Provider mappings:
 * - Anthropic: adaptive thinking + effort levels (Opus 4.7+). On models that
 *   don't accept `xhigh`, the Anthropic SDK silently falls back to `high`.
 * - Pi/OpenAI: reasoning_effort via Pi SDK levels. Pi's ceiling is `xhigh`,
 *   so Polo AI's `max` saturates there.
 */

import type { ThinkingLevel as PiThinkingLevel } from '@mariozechner/pi-agent-core';

/**
 * Ordered list of valid thinking level IDs. Single source of truth — the
 * `ThinkingLevel` type, `THINKING_LEVELS` metadata, the Zod schema in
 * `validators.ts`, and runtime validation/error messages all derive from this.
 *
 * Order is significant: it determines UI ordering (low → max).
 */
export const THINKING_LEVEL_IDS = [
  'off',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type ThinkingLevel = (typeof THINKING_LEVEL_IDS)[number];

export interface ThinkingLevelDefinition {
  id: ThinkingLevel;
  /** Translation key for the display name (resolve with t() at render site) */
  nameKey: string;
  /** Translation key for the description (resolve with t() at render site) */
  descriptionKey: string;
}

/**
 * Available thinking levels with display metadata.
 * Used in UI dropdowns and for validation.
 *
 * Labels use translation keys — resolve with t(level.nameKey) in components.
 */
export const THINKING_LEVELS: readonly ThinkingLevelDefinition[] = [
  { id: 'off', nameKey: 'thinking.off', descriptionKey: 'thinking.offDesc' },
  { id: 'low', nameKey: 'thinking.low', descriptionKey: 'thinking.lowDesc' },
  { id: 'medium', nameKey: 'thinking.medium', descriptionKey: 'thinking.mediumDesc' },
  { id: 'high', nameKey: 'thinking.high', descriptionKey: 'thinking.highDesc' },
  { id: 'xhigh', nameKey: 'thinking.xhigh', descriptionKey: 'thinking.xhighDesc' },
  { id: 'max', nameKey: 'thinking.max', descriptionKey: 'thinking.maxDesc' },
] as const;

/**
 * Built-in default thinking level for sessions with no caller-specified level
 * and no backend thinking policy (POO-435: thinking stays ON at maximum).
 */
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = 'max';

/**
 * POO-435 (review M4): auxiliary (helper) calls are pinned to thinking OFF —
 * exactly the pre-POO-435 behavior, where reasoning:false clamped every
 * request to off. Orchestrator decision 2026-12-20: no cost/latency change
 * for helper traffic. Pinned paths:
 * - session title generation (SessionManager.generateTitle, incl. its
 *   temporary agent),
 * - the remote-transfer migration summary agent,
 * - ephemeral queryLlm sessions (mini completions for titles / MCP /
 *   migration summaries, and call_llm queries),
 * - the COMPACTION summary, manual AND pi's auto-compaction, via the public
 *   compaction_start/compaction_end event pin in
 *   packages/pi-agent-server/src/session-server.ts (review R3,
 *   handleCompactionThinkingPin).
 */
export const HELPER_THINKING_LEVEL: ThinkingLevel = 'off';

/**
 * How a custom-endpoint model family expects thinking to be sent on the wire
 * (POO-435). Verified against the staging gateway on 2026-12-20:
 * - `deepseek`: pi-ai sends `thinking: { type: 'enabled' | 'disabled' }` plus
 *   `reasoning_effort` when thinking is on, and requires a `reasoning_content`
 *   placeholder on historical assistant messages.
 * - `glm`: pi-ai sends `enable_thinking`. NOTE: the upstream glm gateway
 *   IGNORES `enable_thinking: false`, so the glm family cannot be turned down
 *   — non-off levels and off both end up thinking. Do not try to force it off.
 * - `unknown`: no thinking parameters are sent (same as before POO-435).
 */
export type ThinkingFamily = 'deepseek' | 'glm' | 'unknown';

/**
 * Detect the thinking-parameter family from a model id. The Polo gateway
 * addresses every vendor through the same base URL, so the family can only be
 * judged from the model id itself (never from the endpoint).
 */
export function detectThinkingFamily(modelId: string): ThinkingFamily {
  const bare = (modelId || '').toLowerCase();
  if (bare.startsWith('pi/')) return detectThinkingFamily(bare.slice(3));
  if (bare.startsWith('deepseek')) return 'deepseek';
  if (bare.startsWith('glm')) return 'glm';
  return 'unknown';
}

/**
 * POO-435 (review L4): `thinkingFamily` arrives from user-configured
 * connection data — a stale or malformed value must not erase a model's
 * reasoning declaration. Anything that is not one of the three known
 * families normalizes to undefined so id detection applies instead.
 */
export function normalizeThinkingFamily(value: unknown): ThinkingFamily | undefined {
  return value === 'deepseek' || value === 'glm' || value === 'unknown' ? value : undefined;
}

/**
 * Backend-administered thinking policy (POL-398 contract). Arrives as an
 * optional top-level `thinkingPolicy` field on the admin llm-connections
 * response; absence means "no policy" and the built-in default applies.
 */
export interface ThinkingPolicy {
  version: 1;
  /** Level used when neither the caller nor a per-model entry matches. */
  defaultLevel: ThinkingLevel;
  /** Per-model-id level overrides (exact model id keys). */
  models?: Record<string, ThinkingLevel>;
  /** Whether callers (app / automations) may pin a level. Default: denied. */
  callerOverride?: 'allowed' | 'denied';
  /** When present with callerOverride 'allowed', only these levels may be pinned. */
  callerAllowedLevels?: ThinkingLevel[];
}

/** Built-in policy shape used when the backend sends none. */
export const DEFAULT_THINKING_POLICY: ThinkingPolicy = {
  version: 1,
  defaultLevel: DEFAULT_THINKING_LEVEL,
};

/**
 * Leniently parse a raw `thinkingPolicy` value from the admin response.
 * An invalid policy (not an object, `version` !== 1, missing/invalid levels,
 * malformed maps) counts as NO policy and returns undefined — the built-in
 * default applies. Nothing is thrown.
 */
export function parseThinkingPolicy(raw: unknown): ThinkingPolicy | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) return undefined;
  const defaultLevel = normalizeThinkingLevel(record.defaultLevel);
  if (!defaultLevel) return undefined;
  let models: Record<string, ThinkingLevel> | undefined;
  if (record.models !== undefined) {
    if (typeof record.models !== 'object' || record.models === null || Array.isArray(record.models)) return undefined;
    models = {};
    for (const [modelId, level] of Object.entries(record.models)) {
      const normalized = normalizeThinkingLevel(level);
      if (!normalized) return undefined;
      models[modelId] = normalized;
    }
  }
  let callerOverride: ThinkingPolicy['callerOverride'] | undefined;
  if (record.callerOverride !== undefined) {
    if (record.callerOverride !== 'allowed' && record.callerOverride !== 'denied') return undefined;
    callerOverride = record.callerOverride;
  }
  let callerAllowedLevels: ThinkingLevel[] | undefined;
  if (record.callerAllowedLevels !== undefined) {
    if (!Array.isArray(record.callerAllowedLevels)) return undefined;
    callerAllowedLevels = [];
    for (const level of record.callerAllowedLevels) {
      const normalized = normalizeThinkingLevel(level);
      if (!normalized) return undefined;
      callerAllowedLevels.push(normalized);
    }
  }
  return {
    version: 1,
    defaultLevel,
    ...(models ? { models } : {}),
    ...(callerOverride ? { callerOverride } : {}),
    ...(callerAllowedLevels ? { callerAllowedLevels } : {}),
  };
}

/**
 * Whether a caller-specified level may be pinned under the given policy:
 * `callerOverride` must be 'allowed' and, when `callerAllowedLevels` is
 * given, the level must be in that set.
 */
export function isCallerLevelAllowed(policy: ThinkingPolicy, level: ThinkingLevel): boolean {
  if (policy.callerOverride !== 'allowed') return false;
  if (policy.callerAllowedLevels === undefined) return true;
  return policy.callerAllowedLevels.includes(level);
}

/**
 * Whether a stored session level is the OLD built-in default. Since 2026-06
 * (POL-48) no UI could set 'medium' deliberately, so a stored 'medium' is
 * treated as "unspecified" and re-resolved under the current rules.
 */
export function isLegacyDefaultThinkingLevel(level: unknown): boolean {
  return level === 'medium';
}

/** Inputs for {@link resolveEffectiveThinkingLevel}; unknown fields are tolerated. */
export interface EffectiveThinkingLevelInput {
  /** Model id the session will run (for per-model policy entries). */
  modelId?: string;
  /** Caller-specified level (app / automation via the SDK); unknown values are ignored. */
  callerLevel?: unknown;
  /** Raw backend policy; invalid values count as no policy. */
  policy?: unknown;
}

/**
 * The ONE resolution rule for a session's effective thinking level (POO-435):
 *
 * 1. No valid policy: a caller-specified level wins; otherwise the built-in
 *    default ({@link DEFAULT_THINKING_LEVEL}, 'max').
 * 2. Valid policy: a caller-specified level wins when the policy allows
 *    caller overrides and the level is in the allowed set; otherwise the
 *    policy's per-model level, then the policy's default level.
 * 3. An invalid policy counts as no policy.
 */
export function resolveEffectiveThinkingLevel(input: EffectiveThinkingLevelInput): ThinkingLevel {
  const callerLevel = normalizeThinkingLevel(input.callerLevel);
  const policy = parseThinkingPolicy(input.policy);
  if (policy && callerLevel !== undefined && isCallerLevelAllowed(policy, callerLevel)) {
    return callerLevel;
  }
  if (policy) {
    // Own-property check only (review nit): `models` is a plain object, so a
    // model id like 'constructor' or 'toString' would otherwise resolve to
    // the inherited Object.prototype member instead of falling through.
    const modelLevel =
      input.modelId !== undefined && policy.models !== undefined && Object.hasOwn(policy.models, input.modelId)
        ? policy.models[input.modelId]
        : undefined;
    if (modelLevel) return modelLevel;
    return policy.defaultLevel;
  }
  return callerLevel ?? DEFAULT_THINKING_LEVEL;
}

/**
 * Map ThinkingLevel to Anthropic SDK effort parameter.
 * Used with adaptive thinking (thinking: { type: 'adaptive' }).
 * Returns null for 'off' (thinking should be disabled entirely).
 */
export const THINKING_TO_EFFORT: Record<ThinkingLevel, 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null> = {
  off: null,
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

/**
 * Map Polo AI's {@link ThinkingLevel} to Pi's `ThinkingLevel`.
 * Pi's ceiling is `xhigh`; Polo AI's `max` saturates there.
 *
 * Lives in this leaf module (review R4/F1): the Host LLM worker path must
 * resolve it WITHOUT importing the pi backend's `constants.ts`, which drags
 * in the pi SDK surface and is poison-listed by the host module-isolation
 * guard (`host-bootstrap.test.ts`). `backend/pi/constants.ts` re-exports this
 * constant for the session path, so existing consumers keep their import
 * shape. The only import above is type-only — this module still has zero
 * runtime imports.
 */
export const THINKING_TO_PI: Record<ThinkingLevel, PiThinkingLevel> = {
  off: 'off',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
};

/**
 * Token budgets per model family.
 * Used as fallback for models that don't support adaptive thinking
 * (e.g., non-Claude models via OpenRouter/Ollama).
 *
 * Haiku max is 8k per Anthropic docs.
 * Sonnet/Opus can use up to 128k, but Anthropic recommends ≤32k for real-time use
 * (above 32k, batch processing is suggested to avoid timeouts).
 */
const TOKEN_BUDGETS = {
  haiku: {
    off: 0,
    low: 2_000,
    medium: 4_000,
    high: 6_000,
    xhigh: 7_000,
    max: 8_000,
  },
  default: {
    off: 0,
    low: 4_000,
    medium: 10_000,
    high: 20_000,
    xhigh: 26_000,
    max: 32_000,
  },
} as const;

/**
 * Get the thinking token budget for a given level and model.
 * Used as fallback for models that don't support adaptive thinking.
 *
 * @param level - The thinking level
 * @param modelId - The model ID (e.g., 'claude-haiku-4-5-20251001')
 * @returns Number of thinking tokens to allocate
 */
export function getThinkingTokens(level: ThinkingLevel, modelId: string): number {
  const isHaiku = modelId.toLowerCase().includes('haiku');
  const budgets = isHaiku ? TOKEN_BUDGETS.haiku : TOKEN_BUDGETS.default;
  return budgets[level];
}

/**
 * Get the translation key for a thinking level's display name.
 * Resolve with t() or i18n.t() at the call site.
 */
export function getThinkingLevelNameKey(level: ThinkingLevel): string {
  const def = THINKING_LEVELS.find((l) => l.id === level);
  return def?.nameKey ?? `thinking.${level}`;
}

/**
 * Validate that a value is a valid ThinkingLevel.
 */
export function isValidThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVEL_IDS as readonly string[]).includes(value);
}

/**
 * Normalize a persisted thinking level value, handling legacy values.
 * Maps the old 'think' value to 'medium' for backward compatibility.
 *
 * TODO: Remove the legacy 'think' compatibility path after old persisted session
 * and workspace data has realistically aged out across upgrades.
 *
 * @returns The normalized ThinkingLevel, or undefined if the value is invalid
 */
export function normalizeThinkingLevel(value: unknown): ThinkingLevel | undefined {
  if (value === 'think') return 'medium';
  if (isValidThinkingLevel(value)) return value;
  return undefined;
}
