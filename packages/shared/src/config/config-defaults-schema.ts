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
 * - `'auto'` (bundled default since v0.62.0): provider-aware routing that
 *   picks the execution shape per model family (POO-357 Plan A Step 3b) —
 *   verified first-party DeepSeek models use the native header-tail
 *   on-demand flow (`'native'`), GLM-family models use the fixed-header
 *   `use_tool` dispatcher (`'dispatcher'`: `body.tools[]` frozen to the
 *   load_tools / use_tool / request_user_input resident set), and every
 *   unverified provider/model fails closed to `false` (`'off'`).
 */
export type ContextOnDemandSetting = boolean | 'auto';

export interface ConfigDefaults {
  version: string;
  description: string;
  defaults: {
    notificationsEnabled: boolean;
    /** POO-391: play a sound with desktop notifications (default true). */
    notificationSoundEnabled: boolean;
    /**
     * POO-391: download updates in the background and install on quit
     * (default true). Absent/false → check-only, manual install.
     */
    autoUpdateEnabled: boolean;
    colorTheme: string;
    /**
     * POO-391: persisted UI zoom level. Deliberately ABSENT by default —
     * never-written means "system default 100%" and getUiZoomLevel() returns
     * null; present values are Electron zoomLevels (decimal, 3-dp).
     */
    uiZoomLevel?: number;
    /** POO-391: ships false now (was true) — the only default-value change. */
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
     * POO-349 / POO-350 / POO-354 / POO-357: Pi loads session tool schemas
     * and skill catalogs on demand (`load_tools`, stable `<skill_catalog>`).
     * v0.61.0 shipped opt-in (false) per the POO-346 release gate (DeepSeek
     * passes every per-scenario cache gate; GLM invalidates the prompt cache
     * on mid-turn tool expansion). Since v0.62.0 the bundled default is
     * `'auto'` with provider-aware routing: verified DeepSeek models use the
     * native header-tail on-demand flow, GLM-family models use the
     * fixed-header `use_tool` dispatcher (`body.tools[]` frozen to the
     * load_tools / use_tool / request_user_input resident set — no mid-turn
     * header mutation), and every unverified provider/model fails closed to
     * `false`. A user-written `true`/`false`/`'auto'` overrides this (an
     * explicit `true` routes GLM to the dispatcher too, never the
     * cache-regressing native header expansion); corrupt values fail closed
     * via `getContextOnDemandSetting()`.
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
    /** POO-565: default plan-mode overlay for new sessions. A stored
     *  defaults.permissionMode === 'safe' decodes to { ask, plan ON } on load
     *  (permission-state-codec), which sets this flag. */
    planMode?: boolean;
    cyclablePermissionModes: PermissionMode[];
    localMcpServers: {
      enabled: boolean;
    };
  };
}
