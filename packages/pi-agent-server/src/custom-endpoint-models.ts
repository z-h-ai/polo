import type { ThinkingFamily } from '../../shared/src/agent/thinking-levels.ts'
import { detectThinkingFamily, normalizeThinkingFamily } from '../../shared/src/agent/thinking-levels.ts'
import type { ThinkingLevelMap } from '@mariozechner/pi-ai'

export type CustomEndpointInput = 'text' | 'image'

export interface CustomEndpointModelDefaults {
  supportsImages?: boolean
}

export interface CustomEndpointModelOverrides {
  contextWindow?: number
  supportsImages?: boolean
  /** Explicit per-model family from the connection config; detected from the id when absent. */
  thinkingFamily?: ThinkingFamily
}

export interface CustomEndpointModelEntry extends CustomEndpointModelOverrides {
  id: string
}

export type CustomEndpointModelConfig = string | {
  id: string
  contextWindow?: number
  supportsImages?: boolean
  thinkingFamily?: ThinkingFamily
}

/** Strip bare model IDs (remove pi/ prefix if present). */
export function stripPiPrefix(id: string): string {
  return id.startsWith('pi/') ? id.slice(3) : id
}

/** polo-side output limits for custom-endpoint models absent from the sealed pi-ai catalog
 *  (which has no registration extension point and rejects unlisted catalog-route ids).
 *  GLM values mirror vendor-documented ceilings — the GLM-5.2/5.3 families are listed at 128K
 *  in ZCode's builtin catalog and the upstream endpoint accepts max_tokens=131072 (probed).
 *  The deepseek family has no vendor-documented ceiling in our provider cards; 65536 comes
 *  from the POO-241 staging measurement (the thinking model completes at 65536 and truncates
 *  at 8192/32768), re-confirmed by the 2026-12-03 POO-252 staging acceptance where the
 *  app-session call completed at exactly 8192 completion tokens and the turn ended no_output.
 *  deepseek-chat/deepseek-reasoner are upstream aliases of deepseek-flash (provider card
 *  2026-10-23). Exact-id lookup first, then the longest `base-` prefix so configured variants
 *  like "glm-5.3-flash-0203" resolve to their family entry. */
const SUPPLEMENTAL_OUTPUT_LIMITS: Readonly<Record<string, number>> = {
  'glm-5.2': 131_072,
  'glm-5.3': 131_072,
  'glm-5.3-flash': 131_072,
  'deepseek-flash': 65_536,
  'deepseek-chat': 65_536,
  'deepseek-reasoner': 65_536,
  'deepseek-v4-pro': 65_536,
}
export function supplementalOutputLimit(modelId: string): number | undefined {
  const bare = stripPiPrefix(modelId)
  const exact = SUPPLEMENTAL_OUTPUT_LIMITS[bare]
  if (exact !== undefined) return exact
  let best: string | undefined
  for (const base of Object.keys(SUPPLEMENTAL_OUTPUT_LIMITS)) {
    if (bare.startsWith(`${base}-`) && (best === undefined || base.length > best.length)) best = base
  }
  return best === undefined ? undefined : SUPPLEMENTAL_OUTPUT_LIMITS[best]
}

/**
 * Normalize a user-configured custom endpoint model for Pi SDK registration.
 *
 * Keep explicit per-model capability overrides intact. In particular,
 * `supportsImages: false` is meaningful because it can override a global
 * endpoint default of `supportsImages: true` for text-only models.
 */
export function normalizeCustomEndpointModelEntry(model: CustomEndpointModelConfig): CustomEndpointModelEntry {
  if (typeof model === 'string') {
    return { id: stripPiPrefix(model) }
  }

  return {
    id: stripPiPrefix(model.id),
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model.supportsImages !== undefined ? { supportsImages: model.supportsImages } : {}),
    // Review L4: only a VALID family rides through; a malformed value is
    // dropped so the model def falls back to id detection.
    ...(normalizeThinkingFamily(model.thinkingFamily) !== undefined
      ? { thinkingFamily: model.thinkingFamily as ThinkingFamily }
      : {}),
  }
}

/**
 * Per-family reasoning declaration for custom endpoint models (POO-435).
 *
 * The wire shapes were verified against the real staging gateway on
 * 2026-12-20 (all HTTP 200):
 * - `deepseek` (pi-ai thinkingFormat 'deepseek'): thinking on →
 *   `thinking: { type: 'enabled' }` + `reasoning_effort: <pi level>`;
 *   thinking off → `thinking: { type: 'disabled' }`. Historical assistant
 *   messages always carry a `reasoning_content` placeholder (empty string
 *   when the turn had no thinking).
 * - `glm` (pi-ai thinkingFormat 'zai'): `enable_thinking: true` when thinking
 *   is on, `enable_thinking: false` when off — BUT the upstream glm gateway
 *   IGNORES `enable_thinking: false`, so the glm family cannot actually be
 *   turned down. That is recorded here on purpose; do not try to force it.
 * - `unknown`: no thinking parameters are sent at all (identical to the
 *   pre-POO-435 behavior) — we do not guess parameter shapes for models we
 *   have not verified.
 *
 * `thinkingLevelMap` (review H1): without it pi-ai's `getSupportedThinkingLevels`
 * treats `xhigh` as unsupported and `clampThinkingLevel` silently downgrades
 * Polo `max`/`xhigh` to `high` at session creation, `setThinkingLevel` and
 * every request. Declared wire values are exactly those the real gateway
 * accepted: deepseek `reasoning_effort` 'low'/'medium'/'high' (2026-12-18
 * probe, HTTP 200) and 'xhigh' (re-probed 2026-12-20, HTTP 200). pi's
 * `minimal` was never verified against the gateway (and no Polo level maps
 * to it), so it is declared unsupported (`null`) and clamps up to `low`
 * predictably instead of leaking an unverified wire value. `off` stays
 * unmapped: pi-ai sends it as `thinking: { type: 'disabled' }` without a
 * `reasoning_effort`. The glm/zai format ignores map values on the wire
 * (`enable_thinking` on/off only), but the map still declares `xhigh`
 * supported so Polo `max` is not downgraded in session state.
 */
function thinkingFamilyOutput(family: ThinkingFamily): Pick<{
  reasoning: boolean
  compat?: {
    thinkingFormat: 'deepseek' | 'zai'
    requiresReasoningContentOnAssistantMessages?: boolean
    supportsDeveloperRole?: boolean
  }
  thinkingLevelMap?: ThinkingLevelMap
}, 'reasoning' | 'compat' | 'thinkingLevelMap'> {
  switch (family) {
    case 'deepseek':
      return {
        reasoning: true,
        compat: {
          thinkingFormat: 'deepseek',
          requiresReasoningContentOnAssistantMessages: true,
          // Review H2: pi-ai's URL auto-detection marks our gateway shape as
          // supporting the `developer` role, which flips the system prompt to
          // role "developer" once reasoning is on. That shape was never
          // verified against the gateway — pin the classic `system` role.
          supportsDeveloperRole: false,
        },
        thinkingLevelMap: { minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
      }
    case 'glm':
      return {
        reasoning: true,
        // glm ignores enable_thinking: false upstream — levels cannot be
        // turned down on this family (2026-12-20 staging probe).
        compat: {
          thinkingFormat: 'zai',
          // Same reason as deepseek: keep the system prompt role "system".
          supportsDeveloperRole: false,
        },
        // Wire values are irrelevant for zai (enable_thinking on/off only);
        // the map exists so pi-ai declares xhigh (Polo max) supported.
        thinkingLevelMap: { minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
      }
    case 'unknown':
      return { reasoning: false }
    // Review L4: an out-of-contract family (untyped connection data) must
    // behave like the unknown family — no reasoning, no thinking parameters —
    // never a model definition that silently lost its reasoning field.
    default:
      return { reasoning: false }
  }
}

/**
 * Build a synthetic model definition for a custom endpoint.
 * Uses reasonable defaults for context window and max tokens since we can't
 * query the endpoint for its actual capabilities. maxTokens consults the polo
 * supplemental output table first so known families (e.g. deepseek) get their
 * measured ceiling instead of the 32000 fallback (POO-479 unit 1: the
 * unregistered fallback is the 32000 the SDK used to hard-cap every request
 * at — with the explicit-maxTokens wrapper installed (turn-runtime/
 * output-limit.ts) the registered value, the wire value and the billing
 * reservation must agree, and an out-of-table model starts at 32000 with the
 * downgrade ladder behind it, never back at 8192). Image support must be
 * explicitly enabled either at the connection level or per-model.
 * Reasoning capability is declared per model family (explicit
 * `thinkingFamily` from the connection config, else detected from the model
 * id) so the session thinking level actually reaches the model (POO-435).
 */
export function buildCustomEndpointModelDef(
  id: string,
  defaults?: CustomEndpointModelDefaults,
  overrides?: CustomEndpointModelOverrides,
) {
  const supportsImages = overrides?.supportsImages ?? defaults?.supportsImages ?? false
  const input: CustomEndpointInput[] = supportsImages ? ['text', 'image'] : ['text']
  // Review L4: normalize the user-supplied family first — a malformed value
  // falls back to id detection instead of erasing the reasoning declaration.
  const family = normalizeThinkingFamily(overrides?.thinkingFamily) ?? detectThinkingFamily(id)

  return {
    id,
    name: id,
    ...thinkingFamilyOutput(family),
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: overrides?.contextWindow ?? 131_072,
    maxTokens: supplementalOutputLimit(id) ?? 32_000,
  }
}
