/**
 * TypeScript types for config-defaults.json
 *
 * Source of truth: apps/electron/resources/config-defaults.json
 * This file only defines types - the actual defaults come from the bundled JSON.
 */

import type { PermissionMode } from '../agent/mode-manager.ts';
import type { ThinkingLevel } from '../agent/thinking-levels.ts';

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
     * POO-349 / POO-350: Pi loads session tool schemas and skill catalogs on
     * demand (`load_tools`, stable `<skill_catalog>`). Ships opt-in (default
     * false) in v0.61.0 per the POO-346 release gate (DeepSeek passes every
     * per-scenario cache gate; GLM invalidates prompt cache on mid-turn tool
     * expansion); user config overrides this.
     */
    contextOnDemand?: boolean;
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
