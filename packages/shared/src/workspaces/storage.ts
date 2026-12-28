/**
 * Workspace Storage
 *
 * CRUD operations for workspaces.
 * Workspaces can be stored anywhere on disk via rootPath.
 * Default location: ~/.polo-ai/workspaces/
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { CONFIG_DIR } from '../config/paths.ts';
import { WORKSPACES_DATA_DIR } from '../config/recovery.ts';
import { expandPath, toPortablePath } from '../utils/paths.ts';
import { atomicWriteFileSync, readJsonFileSync } from '../utils/files.ts';
import { getDefaultStatusConfig, saveStatusConfig, ensureDefaultIconFiles } from '../statuses/storage.ts';
import { getDefaultLabelConfig, saveLabelConfig } from '../labels/storage.ts';
import { loadConfigDefaults, loadStoredConfigReadonly, recordMigrationApplied } from '../config/storage.ts';
import { parsePermissionMode, DEFAULT_PERMISSION_MODE, DEFAULT_CYCLABLE_PERMISSION_MODES } from '../agent/mode-types.ts';
import { decodePermissionState, encodePermissionState } from '../sessions/permission-state-codec.ts';
import { debug } from '../utils/debug.ts';
import { normalizeThinkingLevel } from '../agent/thinking-levels.ts';
import type {
  WorkspaceConfig,
  CreateWorkspaceInput,
  LoadedWorkspace,
  WorkspaceSummary,
} from './types.ts';

// Follows the config root (POLO_AI_CONFIG_DIR for multi-instance dev) so an
// isolated instance never creates or scans workspaces under the real ~/.polo-ai.
// POO-579 review round 2: ONE definition of the value — recovery.ts owns it
// (this module already sits above config/storage, so importing the
// config/recovery leaf adds no cycle); kept re-exported under the historic
// name for existing consumers.
const DEFAULT_WORKSPACES_DIR = WORKSPACES_DATA_DIR;

// ============================================================
// Path Utilities
// ============================================================

/**
 * Get the default workspaces directory (~/.polo-ai/workspaces/)
 */
export function getDefaultWorkspacesDir(): string {
  return DEFAULT_WORKSPACES_DIR;
}

/**
 * Ensure default workspaces directory exists
 */
export function ensureDefaultWorkspacesDir(): void {
  if (!existsSync(DEFAULT_WORKSPACES_DIR)) {
    mkdirSync(DEFAULT_WORKSPACES_DIR, { recursive: true });
  }
}

/**
 * Get workspace root path from ID
 * @param workspaceId - Workspace ID
 * @returns Absolute path to workspace root in default location
 */
export function getWorkspacePath(workspaceId: string): string {
  return join(DEFAULT_WORKSPACES_DIR, workspaceId);
}

/**
 * Get path to workspace sources directory
 * @param rootPath - Absolute path to workspace root folder
 */
export function getWorkspaceSourcesPath(rootPath: string): string {
  return join(rootPath, 'sources');
}

/**
 * Get path to workspace sessions directory
 * @param rootPath - Absolute path to workspace root folder
 */
export function getWorkspaceSessionsPath(rootPath: string): string {
  return join(rootPath, 'sessions');
}

/**
 * Get path to workspace skills directory
 * @param rootPath - Absolute path to workspace root folder
 */
export function getWorkspaceSkillsPath(rootPath: string): string {
  return join(rootPath, 'skills');
}

// ============================================================
// Config Operations
// ============================================================

/**
 * Load workspace config.json from a workspace folder
 * @param rootPath - Absolute path to workspace root folder
 */
export function loadWorkspaceConfig(rootPath: string): WorkspaceConfig | null {
  const configPath = join(rootPath, 'config.json');
  if (!existsSync(configPath)) return null;

  try {
    const config = readJsonFileSync<WorkspaceConfig>(configPath);

    // Expand path variables in defaults for portability
    if (config.defaults?.workingDirectory) {
      config.defaults.workingDirectory = expandPath(config.defaults.workingDirectory);
    }

    // Compatibility: accept canonical or legacy permission mode names on read.
    // POO-565: a stored 'safe' decodes to the {ask, plan ON} gate.
    if (config.defaults && 'permissionMode' in config.defaults) {
      const decoded = decodePermissionState({ permissionMode: config.defaults.permissionMode });
      if (decoded) {
        config.defaults.permissionMode = decoded.permissionMode;
        config.defaults.planMode = decoded.planMode;
      } else {
        delete config.defaults.permissionMode;
        delete config.defaults.planMode;
      }
    }

    if (Array.isArray(config.defaults?.cyclablePermissionModes)) {
      const normalized = config.defaults.cyclablePermissionModes
        .map(mode => (typeof mode === 'string' ? parsePermissionMode(mode) : null))
        .filter((mode): mode is NonNullable<typeof mode> => !!mode)
        .filter((mode, index, arr) => arr.indexOf(mode) === index);

      config.defaults.cyclablePermissionModes = normalized.length >= 2
        ? normalized
        // POO-363 规则 01: fall back to the shared two-mode default cycle.
        : [...DEFAULT_CYCLABLE_PERMISSION_MODES];
    }

    if (config.defaults && 'thinkingLevel' in config.defaults) {
      // TODO: Remove legacy 'think' normalization after old persisted workspace configs
      // have realistically aged out across upgrades.
      config.defaults.thinkingLevel = normalizeThinkingLevel(config.defaults.thinkingLevel);
    }

    return config;
  } catch {
    return null;
  }
}

/**
 * Save workspace config.json to a workspace folder
 * @param rootPath - Absolute path to workspace root folder
 * @param config - Workspace config to persist
 * @param options - Optional overrides. `updatedAt` lets callers preserve the
 *   previous timestamp when the save is not a user-visible content change
 *   (POO-363 规则 04: the one-time permission-mode migration must keep the
 *   workspace's original updatedAt). Default remains `Date.now()`.
 */
export function saveWorkspaceConfig(
  rootPath: string,
  config: WorkspaceConfig,
  options?: { updatedAt?: number },
): void {
  if (!existsSync(rootPath)) {
    mkdirSync(rootPath, { recursive: true });
  }

  // Convert paths to portable form for cross-machine compatibility
  const storageConfig: WorkspaceConfig = {
    ...config,
    updatedAt: options?.updatedAt ?? Date.now(),
  };

  if (storageConfig.defaults?.workingDirectory) {
    storageConfig.defaults = {
      ...storageConfig.defaults,
      workingDirectory: toPortablePath(storageConfig.defaults.workingDirectory),
    };
  }

  // POO-565 review fix (P1-2): write the permission gate back in the DISK
  // encoding. loadWorkspaceConfig decodes a stored legacy 'safe' into the
  // runtime gate {ask, plan ON} in memory — saving that raw would store
  // permissionMode 'ask' (planMode dropped), and the NEXT load would decode
  // plan OFF: any settings-page save silently lost the workspace's plan
  // default. encodePermissionState maps ask+plan-ON back to the legacy
  // 'safe' spelling (see the codec's encoding table).
  if (storageConfig.defaults && 'permissionMode' in storageConfig.defaults) {
    const runtimeMode = storageConfig.defaults.permissionMode;
    if (runtimeMode) {
      const encoded = encodePermissionState({
        permissionMode: runtimeMode,
        planMode: storageConfig.defaults.planMode === true,
      });
      const { planMode: _droppedPlanMode, ...restDefaults } = storageConfig.defaults;
      // The codec's disk encoding re-enters the stored shape HERE — the legacy
      // 'safe' spelling is legal on disk only (this is the write boundary the
      // codec owns); the runtime WorkspaceDefaults type stays narrowed, hence
      // the boundary cast.
      storageConfig.defaults = {
        ...restDefaults,
        permissionMode: encoded.permissionMode,
        ...(encoded.planMode === true ? { planMode: true } : {}),
      } as typeof storageConfig.defaults;
    }
  }

  // Use atomic write to prevent corruption on crash/interrupt
  atomicWriteFileSync(join(rootPath, 'config.json'), JSON.stringify(storageConfig, null, 2));
}

// ============================================================
// Load Operations
// ============================================================

/**
 * Count subdirectories in a path
 */
function countSubdirs(dirPath: string): number {
  if (!existsSync(dirPath)) return 0;
  try {
    return readdirSync(dirPath, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
  } catch {
    return 0;
  }
}

/**
 * List subdirectory names in a path
 */
function listSubdirNames(dirPath: string): string[] {
  if (!existsSync(dirPath)) return [];
  try {
    return readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/**
 * Load workspace with summary info from a rootPath
 * @param rootPath - Absolute path to workspace root folder
 */
export function loadWorkspace(rootPath: string): LoadedWorkspace | null {
  const config = loadWorkspaceConfig(rootPath);
  if (!config) return null;

  // Ensure plugin manifest exists (migration for existing workspaces)
  ensurePluginManifest(rootPath, config.name);

  // Ensure skills directory exists (migration for existing workspaces)
  const skillsPath = getWorkspaceSkillsPath(rootPath);
  if (!existsSync(skillsPath)) {
    mkdirSync(skillsPath, { recursive: true });
  }

  return {
    config,
    sourceSlugs: listSubdirNames(getWorkspaceSourcesPath(rootPath)),
    sessionCount: countSubdirs(getWorkspaceSessionsPath(rootPath)),
  };
}

/**
 * Get workspace summary from a rootPath
 * @param rootPath - Absolute path to workspace root folder
 */
export function getWorkspaceSummary(rootPath: string): WorkspaceSummary | null {
  const config = loadWorkspaceConfig(rootPath);
  if (!config) return null;

  return {
    slug: config.slug,
    name: config.name,
    sourceCount: countSubdirs(getWorkspaceSourcesPath(rootPath)),
    sessionCount: countSubdirs(getWorkspaceSessionsPath(rootPath)),
    createdAt: config.createdAt,
    updatedAt: config.updatedAt,
  };
}

// ============================================================
// Create/Delete Operations
// ============================================================

/**
 * Generate URL-safe slug from name
 */
export function generateSlug(name: string): string {
  let slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 50);

  if (!slug) {
    slug = 'workspace';
  }

  return slug;
}

/**
 * Generate a unique folder path for a workspace by appending a numeric suffix
 * if the slug-based folder already exists.
 * E.g., "my-workspace", "my-workspace-2", "my-workspace-3", ...
 *
 * @param name - Display name to derive the slug from
 * @param baseDir - Parent directory where workspace folders live (e.g., ~/.polo-ai/workspaces/)
 * @returns Full path to a unique, non-existing folder
 */
export function generateUniqueWorkspacePath(name: string, baseDir: string): string {
  const slug = generateSlug(name);
  let candidate = join(baseDir, slug);

  if (!existsSync(candidate)) {
    return candidate;
  }

  // Append numeric suffix until we find a non-existing path
  let counter = 2;
  while (existsSync(join(baseDir, `${slug}-${counter}`))) {
    counter++;
  }

  return join(baseDir, `${slug}-${counter}`);
}

/**
 * Create workspace folder structure at a given path
 * @param rootPath - Absolute path where workspace folder will be created
 * @param name - Display name for the workspace
 * @param defaults - Optional default settings for new sessions
 * @returns The created WorkspaceConfig
 */
export function createWorkspaceAtPath(
  rootPath: string,
  name: string,
  defaults?: WorkspaceConfig['defaults']
): WorkspaceConfig {
  const now = Date.now();
  const slug = generateSlug(name);

  // Load global defaults from config-defaults.json
  const globalDefaults = loadConfigDefaults();

  // Merge global defaults with provided defaults
  // AI settings (model, thinkingLevel, defaultLlmConnection) are left undefined
  // so they fall back to app-level defaults
  const workspaceDefaults: WorkspaceConfig['defaults'] = {
    model: undefined,
    thinkingLevel: undefined,
    // defaultLlmConnection: undefined - falls back to app default
    permissionMode: globalDefaults.workspaceDefaults.permissionMode,
    cyclablePermissionModes: globalDefaults.workspaceDefaults.cyclablePermissionModes,
    enabledSourceSlugs: [],
    workingDirectory: undefined,
    ...defaults, // User-provided defaults override global defaults
  };

  const config: WorkspaceConfig = {
    id: `ws_${randomUUID().slice(0, 8)}`,
    name,
    slug,
    defaults: workspaceDefaults,
    localMcpServers: globalDefaults.workspaceDefaults.localMcpServers,
    createdAt: now,
    updatedAt: now,
  };

  // Create workspace directory structure
  mkdirSync(rootPath, { recursive: true });
  mkdirSync(getWorkspaceSourcesPath(rootPath), { recursive: true });
  mkdirSync(getWorkspaceSessionsPath(rootPath), { recursive: true });
  mkdirSync(getWorkspaceSkillsPath(rootPath), { recursive: true });

  // Save config
  saveWorkspaceConfig(rootPath, config);

  // Initialize status configuration with defaults
  saveStatusConfig(rootPath, getDefaultStatusConfig());
  ensureDefaultIconFiles(rootPath);

  // Initialize label configuration with defaults (two nested groups + valued labels)
  saveLabelConfig(rootPath, getDefaultLabelConfig());

  // Initialize plugin manifest for SDK integration (enables skills, commands, agents)
  ensurePluginManifest(rootPath, name);

  return config;
}

/**
 * Delete a workspace folder and all its contents
 * @param rootPath - Absolute path to workspace root folder
 */
export function deleteWorkspaceFolder(rootPath: string): boolean {
  if (!existsSync(rootPath)) return false;

  try {
    rmSync(rootPath, { recursive: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if a valid workspace exists at a path
 * @param rootPath - Absolute path to check
 */
export function isValidWorkspace(rootPath: string): boolean {
  return existsSync(join(rootPath, 'config.json'));
}

/**
 * Rename a workspace (updates config.json in the workspace folder)
 * @param rootPath - Absolute path to workspace root folder
 * @param newName - New display name
 */
export function renameWorkspaceFolder(rootPath: string, newName: string): boolean {
  const config = loadWorkspaceConfig(rootPath);
  if (!config) return false;

  config.name = newName.trim();
  saveWorkspaceConfig(rootPath, config);
  return true;
}

// ============================================================
// Auto-Discovery (for default workspace location)
// ============================================================

/**
 * Discover workspace folders in the default location that have valid config.json
 * Returns paths to valid workspaces found in ~/.polo-ai/workspaces/
 */
export function discoverWorkspacesInDefaultLocation(): string[] {
  const discovered: string[] = [];

  if (!existsSync(DEFAULT_WORKSPACES_DIR)) {
    return discovered;
  }

  try {
    const entries = readdirSync(DEFAULT_WORKSPACES_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const rootPath = join(DEFAULT_WORKSPACES_DIR, entry.name);
      if (isValidWorkspace(rootPath)) {
        discovered.push(rootPath);
      }
    }
  } catch {
    // Ignore errors scanning directory
  }

  return discovered;
}

// ============================================================
// One-time Workspace Defaults Migration (POO-363 规则 04)
// ============================================================

/** Prefix of the per-workspace marker stored in the global config's `migrationsApplied`. */
const WORKSPACE_PERMISSION_MODE_MARKER_PREFIX = 'workspace-permission-mode-default-allow-all:';

/** Per-workspace outcome of migrateWorkspacePermissionModeDefaults (rootPaths). */
export interface WorkspacePermissionModeMigrationSummary {
  /** Workspace rootPaths whose defaults were migrated and marker recorded this run. */
  migrated: string[];
  /**
   * Workspace rootPaths intentionally left untouched: marker already present,
   * or the workspace config could not be read / the folder is missing (no
   * marker written — retried next boot).
   */
  skipped: string[];
  /** Workspace rootPaths where an attempted save or marker write failed (no marker — retried next boot). */
  failed: string[];
}

/**
 * One-time migration of old workspace permission-mode defaults (POO-363 规则 04).
 *
 * For every known workspace (folders discovered in the default location plus
 * externally-registered workspaces from the global config, deduped by
 * rootPath), sets `defaults.permissionMode` to DEFAULT_PERMISSION_MODE and
 * `defaults.cyclablePermissionModes` to DEFAULT_CYCLABLE_PERMISSION_MODES —
 * preserving the workspace's original `updatedAt` — then records a
 * per-workspace marker in the global config. A recorded marker means the
 * workspace has been migrated once; any later user change to those fields
 * must stick (PMD-04).
 *
 * Failure semantics:
 * - Load failure / missing folder / save failure → no marker for that
 *   workspace, so it is retried on the next boot (PMD-08 / PMD-12).
 * - One bad workspace never stops the others, and this function never throws:
 *   it runs on the SessionManager startup path.
 *
 * Owned by the desktop/headless host (SessionManager.initialize default
 * profile); the CLI one-shot profile never calls it (PMD-11).
 */
export function migrateWorkspacePermissionModeDefaults(): WorkspacePermissionModeMigrationSummary {
  const summary: WorkspacePermissionModeMigrationSummary = {
    migrated: [],
    skipped: [],
    failed: [],
  };

  try {
    // Read-only snapshot of the global config: registered external workspaces
    // and the markers recorded so far. Never repairs or writes here — the
    // only writes are the per-workspace config saves and marker records below.
    const globalConfig = loadStoredConfigReadonly();
    const appliedMarkers = new Set(globalConfig?.migrationsApplied ?? []);

    const registeredIdByRootPath = new Map<string, string>();
    for (const workspace of globalConfig?.workspaces ?? []) {
      if (workspace.rootPath && workspace.id) {
        registeredIdByRootPath.set(workspace.rootPath, workspace.id);
      }
    }

    // Default-location discoveries first, then globally-registered external
    // workspaces; dedupe by rootPath (discovery covers the same folders).
    const rootPaths = [
      ...new Set([
        ...discoverWorkspacesInDefaultLocation(),
        ...registeredIdByRootPath.keys(),
      ]),
    ];

    for (const rootPath of rootPaths) {
      try {
        const config = loadWorkspaceConfig(rootPath);

        // Marker identity: the registered workspace id when the workspace is
        // registered (stable even if config.json becomes unreadable), else the
        // workspace config id, else the rootPath as a last resort.
        const registeredId = registeredIdByRootPath.get(rootPath);
        const marker = WORKSPACE_PERMISSION_MODE_MARKER_PREFIX
          + (registeredId ?? config?.id ?? rootPath);

        if (appliedMarkers.has(marker)) {
          summary.skipped.push(rootPath);
          continue;
        }

        if (!config) {
          // Missing folder (e.g. unmounted external drive) or corrupt/unreadable
          // config.json — log, leave unmarked, retry next boot (PMD-08/12).
          debug('[workspace-migration] Skipping unreadable workspace (will retry next boot):', rootPath);
          summary.skipped.push(rootPath);
          continue;
        }

        if (!config.defaults) {
          config.defaults = {};
        }

        const originalUpdatedAt = config.updatedAt;
        config.defaults.permissionMode = DEFAULT_PERMISSION_MODE;
        config.defaults.cyclablePermissionModes = [...DEFAULT_CYCLABLE_PERMISSION_MODES];

        try {
          // saveWorkspaceConfig stamps Date.now() by default; pass the original
          // timestamp so migration only changes the two default fields (PMD-15).
          saveWorkspaceConfig(rootPath, config, { updatedAt: originalUpdatedAt });
        } catch (error) {
          debug('[workspace-migration] Failed to save workspace config (will retry next boot):', rootPath, error instanceof Error ? error.message : error);
          summary.failed.push(rootPath);
          continue;
        }

        // Record the marker only after a successful save (成功一个记一个).
        // If recording fails (e.g. no readable global config yet), the values
        // are already correct and the retry next boot is a harmless no-op, but
        // the workspace stays unmarked — counted as failed, not migrated.
        if (!recordMigrationApplied(marker)) {
          debug('[workspace-migration] Failed to record migration marker (will retry next boot):', marker);
          summary.failed.push(rootPath);
          continue;
        }

        summary.migrated.push(rootPath);
      } catch (error) {
        // One broken workspace must never block the others (PMD-08).
        debug('[workspace-migration] Unexpected error migrating workspace (will retry next boot):', rootPath, error instanceof Error ? error.message : error);
        summary.failed.push(rootPath);
      }
    }
  } catch (error) {
    // Never propagate to the caller — this runs during startup.
    debug('[workspace-migration] Migration pass failed (non-fatal):', error instanceof Error ? error.message : error);
  }

  return summary;
}

// ============================================================
// Workspace Color Theme
// ============================================================

/**
 * Get the color theme setting for a workspace.
 * Returns undefined if workspace uses the app default.
 *
 * @param rootPath - Absolute path to workspace root folder
 * @returns Theme ID or undefined (inherit from app default)
 */
export function getWorkspaceColorTheme(rootPath: string): string | undefined {
  const config = loadWorkspaceConfig(rootPath);
  return config?.defaults?.colorTheme;
}

/**
 * Set the color theme for a workspace.
 * Pass undefined to clear and use app default.
 *
 * @param rootPath - Absolute path to workspace root folder
 * @param themeId - Preset theme ID or undefined to inherit
 */
export function setWorkspaceColorTheme(rootPath: string, themeId: string | undefined): void {
  const config = loadWorkspaceConfig(rootPath);
  if (!config) return;

  // Validate theme ID if provided (skip for undefined = inherit default)
  // Only allow alphanumeric characters, hyphens, and underscores (max 64 chars)
  if (themeId && themeId !== 'default') {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(themeId)) {
      console.warn(`[workspace-storage] Invalid theme ID rejected: ${themeId}`);
      return;
    }
  }

  // Initialize defaults if not present
  if (!config.defaults) {
    config.defaults = {};
  }

  if (themeId) {
    config.defaults.colorTheme = themeId;
  } else {
    delete config.defaults.colorTheme;
  }

  saveWorkspaceConfig(rootPath, config);
}

// ============================================================
// Local MCP Configuration
// ============================================================

/**
 * Check if local (stdio) MCP servers are enabled for a workspace.
 * Resolution order: ENV (POLO_AI_LOCAL_MCP_ENABLED) > workspace config > default (true)
 *
 * @param rootPath - Absolute path to workspace root folder
 * @returns true if local MCP servers should be enabled
 */
export function isLocalMcpEnabled(rootPath: string): boolean {
  // 1. Environment variable override (highest priority)
  const envValue = process.env.POLO_AI_LOCAL_MCP_ENABLED;
  if (envValue !== undefined) {
    return envValue.toLowerCase() === 'true';
  }

  // 2. Workspace config
  const config = loadWorkspaceConfig(rootPath);
  if (config?.localMcpServers?.enabled !== undefined) {
    return config.localMcpServers.enabled;
  }

  // 3. Default: enabled
  return true;
}

// ============================================================
// Exports
// ============================================================

// ============================================================
// Plugin Manifest (for SDK plugin integration)
// ============================================================

/**
 * Ensure workspace has a .claude-plugin/plugin.json manifest.
 * This allows the workspace to be loaded as an SDK plugin,
 * enabling skills, commands, and agents from the workspace.
 *
 * @param rootPath - Absolute path to workspace root folder
 * @param workspaceName - Display name for the workspace (used in plugin name)
 */
export function ensurePluginManifest(rootPath: string, workspaceName: string): void {
  const pluginDir = join(rootPath, '.claude-plugin');
  const manifestPath = join(pluginDir, 'plugin.json');

  if (existsSync(manifestPath)) return;

  // Create .claude-plugin directory
  if (!existsSync(pluginDir)) {
    mkdirSync(pluginDir, { recursive: true });
  }

  // Create minimal plugin manifest
  const manifest = {
    name: `polo-ai-workspace-${workspaceName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    version: '1.0.0',
  };

  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

export { CONFIG_DIR, DEFAULT_WORKSPACES_DIR, WORKSPACES_DATA_DIR };
