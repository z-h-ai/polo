/**
 * POO-439 — Polo's subprocess retry policy for model calls.
 *
 * Two retry layers used to STACK:
 *  1. the provider SDK layer — pi-ai leaves `maxRetries` unset unless the
 *     settings say otherwise, so the OpenAI/Anthropic SDKs retry with their
 *     built-in default of 2 (408/409/429/5xx);
 *  2. the dialogue layer — pi-coding-agent's agent-session auto-continues a
 *     failed turn with its settings defaults (enabled, 3 attempts, 2s base).
 *
 * Every model HTTP request (an SDK retry re-sends the request; a dialogue
 * retry re-runs the agent loop) opens a NEW billing admission through the
 * credential proxy, so one user-visible failure could occupy the in-flight
 * admission slot up to (1+3)×(1+2)=12 times. Convergence contract:
 * the DIALOGUE layer retries at most 2 times with a 0.5s base delay, and
 * the MODEL-CALL layer retries 0 times.
 *
 * The overrides ride the session's settingsManager in MEMORY ONLY:
 * `applyOverrides` deep-merges into the in-memory settings without marking
 * fields modified, so nothing is ever written to the user's settings files.
 * The manager itself mirrors the SDK's implicit default
 * (`SettingsManager.create(cwd, agentDir)`), which keeps every pre-existing
 * setter-driven write path (setModel, setCompactionEnabled, …) on exactly
 * the same storage it used before — including the settings the SDK reads
 * for thinking-level resolution (deliberately untouched by POO-435).
 */
import { SettingsManager } from '@mariozechner/pi-coding-agent';

/** Retry fragment applied on top of whatever the user's settings carry. */
export const POLO_DIALOGUE_RETRY_OVERRIDES = {
  retry: {
    enabled: true,
    maxRetries: 2,
    baseDelayMs: 500,
    provider: { maxRetries: 0 },
  },
};

/**
 * Build the settingsManager both the main and ephemeral (mini-completion)
 * sessions receive. With no `agentDir` the SDK default agent directory is
 * used — byte-for-byte what createAgentSession's implicit default does.
 */
export function createPoloRetrySettingsManager(cwd: string, agentDir?: string): SettingsManager {
  const settingsManager = SettingsManager.create(cwd, agentDir);
  settingsManager.applyOverrides(POLO_DIALOGUE_RETRY_OVERRIDES);
  return settingsManager;
}

/**
 * The in-flight-limit rejection (HTTP 409 + the `POLO_IN_FLIGHT_LIMIT`
 * sentinel from the credential proxy, POO-239) is a DEFINITIVE admission
 * verdict. Its localized copy ("Too many requests in progress…") happens to
 * match the dialogue layer's retryable-error regex, so Polo must cancel that
 * retry explicitly: every retry re-occupies an in-flight slot instead of
 * letting the user see the rejection immediately.
 * Matched verbatim like the renderer's trusted-channel sentinel matching
 * (chat-billing-error.ts) — no English-regex guessing.
 */
const IN_FLIGHT_LIMIT_SENTINEL = 'POLO_IN_FLIGHT_LIMIT';

export function isInFlightLimitRejection(errorMessage: string | undefined): boolean {
  return typeof errorMessage === 'string' && errorMessage.includes(IN_FLIGHT_LIMIT_SENTINEL);
}
