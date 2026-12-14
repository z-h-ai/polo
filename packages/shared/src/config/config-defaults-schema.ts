/**
 * TypeScript types for config-defaults.json
 *
 * Source of truth: apps/electron/resources/config-defaults.json
 * This file only defines types - the actual defaults come from the bundled JSON.
 */

import type { PermissionMode } from '../agent/mode-manager.ts';
import type { ThinkingLevel } from '../agent/thinking-levels.ts';

/**
 * POO-354: tri-state for on-demand context loading.
 *
 * - `true` / `false`: explicit user override — applied regardless of the
 *   model/provider (subject only to the interceptor-API safety gate).
 * - `'auto'` (bundled default since v0.62.0): provider-aware routing — only
 *   verified first-party DeepSeek models on APIs the request interceptor
 *   handles enable on-demand loading; everything else (GLM family, distilled
 *   variants, Google/Bedrock, ...) fails closed to `false`.
 */
export type ContextOnDemandSetting = boolean | 'auto';

export interface ConfigDefaults {
  version: string;
  description: string;
  defaults: {
    notificationsEnabled: boolean;
    colorTheme: string;
    autoCapitalisation: boolean;
    sendMessageKey: 'enter' | 'cmd-enter';
    spellCheck: boolean;
    keepAwakeWhileRunning: boolean;
    richToolDescriptions: boolean;
    extendedPromptCache: boolean;
    /**
     * POO-351: Pi keeps its prompt prefix byte-stable across user turns
     * (date-only line + always-present source introduction list).
     * Default true since v0.61.0; user config overrides this.
     */
    contextStablePrefix?: boolean;
    /**
     * POO-349 / POO-350 / POO-354: Pi loads session tool schemas and skill
     * catalogs on demand (`load_tools`, stable `<skill_catalog>`). v0.61.0
     * shipped opt-in (false) per the POO-346 release gate (DeepSeek passes
     * every per-scenario cache gate; GLM invalidates the prompt cache on
     * mid-turn tool expansion). Since v0.62.0 the bundled default is `'auto'`:
     * DeepSeek (verified auto-on) routes on, GLM and every unverified
     * provider/model fail closed to `false`. A user-written `true`/`false`/
     * `'auto'` overrides this; corrupt values fail closed via
     * `getContextOnDemandSetting()`.
     */
    contextOnDemand?: ContextOnDemandSetting;
    browserToolEnabled: boolean;
    generativeUiInlineEnabled: boolean;
    generativeUiCanvasEnabled: boolean;
    /** POO-222 K4 (OBS-RPT-02): send error reports (default true). */
    errorReportingEnabled?: boolean;
    adminUrl?: string;
    /**
     * Allow remote agents to call `browser_tool evaluate <expression>`.
     * When false, the local dispatcher rejects with `BROWSER_REMOTE_EVALUATE_BLOCKED`.
     */
    allowRemoteEvaluate: boolean;
  };
  workspaceDefaults: {
    thinkingLevel: ThinkingLevel;
    permissionMode: PermissionMode;
    cyclablePermissionModes: PermissionMode[];
    localMcpServers: {
      enabled: boolean;
    };
  };
}
