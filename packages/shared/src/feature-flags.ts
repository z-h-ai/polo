/**
 * Feature flags for controlling experimental or in-development features.
 */

/** Safe accessor for process.env — returns undefined in browser/renderer contexts. */
function getEnv(key: string): string | undefined {
  if (typeof process !== 'undefined' && process.env) return process.env[key];
  return undefined;
}

function parseBooleanEnv(value: string | undefined): boolean | undefined {
  if (value == null) return undefined;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return undefined;
}

/**
 * Shared runtime detector for development/debug environments.
 *
 * Use this instead of app-specific debug flags (e.g., Electron main isDebugMode)
 * so behavior stays consistent across shared code and subprocess backends.
 */
export function isDevRuntime(): boolean {
  const nodeEnv = (getEnv('NODE_ENV') || '').toLowerCase();
  return nodeEnv === 'development' || nodeEnv === 'dev' || getEnv('POLO_AI_DEBUG') === '1';
}

/**
 * Runtime-evaluated check for developer feedback feature.
 * Explicit env override has precedence over dev-runtime defaults.
 */
export function isDeveloperFeedbackEnabled(): boolean {
  const override = parseBooleanEnv(getEnv('POLO_AI_FEATURE_DEVELOPER_FEEDBACK'));
  if (override !== undefined) return override;
  return isDevRuntime();
}

/**
 * Runtime-evaluated check for polo-ai-cli integration.
 *
 * Defaults to disabled. Override with POLO_AI_FEATURE_CLI=1|0.
 */
export function isPoloAiCliEnabled(): boolean {
  const override = parseBooleanEnv(getEnv('POLO_AI_FEATURE_CLI'));
  if (override !== undefined) return override;
  return false;
}

/**
 * Runtime-evaluated check for embedded server settings page.
 *
 * Defaults to disabled. Override with POLO_AI_FEATURE_EMBEDDED_SERVER=1|0.
 */
export function isEmbeddedServerEnabled(): boolean {
  const override = parseBooleanEnv(getEnv('POLO_AI_FEATURE_EMBEDDED_SERVER'));
  if (override !== undefined) return override;
  return false;
}

/**
 * POO-664: the chat-feedback surface (processing emoji, 还在办 nudge, plain-
 * language failure lines + 回「重试」, disconnect recovery notice). An
 * OPERATOR switch: defaults to ON; override with
 * POLO_AI_FEATURE_CHAT_FEEDBACK=1|0. The reliability half of the card
 * (row state 'reconnecting', the wechat worker respawn) deliberately does
 * NOT consult this flag — a silent failure must still be an honest row.
 */
export function isChatFeedbackEnabled(): boolean {
  const override = parseBooleanEnv(getEnv('POLO_AI_FEATURE_CHAT_FEEDBACK'));
  if (override !== undefined) return override;
  return true;
}

export const FEATURE_FLAGS = {
  /** Enable Opus 4.7 fast mode (speed:"fast" + beta header). 6x pricing. */
  fastMode: false,
  /**
   * Enable agent developer feedback tool.
   *
   * Defaults to enabled in explicit development runtimes; disabled otherwise.
   * Override with POLO_AI_FEATURE_DEVELOPER_FEEDBACK=1|0.
   */
  get developerFeedback(): boolean {
    return isDeveloperFeedbackEnabled();
  },
  /**
   * Enable polo-ai CLI guidance and guardrails.
   *
   * Defaults to disabled. Override with POLO_AI_FEATURE_CLI=1|0.
   */
  get poloAiCli(): boolean {
    return isPoloAiCliEnabled();
  },
  /**
   * Enable embedded server settings page.
   *
   * Defaults to disabled. Override with POLO_AI_FEATURE_EMBEDDED_SERVER=1|0.
   */
  get embeddedServer(): boolean {
    return isEmbeddedServerEnabled();
  },
  /**
   * POO-664: chat processing feedback (emoji / nudge / failure lines /
   * recovery notice). Defaults to enabled; override with
   * POLO_AI_FEATURE_CHAT_FEEDBACK=1|0.
   */
  get chatFeedback(): boolean {
    return isChatFeedbackEnabled();
  },
} as const;
