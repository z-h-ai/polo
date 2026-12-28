/**
 * POO-439 — Polo's pinned retry policy for model calls (ruling 2026-12-20).
 * POO-479 unit 2 extends the same pinning surface to the engine's AUTONOMY:
 * auto-compaction (threshold + overflow recovery) is OFF, and the engine can
 * no longer be switched back on for the session.
 *
 * Two retry layers exist in the pi stack:
 *  1. the MODEL-CALL layer — pi-coding-agent's streamFn reads
 *     `settingsManager.getProviderRetrySettings().maxRetries` on EVERY model
 *     request (sdk.js:203) and forwards it to the provider SDK's client
 *     options; the OpenAI/Anthropic SDKs then retry 408/409/429/5xx with
 *     their built-in 0.5s doubling backoff (openai client.js:434-439). These
 *     retries happen BEFORE the first `message_end`, so the recovered answer
 *     still reaches the user. This layer retries ON, pinned by Polo: at most
 *     2 retries (≤3 requests, done within ~1.5s).
 *  2. the CONVERSATION layer — pi-coding-agent's agent-session auto-continues
 *     a failed turn after `agent_end` (agent-session.js:249/:1938, read via
 *     `settingsManager.getRetrySettings()`; SDK defaults: enabled, 3
 *     attempts, 2s base). In Polo's MAIN session the main process completes
 *     the event queue on the FIRST `agent_end`, so a conversation-layer
 *     retry's result is never delivered to the user — it only burns billing
 *     admissions in the background and can delay the user's next message.
 *     It is therefore pinned OFF for BOTH the main and the ephemeral
 *     (mini-completion) session: one policy everywhere.
 *
 * POO-479 unit 2 — engine autonomy OFF: the SDK's `_checkCompaction` reads
 * `getCompactionSettings().enabled` on its FIRST line (agent-session.js:1376)
 * and `prompt()` runs the same check before sending (agent-session.js:754),
 * so pinning `enabled:false` structurally removes every engine-initiated
 * compaction AND the overflow "compact + agent.continue()" recovery path
 * (agent-session.js:1417) — "when to compact / whether to resend" is decided
 * solely by Polo's turn runtime from here on. The compaction THRESHOLD
 * VALUES (reserveTokens/keepRecentTokens) stay LIVE from the settings: the
 * manual `/compact` flow (`session.compact()`, not affected by `enabled`)
 * uses them to prepare its summary request. `getCompactionEnabled` is pinned
 * separately — it feeds `session.autoCompactionEnabled` (agent-session.js:1605),
 * the value Polo's worker used to mirror back through set_auto_compaction.
 *
 * Converged cost of one transient failure: at most 1 + 2 = 3 model HTTP
 * requests within ~1.5s. Previously the two unpinned layers STACKED to
 * (1+3)×(1+2)=12 requests over ~20s, and every request opened a new billing
 * admission through the credential proxy.
 *
 * Why the methods are PINNED on the instance instead of applyOverrides():
 * the SDK's `applyOverrides` only merges into the in-memory `settings` view
 * (settings-manager.js:256). `createAgentSession` without a resourceLoader
 * builds its own DefaultResourceLoader and `reload()`s the settings BEFORE
 * the session is constructed, and every later setter saves through
 * `save()`, which recomputes the view from the files (settings-manager.js:335)
 * — merged-in values were gone before the first request left. An own
 * property on the instance shadows the prototype method, so `reload()` /
 * `save()` / `setModel` cannot lose the policy. Nothing is ever marked
 * modified, so nothing is written to the user's settings files on disk
 * either. The manager itself mirrors the SDK's implicit default
 * (`SettingsManager.create(cwd, agentDir)`), which keeps every pre-existing
 * setter-driven write path (setModel, setCompactionEnabled, …) on exactly
 * the same storage it used before — including the settings the SDK reads
 * for thinking-level resolution (deliberately untouched by POO-435).
 */
import { SettingsManager } from '@mariozechner/pi-coding-agent';
import { TURN_RUNTIME_FLAGS } from '../../shared/src/turn-runtime-flags.ts';
import { deriveCompactionParams, type CompactionModelShape } from './turn-runtime/compaction-policy.ts';

/**
 * Polo's model-call layer policy: at most 2 provider-SDK retries. The retry
 * DELAYS are the provider SDK's own default backoff (openai: 0.5s initial,
 * doubling) — pi-ai forwards only `maxRetries`/`timeoutMs` to the client
 * options (openai-completions.js), so no base-delay knob exists at this
 * layer to pin.
 */
export const POLO_PROVIDER_MAX_RETRIES = 2;

/**
 * Polo's conversation-layer policy: OFF everywhere. The non-zero
 * `maxRetries`/`baseDelayMs` are deliberate belt-and-braces: a regression
 * that flips `enabled` back on degrades to Polo's bounded shape (2 × 0.5s)
 * instead of the SDK's 3 × 2s, and the behavioural tests detect it via
 * `auto_retry_start` events / request counts.
 */
export const POLO_CONVERSATION_RETRY_SETTINGS: {
  enabled: boolean;
  maxRetries: number;
  baseDelayMs: number;
} = {
  enabled: false,
  maxRetries: 2,
  baseDelayMs: 500,
};

/**
 * Build the settingsManager both the main and ephemeral (mini-completion)
 * sessions receive, with the retry methods AND the engine-autonomy methods
 * pinned on the instance. With no `agentDir` the SDK default agent directory
 * is used — byte-for-byte what createAgentSession's implicit default does.
 *
 * POO-569 B0: `currentModel` (optional, MAIN session only) makes the pinned
 * compaction settings derive from the ACTIVE model per read — the closure
 * reads the module-level live session in session-server.ts, so a mid-session
 * model switch retunes the very next summary request. The SDK-facing
 * reserveTokens becomes the policy's SUMMARY reserve (its request cap is
 * floor(0.8 × reserve), compaction.js:432-433) and keepRecentTokens stays at
 * the SDK default; the turn runtime's THRESHOLD reserve is the policy's other
 * value, read separately (session-server.ts). Flag off / closure absent / no
 * usable model window → the file's real values flow through unchanged (the
 * pre-policy behaviour; the settings-manager pin itself is memory-only).
 */
export function createPoloRetrySettingsManager(
  cwd: string,
  agentDir?: string,
  currentModel?: () => CompactionModelShape | undefined,
): SettingsManager {
  const settingsManager = SettingsManager.create(cwd, agentDir);
  // Pin the CONVERSATION layer: OFF (main + ephemeral), see above. Read
  // again on every `agent_end` by the SDK, so the own property always wins.
  settingsManager.getRetrySettings = () => ({ ...POLO_CONVERSATION_RETRY_SETTINGS });
  // Pin the MODEL-CALL layer: keep the user's timeoutMs/maxRetryDelayMs
  // choices live from the settings, pin only the retry count.
  const readProviderRetrySettings = settingsManager.getProviderRetrySettings.bind(settingsManager);
  settingsManager.getProviderRetrySettings = () => ({
    ...readProviderRetrySettings(),
    maxRetries: POLO_PROVIDER_MAX_RETRIES,
  });
  // Pin the ENGINE AUTONOMY (POO-479 unit 2): auto-compaction OFF — threshold
  // compaction, overflow "compact + agent.continue()" recovery, and the
  // pre-prompt check all read `enabled` first and bail. The real
  // reserveTokens/keepRecentTokens stay live (manual /compact needs them).
  // Reads are bound BEFORE the own property is installed so the pin never
  // recurses into itself.
  const readCompactionSettings = settingsManager.getCompactionSettings.bind(settingsManager);
  settingsManager.getCompactionSettings = () => {
    const base = { ...readCompactionSettings(), enabled: false as const };
    if (TURN_RUNTIME_FLAGS.modelCompactionPolicy && currentModel) {
      const params = deriveCompactionParams(currentModel());
      if (params) {
        return { ...base, reserveTokens: params.summaryReserveTokens, keepRecentTokens: params.keepRecentTokens };
      }
    }
    return base;
  };
  settingsManager.getCompactionEnabled = () => false;
  return settingsManager;
}
