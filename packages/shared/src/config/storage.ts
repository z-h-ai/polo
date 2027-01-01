import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync } from 'fs';
import { join, dirname, basename } from 'path';
import { getCredentialManager } from '../credentials/index.ts';
import { getOrCreateLatestSession, type SessionConfig } from '../sessions/index.ts';
import {
  discoverWorkspacesInDefaultLocation,
  loadWorkspaceConfig,
  saveWorkspaceConfig,
  createWorkspaceAtPath,
  isValidWorkspace,
} from '../workspaces/storage.ts';
import { findIconFile } from '../utils/icon.ts';
import { extractWorkspaceSlugFromPath } from '../utils/workspace-slug.ts';
import { initializeDocs } from '../docs/index.ts';
import { expandPath, toPortablePath, getBundledAssetsDir } from '../utils/paths.ts';
import { debug } from '../utils/debug.ts';
import {
  atomicWriteFileSync,
  readJsonFileSync,
  withCrossProcessFileLockSync,
} from '../utils/files.ts';
import { CONFIG_DIR } from './paths.ts';
import {
  // POO-579 U2: workspace identity self-healing. recovery.ts is read-only
  // against the user's data and never mints a new identity; this module stays
  // the only writer of the config (and the last-good copy / reset marker /
  // identity anchors it maintains).
  CONFIG_LAST_GOOD_FILE,
  CONFIG_RESET_MARKER_FILE,
  recoverStoredConfig,
  workspaceDataTracesExist,
  getWorkspaceIdentityPath,
  WORKSPACES_DATA_DIR,
  type WorkspaceIdentity,
  type WorkspacesRecoverySource,
} from './recovery.ts';
import type { StoredAttachment, StoredMessage } from '@polo-ai/core/types';
import type { Plan } from '../agent/plan-types.ts';
import type { PermissionMode } from '../agent/mode-manager.ts';
import type { ThinkingLevel, ThinkingPolicy } from '../agent/thinking-levels.ts';
import type { ResolvedDelegatePolicy } from '../admin/delegate-policy.ts';
import { DEFAULT_THINKING_LEVEL, isValidThinkingLevel, normalizeThinkingLevel } from '../agent/thinking-levels.ts';
import { parsePermissionMode, DEFAULT_PERMISSION_MODE, DEFAULT_CYCLABLE_PERMISSION_MODES } from '../agent/mode-types.ts';
import { decodePermissionState } from '../sessions/permission-state-codec.ts';
import { type ConfigDefaults, type ContextOnDemandSetting } from './config-defaults-schema.ts';
import { isValidThemeFile } from './validators.ts';
import { TURN_RUNTIME_FLAGS } from '../turn-runtime-flags.ts';

// POO-363 规则 01: re-export the single fallback source so consumers of this
// module resolve permission-mode defaults through the shared constants.
export { DEFAULT_PERMISSION_MODE, DEFAULT_CYCLABLE_PERMISSION_MODES };

// POO-354: the tri-state on-demand setting flows to consumers through this
// module (config/index.ts re-exports storage with `export *`).
export type { ContextOnDemandSetting };

// Re-export CONFIG_DIR for convenience (centralized in paths.ts)
export { CONFIG_DIR } from './paths.ts';

// POO-579 U2: re-export the recovery seam so consumers of this module (and the
// `@polo-ai/shared/config` barrel) can probe prior-data traces without a deep
// import; recovery.ts itself stays import-free of this module at runtime.
export { recoverStoredConfig, workspaceDataTracesExist } from './recovery.ts';
// POO-579 review 8: the default workspace folder/name literals are shared
// between the recovery claim scan and the desktop first-run creation.
// POO-579 review round 2: the startup-branch decision lives next to the
// recovery semantics it decides on (shared, so the server-core auth-logout
// suite can compose it with a real init outcome).
export {
  DEFAULT_WORKSPACE_FOLDER_NAME,
  DEFAULT_WORKSPACE_NAME,
  decideWorkspaceStartupAction,
} from './recovery.ts';
export type {
  StoredConfigRecovery,
  WorkspacesRecoverySource,
  WorkspaceIdentity,
  WorkspaceStartupAction,
} from './recovery.ts';

// Re-export base types from core (single source of truth)
export type {
  WorkspaceInfo,
  Workspace,
  McpAuthType,
  AuthType,
  OAuthCredentials,
} from '@polo-ai/core/types';

// Import for local use
import type { Workspace, AuthType } from '@polo-ai/core/types';

// Import LLM connection types and constants
import type { LlmConnection } from './llm-connections.ts';
import { isValidProviderAuthCombination, getDefaultModelsForConnection, getDefaultModelForConnection, isPiProvider, toBedrockNativeId, type LlmProviderType } from './llm-connections.ts';
import {
  getModelProvider,
  getModelById,
} from './models.ts';

// Config stored in JSON file (credentials stored in encrypted file, not here)

/** Legacy local path settings. Ignored by the managed browser runtime; retained for config compatibility. */
export interface BrowserFastDeciderPathConfig {
  name: 'A' | 'B';
  /** Slug of an existing LLM connection (OpenAI-compatible baseUrl required). */
  connectionSlug: string;
  /** Historical model id; ignored by the managed browser factory. */
  model: string;
  /** Extra request-body params merged over per-model defaults (e.g. reasoning_effort). */
  requestParams?: Record<string, unknown>;
}

export interface BrowserFastDeciderConfig {
  enabled?: boolean;        // default true
  timeoutMs?: number;       // suggestion deadline, default 15000; original billing cleanup remains tracked
  /** @deprecated Ignored: the current ProductSpace Admin catalog owns routing. */
  paths?: BrowserFastDeciderPathConfig[];
}

export interface StoredConfig {
  // LLM Connections (authoritative source for auth and model config)
  llmConnections?: LlmConnection[];
  defaultLlmConnection?: string;  // Slug of default connection for new sessions
  defaultThinkingLevel?: ThinkingLevel;  // App-level default thinking level for new sessions
  // POO-435: backend thinking policy synced from Admin (POL-398 contract).
  // Invalid payloads never land here — sync stores parseThinkingPolicy() output
  // only, so an absent/invalid policy falls back to the built-in default.
  adminThinkingPolicy?: ThinkingPolicy;
  // POO-533: delegate policy synced from Admin (the /api/llm-connections
  // `delegatePolicy` field). Invalid payloads never land here — sync stores
  // parseDelegatePolicy() output only; an absent/invalid policy means the
  // delegate tool never registers (fail closed).
  adminDelegatePolicy?: ResolvedDelegatePolicy;
  // POO-568: compaction-automation switch synced from Admin (the
  // /api/llm-connections `compactionAutomation` field). Only the literal
  // `true` is ever stored here (parseCompactionAutomation output); an
  // absent/invalid field means envelope + microcompact stay off (fail
  // closed, 运营不配即关).
  adminCompactionAutomation?: boolean;
  // POO-260 U-C1: personal-memory switch synced from Admin (the
  // /api/llm-connections `personalMemory` field). Only the literal `true` is
  // ever stored here (parsePersonalMemory output); an absent/invalid field
  // means the memory app card and every memory entry point stay hidden
  // (fail closed, 运营不配即关).
  adminPersonalMemory?: boolean;
  // POO-260 U-C13: per-space memory user-switch cache, keyed by
  // createProductSpaceContextKey(accountId, productSpaceId). DISPLAY +
  // call-saving ONLY — the server (memory_space_settings, 无行＝开) is the
  // sole authority; this cache never overrides a server verdict. Written
  // back on `pm_disabled` and on every successful memory API response;
  // infrastructure failures leave it untouched.
  memorySpaceSwitches?: Record<string, MemorySpaceSwitchCacheEntry>;

  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  activeSessionId: string | null;  // Currently active session (primary scope)
  // Notifications
  notificationsEnabled?: boolean;  // Desktop notifications for task completion (default: true)
  notificationSoundEnabled?: boolean;  // Play a sound with desktop notifications (POO-391, default: true)
  // Error reporting (POO-222 K4 / OBS-RPT-02): send uncaught exceptions and
  // business failures to the build-time-configured reporting endpoint
  // (default: true, product decision 2026-11-29).
  errorReportingEnabled?: boolean;
  // Appearance
  colorTheme?: string;  // ID of selected preset theme (e.g., 'dracula', 'nord'). Default: 'default'
  uiZoomLevel?: number;  // POO-391: persisted UI zoom level. Absent = never written; getUiZoomLevel() returns null then (system default 100%)
  // Auto-update
  autoUpdateEnabled?: boolean;  // POO-391: download updates in the background and install on quit (default: true)
  dismissedUpdateVersion?: string;  // Version that user dismissed (skip notifications for this version)
  // Input settings
  autoCapitalisation?: boolean;  // Auto-capitalize first letter when typing (POO-391 default: false, was true)
  sendMessageKey?: 'enter' | 'cmd-enter';  // Key to send messages (default: 'enter')
  spellCheck?: boolean;  // Enable spell check in input (default: false)
  // Power settings
  keepAwakeWhileRunning?: boolean;  // POO-469: prevent system sleep while sessions run, display may turn off (default: true)
  // Tool metadata
  richToolDescriptions?: boolean;  // Add intent/action metadata to all tool calls (default: true)
  // Tools
  browserToolEnabled?: boolean;  // Enable built-in browser tool (default: true). Disable for Playwright/Puppeteer.
  allowRemoteEvaluate?: boolean;  // Allow remote agents to call `browser_tool evaluate` on local browser (default: true).
  /**
   * Browser fast decider ("System One" fast layer, POO-113): dual fast-model
   * grounding for `browser_tool suggest`. Managed config — written by the
   * admin channel, no user-facing settings UI. No plaintext keys here:
   * paths reference existing LLM connections by slug; credentials resolve
   * through the credential store (same channel as the main model).
   */
  browserFastDecider?: BrowserFastDeciderConfig;
  // Generative UI
  generativeUiInlineEnabled?: boolean;  // Enable render_ui Generative UI inline cards (shipped default: true). User-level kill switch.
  generativeUiCanvasEnabled?: boolean;  // Enable generate_app Generative UI canvas apps (shipped default: true). User-level kill switch.
  // Prompt caching & context
  extendedPromptCache?: boolean;  // Use 1h prompt cache TTL instead of 5m (default: false)
  enable1MContext?: boolean;  // Enable 1M context window for supported models (default: false — opt-in; requires Anthropic Tier 4+)
  // Context slimming (POO-346 / POO-351 / POO-354 / POO-357). `contextStablePrefix`
  // ships enabled by default since v0.61.0. `contextOnDemand` shipped opt-in
  // (false) in v0.61.0 per the POO-346 per-scenario cache gate; since v0.62.0
  // the bundled default is the tri-state 'auto' with provider-aware execution
  // routing: verified DeepSeek models use the native header-tail on-demand
  // flow, GLM-family models use the fixed-header `use_tool` dispatcher
  // (body.tools[] frozen to load_tools / use_tool / request_user_input — no
  // mid-turn header mutation), and every unverified provider/model fails
  // closed to false. A user-written true/false/'auto' overrides the bundled
  // config-defaults.json value (an explicit `true` routes GLM to the
  // dispatcher too, never the cache-regressing native header expansion); a
  // corrupt value fails closed via getContextOnDemandSetting().
  contextStablePrefix?: boolean;  // Pi: keep prompt prefix byte-stable across user turns (default: true)
  contextOnDemand?: ContextOnDemandSetting;  // Pi: on-demand session tools/skills — true|false|'auto' (default 'auto', see getContextOnDemandSetting)
  // Token optimization
  rtkEnabled?: boolean;  // Route Bash commands through rtk to compress tool output (default: false). https://github.com/rtk-ai/rtk
  // Network proxy
  networkProxy?: import('./types.ts').NetworkProxySettings;
  // Windows: path to Git Bash (bash.exe) for the SDK subprocess
  gitBashPath?: string;
  // User chose "Setup later" during onboarding — skip showing onboarding on next launch
  setupDeferred?: boolean;
  // Server mode — embedded remote server settings
  serverConfig?: import('./server-config.ts').ServerConfig;
  // Admin server settings
  adminUrl?: string;
  adminConfigVersion?: string;
  // Electron tab browser app launcher definitions.
  tabBrowser?: {
    installedApps: Array<{
      id: string;
      name: string;
      url: string;
      iconUrl?: string;
      type: 'builtin' | 'webapp';
      createdAt: number;
      order: number;
    }>;
    // Account+ProductSpace scoped partitions (key = ProductSpace context
    // key). Scoped windows never read the legacy global list above.
    installedAppsByScope?: Record<string, Array<{
      id: string;
      name: string;
      url: string;
      iconUrl?: string;
      type: 'builtin' | 'webapp';
      createdAt: number;
      order: number;
    }>>;
    // POO-259: payment-center partitions this device created, per account
    // (partition names, not scope keys). Written best-effort and deferred by
    // the Main gate so a logout can revoke and clear every payment partition
    // of an account even after an app restart.
    paymentCenterPartitions?: Record<string, string[]>;
    // POO-341: per-session canvas app tabs of the right-pane browser area,
    // keyed `<workspaceId or '-'>::<sessionId>`. Only ids, titles and versions
    // are stored — NEVER absolute paths (restores re-derive the bundle path
    // Main-side from the trusted session context). Written best-effort by the
    // main process (debounced per session; flushed on app quit).
    canvasTabsBySession?: Record<string, {
      apps: Array<{ appId: string; title: string; version?: number }>;
      activeAppId: string | null;
      collapsed: boolean;
      updatedAt: number;
    }>;
  };
  // One-shot migration markers. Used by migrations that should run at most
  // once per user (e.g. restoring a previously-removed model to connection
  // lists without re-adding it if the user later removes it deliberately).
  migrationsApplied?: string[];
}

const CONFIG_FILE = join(CONFIG_DIR, 'config.json');
const CONFIG_DEFAULTS_FILE = join(CONFIG_DIR, 'config-defaults.json');
const CONFIG_TRANSACTION_LOCK = join(CONFIG_DIR, '.config.transaction.lock');

// Track if config-defaults have been synced this session (prevents re-sync on hot reload)
let configDefaultsSynced = false;

/**
 * Sync config-defaults.json from bundled assets.
 * Always writes on launch to ensure defaults are up-to-date with the running version.
 * Follows the same pattern as docs, themes, and other bundled assets.
 *
 * Source of truth: apps/electron/resources/config-defaults.json
 */
/** Minimal config-defaults used when bundled assets aren't available (CI, standalone server). */
// POO-363: exported (read-only in spirit) so the three-source agreement test
// (config/__tests__/permission-mode-default.test.ts) can assert it mirrors the
// bundled config-defaults.json via the shared constants.
export const FALLBACK_CONFIG_DEFAULTS: ConfigDefaults = {
  version: '1.0',
  description: 'Default configuration values for Polo AI',
  defaults: {
    notificationsEnabled: true,
    // POO-391: notification sound ships on; auto-update stays on (the U6 off
    // state only changes download/install behaviour); uiZoomLevel is
    // deliberately ABSENT — never written means the read returns null (100%).
    notificationSoundEnabled: true,
    autoUpdateEnabled: true,
    colorTheme: 'default',
    // POO-391: auto-capitalisation ships off (default-value change, the only
    // one in POO-391 per Spec §4 rule 6).
    autoCapitalisation: false,
    sendMessageKey: 'enter',
    spellCheck: false,
    // POO-469: keep the machine awake while tasks run (display may still
    // sleep — 'prevent-app-suspension' tier). Ships ON; Settings → General
    // keeps a switch to turn it off, and「恢复默认设置」restores ON.
    keepAwakeWhileRunning: true,
    richToolDescriptions: true,
    extendedPromptCache: false,
    // POO-346 / POO-351 / POO-354: stable prefix enabled by default since
    // v0.61.0; on-demand loading shipped opt-in in v0.61.0 and defaults to the
    // tri-state 'auto' (verified DeepSeek on, GLM/unverified fail-closed)
    // since v0.62.0. Mirrors the bundled config-defaults.json.
    contextStablePrefix: true,
    contextOnDemand: 'auto',
    browserToolEnabled: true,
    adminUrl: 'https://polo-admin.z-h-ai.com/',
    allowRemoteEvaluate: true,
    generativeUiInlineEnabled: true,
    generativeUiCanvasEnabled: true,
    errorReportingEnabled: true,
  },
  workspaceDefaults: {
    // POO-435: thinking stays ON at maximum when nothing else is configured.
    thinkingLevel: 'max',
    // POO-363 规则 01: fallback mirrors the bundled config-defaults.json via
    // the shared constants (single fallback source).
    permissionMode: DEFAULT_PERMISSION_MODE,
    // POO-565: the fallback default carries no plan overlay.
    planMode: false,
    cyclablePermissionModes: [...DEFAULT_CYCLABLE_PERMISSION_MODES],
    localMcpServers: { enabled: true },
  },
};

function syncConfigDefaults(): void {
  if (configDefaultsSynced) return;
  configDefaultsSynced = true;

  // Get bundled config-defaults.json from resources folder
  const bundledDir = getBundledAssetsDir('.');
  if (!bundledDir) {
    debug('[config] No bundled assets dir found - using fallback config-defaults');
    if (!existsSync(CONFIG_DEFAULTS_FILE)) {
      writeFileSync(CONFIG_DEFAULTS_FILE, JSON.stringify(FALLBACK_CONFIG_DEFAULTS, null, 2), 'utf-8');
    }
    return;
  }

  const bundledFile = join(bundledDir, 'config-defaults.json');
  if (!existsSync(bundledFile)) {
    debug('[config] Bundled config-defaults.json not found at: ' + bundledFile + ' - using fallback');
    if (!existsSync(CONFIG_DEFAULTS_FILE)) {
      writeFileSync(CONFIG_DEFAULTS_FILE, JSON.stringify(FALLBACK_CONFIG_DEFAULTS, null, 2), 'utf-8');
    }
    return;
  }

  // Sync from bundled file (same pattern as docs)
  const content = readFileSync(bundledFile, 'utf-8');
  writeFileSync(CONFIG_DEFAULTS_FILE, content, 'utf-8');
  debug('[config] Synced config-defaults.json from bundled assets');
}

/**
 * Load config defaults from ~/.polo-ai/config-defaults.json
 * This file is synced from bundled assets on every launch.
 */
export function loadConfigDefaults(): ConfigDefaults {
  if (!existsSync(CONFIG_DEFAULTS_FILE)) {
    throw new Error('config-defaults.json not found at ' + CONFIG_DEFAULTS_FILE + '. Ensure ensureConfigDir() was called at startup.');
  }

  const defaults = readJsonFileSync<ConfigDefaults>(CONFIG_DEFAULTS_FILE);

  // POO-565: a stored 'safe' default decodes to the {ask, plan ON} gate.
  const decodedDefault = decodePermissionState({ permissionMode: defaults.workspaceDefaults?.permissionMode });
  if (decodedDefault) {
    defaults.workspaceDefaults.permissionMode = decodedDefault.permissionMode;
    defaults.workspaceDefaults.planMode = decodedDefault.planMode;
  } else {
    defaults.workspaceDefaults.permissionMode = DEFAULT_PERMISSION_MODE;
    defaults.workspaceDefaults.planMode = false;
  }

  const rawCyclable = Array.isArray(defaults.workspaceDefaults?.cyclablePermissionModes)
    ? defaults.workspaceDefaults.cyclablePermissionModes
    : [];

  const normalizedCyclable: PermissionMode[] = [];
  for (const mode of rawCyclable) {
    if (typeof mode !== 'string') continue;
    const parsed = parsePermissionMode(mode);
    if (!parsed) continue;
    if (!normalizedCyclable.includes(parsed)) {
      normalizedCyclable.push(parsed);
    }
  }

  defaults.workspaceDefaults.cyclablePermissionModes =
    normalizedCyclable.length >= 2 ? normalizedCyclable : [...DEFAULT_CYCLABLE_PERMISSION_MODES];

  return defaults;
}

/**
 * Ensure config-defaults.json exists and is up-to-date.
 * Syncs from bundled assets on every launch (like docs, themes, permissions).
 */
export function ensureConfigDefaults(): void {
  syncConfigDefaults();
}

let configDirInitialized = false;

export function ensureConfigDir(): void {
  if (configDirInitialized) return;

  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true });
  }
  // Initialize bundled docs (creates ~/.polo-ai/docs/ with sources.md, agents.md, permissions.md)
  initializeDocs();

  // Initialize config defaults
  ensureConfigDefaults();

  // Initialize tool icons (CLI tool icons for turn card display)
  ensureToolIcons();

  configDirInitialized = true;
}

function loadStoredConfigFromDisk(): StoredConfig | null {
  try {
    if (!existsSync(CONFIG_FILE)) {
      return null;
    }
    const config = readJsonFileSync<StoredConfig>(CONFIG_FILE);

    // Must have workspaces array
    if (!Array.isArray(config.workspaces)) {
      return null;
    }

    // Expand path variables (~ and ${HOME}) for portability
    for (const workspace of config.workspaces) {
      workspace.rootPath = expandPath(workspace.rootPath);
    }

    // Validate active workspace exists
    const activeWorkspace = config.workspaces.find(w => w.id === config.activeWorkspaceId);
    if (!activeWorkspace) {
      // Default to first workspace
      config.activeWorkspaceId = config.workspaces[0]?.id || null;
    }

    return config;
  } catch (error) {
    debug('[config] loadStoredConfigReadonly failed:', error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * Read config without migrations, repairs, directory creation, or writes.
 * One-shot CLI processes use this to take an invocation snapshot without
 * mutating the Electron-owned configuration.
 */
export function loadStoredConfigReadonly(): StoredConfig | null {
  return loadStoredConfigFromDisk();
}

export function loadStoredConfig(): StoredConfig | null {
  const config = loadStoredConfigFromDisk();
  if (!config) return null;

  try {
    // Electron startup keeps its existing repair behavior. Read-only callers
    // explicitly use loadStoredConfigReadonly() and never reach this block.
    for (const workspace of config.workspaces) {
      if (!isValidWorkspace(workspace.rootPath)) {
        try {
          createWorkspaceAtPath(workspace.rootPath, workspace.name);
        } catch (wsError) {
          debug('[config] Failed to create workspace at', workspace.rootPath, ':', wsError instanceof Error ? wsError.message : wsError);
        }
      }
    }

    return config;
  } catch (error) {
    debug('[config] workspace repair failed:', error instanceof Error ? error.message : error);
  }
  return config;
}

// Legacy credential helpers removed - use connection-aware credential lookup instead:
// - getAnthropicApiKey() → credentialManager.getLlmApiKey(connectionSlug)
// - getClaudeOAuthToken() → credentialManager.getLlmOAuth(connectionSlug)

function writeConfigUnlocked(config: StoredConfig): void {
  const defaults = loadConfigDefaults();

  // Convert paths to portable form (~ prefix) for cross-machine compatibility
  const storageConfig: StoredConfig = {
    ...config,
    ...(config.adminUrl !== undefined
      ? { adminUrl: config.adminUrl }
      : defaults.defaults.adminUrl
        ? { adminUrl: defaults.defaults.adminUrl }
        : {}),
    workspaces: config.workspaces.map(ws => ({
      ...ws,
      rootPath: toPortablePath(ws.rootPath),
    })),
  };

  atomicWriteFileSync(
    CONFIG_FILE,
    JSON.stringify(storageConfig, null, 2),
    0o600,
  );

  // POO-579 U2: keep a last-known-good copy (same content, same atomic
  // write). The main file is renamed into place BEFORE the copy is
  // refreshed, so the copy is always the previous-or-current GOOD config —
  // the two files can never be corrupted by the same partial write. A copy
  // write failure must not fail the config write itself; recovery then
  // falls through to the identity anchors (recovery.ts step 2).
  try {
    atomicWriteFileSync(
      CONFIG_LAST_GOOD_FILE,
      JSON.stringify(storageConfig, null, 2),
      0o600,
    );
  } catch (error) {
    debug('[config] failed to refresh last-good config copy:', error instanceof Error ? error.message : error);
  }
}

/**
 * Re-read, mutate, and atomically persist global config under a dedicated
 * cross-process transaction lock. Callers must keep the callback synchronous
 * so the complete read-modify-write sequence remains inside the lock.
 */
export function updateStoredConfig<T>(
  update: (config: StoredConfig) => T,
): T | undefined {
  ensureConfigDir();
  return withCrossProcessFileLockSync(CONFIG_TRANSACTION_LOCK, () => {
    const config = loadStoredConfigFromDisk();
    if (!config) return undefined;
    const result = update(config);
    writeConfigUnlocked(config);
    return result;
  });
}

export function saveConfig(config: StoredConfig): void {
  ensureConfigDir();
  withCrossProcessFileLockSync(CONFIG_TRANSACTION_LOCK, () => {
    writeConfigUnlocked(config);
  });
}

/**
 * Record a one-shot migration marker in the global config's
 * `migrationsApplied` list (POO-363 规则 04: one marker per workspace, written
 * by migrateWorkspacePermissionModeDefaults). Synchronous and callable from
 * server-core startup paths; runs under the same cross-process config lock as
 * every other config mutation.
 *
 * Returns true when the marker is now recorded, false when there is no
 * readable global config to attach it to (fresh install before config.json
 * exists) or it was already present — callers treat false as "not recorded,
 * retry next boot".
 */
export function recordMigrationApplied(marker: string): boolean {
  const result = updateStoredConfig(config => {
    if (config.migrationsApplied?.includes(marker)) return false;
    config.migrationsApplied = [...(config.migrationsApplied ?? []), marker];
    return true;
  });
  return result ?? false;
}

/**
 * POO-579 U2: what the startup init actually did, so the desktop bootstrap
 * (ensureGlobalConfigExists → instance.configInit) can decide the「工作区已
 * 重置」notice WITHOUT a second, racy init probe (review 1: the old second
 * call in createInitialWindows could never observe `true` because bootstrap
 * had already initialized).
 */
export interface StoredConfigInitOutcome {
  /** True when an initialization action happened (config was missing, unreadable, or self-healed). */
  initialized: boolean
  /**
   * The recovery source that now backs the config, or 'created' for a fresh
   * start. Null when no initialization action happened (there is no source
   * to report — the config was already there and stays untouched).
   */
  source: WorkspacesRecoverySource | null
  /** Whether this machine held prior workspace data traces BEFORE the call. */
  hadPriorData: boolean
  /**
   * True when this init landed BECAUSE of a deliberate reset (logout /
   * reset-app stamped the reset marker and recovery honored it). Typed
   * product-decision input — the「工作区已重置」notice must NEVER fire for a
   * reset the user asked for (review round 2: the logout confirmation
   * promises「all conversations deleted」; a「nothing was deleted」toast
   * would contradict it). Not derived from the diagnostics-only `notes`.
   */
  deliberateReset: boolean
  /** Optional machine note from recovery (diagnostics only). */
  notes?: string
}

/**
 * One diagnostic line per init action. The diag writer is reached through
 * the same lazy-import seam as before: a static import here would open the
 * storage → diag-log → admin client → generative-ui → storage cycle.
 * Review 8: `reason` carries the recovery notes (a closed machine token).
 */
function reportConfigRecovered(source: WorkspacesRecoverySource, notes?: string): void {
  void import('../diagnostics/diag-log.ts').then(m =>
    m.writeDiagEvent({ event: 'config_recovered', source, ...(notes ? { reason: notes } : {}) }),
  ).catch(() => {});
}

export function initializeStoredConfigIfMissing(initial: StoredConfig): StoredConfigInitOutcome {
  ensureConfigDir();
  return withCrossProcessFileLockSync(CONFIG_TRANSACTION_LOCK, () => {
    // POO-579 U2 review 1: probe the prior-data traces BEFORE anything can
    // delete them (a corrupt last-good copy is dropped during recovery) —
    // this is what separates a genuine first install from「有数据痕迹却走到
    // 新建」at the desktop layer (WSID-05/11).
    const hadPriorData = workspaceDataTracesExist();
    const loaded = loadStoredConfigFromDisk();

    if (loaded) {
      // POO-579 U2 review 6 (WSID-02, adjudicated): a READABLE config with an
      // empty workspaces list is exactly the real incident shape (config.json
      // overwritten with a ~126-byte empty config) when the machine still
      // holds identity data. Self-heal here too — claim the anchors instead
      // of trusting the emptied file. A deliberate empty config (user deleted
      // all workspaces) is unaffected: the claim scan only considers
      // id-shaped data dirs (review 5), so no traces remain and recovery
      // returns nothing to write.
      //
      // Review round 2: the healed identity OVERLAYS the loaded config
      // ({ ...loaded, ...healed }) — the incident only destroyed the identity
      // fields; llmConnections, preferences and every other stored setting
      // on the emptied file must survive the self-heal. The recovery result
      // wins on activeWorkspaceId (it points at the restored identity).
      if (loaded.workspaces.length === 0 && hadPriorData) {
        const healed = recoverStoredConfig();
        if (healed.config) {
          writeConfigUnlocked({ ...loaded, ...healed.config });
          debug(`[config] self-healed emptied stored config from recovery (source: ${healed.source})`);
          reportConfigRecovered(healed.source, healed.notes);
          return {
            initialized: true,
            source: healed.source,
            hadPriorData,
            deliberateReset: healed.notes === 'reset-marker',
            notes: healed.notes,
          };
        }
        // Nothing recoverable: the config stays as-is (no init action), but
        // the outcome still reports WHY — e.g. a deliberate-reset marker
        // guarding every trace (the shared-machine post-logout state).
        return {
          initialized: false,
          source: null,
          hadPriorData,
          deliberateReset: healed.notes === 'reset-marker',
          notes: healed.notes,
        };
      }
      return { initialized: false, source: null, hadPriorData, deliberateReset: false };
    }

    // POO-579 U2: a missing/unreadable config no longer means "new identity".
    // Try the self-healing order first (last-good copy → claimed anchors →
    // lone un-anchored data dir); only when nothing is recoverable does the
    // caller's `initial` config land. `initialized` keeps its meaning ("an
    // initialization action happened"), and every outcome lands as a
    // `config_recovered { source }` diagnostic record.
    const recovery = recoverStoredConfig();
    if (recovery.config) {
      writeConfigUnlocked(recovery.config);
      debug(`[config] initialized stored config from recovery (source: ${recovery.source})`);
      reportConfigRecovered(recovery.source, recovery.notes);
      return {
        initialized: true,
        source: recovery.source,
        hadPriorData,
        deliberateReset: recovery.notes === 'reset-marker',
        notes: recovery.notes,
      };
    }

    writeConfigUnlocked(initial);
    debug(`[config] initialized stored config fresh (source: created${recovery.notes ? `, ${recovery.notes}` : ''})`);
    reportConfigRecovered('created', recovery.notes);
    return {
      initialized: true,
      source: 'created',
      hadPriorData,
      deliberateReset: recovery.notes === 'reset-marker',
      notes: recovery.notes,
    };
  });
}

// Legacy updateApiKey() removed - use setupLlmConnection IPC handler instead.

// Legacy getters/setters removed - use LLM connections instead:
// - getAuthType/setAuthType -> derive from getDefaultLlmConnection()/getLlmConnection()
// - getAnthropicBaseUrl/setAnthropicBaseUrl -> use connection.baseUrl
// - getCustomModel/setCustomModel -> use connection.defaultModel


/**
 * Get whether desktop notifications are enabled.
 * Defaults to true if not set.
 */
export function getNotificationsEnabled(): boolean {
  const config = loadStoredConfig();
  if (config?.notificationsEnabled !== undefined) {
    return config.notificationsEnabled;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.notificationsEnabled;
}

/**
 * Set whether desktop notifications are enabled.
 */
export function setNotificationsEnabled(enabled: boolean): void {
  updateStoredConfig(config => {
    config.notificationsEnabled = enabled;
  });
}

/**
 * POO-391: get whether notifications play a sound.
 * Defaults to true if not set.
 */
export function getNotificationSoundEnabled(): boolean {
  const config = loadStoredConfig();
  if (config?.notificationSoundEnabled !== undefined) {
    return config.notificationSoundEnabled;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.notificationSoundEnabled;
}

/**
 * POO-391: set whether notifications play a sound.
 */
export function setNotificationSoundEnabled(enabled: boolean): void {
  updateStoredConfig(config => {
    config.notificationSoundEnabled = enabled;
  });
}

/**
 * Get whether automatic error reporting is enabled (POO-222 K4).
 * Defaults to true if not set (product decision 2026-11-29: default on).
 */
export function getErrorReportingEnabled(): boolean {
  const config = loadStoredConfig();
  if (config?.errorReportingEnabled !== undefined) {
    return config.errorReportingEnabled;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.errorReportingEnabled ?? true;
}

/**
 * Set whether automatic error reporting is enabled.
 */
export function setErrorReportingEnabled(enabled: boolean): void {
  updateStoredConfig(config => {
    config.errorReportingEnabled = enabled;
  });
}

/**
 * Get whether auto-capitalisation is enabled.
 * Defaults to true if not set.
 */
export function getAutoCapitalisation(): boolean {
  const config = loadStoredConfig();
  if (config?.autoCapitalisation !== undefined) {
    return config.autoCapitalisation;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.autoCapitalisation;
}

/**
 * Set whether auto-capitalisation is enabled.
 */
export function setAutoCapitalisation(enabled: boolean): void {
  updateStoredConfig(config => {
    config.autoCapitalisation = enabled;
  });
}

/**
 * Get the key combination used to send messages.
 * Defaults to 'enter' if not set.
 */
export function getSendMessageKey(): 'enter' | 'cmd-enter' {
  const config = loadStoredConfig();
  if (config?.sendMessageKey !== undefined) {
    return config.sendMessageKey;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.sendMessageKey;
}

/**
 * Set the key combination used to send messages.
 */
export function setSendMessageKey(key: 'enter' | 'cmd-enter'): void {
  updateStoredConfig(config => {
    config.sendMessageKey = key;
  });
}

/**
 * Get whether spell check is enabled in the input.
 */
export function getSpellCheck(): boolean {
  const config = loadStoredConfig();
  if (config?.spellCheck !== undefined) {
    return config.spellCheck;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.spellCheck;
}

/**
 * Set whether spell check is enabled in the input.
 */
export function setSpellCheck(enabled: boolean): void {
  updateStoredConfig(config => {
    config.spellCheck = enabled;
  });
}

/**
 * Get whether the machine should stay awake while sessions are running.
 * Defaults to true if not set (POO-469; the display may still sleep).
 */
export function getKeepAwakeWhileRunning(): boolean {
  const config = loadStoredConfig();
  if (config?.keepAwakeWhileRunning !== undefined) {
    return config.keepAwakeWhileRunning;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.keepAwakeWhileRunning;
}

/**
 * Set whether the machine should stay awake while sessions are running
 * (POO-469: prevent-app-suspension tier — the display may still turn off).
 */
export function setKeepAwakeWhileRunning(enabled: boolean): void {
  updateStoredConfig(config => {
    config.keepAwakeWhileRunning = enabled;
  });
}

/**
 * Get whether rich tool descriptions are enabled.
 * When enabled, all tool calls include intent and display name metadata.
 * Defaults to true if not set.
 */
export function getRichToolDescriptions(): boolean {
  const config = loadStoredConfig();
  if (config?.richToolDescriptions !== undefined) {
    return config.richToolDescriptions;
  }
  return true;
}

/**
 * Set whether rich tool descriptions are enabled.
 */
export function setRichToolDescriptions(enabled: boolean): void {
  updateStoredConfig(config => {
    config.richToolDescriptions = enabled;
  });
}

/**
 * Get whether extended prompt cache (1h TTL) is enabled.
 * When enabled, the interceptor upgrades cache_control TTL from 5m to 1h.
 * Defaults to false if not set.
 */
export function getExtendedPromptCache(): boolean {
  const config = loadStoredConfig();
  return config?.extendedPromptCache ?? false;
}

/**
 * Set whether extended prompt cache (1h TTL) is enabled.
 */
export function setExtendedPromptCache(enabled: boolean): void {
  updateStoredConfig(config => {
    config.extendedPromptCache = enabled;
  });
}

/**
 * Get whether the built-in browser tool is enabled.
 * When disabled, browser_tool is not included in session tools.
 * Defaults to true if not set.
 */
export function getBrowserToolEnabled(): boolean {
  const config = loadStoredConfig();
  if (config?.browserToolEnabled !== undefined) {
    return config.browserToolEnabled;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.browserToolEnabled;
}

/**
 * Set whether the built-in browser tool is enabled.
 */
export function setBrowserToolEnabled(enabled: boolean): void {
  updateStoredConfig(config => {
    config.browserToolEnabled = enabled;
  });

  // Clear session tool caches so all sessions pick up the change immediately.
  // Lazy import to avoid circular dependency (storage ← session-scoped-tools ← storage).
  import('../agent/session-scoped-tools.ts').then(m => m.invalidateAllSessionToolsCaches()).catch(() => {});
}

/** POO-400 DEFECT-03: time budget for the two fast models (clamped to 1000-30000 elsewhere). */
export const BROWSER_FAST_DECIDER_DEFAULT_TIMEOUT_MS = 15000;
/** POO-113's original default. Too short for real fast-model latency (measured 2–10 s per path on staging); the layer could not run at all before v0.74.0, so a stored 3000 is read as "unset". */
export const LEGACY_BROWSER_FAST_DECIDER_DEFAULT_TIMEOUT_MS = 3000;

/** Defaults shared by getBrowserFastDeciderConfig() and the admin-channel setter (POO-113). */
const BROWSER_FAST_DECIDER_DEFAULTS: { timeoutMs: number; paths: BrowserFastDeciderPathConfig[] } = {
  timeoutMs: BROWSER_FAST_DECIDER_DEFAULT_TIMEOUT_MS,
  paths: [],
};

/**
 * Get the browser fast decider config (POO-113 managed config).
 * Sensible defaults when absent: enabled with no paths — the decider then
 * resolves zero endpoints and `browser_tool suggest` degrades gracefully.
 * A stored timeoutMs equal to the legacy 3000 default — or an absent one —
 * is read back as the current default: the fast layer never ran before
 * v0.74.0 (credential defect), so 3000 cannot be a deliberate user choice.
 */
export function getBrowserFastDeciderConfig(): BrowserFastDeciderConfig {
  const config = loadStoredConfig();
  const stored = config?.browserFastDecider ?? { enabled: true, ...BROWSER_FAST_DECIDER_DEFAULTS };
  const timeoutMs = stored.timeoutMs === undefined
    || stored.timeoutMs === LEGACY_BROWSER_FAST_DECIDER_DEFAULT_TIMEOUT_MS
    ? BROWSER_FAST_DECIDER_DEFAULT_TIMEOUT_MS
    : stored.timeoutMs;
  return { ...stored, timeoutMs };
}

/**
 * Persist the admin-managed rollout switch for the browser fast decider
 * (POO-113). Only the enabled flag is admin-owned: existing timeoutMs/paths
 * are preserved, and a config without the field is seeded with the full
 * default shape so the on-disk layout never regresses to `{enabled}` alone.
 */
export function setBrowserFastDeciderEnabled(enabled: boolean): void {
  updateStoredConfig(config => {
    config.browserFastDecider = {
      ...BROWSER_FAST_DECIDER_DEFAULTS,
      ...config.browserFastDecider,
      enabled,
    };
  });
}

/**
 * Get whether Generative UI inline cards (render_ui) are enabled locally.
 * User-level kill switch; combined with the remote `generativeUI.inline`
 * capability via isGenerativeUiInlineEnabled(). Shipped default is on via the
 * bundled config-defaults.json (re-synced on every launch); an absent key from
 * an older bundled file still reads as enabled until the next sync.
 */
export function getGenerativeUiInlineEnabled(): boolean {
  const config = loadStoredConfig();
  if (config?.generativeUiInlineEnabled !== undefined) {
    return config.generativeUiInlineEnabled;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.generativeUiInlineEnabled !== false;
}

/**
 * Set whether Generative UI inline cards (render_ui) are enabled locally.
 */
export function setGenerativeUiInlineEnabled(enabled: boolean): void {
  updateStoredConfig(config => {
    config.generativeUiInlineEnabled = enabled;
  });

  // Clear session tool caches so all sessions pick up the change immediately.
  // Lazy import to avoid circular dependency (storage ← session-scoped-tools ← storage).
  import('../agent/session-scoped-tools.ts').then(m => m.invalidateAllSessionToolsCaches()).catch(() => {});
}

/**
 * Get whether Generative UI canvas apps (generate_app) are enabled locally.
 * User-level kill switch; combined with the remote `generativeUI.canvas`
 * capability via isGenerativeUiCanvasEnabled(). Shipped default is on via the
 * bundled config-defaults.json (re-synced on every launch); an absent key from
 * an older bundled file still reads as enabled until the next sync.
 */
export function getGenerativeUiCanvasEnabled(): boolean {
  const config = loadStoredConfig();
  if (config?.generativeUiCanvasEnabled !== undefined) {
    return config.generativeUiCanvasEnabled;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.generativeUiCanvasEnabled !== false;
}

/**
 * Set whether Generative UI canvas apps (generate_app) are enabled locally.
 */
export function setGenerativeUiCanvasEnabled(enabled: boolean): void {
  updateStoredConfig(config => {
    config.generativeUiCanvasEnabled = enabled;
  });

  // Clear session tool caches so all sessions pick up the change immediately.
  // Lazy import to avoid circular dependency (storage ← session-scoped-tools ← storage).
  import('../agent/session-scoped-tools.ts').then(m => m.invalidateAllSessionToolsCaches()).catch(() => {});
}

/**
 * Get whether the Pi backend keeps its prompt prefix byte-stable across user
 * turns (POO-351): the source introduction list is always emitted (no `New:`
 * grouping) and the date line drops hour/minute, so provider prompt caches
 * keep hitting at every user-turn start. Bundled default is true since v0.61.0;
 * user config (`~/.polo-ai/config.json` same-name key) overrides the bundled
 * config-defaults.json value. The shared prompt functions never read this —
 * the Pi call site resolves it and passes explicit arguments.
 */
export function getContextStablePrefixEnabled(): boolean {
  const config = loadStoredConfig();
  if (config?.contextStablePrefix !== undefined) {
    return config.contextStablePrefix;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.contextStablePrefix === true;
}

/**
 * Parse a raw config value into the POO-354 tri-state on-demand setting (pure).
 *
 * Only the exact valid values pass through: `true`, `false`, `'auto'`.
 * Everything else — legacy/coerced shapes like `"true"`, `"false"`, `"AUTO"`,
 * `1`, `0`, `null`, objects — returns `undefined` so callers can fail closed
 * instead of silently enabling a provider-unsafe default.
 */
export function parseContextOnDemandSetting(raw: unknown): ContextOnDemandSetting | undefined {
  if (raw === true || raw === false || raw === 'auto') return raw;
  return undefined;
}

/**
 * Get the POO-354 tri-state on-demand context setting.
 *
 * Resolution order:
 * 1. A user-written `contextOnDemand` in `~/.polo-ai/config.json` that parses
 *    as a valid tri-state (`true` / `false` / `'auto'`) wins outright.
 * 2. A user-written value that does NOT parse (corrupt/hand-edited config)
 *    fails CLOSED to `false` — it never falls through to the bundled default,
 *    so a typo can never silently enable on-demand loading on GLM.
 * 3. Otherwise the bundled config-defaults.json value applies (v0.62.0:
 *    `'auto'` — provider-aware routing, see
 *    `resolveContextOnDemandForModel` in pi-agent.ts; DeepSeek verified
 *    auto-on, GLM/unverified fail-closed). An unparseable bundled value also
 *    fails closed to `false`.
 */
export function getContextOnDemandSetting(): ContextOnDemandSetting {
  const config = loadStoredConfig();
  if (
    config !== null && config !== undefined
    && Object.hasOwn(config, 'contextOnDemand')
    && config.contextOnDemand !== undefined
  ) {
    const parsed = parseContextOnDemandSetting(config.contextOnDemand);
    if (parsed !== undefined) return parsed;
    // Fail closed on corrupt user values — NEVER fall through to 'auto'.
    debug(
      '[config] Invalid contextOnDemand value in config.json, failing closed to false:',
      config.contextOnDemand,
    );
    return false;
  }
  const defaults = loadConfigDefaults();
  return parseContextOnDemandSetting(defaults.defaults.contextOnDemand) ?? false;
}

/**
 * Get whether on-demand context loading (POO-349 / POO-350) is enabled.
 *
 * @deprecated POO-354 replaced the boolean switch with the tri-state
 * `getContextOnDemandSetting()` — `'auto'` is provider-aware routing and this
 * boolean view fails closed to `false` for it. Use
 * `getContextOnDemandSetting()` + `resolveContextOnDemandForModel()` instead.
 */
export function getContextOnDemandEnabled(): boolean {
  return getContextOnDemandSetting() === true;
}

/**
 * Whether remote agents may call `browser_tool evaluate <expression>` against this
 * desktop client's local browser. The check is enforced inside the local capability
 * dispatcher; the remote server cannot override it.
 *
 * Defaults to true. Users can flip it off in Settings → AI → Advanced if they don't
 * trust the remote workspaces they connect to.
 */
export function getAllowRemoteEvaluate(): boolean {
  const config = loadStoredConfig();
  if (config?.allowRemoteEvaluate !== undefined) {
    return config.allowRemoteEvaluate;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.allowRemoteEvaluate;
}

export function setAllowRemoteEvaluate(allowed: boolean): void {
  updateStoredConfig(config => {
    config.allowRemoteEvaluate = allowed;
  });
}

/**
 * Get whether 1M context window is enabled.
 * When disabled, models use 200K context and the interceptor strips the context-1m beta header.
 * Defaults to false — the 1M beta requires Anthropic Tier 4+, and enabling it by default
 * causes 400 "Invalid Request" for lower-tier API keys on large contexts (issue #567).
 * Users opt in via AI Settings → Performance → Extended Context (1M).
 */
export function getEnable1MContext(): boolean {
  const config = loadStoredConfig();
  return config?.enable1MContext === true;
}

/**
 * Set whether 1M context window is enabled.
 */
export function setEnable1MContext(enabled: boolean): void {
  updateStoredConfig(config => {
    config.enable1MContext = enabled;
  });
}

/**
 * Get whether rtk Bash-output compression is enabled.
 * When enabled, the PreToolUse pipeline rewrites Bash commands to their `rtk` equivalents
 * to reduce token consumption on common dev commands (git, ls, grep, test runners, etc.).
 * Defaults to false — opt-in. Requires the `rtk` binary on PATH or bundled with the app.
 * https://github.com/rtk-ai/rtk
 */
export function getRtkEnabled(): boolean {
  const config = loadStoredConfig();
  return config?.rtkEnabled === true;
}

/**
 * Set whether rtk Bash-output compression is enabled.
 */
export function setRtkEnabled(enabled: boolean): void {
  updateStoredConfig(config => {
    config.rtkEnabled = enabled;
  });
}

/**
 * Get persisted Git Bash path (Windows only).
 * Used to set CLAUDE_CODE_GIT_BASH_PATH for the SDK subprocess.
 */
export function getGitBashPath(): string | undefined {
  const config = loadStoredConfig();
  return config?.gitBashPath;
}

/**
 * Set Git Bash path (Windows only).
 * Persists to config so it survives app restarts.
 * Returns false if the config could not be loaded (path not persisted).
 */
export function setGitBashPath(path: string): boolean {
  const persisted = updateStoredConfig(config => {
    config.gitBashPath = path;
    return true;
  });
  if (persisted === undefined) {
    console.warn('[storage] Failed to persist Git Bash path: config could not be loaded');
    return false;
  }
  return true;
}

/**
 * Clear persisted Git Bash path (Windows only).
 * Used when the stored path is stale or invalid.
 */
export function clearGitBashPath(): void {
  updateStoredConfig(config => {
    delete config.gitBashPath;
  });
}

// Note: getDefaultWorkingDirectory/setDefaultWorkingDirectory removed
// Working directory is now stored per-workspace in workspace config.json (defaults.workingDirectory)
// Note: getDefaultPermissionMode/getEnabledPermissionModes removed
// Permission settings are now stored per-workspace in workspace config.json (defaults.permissionMode, defaults.cyclablePermissionModes)

export function getConfigPath(): string {
  return CONFIG_FILE;
}

/**
 * Get configured admin server URL.
 */
export function getAdminUrl(): string | undefined {
  const config = loadStoredConfig();
  if (config?.adminUrl !== undefined) {
    return config.adminUrl;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.adminUrl;
}

/**
 * Persist admin server URL.
 */
export function setAdminUrl(adminUrl: string | undefined): void {
  updateStoredConfig(config => {
    if (adminUrl) {
      config.adminUrl = adminUrl;
    } else {
      delete config.adminUrl;
    }
  });
}

/**
 * Get latest admin config version observed by the client.
 */
export function getAdminConfigVersion(): string | undefined {
  const config = loadStoredConfig();
  return config?.adminConfigVersion;
}

/**
 * Persist latest admin config version observed by the client.
 */
export function setAdminConfigVersion(adminConfigVersion: string | undefined): void {
  updateStoredConfig(config => {
    if (adminConfigVersion) {
      config.adminConfigVersion = adminConfigVersion;
    } else {
      delete config.adminConfigVersion;
    }
  });
}

/**
 * POO-579 U2 review 3: stamp a DELIBERATE reset under the same config
 * transaction lock every other config mutation uses. Writes the
 * `.config-reset-at` marker and drops the last-good copy, so the next
 * startup's recovery pass cannot "revive" an identity the user just logged
 * out / reset — evidence older than the marker is skipped by
 * recoverStoredConfig. This is the seam the REAL logout path (auth:logout
 * RPC) calls before unlinking config.json; `clearAllConfig` composes it too.
 */
export function markExplicitConfigReset(): void {
  withCrossProcessFileLockSync(CONFIG_TRANSACTION_LOCK, () => {
    try {
      atomicWriteFileSync(CONFIG_RESET_MARKER_FILE, `${new Date().toISOString()}\n`, 0o600);
    } catch (error) {
      debug('[config] failed to write the config reset marker:', error instanceof Error ? error.message : error);
    }
    try {
      rmSync(CONFIG_LAST_GOOD_FILE, { force: true });
    } catch (error) {
      debug('[config] failed to remove the last-good config copy:', error instanceof Error ? error.message : error);
    }
  });
}

/**
 * Clear all configuration and credentials (for logout).
 * Deletes config file and credentials file.
 */
export async function clearAllConfig(): Promise<void> {
  // POO-579 U2: stamp the deliberate reset BEFORE the remnants go away (the
  // marker write and the last-good drop share one implementation with the
  // auth:logout path — see markExplicitConfigReset).
  markExplicitConfigReset();

  withCrossProcessFileLockSync(CONFIG_TRANSACTION_LOCK, () => {
    if (existsSync(CONFIG_FILE)) rmSync(CONFIG_FILE);
  });

  const credentialsFile = join(CONFIG_DIR, 'credentials.enc');
  const credentialsLock = join(CONFIG_DIR, '.credentials.transaction.lock');
  withCrossProcessFileLockSync(credentialsLock, () => {
    if (existsSync(credentialsFile)) rmSync(credentialsFile);
  });

  // Optionally: Delete workspace data (conversations)
  const workspacesDir = join(CONFIG_DIR, 'workspaces');
  if (existsSync(workspacesDir)) {
    rmSync(workspacesDir, { recursive: true });
  }
}

// ============================================
// Workspace Management Functions
// ============================================

/**
 * Generate a unique workspace ID.
 * Uses a random UUID-like format.
 */
export function generateWorkspaceId(): string {
  // Generate random bytes and format as UUID-like string (8-4-4-4-12)
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Find workspace icon file at workspace_root/icon.*
 * Returns absolute path to icon file if found, null otherwise
 */
export function findWorkspaceIcon(rootPath: string): string | null {
  return findIconFile(rootPath) ?? null;
}

export function getWorkspaces(): Workspace[] {
  const config = loadStoredConfig();
  const workspaces = config?.workspaces || [];

  // Resolve workspace names from folder config and local icons
  return workspaces.map(w => {
    // Read name from workspace folder config (single source of truth)
    const wsConfig = loadWorkspaceConfig(w.rootPath);
    const name = wsConfig?.name || basename(w.rootPath) || 'Untitled';

    // If workspace has a stored iconUrl that's a remote URL, use it
    // Otherwise check for local icon file
    let iconUrl = w.iconUrl;
    if (!iconUrl || (!iconUrl.startsWith('http://') && !iconUrl.startsWith('https://'))) {
      const localIcon = findWorkspaceIcon(w.rootPath);
      if (localIcon) {
        // Convert absolute path to file:// URL for Electron renderer
        // Append mtime as cache-buster so UI refreshes when icon changes
        try {
          const mtime = statSync(localIcon).mtimeMs;
          iconUrl = `file://${localIcon}?t=${mtime}`;
        } catch {
          iconUrl = `file://${localIcon}`;
        }
      }
    }

    const slug = extractWorkspaceSlugFromPath(w.rootPath, w.id);
    return { ...w, name, slug, iconUrl };
  });
}

export function getActiveWorkspace(): Workspace | null {
  const config = loadStoredConfig();
  if (!config || !config.activeWorkspaceId) {
    return config?.workspaces[0] || null;
  }
  return config.workspaces.find(w => w.id === config.activeWorkspaceId) || config.workspaces[0] || null;
}

/**
 * Find a workspace by name (case-insensitive) or ID.
 * Useful for CLI -w flag to specify workspace.
 */
export function getWorkspaceByNameOrId(nameOrId: string): Workspace | null {
  const workspaces = getWorkspaces();
  return workspaces.find(w =>
    w.id === nameOrId ||
    w.name.toLowerCase() === nameOrId.toLowerCase()
  ) || null;
}

export function updateWorkspaceRemoteServer(
  workspaceId: string,
  remoteServer: { url: string; token: string; remoteWorkspaceId: string },
): void {
  updateStoredConfig(config => {
    const ws = config.workspaces.find(w => w.id === workspaceId);
    if (!ws) throw new Error('Workspace not found');
    ws.remoteServer = remoteServer;
  });
}

export function setActiveWorkspace(workspaceId: string): void {
  updateStoredConfig(config => {
    if (config.workspaces.some(w => w.id === workspaceId)) {
      config.activeWorkspaceId = workspaceId;
    }
  });
}

/**
 * Atomically switch to a workspace and load/create a session.
 * This prevents race conditions by doing both operations together.
 *
 * @param workspaceId The ID of the workspace to switch to
 * @returns The workspace and session, or null if workspace not found
 */
export async function switchWorkspaceAtomic(workspaceId: string): Promise<{ workspace: Workspace; session: SessionConfig } | null> {
  const config = loadStoredConfig();
  if (!config) return null;

  const workspace = config.workspaces.find(w => w.id === workspaceId);
  if (!workspace) return null;

  // Get or create the latest session for this workspace
  const session = await getOrCreateLatestSession(workspace.rootPath);

  // Re-read under the config transaction after the async session operation.
  const updatedWorkspace = updateStoredConfig(latestConfig => {
    const latestWorkspace = latestConfig.workspaces.find(w => w.id === workspaceId);
    if (!latestWorkspace) return null;
    latestConfig.activeWorkspaceId = workspaceId;
    latestWorkspace.lastAccessedAt = Date.now();
    return { ...latestWorkspace };
  });
  if (!updatedWorkspace) return null;

  return { workspace: updatedWorkspace, session };
}

/**
 * Add a workspace to the global config.
 * @param workspace - Workspace data (must include rootPath)
 */
export function addWorkspace(workspace: Omit<Workspace, 'id' | 'createdAt' | 'slug'>): Workspace {
  const result = updateStoredConfig(config => {
    const slug = extractWorkspaceSlugFromPath(workspace.rootPath, '');

    // Check if workspace with same rootPath already exists
    const existing = config.workspaces.find(w => w.rootPath === workspace.rootPath);
    if (existing) {
      const updated: Workspace = {
        ...existing,
        ...workspace,
        slug,
        id: existing.id,
        createdAt: existing.createdAt,
      };
      config.workspaces[config.workspaces.indexOf(existing)] = updated;
      return updated;
    }

    const newWorkspace: Workspace = {
      ...workspace,
      slug,
      id: generateWorkspaceId(),
      createdAt: Date.now(),
    };

    if (!isValidWorkspace(newWorkspace.rootPath)) {
      createWorkspaceAtPath(newWorkspace.rootPath, newWorkspace.name);
    }

    config.workspaces.push(newWorkspace);
    if (config.workspaces.length === 1) {
      config.activeWorkspaceId = newWorkspace.id;
    }
    return newWorkspace;
  });
  if (!result) throw new Error('No config found');

  // POO-579 U2 review 7: anchor the freshly minted identity AFTER the config
  // write has committed (updateStoredConfig persists before returning), not
  // inside the callback — an anchor written before a failed config write
  // would prove an identity the config never recorded. The anchor lives next
  // to the workspace's data directory
  // (<CONFIG_DIR>/workspaces/<UUID>/identity.json); if config.json is ever
  // lost, this file proves which identity the data directory (and its
  // messaging bindings) belonged to. createWorkspaceAtPath creates the
  // workspace FOLDER at rootPath and must stay anchor-free — the anchor
  // belongs to the global-UUID data dir, not the folder. Best-effort: an
  // anchor write failure must not fail adding the workspace.
  try {
    const identity: WorkspaceIdentity = {
      id: result.id,
      name: result.name,
      rootPath: toPortablePath(result.rootPath),
      slug: result.slug,
      createdAt: result.createdAt,
    };
    atomicWriteFileSync(getWorkspaceIdentityPath(result.id), JSON.stringify(identity, null, 2), 0o600);
  } catch (error) {
    debug('[config] failed to write workspace identity anchor:', error instanceof Error ? error.message : error);
  }

  return result;
}

/**
 * Sync workspaces by discovering workspaces in the default location
 * that aren't already tracked in the global config.
 * Call this on app startup.
 */
export function syncWorkspaces(): void {
  const discoveredPaths = discoverWorkspacesInDefaultLocation();
  updateStoredConfig(config => {
    const trackedPaths = new Set(config.workspaces.map(w => w.rootPath));
    for (const rootPath of discoveredPaths) {
      if (trackedPaths.has(rootPath)) continue;
      const wsConfig = loadWorkspaceConfig(rootPath);
      if (!wsConfig) continue;
      config.workspaces.push({
        id: wsConfig.id || generateWorkspaceId(),
        name: wsConfig.name,
        slug: extractWorkspaceSlugFromPath(rootPath, ''),
        rootPath,
        createdAt: wsConfig.createdAt || Date.now(),
      });
      trackedPaths.add(rootPath);
    }
    if (!config.activeWorkspaceId && config.workspaces.length > 0) {
      config.activeWorkspaceId = config.workspaces[0]!.id;
    }
  });
}

/**
 * Outcome of a workspace removal (product-closure U1, 2026-10-27):
 * - `removed: false` — the id was not in the config (e.g. another window
 *   already removed it). Nothing was written.
 * - `removed: true` — the config entry is gone. `dataCleanupFailure` is set
 *   ONLY when the on-disk data directory could not be deleted: the caller
 *   must surface the partial failure instead of a fake full success.
 */
export interface RemoveWorkspaceOutcome {
  removed: boolean
  dataCleanupFailure?: { path: string; message: string }
}

export async function removeWorkspace(workspaceId: string): Promise<RemoveWorkspaceOutcome> {
  const removed = updateStoredConfig(config => {
    const index = config.workspaces.findIndex(w => w.id === workspaceId);
    if (index === -1) return false;
    config.workspaces.splice(index, 1);
    if (config.activeWorkspaceId === workspaceId) {
      config.activeWorkspaceId = config.workspaces[0]?.id || null;
    }
    return true;
  }) ?? false;
  if (!removed) return { removed: false };

  // Clean up credential store credentials for this workspace
  const manager = getCredentialManager();
  await manager.deleteWorkspaceCredentials(workspaceId);

  // POO-579 review round 2: remove the identity anchor FIRST, on its own —
  // if the directory rm below fails partway, a surviving anchor must never
  // let the removed identity be claimed back on the next startup.
  const identityPath = getWorkspaceIdentityPath(workspaceId);
  if (existsSync(identityPath)) {
    try {
      rmSync(identityPath, { force: true });
    } catch (error) {
      debug('[storage] failed to remove workspace identity anchor before data cleanup:', error instanceof Error ? error.message : error);
    }
  }

  // Delete workspace data directory (sessions, plans, etc.)
  const workspaceDataDir = join(WORKSPACES_DATA_DIR, workspaceId);
  if (existsSync(workspaceDataDir)) {
    try {
      rmSync(workspaceDataDir, { recursive: true });
    } catch (error) {
      console.error(`[storage] Failed to delete workspace data directory: ${workspaceDataDir}`, error);
      // U1: a swallowed failure read as "deleted" while every session on
      // disk survived. Report the partial failure so the UI can say so.
      return {
        removed: true,
        dataCleanupFailure: {
          path: workspaceDataDir,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  return { removed: true };
}

// Note: renameWorkspace() was removed - workspace names are now stored only in folder config
// Use updateWorkspaceSetting('name', ...) to rename workspaces via the folder config

// ============================================
// Workspace Conversation Persistence
// ============================================

// POO-579 review round 2: ONE definition of the workspaces-data-dir value
// (recovery.ts owns it; workspaces/storage.ts aliases it too).
const WORKSPACES_DIR = WORKSPACES_DATA_DIR;

function ensureWorkspaceDir(workspaceId: string): string {
  const dir = join(WORKSPACES_DIR, workspaceId);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}


// Re-export types from core for convenience
export type { StoredAttachment, StoredMessage } from '@polo-ai/core/types';

export interface WorkspaceConversation {
  messages: StoredMessage[];
  tokenUsage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    contextTokens: number;
    costUsd: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  };
  savedAt: number;
}

// Save workspace conversation (messages + token usage)
export function saveWorkspaceConversation(
  workspaceId: string,
  messages: StoredMessage[],
  tokenUsage: WorkspaceConversation['tokenUsage']
): void {
  const dir = ensureWorkspaceDir(workspaceId);
  const filePath = join(dir, 'conversation.json');

  const conversation: WorkspaceConversation = {
    messages,
    tokenUsage,
    savedAt: Date.now(),
  };

  try {
    writeFileSync(filePath, JSON.stringify(conversation, null, 2), 'utf-8');
  } catch (e) {
    // Handle cyclic structures or other serialization errors
    console.error(`[storage] [CYCLIC STRUCTURE] Failed to save workspace conversation:`, e);
    console.error(`[storage] Message count: ${messages.length}, message types: ${messages.map(m => m.type).join(', ')}`);
    // Try to save with sanitized messages
    try {
      const sanitizedMessages = messages.map((m, i) => {
        let safeToolInput = m.toolInput;
        if (m.toolInput) {
          try {
            JSON.stringify(m.toolInput);
          } catch (inputErr) {
            console.error(`[storage] [CYCLIC STRUCTURE] in message ${i} toolInput (tool: ${m.toolName}), keys: ${Object.keys(m.toolInput).join(', ')}, error: ${inputErr}`);
            safeToolInput = { error: '[non-serializable input]' };
          }
        }
        return { ...m, toolInput: safeToolInput };
      });
      const sanitizedConversation: WorkspaceConversation = {
        messages: sanitizedMessages,
        tokenUsage,
        savedAt: Date.now(),
      };
      writeFileSync(filePath, JSON.stringify(sanitizedConversation, null, 2), 'utf-8');
      console.error(`[storage] Saved sanitized workspace conversation successfully`);
    } catch (e2) {
      console.error(`[storage] Failed to save even sanitized workspace conversation:`, e2);
    }
  }
}

// Load workspace conversation
export function loadWorkspaceConversation(workspaceId: string): WorkspaceConversation | null {
  const filePath = join(WORKSPACES_DIR, workspaceId, 'conversation.json');

  try {
    if (!existsSync(filePath)) {
      return null;
    }
    return readJsonFileSync<WorkspaceConversation>(filePath);
  } catch {
    return null;
  }
}

// Get workspace data directory path
export function getWorkspaceDataPath(workspaceId: string): string {
  return join(WORKSPACES_DIR, workspaceId);
}

// Clear workspace conversation
export function clearWorkspaceConversation(workspaceId: string): void {
  const filePath = join(WORKSPACES_DIR, workspaceId, 'conversation.json');
  if (existsSync(filePath)) {
    writeFileSync(filePath, '{}', 'utf-8');
  }

  // Also clear any active plan (plans are session-scoped)
  clearWorkspacePlan(workspaceId);
}

// ============================================
// Plan Storage (Session-Scoped)
// Plans are stored per-workspace and cleared with /clear
// ============================================

/**
 * Save a plan for a workspace.
 * Plans are session-scoped - they persist during the session but are
 * cleared when the user runs /clear or starts a new session.
 */
export function saveWorkspacePlan(workspaceId: string, plan: Plan): void {
  const dir = ensureWorkspaceDir(workspaceId);
  const filePath = join(dir, 'plan.json');
  writeFileSync(filePath, JSON.stringify(plan, null, 2), 'utf-8');
}

/**
 * Load the current plan for a workspace.
 * Returns null if no plan exists.
 */
export function loadWorkspacePlan(workspaceId: string): Plan | null {
  const filePath = join(WORKSPACES_DIR, workspaceId, 'plan.json');

  try {
    if (!existsSync(filePath)) {
      return null;
    }
    return readJsonFileSync<Plan>(filePath);
  } catch {
    return null;
  }
}

/**
 * Clear the plan for a workspace.
 * Called when user runs /clear or cancels a plan.
 */
export function clearWorkspacePlan(workspaceId: string): void {
  const filePath = join(WORKSPACES_DIR, workspaceId, 'plan.json');
  if (existsSync(filePath)) {
    rmSync(filePath);
  }
}

// ============================================
// Session Input Drafts
// Persists composer state (text + attachments) per session across app restarts.
// Two shapes for attachments:
//  - Track P: { path, name } — absolute path captured via webUtils.getPathForFile
//    (file-picker / OS drag). Re-read on hydrate via file:readUserAttachment RPC.
//  - Track C: { path, name, content } — inline content for paste / web-drag Files
//    that never existed on disk. Hydrate reconstructs directly from the stored bytes.
// ============================================

const DRAFTS_FILE = join(CONFIG_DIR, 'drafts.json');

export interface DraftAttachmentContent {
  type: 'image' | 'pdf' | 'text' | 'office' | 'audio' | 'unknown';
  mimeType: string;
  size: number;
  base64?: string;
  text?: string;
  thumbnailBase64?: string;
}

export interface DraftAttachmentRef {
  path: string;
  name: string;
  /** Inline content for attachments without a real filesystem path (paste, web-drag).
   *  When present, hydrate reconstructs from these bytes and skips any disk read. */
  content?: DraftAttachmentContent;
}

export interface SessionDraft {
  text: string;
  attachments?: DraftAttachmentRef[];
}

interface DraftsData {
  drafts: Record<string, SessionDraft>;
  updatedAt: number;
}

const ATTACHMENT_CONTENT_TYPES = new Set(['image', 'pdf', 'text', 'office', 'audio', 'unknown']);

function isAbsoluteDraftPath(p: string): boolean {
  if (!p) return false;
  if (p.startsWith('/')) return true;
  if (/^[A-Za-z]:[\\/]/.test(p)) return true;
  return false;
}

function isDraftAttachmentContent(value: unknown): value is DraftAttachmentContent {
  if (!value || typeof value !== 'object') return false;
  const c = value as DraftAttachmentContent;
  if (!ATTACHMENT_CONTENT_TYPES.has(c.type as string)) return false;
  if (typeof c.mimeType !== 'string') return false;
  if (typeof c.size !== 'number') return false;
  if (c.base64 !== undefined && typeof c.base64 !== 'string') return false;
  if (c.text !== undefined && typeof c.text !== 'string') return false;
  if (c.thumbnailBase64 !== undefined && typeof c.thumbnailBase64 !== 'string') return false;
  return true;
}

function isDraftAttachmentRef(value: unknown): value is DraftAttachmentRef {
  if (!value || typeof value !== 'object') return false;
  const ref = value as DraftAttachmentRef;
  if (typeof ref.path !== 'string' || typeof ref.name !== 'string') return false;
  if (ref.content !== undefined && !isDraftAttachmentContent(ref.content)) return false;
  // Post-migration guard: refs without content MUST have an absolute path. This rejects
  // the broken 0.8.11 shape (synthetic path === filename, no content) on first load —
  // user sees empty drafts once instead of attachments silently disappearing forever.
  if (ref.content === undefined && !isAbsoluteDraftPath(ref.path)) return false;
  return true;
}

function isSessionDraft(value: unknown): value is SessionDraft {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as SessionDraft;
  if (typeof candidate.text !== 'string') return false;
  if (candidate.attachments !== undefined) {
    if (!Array.isArray(candidate.attachments)) return false;
    if (!candidate.attachments.every(isDraftAttachmentRef)) return false;
  }
  return true;
}

function isEmptyDraft(draft: SessionDraft): boolean {
  return !draft.text && (!draft.attachments || draft.attachments.length === 0);
}

/**
 * Load all drafts from disk. Entries that don't parse as SessionDraft
 * (e.g. pre-upgrade string drafts) are discarded silently.
 */
function loadDraftsData(): DraftsData {
  try {
    if (!existsSync(DRAFTS_FILE)) {
      return { drafts: {}, updatedAt: 0 };
    }
    const raw = readJsonFileSync<{ drafts?: Record<string, unknown>; updatedAt?: number }>(DRAFTS_FILE);
    const drafts: Record<string, SessionDraft> = {};
    for (const [sessionId, value] of Object.entries(raw.drafts ?? {})) {
      if (isSessionDraft(value)) {
        drafts[sessionId] = value;
      }
    }
    return { drafts, updatedAt: raw.updatedAt ?? 0 };
  } catch {
    return { drafts: {}, updatedAt: 0 };
  }
}

function saveDraftsData(data: DraftsData): void {
  ensureConfigDir();
  data.updatedAt = Date.now();
  writeFileSync(DRAFTS_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Get the persisted draft for a session (text + attachment refs).
 */
export function getSessionDraft(sessionId: string): SessionDraft | null {
  const data = loadDraftsData();
  return data.drafts[sessionId] ?? null;
}

/**
 * Set the draft for a session. Empty drafts (no text and no attachments)
 * are removed from disk.
 */
export function setSessionDraft(sessionId: string, draft: SessionDraft): void {
  const data = loadDraftsData();
  if (isEmptyDraft(draft)) {
    delete data.drafts[sessionId];
  } else {
    data.drafts[sessionId] = {
      text: draft.text,
      ...(draft.attachments && draft.attachments.length > 0
        ? { attachments: draft.attachments.map(normalizeDraftAttachment) }
        : {}),
    };
  }
  saveDraftsData(data);
}

function normalizeDraftAttachment(ref: DraftAttachmentRef): DraftAttachmentRef {
  const base: DraftAttachmentRef = { path: ref.path, name: ref.name };
  if (ref.content && isDraftAttachmentContent(ref.content)) {
    const c = ref.content;
    base.content = {
      type: c.type,
      mimeType: c.mimeType,
      size: c.size,
      ...(c.base64 !== undefined ? { base64: c.base64 } : {}),
      ...(c.text !== undefined ? { text: c.text } : {}),
      ...(c.thumbnailBase64 !== undefined ? { thumbnailBase64: c.thumbnailBase64 } : {}),
    };
  }
  return base;
}

export function deleteSessionDraft(sessionId: string): void {
  const data = loadDraftsData();
  delete data.drafts[sessionId];
  saveDraftsData(data);
}

/**
 * Get all drafts as a record keyed by sessionId.
 */
export function getAllSessionDrafts(): Record<string, SessionDraft> {
  const data = loadDraftsData();
  return data.drafts;
}

// ============================================
// Theme Storage (App-level only)
// ============================================

import type { ThemeOverrides, ThemeFile, PresetTheme } from './theme.ts';
import { readdirSync } from 'fs';

const APP_THEME_FILE = join(CONFIG_DIR, 'theme.json');
const APP_THEMES_DIR = join(CONFIG_DIR, 'themes');

/**
 * Get the path to the app-level theme override file (~/.polo-ai/theme.json).
 */
export function getAppThemePath(): string {
  return APP_THEME_FILE;
}

// Track if preset themes have been synced this session (prevents re-init on hot reload)
let presetsInitialized = false;

/**
 * Get the app-level themes directory.
 * Preset themes are stored at ~/.polo-ai/themes/
 */
export function getAppThemesDir(): string {
  return APP_THEMES_DIR;
}

/**
 * Load app-level theme overrides
 */
export function loadAppTheme(): ThemeOverrides | null {
  try {
    if (!existsSync(APP_THEME_FILE)) {
      return null;
    }
    return readJsonFileSync<ThemeOverrides>(APP_THEME_FILE);
  } catch {
    return null;
  }
}

/**
 * Save app-level theme overrides
 */
export function saveAppTheme(theme: ThemeOverrides): void {
  ensureConfigDir();
  writeFileSync(APP_THEME_FILE, JSON.stringify(theme, null, 2), 'utf-8');
}


// ============================================
// Preset Themes (app-level)
// ============================================

/**
 * Sync bundled preset themes to disk on launch.
 * Preserves user customizations:
 * - If file doesn't exist → copy from bundle
 * - If file exists but is invalid/corrupt → copy from bundle (auto-heal)
 * - If file exists and is valid → skip (preserve user changes)
 *
 * User-created custom theme files (with non-bundled filenames) are untouched.
 * User color overrides live in theme.json (separate file) and are never touched.
 */
export function ensurePresetThemes(): void {
  // Skip if already initialized this session (prevents re-init on hot reload)
  if (presetsInitialized) {
    return;
  }
  presetsInitialized = true;

  const themesDir = getAppThemesDir();

  // Create themes directory if it doesn't exist
  if (!existsSync(themesDir)) {
    mkdirSync(themesDir, { recursive: true });
  }

  // Resolve bundled themes directory via shared asset resolver
  const bundledThemesDir = getBundledAssetsDir('themes');
  if (!bundledThemesDir) {
    return;
  }

  // Copy bundled preset themes to disk, preserving user customizations.
  // - If file doesn't exist → copy from bundle
  // - If file exists but is invalid/corrupt → copy from bundle (auto-heal)
  // - If file exists and is valid → skip (preserve user changes)
  try {
    const bundledFiles = readdirSync(bundledThemesDir).filter(f => f.endsWith('.json'));
    for (const file of bundledFiles) {
      const srcPath = join(bundledThemesDir, file);
      const destPath = join(themesDir, file);

      // Skip if file exists and is valid (preserve user customizations)
      if (existsSync(destPath) && isValidThemeFile(destPath)) {
        continue;
      }

      // Copy from bundle (new file or auto-heal corrupt file)
      const content = readFileSync(srcPath, 'utf-8');
      writeFileSync(destPath, content, 'utf-8');
    }
  } catch {
    // Ignore errors - themes are optional
  }
}

/**
 * Load all preset themes from app themes directory.
 * Returns array of PresetTheme objects sorted by name.
 */
export function loadPresetThemes(): PresetTheme[] {
  ensurePresetThemes();

  const themesDir = getAppThemesDir();
  if (!existsSync(themesDir)) {
    return [];
  }

  const themes: PresetTheme[] = [];

  try {
    const files = readdirSync(themesDir).filter(f => f.endsWith('.json'));
    for (const file of files) {
      const id = file.replace('.json', '');
      const path = join(themesDir, file);
      try {
        const theme = readJsonFileSync<ThemeFile>(path);
        // Resolve relative backgroundImage paths to file:// URLs
        const resolvedTheme = resolveThemeBackgroundImage(theme, path);
        themes.push({ id, path, theme: resolvedTheme });
      } catch {
        // Skip invalid theme files
      }
    }
  } catch {
    return [];
  }

  // Sort by name (default first, then alphabetically)
  return themes.sort((a, b) => {
    if (a.id === 'default') return -1;
    if (b.id === 'default') return 1;
    return (a.theme.name || a.id).localeCompare(b.theme.name || b.id);
  });
}

/**
 * Get MIME type from file extension for data URL encoding.
 */
function getMimeType(filePath: string): string {
  const ext = filePath.toLowerCase().split('.').pop();
  switch (ext) {
    case 'png': return 'image/png';
    case 'jpg':
    case 'jpeg': return 'image/jpeg';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    case 'svg': return 'image/svg+xml';
    default: return 'application/octet-stream';
  }
}

/**
 * Resolve relative backgroundImage paths to data URLs.
 * If the backgroundImage is a relative path (no protocol), resolve it relative to the theme's directory,
 * read the file, and convert it to a data URL. This is necessary because the renderer process
 * cannot access file:// URLs directly when running on localhost in dev mode.
 * @param theme - Theme object to process
 * @param themePath - Absolute path to the theme's JSON file
 */
function resolveThemeBackgroundImage(theme: ThemeFile, themePath: string): ThemeFile {
  if (!theme.backgroundImage) {
    return theme;
  }

  // Check if it's already an absolute URL (has protocol like http://, https://, data:)
  const hasProtocol = /^[a-z][a-z0-9+.-]*:/i.test(theme.backgroundImage);
  if (hasProtocol) {
    return theme;
  }

  // It's a relative path - resolve it relative to the theme's directory
  const themeDir = dirname(themePath);
  const absoluteImagePath = join(themeDir, theme.backgroundImage);

  // Read the file and convert to data URL so renderer can use it
  // (file:// URLs are blocked in renderer when running on localhost)
  try {
    if (!existsSync(absoluteImagePath)) {
      console.warn(`Theme background image not found: ${absoluteImagePath}`);
      return theme;
    }

    const imageBuffer = readFileSync(absoluteImagePath);
    const base64 = imageBuffer.toString('base64');
    const mimeType = getMimeType(absoluteImagePath);
    const dataUrl = `data:${mimeType};base64,${base64}`;

    return {
      ...theme,
      backgroundImage: dataUrl,
    };
  } catch (error) {
    console.warn(`Failed to read theme background image: ${absoluteImagePath}`, error);
    return theme;
  }
}

/**
 * Load a specific preset theme by ID.
 * @param id - Theme ID (filename without .json)
 */
export function loadPresetTheme(id: string): PresetTheme | null {
  const themesDir = getAppThemesDir();
  const path = join(themesDir, `${id}.json`);

  if (!existsSync(path)) {
    return null;
  }

  try {
    const theme = readJsonFileSync<ThemeFile>(path);
    // Resolve relative backgroundImage paths to file:// URLs
    const resolvedTheme = resolveThemeBackgroundImage(theme, path);
    return { id, path, theme: resolvedTheme };
  } catch {
    return null;
  }
}

/**
 * Get the path to the app-level preset themes directory.
 */
export function getPresetThemesDir(): string {
  return getAppThemesDir();
}

/**
 * Reset a preset theme to its bundled default.
 * Copies the bundled version over the user's version.
 * Resolves bundled path automatically via getBundledAssetsDir('themes').
 * @param id - Theme ID to reset
 */
export function resetPresetTheme(id: string): boolean {
  // Resolve bundled themes directory via shared asset resolver
  const bundledThemesDir = getBundledAssetsDir('themes');
  if (!bundledThemesDir) {
    return false;
  }

  const bundledPath = join(bundledThemesDir, `${id}.json`);
  const themesDir = getAppThemesDir();
  const destPath = join(themesDir, `${id}.json`);

  if (!existsSync(bundledPath)) {
    return false;
  }

  try {
    const content = readFileSync(bundledPath, 'utf-8');
    if (!existsSync(themesDir)) {
      mkdirSync(themesDir, { recursive: true });
    }
    writeFileSync(destPath, content, 'utf-8');
    return true;
  } catch {
    return false;
  }
}

// ============================================
// Color Theme Selection (stored in config)
// ============================================

/**
 * Get the currently selected color theme ID.
 * Returns 'default' if not set.
 */
export function getColorTheme(): string {
  const config = loadStoredConfig();
  if (config?.colorTheme !== undefined) {
    return config.colorTheme;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.colorTheme;
}

/**
 * Set the color theme ID.
 */
export function setColorTheme(themeId: string): void {
  updateStoredConfig(config => {
    config.colorTheme = themeId;
  });
}

// ============================================
// UI Zoom Level (POO-391)
// ============================================

/**
 * POO-391: get the persisted UI zoom level.
 * Returns null when the key was never written — the system default (100%)
 * applies; a written value is the Electron zoomLevel for the persisted
 * percentage. Callers decide how to render null (no persistence yet).
 */
export function getUiZoomLevel(): number | null {
  const config = loadStoredConfig();
  if (config?.uiZoomLevel !== undefined) {
    return config.uiZoomLevel;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.uiZoomLevel ?? null;
}

/**
 * POO-391: persist the UI zoom level.
 * Write null to return to the never-written state (forget the level).
 */
export function setUiZoomLevel(level: number | null): void {
  updateStoredConfig(config => {
    if (level === null) {
      delete config.uiZoomLevel;
      return;
    }
    config.uiZoomLevel = level;
  });
}

// ============================================
// Auto-Update
// ============================================

/**
 * POO-391: get whether automatic updates download in the background and
 * install on quit. Defaults to true if not set — when false, the app still
 * checks for updates but the user downloads/installs manually (About page).
 */
export function getAutoUpdateEnabled(): boolean {
  const config = loadStoredConfig();
  if (config?.autoUpdateEnabled !== undefined) {
    return config.autoUpdateEnabled;
  }
  const defaults = loadConfigDefaults();
  return defaults.defaults.autoUpdateEnabled;
}

/**
 * POO-391: set whether automatic updates download in the background and
 * install on quit.
 */
export function setAutoUpdateEnabled(enabled: boolean): void {
  updateStoredConfig(config => {
    config.autoUpdateEnabled = enabled;
  });
}

// ============================================
// Auto-Update Dismissed Version
// ============================================

/**
 * Get the dismissed update version.
 * Returns null if no version is dismissed.
 */
export function getDismissedUpdateVersion(): string | null {
  const config = loadStoredConfig();
  return config?.dismissedUpdateVersion ?? null;
}

/**
 * Set the dismissed update version.
 * Pass the version string to dismiss notifications for that version.
 */
export function setDismissedUpdateVersion(version: string): void {
  updateStoredConfig(config => {
    config.dismissedUpdateVersion = version;
  });
}

/**
 * Clear the dismissed update version.
 * Call this when a new version is released (or on successful update).
 */
export function clearDismissedUpdateVersion(): void {
  updateStoredConfig(config => {
    delete config.dismissedUpdateVersion;
  });
}

// ============================================
// LLM Connections
// ============================================

// Re-export types for convenience (imports are at top of file)
export type {
  LlmConnection,
  LlmProviderType,
  LlmAuthType,
  LlmConnectionWithStatus,
} from './llm-connections.ts';

/**
 * Migrate Codex (OpenAI) and Copilot connections to Pi backend.
 * Runs on startup — transparently routes existing users through PiAgent.
 *
 * No re-auth needed: credentials are keyed by connection slug (not provider),
 * and PiAgent reads the same OAuth tokens via piAuthProvider.
 *
 * Migration rules:
 * - openai + oauth       → pi + openai-codex
 * - openai + api_key     → pi + openai
 * - openai_compat        → pi + openai  (keep baseUrl)
 * - copilot              → pi + github-copilot
 * - defaultModel reset to Pi's default (stale Codex/Copilot model IDs dropped)
 * - codexPath removed (no longer needed)
 */
function migrateCodexCopilotToPi(config: StoredConfig): boolean {
  if (!config.llmConnections) return false;
  let changed = false;

  for (const connection of config.llmConnections) {
    // Cast to string for legacy providerType values that were removed from LlmProviderType
    // but may still exist on disk in old configs. Cast to any for legacy codexPath field.
    const providerStr = connection.providerType as string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const connAny = connection as any;
    if (providerStr === 'openai' && connection.authType === 'oauth') {
      connection.providerType = 'pi';
      connection.piAuthProvider = 'openai-codex';
      connection.name = 'ChatGPT Plus (via Pi)';
      delete connAny.codexPath;
      connection.defaultModel = undefined; // reset — backfill picks Pi default
      connection.models = undefined;
      changed = true;
    } else if (providerStr === 'openai' && (connection.authType === 'api_key' || connection.authType === 'api_key_with_endpoint')) {
      connection.providerType = 'pi';
      connection.piAuthProvider = 'openai';
      connection.name = 'OpenAI API (via Pi)';
      delete connAny.codexPath;
      connection.defaultModel = undefined;
      connection.models = undefined;
      changed = true;
    } else if (providerStr === 'openai_compat') {
      connection.providerType = 'pi';
      connection.piAuthProvider = 'openai';
      // keep baseUrl for custom endpoints
      delete connAny.codexPath;
      connection.defaultModel = undefined;
      connection.models = undefined;
      changed = true;
    } else if (providerStr === 'copilot') {
      connection.providerType = 'pi';
      connection.piAuthProvider = 'github-copilot';
      connection.name = 'GitHub Copilot (via Pi)';
      delete connAny.codexPath;
      connection.defaultModel = undefined;
      connection.models = undefined;
      changed = true;
    }
  }

  // Clean up openaiVariant config field (Codex-specific A/B testing, no longer relevant)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const configAny = config as any;
  if (configAny.openaiVariant) {
    delete configAny.openaiVariant;
    changed = true;
  }

  return changed;
}

/**
 * Backfill models and defaultModel on ALL connections.
 * Ensures built-in connections (anthropic, openai) always have models populated,
 * not just compat connections.
 */
export function shouldMigratePiOpenAiProvider(connection: Pick<LlmConnection, 'providerType' | 'piAuthProvider' | 'authType' | 'baseUrl'>): boolean {
  // Legacy cleanup: old ChatGPT Plus OAuth connections may still be tagged as `openai`.
  // Only migrate those to `openai-codex`.
  //
  // IMPORTANT: Do NOT migrate API-key or custom-endpoint connections:
  // - `api_key` / `api_key_with_endpoint` with `openai` must remain regular OpenAI API auth.
  // - forcing them to `openai-codex` routes requests to ChatGPT backend auth and breaks on restart.
  if (!isPiProvider(connection.providerType)) return false;
  if (connection.piAuthProvider !== 'openai') return false;
  if (connection.authType !== 'oauth') return false;
  if (typeof connection.baseUrl === 'string' && connection.baseUrl.trim().length > 0) return false;
  return true;
}

export function shouldRepairPiApiKeyCodexProvider(connection: Pick<LlmConnection, 'providerType' | 'piAuthProvider' | 'authType'>): boolean {
  // Repair broken state from previous startup migrations:
  // API-key connections tagged as `openai-codex` try ChatGPT backend JWT auth and fail.
  if (!isPiProvider(connection.providerType)) return false;
  if (connection.piAuthProvider !== 'openai-codex') return false;
  return connection.authType === 'api_key' || connection.authType === 'api_key_with_endpoint';
}

function normalizeModelIds(models?: Array<{ id: string } | string>): string[] {
  if (!models) return [];
  return models
    .map(m => typeof m === 'string' ? m : m.id)
    .filter((id): id is string => !!id && id.trim().length > 0);
}

function modelSetEquals(a: string[], b: string[]): boolean {
  const as = new Set(a);
  const bs = new Set(b);
  if (as.size !== bs.size) return false;
  for (const id of as) {
    if (!bs.has(id)) return false;
  }
  return true;
}

export function inferModelSelectionMode(
  connection: Pick<LlmConnection, 'models'>,
  providerDefaultModelIds: string[],
): 'automaticallySyncedFromProvider' | 'userDefined3Tier' {
  const currentIds = normalizeModelIds(connection.models);
  if (currentIds.length === 0) return 'automaticallySyncedFromProvider';
  return modelSetEquals(currentIds, providerDefaultModelIds)
    ? 'automaticallySyncedFromProvider'
    : 'userDefined3Tier';
}

function backfillAllConnectionModels(config: StoredConfig): boolean {
  if (!config.llmConnections) return false;
  let changed = false;
  for (const connection of config.llmConnections) {
    // Repair previously broken API-key migration first.
    if (shouldRepairPiApiKeyCodexProvider(connection)) {
      connection.piAuthProvider = 'openai';
      changed = true;
    }

    // Migrate only legacy OAuth-backed Pi OpenAI connections to ChatGPT backend provider key.
    if (shouldMigratePiOpenAiProvider(connection)) {
      connection.piAuthProvider = 'openai-codex';
      changed = true;
    }

    const defaultModels = getDefaultModelsForConnection(connection.providerType, connection.piAuthProvider);
    const defaultModel = getDefaultModelForConnection(connection.providerType, connection.piAuthProvider);
    const providerDefaultModelIds = normalizeModelIds(defaultModels as Array<{ id: string } | string>);

    // Note: bedrock connections are migrated to pi + amazon-bedrock by migrateLegacyProviderTypes()
    // before this function runs, so no bedrock-specific normalization needed here.

    if (isPiProvider(connection.providerType) && connection.piAuthProvider) {
      // Copilot models are always server-managed (GitHub policy controls which
      // models are enabled), so force automaticallySyncedFromProvider regardless
      // of what inferModelSelectionMode would compute from stale static SDK data.
      const isCopilot = connection.piAuthProvider === 'github-copilot';
      const mode = isCopilot
        ? 'automaticallySyncedFromProvider' as const
        : (connection.modelSelectionMode ?? inferModelSelectionMode(connection, providerDefaultModelIds));
      if (connection.modelSelectionMode !== mode) {
        debug('[storage] backfill mode inferred', {
          slug: connection.slug,
          piAuthProvider: connection.piAuthProvider,
          from: connection.modelSelectionMode,
          to: mode,
          currentModelCount: normalizeModelIds(connection.models).length,
        });
        connection.modelSelectionMode = mode;
        changed = true;
      }

      if (mode === 'automaticallySyncedFromProvider') {
        const currentIds = normalizeModelIds(connection.models);
        if (providerDefaultModelIds.length > 0 && !modelSetEquals(currentIds, providerDefaultModelIds)) {
          connection.models = defaultModels;
          changed = true;
        }
      } else {
        const currentIds = normalizeModelIds(connection.models);
        if (providerDefaultModelIds.length > 0) {
          const allowedIds = new Set(providerDefaultModelIds);
          const canonicalCurrentIds = currentIds.map((id) => {
            if (allowedIds.has(id)) return id;
            if (!id.startsWith('pi/')) {
              const prefixed = `pi/${id}`;
              if (allowedIds.has(prefixed)) return prefixed;
            }
            return id;
          });
          const filtered = canonicalCurrentIds.filter(id => allowedIds.has(id));

          if (!modelSetEquals(canonicalCurrentIds, currentIds) || filtered.length !== currentIds.length) {
            debug('[storage] backfill userDefined filtered', {
              slug: connection.slug,
              piAuthProvider: connection.piAuthProvider,
              beforeCount: currentIds.length,
              canonicalCount: canonicalCurrentIds.length,
              afterCount: filtered.length,
              beforeFirst5: currentIds.slice(0, 5),
              afterFirst5: filtered.slice(0, 5),
            });
            connection.models = filtered;
            changed = true;
          }

          if (filtered.length === 0) {
            debug('[storage] backfill userDefined fallback-to-defaults', {
              slug: connection.slug,
              piAuthProvider: connection.piAuthProvider,
              defaultCount: providerDefaultModelIds.length,
            });
            connection.models = defaultModels;
            changed = true;
          }
        }
      }
    }

    if (defaultModels.length > 0 && (!connection.models || (Array.isArray(connection.models) && connection.models.length === 0))) {
      connection.models = defaultModels;
      changed = true;
    }

    if (!connection.defaultModel && defaultModel) {
      connection.defaultModel = defaultModel;
      changed = true;
    }

    // Validate that existing defaultModel is in the models list
    if (connection.defaultModel && connection.models && Array.isArray(connection.models) && connection.models.length > 0) {
      const modelIds = connection.models.map(m => typeof m === 'string' ? m : m.id);
      if (!modelIds.includes(connection.defaultModel)) {
        // Reset to first available model in the list
        const firstModelId = modelIds[0];
        if (firstModelId) {
          connection.defaultModel = firstModelId;
        }
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * Migrate Opus 4.5 to Opus 4.6 for direct Anthropic connections (API key or OAuth).
 * Only applies to anthropic provider type (not compat), as third-party providers
 * like OpenRouter may not support the new model ID yet.
 */
function migrateOpus45ToOpus46(config: StoredConfig): boolean {
  if (!config.llmConnections) return false;

  const OPUS_45_ID = 'claude-opus-4-5-20251101';
  const OPUS_46_ID = 'claude-opus-4-6';

  let changed = false;

  for (const connection of config.llmConnections) {
    // Only migrate direct Anthropic connections (not compat/third-party)
    if (connection.providerType !== 'anthropic') continue;

    // Migrate defaultModel
    if (connection.defaultModel === OPUS_45_ID) {
      connection.defaultModel = OPUS_46_ID;
      changed = true;
    }

    // Migrate models array
    if (connection.models && Array.isArray(connection.models)) {
      const hasNew = connection.models.some(m =>
        (typeof m === 'string' ? m : m.id) === OPUS_46_ID
      );

      if (hasNew) {
        // New model already exists — just remove the old entry to avoid duplicates
        const before = connection.models.length;
        connection.models = connection.models.filter(m =>
          (typeof m === 'string' ? m : m.id) !== OPUS_45_ID
        );
        if (connection.models.length !== before) changed = true;
      } else {
        // New model doesn't exist — rename the old entry in place
        for (let i = 0; i < connection.models.length; i++) {
          const model = connection.models[i];
          if (typeof model === 'string' && model === OPUS_45_ID) {
            connection.models[i] = OPUS_46_ID;
            changed = true;
          } else if (typeof model === 'object' && model.id === OPUS_45_ID) {
            model.id = OPUS_46_ID;
            if (model.name?.includes('4.5')) {
              model.name = model.name.replace('4.5', '4.6');
            }
            changed = true;
          }
        }
      }
    }
  }

  return changed;
}

// TODO(opus-4.6-sunset): delete this migration, its call site, its one-shot
// marker ('opus-4-6-restored'), and the associated test when Opus 4.6 is
// deprecated. This reverses the earlier forward migration Opus 4.6 → 4.7
// that was removed in the same commit — users who were auto-migrated no
// longer had 4.6 in their connection.models, so the picker wouldn't show it.
/**
 * Restore claude-opus-4-6 to direct Anthropic connections that were previously
 * force-migrated to 4.7 and no longer list 4.6. Runs once per user (tracked via
 * config.migrationsApplied). Never touches `defaultModel` — users keep whatever
 * default they had, and can switch models themselves.
 */
function restoreOpus46ToAnthropicConnections(config: StoredConfig): boolean {
  const OPUS_46_ID = 'claude-opus-4-6';
  const OPUS_47_ID = 'claude-opus-4-7';
  const MARKER = 'opus-4-6-restored';
  const alreadyRan = config.migrationsApplied?.includes(MARKER) ?? false;

  // Anthropic connection.models entries are stored as full ModelDefinition
  // objects (via backfillAllConnectionModels). The model picker reads
  // model.name and falls back to the raw ID for bare strings, so we must
  // push the object form to render as "Opus 4.6".
  const opus46Model = getModelById(OPUS_46_ID);
  if (!opus46Model) {
    // Defensive — 4.6 is registered in this same PR, should never happen.
    if (!alreadyRan) {
      config.migrationsApplied = [...(config.migrationsApplied ?? []), MARKER];
      return true;
    }
    return false;
  }

  let changed = false;

  for (const connection of config.llmConnections ?? []) {
    if (connection.providerType !== 'anthropic') continue;
    if (!Array.isArray(connection.models) || connection.models.length === 0) continue;

    // Idempotent shape repair: normalize any bare-string 'claude-opus-4-6'
    // entry to the ModelDefinition object form. Runs regardless of the
    // one-shot marker because it's a display-shape fix, not a new entry.
    for (let i = 0; i < connection.models.length; i++) {
      const m = connection.models[i];
      if (typeof m === 'string' && m === OPUS_46_ID) {
        connection.models[i] = { ...opus46Model };
        changed = true;
      }
    }

    // One-shot restore: only append 4.6 on the first run for a given user.
    // A deliberate removal after the marker is set should stick.
    if (alreadyRan) continue;

    const ids = connection.models.map(m => typeof m === 'string' ? m : m.id);
    if (ids.includes(OPUS_47_ID) && !ids.includes(OPUS_46_ID)) {
      connection.models.push({ ...opus46Model });
      changed = true;
    }
  }

  // Mark the migration as seen on the first run — even when no connection
  // was eligible — so subsequent runs don't keep re-checking.
  if (!alreadyRan) {
    config.migrationsApplied = [...(config.migrationsApplied ?? []), MARKER];
    return true;
  }
  return changed;
}

/**
 * Migrate Sonnet 4.5 to Sonnet 4.6 for direct Anthropic connections.
 * Same pattern as migrateOpus45ToOpus46 — updates stored model IDs and names.
 */
function migrateSonnet45ToSonnet46(config: StoredConfig): boolean {
  if (!config.llmConnections) return false;

  const SONNET_45_ID = 'claude-sonnet-4-5-20250929';
  const SONNET_46_ID = 'claude-sonnet-4-6';

  let changed = false;

  for (const connection of config.llmConnections) {
    // Only migrate direct Anthropic connections (not compat/third-party)
    if (connection.providerType !== 'anthropic') continue;

    // Migrate defaultModel
    if (connection.defaultModel === SONNET_45_ID) {
      connection.defaultModel = SONNET_46_ID;
      changed = true;
    }

    // Migrate models array
    if (connection.models && Array.isArray(connection.models)) {
      const hasNew = connection.models.some(m =>
        (typeof m === 'string' ? m : m.id) === SONNET_46_ID
      );

      if (hasNew) {
        // New model already exists — just remove the old entry to avoid duplicates
        const before = connection.models.length;
        connection.models = connection.models.filter(m =>
          (typeof m === 'string' ? m : m.id) !== SONNET_45_ID
        );
        if (connection.models.length !== before) changed = true;
      } else {
        // New model doesn't exist — rename the old entry in place
        for (let i = 0; i < connection.models.length; i++) {
          const model = connection.models[i];
          if (typeof model === 'string' && model === SONNET_45_ID) {
            connection.models[i] = SONNET_46_ID;
            changed = true;
          } else if (typeof model === 'object' && model.id === SONNET_45_ID) {
            model.id = SONNET_46_ID;
            if (model.name?.includes('4.5')) {
              model.name = model.name.replace('4.5', '4.6');
            }
            changed = true;
          }
        }
      }
    }
  }

  return changed;
}

/**
 * Migrate Sonnet 4.5 to Sonnet 4.6 in workspace default models.
 */
function migrateWorkspaceSonnet45ToSonnet46(config: StoredConfig): void {
  if (!config.workspaces) return;

  const SONNET_45_ID = 'claude-sonnet-4-5-20250929';
  const SONNET_46_ID = 'claude-sonnet-4-6';

  for (const workspace of config.workspaces) {
    const wsConfig = loadWorkspaceConfig(workspace.rootPath);
    if (!wsConfig?.defaults?.model) continue;

    if (wsConfig.defaults.model === SONNET_45_ID) {
      wsConfig.defaults.model = SONNET_46_ID;
      saveWorkspaceConfig(workspace.rootPath, wsConfig);
    }
  }
}

/**
 * Migrate Opus 4.5 to Opus 4.6 in workspace default models.
 * Iterates over all workspaces and updates defaults.model if it's Opus 4.5.
 */
function migrateWorkspaceOpus45ToOpus46(config: StoredConfig): void {
  if (!config.workspaces) return;

  const OPUS_45_ID = 'claude-opus-4-5-20251101';
  const OPUS_46_ID = 'claude-opus-4-6';

  for (const workspace of config.workspaces) {
    const wsConfig = loadWorkspaceConfig(workspace.rootPath);
    if (!wsConfig?.defaults?.model) continue;

    if (wsConfig.defaults.model === OPUS_45_ID) {
      wsConfig.defaults.model = OPUS_46_ID;
      saveWorkspaceConfig(workspace.rootPath, wsConfig);
    }
  }
}

/**
 * Migrate legacy provider types to the active set (anthropic, pi, pi_compat).
 *
 * 1. providerType==='bedrock' → 'pi' with piAuthProvider='amazon-bedrock'.
 *    Model IDs are normalized to Bedrock-native (pi-prefixed) for Pi SDK resolution.
 *
 * 2. providerType==='vertex' → 'pi' with piAuthProvider='google-vertex'.
 *
 * 3. providerType==='anthropic_compat' → 'pi_compat' with customEndpoint.api='anthropic-messages'.
 *    Preserves baseUrl and models; authType 'api_key_with_endpoint' stays the same.
 *
 * Also normalizes Pi+Bedrock connections that already have correct providerType.
 */
function migrateLegacyProviderTypes(config: StoredConfig): boolean {
  if (!config.llmConnections) return false;

  let changed = false;

  for (const connection of config.llmConnections) {
    // Cast to string for legacy values removed from LlmProviderType
    const providerStr = connection.providerType as string;

    // --- bedrock → pi + amazon-bedrock ---
    if (providerStr === 'bedrock') {
      (connection as { providerType: LlmProviderType }).providerType = 'pi';
      connection.piAuthProvider = connection.piAuthProvider || 'amazon-bedrock';
      // Normalize model IDs to Bedrock-native (pi-prefixed) for Pi SDK
      if (connection.defaultModel) {
        connection.defaultModel = normalizePiBedrockId(connection.defaultModel);
      }
      if (connection.models && Array.isArray(connection.models)) {
        for (let i = 0; i < connection.models.length; i++) {
          const model = connection.models[i];
          if (typeof model === 'string') {
            connection.models[i] = normalizePiBedrockId(model);
          } else if (model && typeof model === 'object') {
            model.id = normalizePiBedrockId(model.id);
          }
        }
      }
      changed = true;
      continue;
    }

    // --- vertex → pi + google-vertex ---
    if (providerStr === 'vertex') {
      (connection as { providerType: LlmProviderType }).providerType = 'pi';
      connection.piAuthProvider = 'google-vertex';
      changed = true;
      continue;
    }

    // --- anthropic_compat → pi_compat + customEndpoint ---
    if (providerStr === 'anthropic_compat') {
      (connection as { providerType: LlmProviderType }).providerType = 'pi_compat';
      connection.customEndpoint = { api: 'anthropic-messages' };
      // authType 'api_key_with_endpoint' stays; baseUrl and models are preserved
      changed = true;
      continue;
    }

    // Forward: Pi+Bedrock connections need Bedrock-native IDs (pi-prefixed) for Pi SDK resolution
    if (connection.providerType === 'pi' && connection.piAuthProvider === 'amazon-bedrock') {
      if (connection.defaultModel) {
        const normalized = normalizePiBedrockId(connection.defaultModel);
        if (normalized !== connection.defaultModel) {
          connection.defaultModel = normalized;
          changed = true;
        }
      }
      if (connection.models && Array.isArray(connection.models)) {
        for (let i = 0; i < connection.models.length; i++) {
          const model = connection.models[i];
          if (typeof model === 'string') {
            const normalized = normalizePiBedrockId(model);
            if (normalized !== model) { connection.models[i] = normalized; changed = true; }
          } else if (model && typeof model === 'object') {
            const normalized = normalizePiBedrockId(model.id);
            if (normalized !== model.id) { model.id = normalized; changed = true; }
          }
        }
      }
    }
  }

  return changed;
}

/** Normalize a pi/-prefixed model ID for Bedrock: pi/claude-opus-4-7 → pi/anthropic.claude-opus-4-7-v1 */
function normalizePiBedrockId(id: string): string {
  if (id.startsWith('pi/')) {
    const bare = id.slice(3);
    const native = toBedrockNativeId(bare);
    return native !== bare ? `pi/${native}` : id;
  }
  return id;
}

/**
 * Migrate modelDefaults onto connection.defaultModel, then delete modelDefaults.
 * If user had set modelDefaults.anthropic, apply it to the default anthropic connection.
 * Same for openai. Then remove modelDefaults from config.
 */
function migrateModelDefaultsToConnections(config: StoredConfig): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const configAny = config as any;
  if (!configAny.modelDefaults || !config.llmConnections) return false;
  let changed = false;

  // Apply anthropic model default to the default anthropic connection
  if (configAny.modelDefaults.anthropic) {
    const defaultSlug = config.defaultLlmConnection;
    const anthropicConn = config.llmConnections.find(c =>
      c.slug === defaultSlug && c.providerType === 'anthropic'
    ) || config.llmConnections.find(c =>
      c.providerType === 'anthropic'
    );
    if (anthropicConn) {
      anthropicConn.defaultModel = configAny.modelDefaults.anthropic;
      changed = true;
    }
  }

  // Apply openai model default to the default openai connection
  // Cast providerType to string for legacy values removed from LlmProviderType
  if (configAny.modelDefaults.openai) {
    const openaiConn = config.llmConnections.find(c =>
      (c.providerType as string) === 'openai' || (c.providerType as string) === 'openai_compat'
    );
    if (openaiConn) {
      openaiConn.defaultModel = configAny.modelDefaults.openai;
      changed = true;
    }
  }

  // Delete modelDefaults
  delete configAny.modelDefaults;
  changed = true;

  return changed;
}

/**
 * Migrate legacy auth config to LLM connections.
 * Call this on app startup before any getLlmConnections() calls.
 *
 * This is a one-time migration that converts:
 * - Legacy authType field → LlmConnection in llmConnections array
 * - Legacy anthropicBaseUrl → LlmConnection.baseUrl
 * - Legacy customModel → LlmConnection.defaultModel
 * - Legacy model → modelDefaults (per provider)
 *
 * After migration, the legacy fields are deleted since they are no longer used.
 */
export function migrateLegacyLlmConnectionsConfig(): void {
  const normalizeModelList = (models?: Array<{ id: string } | string>): string[] => {
    if (!models) return [];
    return models
      .map(model => (typeof model === 'string' ? model : model.id))
      .filter(Boolean);
  };

  const applyCompatDefaults = (target: StoredConfig): boolean => {
    if (!target.llmConnections) return false;
    let changed = false;
    for (const connection of target.llmConnections) {
      // Cast to string for legacy 'openai_compat' values that may still exist on disk
      const providerStr = connection.providerType as string;
      if (providerStr !== 'openai_compat') {
        continue;
      }
      const compatDefaults = getDefaultModelsForConnection(connection.providerType).map(
        m => typeof m === 'string' ? m : m.id
      );
      const normalizedModels = normalizeModelList(connection.models);
      if (normalizedModels.length === 0) {
        connection.models = [...compatDefaults];
        changed = true;
      } else if (normalizedModels.length !== (connection.models?.length ?? 0)) {
        connection.models = [...normalizedModels];
        changed = true;
      }
      // Backfill any new default models that are missing from existing connections
      // (e.g., Sonnet added to compat defaults after user already created connection)
      let currentModels = normalizeModelList(connection.models);
      for (const defaultModel of compatDefaults) {
        if (!currentModels.includes(defaultModel)) {
          currentModels = [...currentModels, defaultModel];
          changed = true;
        }
      }
      if (changed) {
        connection.models = currentModels;
      }
      const currentDefault = connection.defaultModel?.trim();
      if (!currentDefault) {
        connection.defaultModel = (normalizeModelList(connection.models)[0] ?? compatDefaults[0]);
        changed = true;
      } else if (!normalizeModelList(connection.models).includes(currentDefault)) {
        connection.models = [currentDefault, ...normalizeModelList(connection.models).filter(m => m !== currentDefault)];
        changed = true;
      }
    }
    return changed;
  };

  updateStoredConfig(config => {
  // Already migrated - llmConnections array exists
  if (config.llmConnections !== undefined) {
    // Clean up any remaining legacy fields from previous runs
    let needsSave = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const configAny = config as any;
    if ('authType' in config) {
      delete configAny.authType;
      needsSave = true;
    }
    if ('anthropicBaseUrl' in config) {
      delete configAny.anthropicBaseUrl;
      needsSave = true;
    }
    if ('customModel' in config) {
      delete configAny.customModel;
      needsSave = true;
    }
    if ('model' in config) {
      const legacyModel = configAny.model as string | undefined;
      if (legacyModel) {
        const provider = getModelProvider(legacyModel) ?? 'anthropic';
        configAny.modelDefaults = { ...(configAny.modelDefaults ?? {}), [provider]: legacyModel };
      }
      delete configAny.model;
      needsSave = true;
    }
    // Note: applyCompatDefaults() is NOT called here for already-migrated configs.
    // Compat connections are user-owned after creation — the app should not
    // silently extend or override the user's model list on every startup.
    // Compat defaults are only applied during fresh connection creation or
    // first-time legacy migration (the config.llmConnections === undefined path below).

    // Phase 1a-bis: Migrate Codex/Copilot connections to Pi backend
    if (migrateCodexCopilotToPi(config)) {
      needsSave = true;
    }

    // Phase 1b: Backfill models/defaultModel on ALL connections (not just compat)
    // This ensures built-in connections (anthropic, openai) always have models populated
    if (backfillAllConnectionModels(config)) {
      needsSave = true;
    }
    // Phase 1c: Migrate modelDefaults onto connection.defaultModel, then delete modelDefaults
    if (migrateModelDefaultsToConnections(config)) {
      needsSave = true;
    }
    // Phase 1d: Migrate Opus 4.5 → Opus 4.6 for direct Anthropic connections
    if (migrateOpus45ToOpus46(config)) {
      needsSave = true;
    }
    // Phase 1e: Migrate Opus 4.5 → Opus 4.6 in workspace default models
    migrateWorkspaceOpus45ToOpus46(config);
    // Phase 1f: Migrate Sonnet 4.5 → Sonnet 4.6 for direct Anthropic connections
    if (migrateSonnet45ToSonnet46(config)) {
      needsSave = true;
    }
    // Phase 1g: Migrate Sonnet 4.5 → Sonnet 4.6 in workspace default models
    migrateWorkspaceSonnet45ToSonnet46(config);
    // Phase 1h: Restore Opus 4.6 to direct Anthropic connections that were
    // previously force-migrated away from it (one-shot, guarded by marker).
    // TODO(opus-4.6-sunset): drop this call and the function when 4.6 is deprecated.
    if (restoreOpus46ToAnthropicConnections(config)) {
      needsSave = true;
    }
    // Phase 1j: Migrate legacy provider types (bedrock/vertex/anthropic_compat → pi/pi_compat)
    if (migrateLegacyProviderTypes(config)) {
      needsSave = true;
    }

    // updateStoredConfig persists atomically after this callback. Keep the
    // flag calculation because it documents which migrations changed state.
    void needsSave;
    return;
  }

  // Initialize empty array
  config.llmConnections = [];

  // Legacy migration: if user had authType set, create a connection for them
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const configAny = config as any;
  const legacyAuthType = configAny.authType as AuthType | undefined;
  const legacyBaseUrl = configAny.anthropicBaseUrl as string | undefined;
  const legacyCustomModel = configAny.customModel as string | undefined;
  const legacyModel = configAny.model as string | undefined;

  if (legacyAuthType) {
    let migrated: LlmConnection | null = null;

    if (legacyAuthType === 'oauth_token') {
      // Claude Max OAuth
      migrated = {
        slug: 'claude-max',
        name: 'Claude Max',
        providerType: 'anthropic',
        authType: 'oauth',
        models: getDefaultModelsForConnection('anthropic'),
        createdAt: Date.now(),
      };
    } else if (legacyAuthType === 'codex_oauth') {
      // ChatGPT Plus OAuth → Pi backend
      migrated = {
        slug: 'codex',
        name: 'ChatGPT Plus (via Pi)',
        providerType: 'pi',
        authType: 'oauth',
        piAuthProvider: 'openai-codex',
        modelSelectionMode: 'automaticallySyncedFromProvider',
        models: getDefaultModelsForConnection('pi', 'openai-codex'),
        createdAt: Date.now(),
      };
    } else if (legacyAuthType === 'codex_api_key') {
      // OpenAI API Key → Pi backend
      migrated = {
        slug: 'codex-api',
        name: 'OpenAI API (via Pi)',
        providerType: 'pi',
        authType: 'api_key',
        piAuthProvider: 'openai',
        modelSelectionMode: 'automaticallySyncedFromProvider',
        models: getDefaultModelsForConnection('pi', 'openai'),
        createdAt: Date.now(),
      };
    } else if (legacyAuthType === 'api_key') {
      // Anthropic API Key - check if custom endpoint (compat mode → pi_compat)
      const hasCustomEndpoint = !!legacyBaseUrl;
      if (hasCustomEndpoint) {
        migrated = {
          slug: 'anthropic-api',
          name: 'Custom Anthropic-Compatible',
          providerType: 'pi_compat',
          authType: 'api_key_with_endpoint',
          customEndpoint: { api: 'anthropic-messages' },
          models: getDefaultModelsForConnection('pi_compat'),
          createdAt: Date.now(),
        };
      } else {
        migrated = {
          slug: 'anthropic-api',
          name: 'Anthropic (API Key)',
          providerType: 'anthropic',
          authType: 'api_key',
          models: getDefaultModelsForConnection('anthropic'),
          createdAt: Date.now(),
        };
      }
    }

    if (migrated) {
      // Validate the migrated connection has a valid provider/auth combination
      if (!isValidProviderAuthCombination(migrated.providerType, migrated.authType)) {
        console.warn(
          `[config] Legacy migration created invalid provider/auth combination: ` +
          `providerType=${migrated.providerType}, authType=${migrated.authType} ` +
          `(slug: ${migrated.slug}). Skipping migration for this connection.`
        );
      } else {
        // Apply legacy baseUrl if set
        if (legacyBaseUrl) {
          migrated.baseUrl = legacyBaseUrl;
        }

        // Apply legacy customModel if set
        if (legacyCustomModel) {
          migrated.defaultModel = legacyCustomModel;
        }

        config.llmConnections.push(migrated);
        config.defaultLlmConnection = migrated.slug;
      }
    }
  }

  // Delete legacy fields after migration
  delete configAny.authType;
  delete configAny.anthropicBaseUrl;
  delete configAny.customModel;
  delete configAny.model;

  if (legacyModel) {
    const provider = getModelProvider(legacyModel) ?? 'anthropic';
    configAny.modelDefaults = { ...(configAny.modelDefaults ?? {}), [provider]: legacyModel };
  }

  // Run the same backfill and migration on newly created connections
  migrateCodexCopilotToPi(config);
  backfillAllConnectionModels(config);
  migrateModelDefaultsToConnections(config);

  });
}

/**
 * Fix defaultLlmConnection references that point to non-existent connections.
 * This can happen when a connection is removed or was never created
 * (e.g. "anthropic-api" is set as default but only "claude-max" exists).
 *
 * Fixes both the global defaultLlmConnection and per-workspace defaults.
 * Called on app startup alongside other migrations.
 */
export function migrateOrphanedDefaultConnections(): void {
  updateStoredConfig(config => {
    if (!config.llmConnections || config.llmConnections.length === 0) return;
    ensureDefaultLlmConnection(config);

    // Fix workspace defaults that point to non-existent connections
    try {
      for (const ws of config.workspaces) {
        const wsConfig = loadWorkspaceConfig(ws.rootPath);
        if (wsConfig?.defaults?.defaultLlmConnection) {
          const exists = config.llmConnections!.some(
            c => c.slug === wsConfig.defaults!.defaultLlmConnection
          );
          if (!exists) {
            delete wsConfig.defaults.defaultLlmConnection;
            saveWorkspaceConfig(ws.rootPath, wsConfig);
          }
        }
      }
    } catch (error) {
      console.error('Failed to clean up workspace default connection references:', error);
    }
  });
}

/**
 * Ensure default LLM connection is set correctly.
 * Called internally by write operations to fix inconsistent state.
 * This is NOT called on read - reads never modify config.
 */
function ensureDefaultLlmConnection(config: StoredConfig): boolean {
  if (!config.llmConnections || config.llmConnections.length === 0) {
    return false;
  }

  const defaultExists = config.llmConnections.some(c => c.slug === config.defaultLlmConnection);
  if (!config.defaultLlmConnection || !defaultExists) {
    config.defaultLlmConnection = config.llmConnections[0]!.slug;
    return true;
  }

  return false;
}

/**
 * Migrate legacy global credentials to LLM connection-scoped credentials.
 * This ensures that credentials saved before the LLM connections system
 * are available through the new connection-based auth.
 *
 * Called on app startup (async operation, credentials use encrypted storage).
 *
 * Migration mapping:
 * - claude_oauth::global → llm_oauth::claude-max
 * - anthropic_api_key::global → llm_api_key::anthropic-api
 *
 * After successful migration, legacy credentials are deleted to prevent
 * stale data and reduce credential store clutter.
 */
export async function migrateLegacyCredentials(): Promise<void> {
  const manager = getCredentialManager();
  const debug = (await import('../utils/debug.ts')).debug;

  // Migrate Claude OAuth: claude_oauth::global → llm_oauth::claude-max
  const legacyClaudeOAuth = await manager.getClaudeOAuthCredentials();
  if (legacyClaudeOAuth?.accessToken) {
    // Only migrate if llm_oauth::claude-max doesn't exist yet
    const existingLlmOAuth = await manager.getLlmOAuth('claude-max');
    if (!existingLlmOAuth) {
      await manager.setLlmOAuth('claude-max', {
        accessToken: legacyClaudeOAuth.accessToken,
        refreshToken: legacyClaudeOAuth.refreshToken,
        expiresAt: legacyClaudeOAuth.expiresAt,
      });
      debug('[storage] Migrated legacy Claude OAuth to llm_oauth::claude-max');

      // Delete legacy credential after successful migration
      // Global credentials use just the type - the key format is {type}::global
      try {
        await manager.delete({ type: 'claude_oauth' });
        debug('[storage] Deleted legacy claude_oauth::global credential');
      } catch (error) {
        debug('[storage] Failed to delete legacy claude_oauth::global:', error);
      }
    }
  }

  // Migrate Anthropic API key: anthropic_api_key::global → llm_api_key::anthropic-api
  const legacyApiKey = await manager.getApiKey();
  if (legacyApiKey) {
    // Only migrate if llm_api_key::anthropic-api doesn't exist yet
    const existingLlmApiKey = await manager.getLlmApiKey('anthropic-api');
    if (!existingLlmApiKey) {
      await manager.setLlmApiKey('anthropic-api', legacyApiKey);
      debug('[storage] Migrated legacy Anthropic API key to llm_api_key::anthropic-api');

      // Delete legacy credential after successful migration
      // Global credentials use just the type - the key format is {type}::global
      try {
        await manager.delete({ type: 'anthropic_api_key' });
        debug('[storage] Deleted legacy anthropic_api_key::global credential');
      } catch (error) {
        debug('[storage] Failed to delete legacy anthropic_api_key::global:', error);
      }
    }
  }
}

/**
 * Get all LLM connections.
 * Returns only user-added connections (no auto-populated built-ins).
 *
 * Note: This function is read-only and never modifies config.
 * Call migrateLegacyLlmConnectionsConfig() on app startup to handle migration.
 */
export function getLlmConnections(): LlmConnection[] {
  if (invocationLlmConnections.length > 0) {
    return invocationLlmConnections.map(connection => ({ ...connection }));
  }
  const config = loadStoredConfigReadonly();
  const stored = config?.llmConnections || [];
  return stored;
}

let invocationLlmConnections: LlmConnection[] = [];
let invocationDefaultLlmConnection: string | null = null;

/**
 * Installs process-local connection overrides for a one-shot CLI runtime.
 * These values are intentionally never passed to saveConfig().
 */
export function setInvocationLlmConnections(
  connections: LlmConnection[],
  defaultSlug?: string,
): void {
  invocationLlmConnections = connections.map(connection => ({ ...connection }));
  invocationDefaultLlmConnection = defaultSlug ?? connections[0]?.slug ?? null;
}

export function clearInvocationLlmConnections(): void {
  invocationLlmConnections = [];
  invocationDefaultLlmConnection = null;
}

/**
 * Get a specific LLM connection by slug.
 * @param slug - Connection slug
 * @returns Connection or null if not found
 */
export function getLlmConnection(slug: string): LlmConnection | null {
  const connections = getLlmConnections();
  return connections.find(c => c.slug === slug) || null;
}

/**
 * Add a new LLM connection.
 * @param connection - Connection to add (slug must be unique)
 * @returns true if added, false if slug already exists
 */
export function addLlmConnection(connection: LlmConnection): boolean {
  return updateStoredConfig(config => {
    if (!config.llmConnections) config.llmConnections = [];
    if (config.llmConnections.some(c => c.slug === connection.slug)) {
      return false;
    }
    config.llmConnections.push({
      ...connection,
      createdAt: connection.createdAt || Date.now(),
    });
    ensureDefaultLlmConnection(config);
    return true;
  }) ?? false;
}

/**
 * Update an existing LLM connection.
 * @param slug - Connection slug to update
 * @param updates - Partial updates to apply (slug is ignored)
 * @returns true if updated, false if not found
 */
export function updateLlmConnection(slug: string, updates: Partial<Omit<LlmConnection, 'slug'>>): boolean {
  return updateStoredConfig(config => {

  // No connections means nothing to update
  if (!config.llmConnections || config.llmConnections.length === 0) {
    return false;
  }

  const connections = config.llmConnections;
  const index = connections.findIndex(c => c.slug === slug);
  if (index === -1) return false;

  const existing = connections[index]!;
  const toModelIds = (models?: Array<{ id: string } | string>): string[] =>
    (models ?? []).map(m => typeof m === 'string' ? m : m.id);

  connections[index] = {
    // Preserve required fields from existing
    slug: existing.slug,
    name: updates.name ?? existing.name,
    providerType: updates.providerType ?? existing.providerType,
    type: updates.type ?? existing.type, // Legacy field
    authType: updates.authType ?? existing.authType,
    createdAt: updates.createdAt ?? existing.createdAt,
    // Optional fields from updates or existing
    baseUrl: updates.baseUrl !== undefined ? updates.baseUrl : existing.baseUrl,
    models: updates.models !== undefined ? updates.models : existing.models,
    defaultModel: updates.defaultModel !== undefined ? updates.defaultModel : existing.defaultModel,
    modelSelectionMode: updates.modelSelectionMode !== undefined ? updates.modelSelectionMode : existing.modelSelectionMode,
    // Pi auth provider
    piAuthProvider: updates.piAuthProvider !== undefined ? updates.piAuthProvider : existing.piAuthProvider,
    // Custom endpoint protocol (Anthropic/OpenAI compatible)
    customEndpoint: updates.customEndpoint !== undefined ? updates.customEndpoint : existing.customEndpoint,
    // Mid-stream send behavior (steer vs queue) — read via resolveMidStreamBehavior()
    midStreamBehavior: updates.midStreamBehavior !== undefined ? updates.midStreamBehavior : existing.midStreamBehavior,
    // Admin sync metadata
    managedBy: updates.managedBy !== undefined ? updates.managedBy : existing.managedBy,
    adminConfigVersion: updates.adminConfigVersion !== undefined ? updates.adminConfigVersion : existing.adminConfigVersion,
    // Timestamps
    lastUsedAt: updates.lastUsedAt !== undefined ? updates.lastUsedAt : existing.lastUsedAt,
  };

  const updated = connections[index]!;
  if (updated.providerType === 'pi') {
    const beforeModelIds = toModelIds(existing.models);
    const afterModelIds = toModelIds(updated.models);
    const changed =
      existing.defaultModel !== updated.defaultModel ||
      existing.modelSelectionMode !== updated.modelSelectionMode ||
      !modelSetEquals(beforeModelIds, afterModelIds);

    if (changed) {
      const stack = (new Error().stack ?? '').split('\n').slice(2, 7).map(s => s.trim());
      debug('[storage] updateLlmConnection(pi) changed', {
        slug,
        before: {
          mode: existing.modelSelectionMode,
          defaultModel: existing.defaultModel,
          modelCount: beforeModelIds.length,
          modelsFirst5: beforeModelIds.slice(0, 5),
        },
        after: {
          mode: updated.modelSelectionMode,
          defaultModel: updated.defaultModel,
          modelCount: afterModelIds.length,
          modelsFirst5: afterModelIds.slice(0, 5),
        },
        updates: {
          keys: Object.keys(updates),
          defaultModel: updates.defaultModel,
          modelSelectionMode: updates.modelSelectionMode,
          modelsCount: Array.isArray(updates.models) ? updates.models.length : undefined,
        },
        stack,
      });
    }
  }

  return true;
  }) ?? false;
}

/**
 * Delete an LLM connection.
 * @param slug - Connection slug to delete
 * @returns true if deleted, false if not found
 */
export function deleteLlmConnection(slug: string): boolean {
  const deleted = updateStoredConfig(config => {
    if (!config.llmConnections || config.llmConnections.length === 0) {
      return false;
    }
    const connections = config.llmConnections;
    const index = connections.findIndex(c => c.slug === slug);
    if (index === -1) return false;
    connections.splice(index, 1);
    if (config.defaultLlmConnection === slug) {
      config.defaultLlmConnection = connections.length > 0 ? connections[0]!.slug : undefined;
    }
    return true;
  }) ?? false;
  if (!deleted) return false;

  // Clean up workspace references to the deleted connection (non-blocking)
  try {
    const workspaces = getWorkspaces();
    for (const ws of workspaces) {
      const wsConfig = loadWorkspaceConfig(ws.rootPath);
      if (wsConfig?.defaults?.defaultLlmConnection === slug) {
        wsConfig.defaults.defaultLlmConnection = undefined;
        saveWorkspaceConfig(ws.rootPath, wsConfig);
      }
    }
  } catch (error) {
    console.error('Failed to clean up workspace references:', error);
  }

  // Clean up stored credentials for this connection (API keys, OAuth tokens)
  // This is fire-and-forget but we log errors for debugging
  const credentialManager = getCredentialManager();
  credentialManager.delete({ type: 'llm_api_key', connectionSlug: slug }).catch((error) => {
    console.error(`[storage] Failed to delete API key credential for connection '${slug}':`, error);
  });
  credentialManager.delete({ type: 'llm_oauth', connectionSlug: slug }).catch((error) => {
    console.error(`[storage] Failed to delete OAuth credential for connection '${slug}':`, error);
  });

  return true;
}

/**
 * Get the default LLM connection slug.
 * @returns Default connection slug, or null if no connections exist
 */
export function getDefaultLlmConnection(): string | null {
  if (invocationDefaultLlmConnection) return invocationDefaultLlmConnection;
  const config = loadStoredConfigReadonly();
  if (!config) return null;

  // If no connections, return null
  if (!config.llmConnections || config.llmConnections.length === 0) {
    return null;
  }

  return config.defaultLlmConnection || config.llmConnections[0]?.slug || null;
}

/**
 * Set the default LLM connection.
 * @param slug - Connection slug to set as default
 * @returns true if set, false if connection not found
 */
export function setDefaultLlmConnection(slug: string): boolean {
  return updateStoredConfig(config => {
    if (!config.llmConnections?.some(c => c.slug === slug)) {
      return false;
    }
    config.defaultLlmConnection = slug;
    return true;
  }) ?? false;
}

/**
 * Get the app-level default thinking level for new sessions.
 * Falls back to bundled config-defaults when unset.
 */
export function getDefaultThinkingLevel(): ThinkingLevel {
  const config = loadStoredConfig();
  if (config?.defaultThinkingLevel) {
    const normalized = normalizeThinkingLevel(config.defaultThinkingLevel);
    if (normalized) return normalized;
  }
  const defaults = loadConfigDefaults();
  return normalizeThinkingLevel(defaults.workspaceDefaults.thinkingLevel) ?? DEFAULT_THINKING_LEVEL;
}

/**
 * POO-435: the backend-administered thinking policy consumed by session level
 * resolution. Written by the admin connection sync (optional top-level
 * `thinkingPolicy` field on the llm-connections response); an invalid or
 * absent policy clears the stored value so the built-in default applies.
 */
export function getAdminThinkingPolicy(): ThinkingPolicy | undefined {
  // Read-only: this getter runs on session-create and agent-build paths and
  // must never trigger the startup repair behavior of loadStoredConfig().
  const config = loadStoredConfigReadonly();
  return config?.adminThinkingPolicy;
}

export function setAdminThinkingPolicy(policy: ThinkingPolicy | undefined): void {
  updateStoredConfig(config => {
    if (policy) {
      config.adminThinkingPolicy = policy;
    } else {
      delete config.adminThinkingPolicy;
    }
  });
}

/**
 * POO-533: the delegate policy consumed by the per-turn allowDelegate
 * eligibility. Written by the admin connection sync (optional top-level
 * `delegatePolicy` field on the llm-connections response); an invalid or
 * absent policy clears the stored value so the delegate tool never registers.
 */
export function getAdminDelegatePolicy(): ResolvedDelegatePolicy | undefined {
  // Read-only: this getter runs on per-turn eligibility paths and must never
  // trigger the startup repair behavior of loadStoredConfig().
  const config = loadStoredConfigReadonly();
  return config?.adminDelegatePolicy;
}

export function setAdminDelegatePolicy(policy: ResolvedDelegatePolicy | undefined): void {
  updateStoredConfig(config => {
    if (policy) {
      config.adminDelegatePolicy = policy;
    } else {
      delete config.adminDelegatePolicy;
    }
  });
}

/**
 * POO-563 复查 P1：两份 delegate 策略是否**同值**。getAdminDelegatePolicy()
 * 每次调用都从磁盘重解析 config（readJsonFileSync → 新对象）——任何身份比较
 * （`===`）对它必然失配：SessionManager 的交付前核对可用性判定因此恒 false，
 * 配置了策略时核对脑子从不运行（真机缺陷，pre-deliver-session 正向钉钉住）。
 * 「协调器创建时存下的策略 vs 现读策略」的对齐判断必须按值比较。
 *
 * 语义与 F2'' 的既有按值实现（SessionManager 协调器复用分支）一致：
 * JSON.stringify 比较——两侧同为 undefined（都没配置）算同值（stringify(undefined)
 * === undefined），一侧 undefined 一侧有值必然失配。policy 是小对象，字符串化
 * 开销可忽略。两侧都来自同一解析路径（parseDelegatePolicy 构造 / config.json
 * 原样回读），键序确定性成立；键序不同的同值对象按失配处理（语义保守，不松）。
 */
export function delegatePolicyMatches(current: ResolvedDelegatePolicy | undefined, stored: ResolvedDelegatePolicy | undefined): boolean {
  return JSON.stringify(current) === JSON.stringify(stored);
}

/**
 * POO-568: the compaction-automation switch (large-output envelope +
 * pressure-triggered microcompact) consumed by the worker init path. Written
 * by the admin connection sync; only the literal `true` is ever stored, so an
 * absent/invalid field reads as off (fail closed, 运营不配即关).
 */
export function getAdminCompactionAutomation(): boolean {
  // Read-only: this getter runs on the session-spawn path and must never
  // trigger the startup repair behavior of loadStoredConfig().
  const config = loadStoredConfigReadonly();
  return config?.adminCompactionAutomation === true;
}

export function setAdminCompactionAutomation(enabled: boolean): void {
  updateStoredConfig(config => {
    if (enabled === true) {
      config.adminCompactionAutomation = true;
    } else {
      delete config.adminCompactionAutomation;
    }
  });
}

/**
 * POO-568: the EFFECTIVE compaction-automation switch for main-process call
 * sites (envelope summary skip). Both gates must be on: the engineering
 * rollback flag `TURN_RUNTIME_FLAGS.compactionAutomation` AND the
 * admin-synced operational switch (运营不配即关). The worker gates on the
 * same pair via its init message (`initConfig.compactionAutomation`) — it
 * must not import this module (single-file bundle contract).
 */
export function isCompactionAutomationActive(): boolean {
  return TURN_RUNTIME_FLAGS.compactionAutomation && getAdminCompactionAutomation();
}

// ============================================
// POO-260 personal memory: operational switch + per-space user-switch cache
// ============================================

/** POO-260 U-C13: per-space memory switch cache entry (display + call-saving only). */
export interface MemorySpaceSwitchCacheEntry {
  enabled: boolean
  /** Epoch ms of the response the cache was written from. */
  fetchedAt: number
}

/** Per-space switch cache cap — one user rarely spans more spaces; hard cap defends the file. */
const MEMORY_SPACE_SWITCH_CACHE_MAX_ENTRIES = 256;

/**
 * POO-260 U-C1: the personal-memory operational switch (memory app card and
 * every memory entry point). Written by the admin connection sync; only the
 * literal `true` is ever stored, so an absent/invalid field reads as off
 * (fail closed, 运营不配即关).
 */
export function getAdminPersonalMemory(): boolean {
  // Read-only: this getter runs on session paths and must never trigger the
  // startup repair behavior of loadStoredConfig().
  const config = loadStoredConfigReadonly();
  return config?.adminPersonalMemory === true;
}

/** Alias used by the entry-point matrix: 未配置＝应用卡与一切入口不显示. */
export function isPersonalMemoryConfigured(): boolean {
  return getAdminPersonalMemory();
}

export function setAdminPersonalMemory(enabled: boolean): void {
  updateStoredConfig(config => {
    if (enabled === true) {
      config.adminPersonalMemory = true;
    } else {
      delete config.adminPersonalMemory;
    }
  });
}

/**
 * POO-260 U-C13: read the cached per-space user switch. `undefined` = never
 * fetched for this space (NOT "off" — 无行＝开 is the SERVER's rule; callers
 * treat unknown as unknown and let the server decide).
 */
export function getMemorySpaceSwitch(contextKey: string): MemorySpaceSwitchCacheEntry | undefined {
  const config = loadStoredConfigReadonly();
  return config?.memorySpaceSwitches?.[contextKey];
}

/**
 * POO-260 U-C13: write back the per-space user switch. Called on `pm_disabled`
 * (enabled=false) and on every successful memory API response (D8: 回写缓存).
 * A write failure must never break the caller — config write errors surface
 * through updateStoredConfig returning undefined and are ignored here.
 */
export function setMemorySpaceSwitch(contextKey: string, entry: MemorySpaceSwitchCacheEntry): void {
  updateStoredConfig(config => {
    const map = config.memorySpaceSwitches ?? {};
    map[contextKey] = entry;
    // Hard cap: drop the OLDEST entries (by fetchedAt) when over budget so a
    // long account history can never grow config.json without bound.
    const keys = Object.keys(map);
    if (keys.length > MEMORY_SPACE_SWITCH_CACHE_MAX_ENTRIES) {
      const sorted = keys
        .map(key => ({ key, fetchedAt: map[key]?.fetchedAt ?? 0 }))
        .sort((a, b) => a.fetchedAt - b.fetchedAt);
      for (const { key } of sorted.slice(0, keys.length - MEMORY_SPACE_SWITCH_CACHE_MAX_ENTRIES)) {
        delete map[key];
      }
    }
    config.memorySpaceSwitches = map;
  });
}

/**
 * Set the app-level default thinking level for new sessions.
 * @returns true if persisted, false if config could not be loaded
 */
export function setDefaultThinkingLevel(level: ThinkingLevel): boolean {
  return updateStoredConfig(config => {
    config.defaultThinkingLevel = level;
    return true;
  }) ?? false;
}

/**
 * Update the lastUsedAt timestamp for a connection.
 * @param slug - Connection slug
 */
export function touchLlmConnection(slug: string): void {
  updateStoredConfig(config => {
    const connection = config.llmConnections?.find(c => c.slug === slug);
    if (connection) connection.lastUsedAt = Date.now();
  });
}

// ============================================
// Network Proxy Settings
// ============================================

import type { NetworkProxySettings } from './types.ts';

function normalizeProxyString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function normalizeNetworkProxySettings(
  settings: NetworkProxySettings,
): NetworkProxySettings {
  return {
    enabled: Boolean(settings.enabled),
    httpProxy: normalizeProxyString(settings.httpProxy),
    httpsProxy: normalizeProxyString(settings.httpsProxy),
    noProxy: normalizeProxyString(settings.noProxy),
  };
}

/**
 * Get the current network proxy settings.
 * Returns undefined if not configured.
 */
export function getNetworkProxySettings(): NetworkProxySettings | undefined {
  const config = loadStoredConfig();
  return config?.networkProxy;
}

/**
 * Persist network proxy settings.
 * Deletes the key when disabled and all proxy fields are empty.
 */
export function setNetworkProxySettings(settings: NetworkProxySettings): void {
  const normalized = normalizeNetworkProxySettings(settings);
  updateStoredConfig(config => {
    if (!normalized.enabled && !normalized.httpProxy && !normalized.httpsProxy && !normalized.noProxy) {
      delete config.networkProxy;
    } else {
      config.networkProxy = normalized;
    }
  });
}

// ============================================
// Setup Deferred (user skipped onboarding)
// ============================================

export function isSetupDeferred(): boolean {
  return loadStoredConfig()?.setupDeferred === true;
}

export function setSetupDeferred(deferred: boolean): void {
  updateStoredConfig(config => {
    if (deferred) {
      config.setupDeferred = true;
    } else {
      delete config.setupDeferred;
    }
  });
}

// ============================================
// Tool Icons (CLI tool icons for turn card display)
// ============================================

import { copyFileSync } from 'fs';

const TOOL_ICONS_DIR_NAME = 'tool-icons';

/**
 * Returns the path to the tool-icons directory: ~/.polo-ai/tool-icons/
 */
export function getToolIconsDir(): string {
  return join(CONFIG_DIR, TOOL_ICONS_DIR_NAME);
}

/**
 * Ensure tool-icons directory exists and has bundled defaults.
 * Resolves bundled path automatically via getBundledAssetsDir('tool-icons').
 * Copies bundled tool-icons.json and icon files on first run.
 * Only copies files that don't already exist (preserves user customizations).
 */
export function ensureToolIcons(): void {
  const toolIconsDir = getToolIconsDir();

  // Create tool-icons directory if it doesn't exist
  if (!existsSync(toolIconsDir)) {
    mkdirSync(toolIconsDir, { recursive: true });
  }

  // Resolve bundled tool-icons directory via shared asset resolver
  const bundledToolIconsDir = getBundledAssetsDir('tool-icons');
  if (!bundledToolIconsDir) {
    return;
  }

  // Copy each bundled file if it doesn't exist in the target dir
  // This includes tool-icons.json and all icon files (png, ico, svg, jpg)
  try {
    const bundledFiles = readdirSync(bundledToolIconsDir);
    for (const file of bundledFiles) {
      const destPath = join(toolIconsDir, file);
      if (!existsSync(destPath)) {
        const srcPath = join(bundledToolIconsDir, file);
        copyFileSync(srcPath, destPath);
      }
    }
  } catch {
    // Ignore errors — tool icons are optional enhancement
  }
}

// ============================================
// Server Mode Configuration
// ============================================

import { DEFAULT_SERVER_CONFIG, type ServerConfig } from './server-config.ts';
import { randomUUID } from 'crypto';

/**
 * Get the current server configuration.
 * Returns defaults if not yet configured.
 */
export function getServerConfig(): ServerConfig {
  const config = loadStoredConfig();
  return config?.serverConfig ?? { ...DEFAULT_SERVER_CONFIG };
}

/**
 * Persist server configuration.
 * Auto-generates a stable auth token on first enable if none exists.
 */
export function setServerConfig(serverConfig: ServerConfig): void {
  // Generate a stable token when first enabled (or if token is missing)
  if (serverConfig.enabled && !serverConfig.token) {
    serverConfig.token = randomUUID();
  }
  updateStoredConfig(config => {
    config.serverConfig = serverConfig;
  });
}
