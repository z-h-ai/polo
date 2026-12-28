/**
 * POO-579 U2 — workspace identity self-healing (config-recovery core).
 *
 * What it answers: `config.json` could not be read (missing / corrupt /
 * `workspaces` not an array). The old behavior minted a NEW identity right
 * away (`initializeStoredConfigIfMissing` wrote the `initial` config), which
 * silently orphaned every session and messaging binding under the previous
 * global workspace UUIDs. This module implements the product-agreed recovery
 * order instead (WSID-01..04, 09):
 *
 *   1. restore the last-good copy (`config.last-good.json`, kept fresh by
 *      every successful config write — see writeConfigUnlocked);
 *   2. otherwise CLAIM the workspace data that still exists on this machine:
 *      `<CONFIG_DIR>/workspaces/<UUID>/` directories (their name IS the old
 *      global workspace id, so a claimed id automatically brings the
 *      messaging bindings under `<CONFIG_DIR>/workspaces/<UUID>/messaging`
 *      back). Directories with an `identity.json` anchor (written by
 *      addWorkspace since this card) restore as-is; a SINGLE legacy directory
 *      without an anchor is claimed as the default workspace (its id/name
 *      are unrecoverable, so the default name/path are used — 宁可认领默认，
 *      不猜一个假身份). Multiple anchor-less directories are NOT claimed —
 *      nothing to.anchor them to a specific identity, so a fresh start is
 *      more honest than a guess;
 *   3. otherwise report `created`: the caller goes through the normal
 *      first-run path. This function never writes a new config itself.
 *
 * Deliberate resets (logout / reset-app) must not be undone by old data:
 * `clearAllConfig` stamps `<CONFIG_DIR>/.config-reset-at` and deletes the
 * last-good copy. When that marker is present and EVERY recovery evidence
 * (the copy, the identity anchors) predates it, recovery is skipped and the
 * outcome is `created` — the user asked for the reset, old remnants stay
 * unrevived.
 *
 * Outcomes land in the diagnostic log as `config_recovered { source }`
 * (written by the caller in storage.ts; the whitelist entry came with U0)
 * and, for the desktop `created`-despite-data case, as a「工作区已重置」
 * notice the main process parks until the renderer PULLS it via the
 * `workspaces:recoveryTake` invoke (review 2: push/retimer delivery raced
 * slow renderer boots and lost the notice; pull is at-least-once by
 * construction). Silent recoveries (`recovered_backup`, `claimed_*`)
 * never disturb the user.
 *
 * Dependency direction: this module is imported BY config/storage.ts, so it
 * must not import config/storage.ts at runtime (the StoredConfig type comes
 * in as a type-only, erased import). The last-good copy path constant lives
 * here for the same reason — storage.ts imports it back.
 */

import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'fs';
import type { Dirent } from 'fs';
import { join } from 'path';
import { CONFIG_DIR } from './paths.ts';
import { expandPath } from '../utils/paths.ts';
import { readJsonFileSync } from '../utils/files.ts';
import { extractWorkspaceSlugFromPath } from '../utils/workspace-slug.ts';
import { debug } from '../utils/debug.ts';
import type { Workspace } from '@polo-ai/core/types';
import type { StoredConfig } from './storage.ts';
// POO-579 review 8: the closed source vocabulary is OWNED by the protocol
// (single wire-format source of truth); this module derives its type from it.
// Type-only import — erased at runtime, so no config → protocol module cycle.
import type { WorkspacesRecoveryNotice } from '../protocol/events.ts';

/** Last-known-good copy of config.json, refreshed by every successful write. */
export const CONFIG_LAST_GOOD_FILE = join(CONFIG_DIR, 'config.last-good.json');

/** ClearAllConfig stamps this ISO timestamp so a deliberate reset is not undone. */
export const CONFIG_RESET_MARKER_FILE = join(CONFIG_DIR, '.config-reset-at');

/** Where per-workspace DATA directories live (messaging, plans, identity anchor). */
export const WORKSPACES_DATA_DIR = join(CONFIG_DIR, 'workspaces');

/**
 * The default workspace FOLDER is a rootPath that lives INSIDE the data dir
 * (`<CONFIG_DIR>/workspaces/my-workspace` — see createInitialWindows /
 * getDefaultWorkspacesDir). It is workspace CONTENT, not identity data, so
 * the claim scan below must skip it. Computed here instead of importing
 * workspaces/storage (which already imports config/storage — no new cycle).
 *
 * POO-579 review 8: the folder-name literal is exported so the desktop
 * startup chain (createInitialWindows) and this scan share ONE constant.
 */
export const DEFAULT_WORKSPACE_FOLDER_NAME = 'my-workspace';
const DEFAULT_WORKSPACE_ROOT_PATH = join(WORKSPACES_DATA_DIR, DEFAULT_WORKSPACE_FOLDER_NAME);

/**
 * Name used when claiming an un-anchored legacy data directory (name
 * unrecoverable) — and the name the desktop first-run default workspace is
 * created with (review 8: one shared literal).
 */
export const DEFAULT_WORKSPACE_NAME = 'My Workspace';

/**
 * POO-579 review 5: a workspace data-directory CANDIDATE is named after the
 * global workspace id — the same 8-4-4-4-12 hex shape generateWorkspaceId
 * mints. Anything else under `<CONFIG_DIR>/workspaces/` is not an identity
 * data dir (the default workspace FOLDER `my-workspace`, user-created
 * folders, stray files) and must never enter the claim scan.
 */
const WORKSPACE_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WorkspacesRecoverySource = WorkspacesRecoveryNotice['source'];

/**
 * Identity anchor written by addWorkspace next to the workspace's data
 * directory (`<CONFIG_DIR>/workspaces/<UUID>/identity.json`). This is the
 * machine-readable proof of which identity a data directory belonged to.
 * `id` mirrors the directory name; the directory name is authoritative for
 * messaging binding, so a reader may safely ignore a mismatching stored id.
 */
export interface WorkspaceIdentity {
  id: string;
  name: string;
  /** Portable form (~ prefix), same convention as config.json. */
  rootPath: string;
  slug: string;
  createdAt: number;
}

export interface StoredConfigRecovery {
  /**
   * The recovered config, or null when nothing was recoverable. Null +
   * `source: 'created'` means the caller runs its normal first-run path
   * (initializeStoredConfigIfMissing writes `initial`); this function never
   * mints a new identity itself.
   */
  config: StoredConfig | null;
  source: WorkspacesRecoverySource;
  /** Optional machine token explaining a `created` outcome (diagnostics only). */
  notes?: string;
}

/** Path of a workspace's identity anchor file. */
export function getWorkspaceIdentityPath(workspaceId: string): string {
  return join(WORKSPACES_DATA_DIR, workspaceId, 'identity.json');
}

/**
 * Whether this machine holds ANY prior workspace data (data directories or a
 * last-good copy). The desktop startup chain consults this BEFORE calling
 * initializeStoredConfigIfMissing to distinguish a genuine first install
 * (no notice) from「有数据痕迹却走到 created」(push the reset notice).
 */
export function workspaceDataTracesExist(): boolean {
  try {
    if (existsSync(CONFIG_LAST_GOOD_FILE)) return true;
    if (!existsSync(WORKSPACES_DATA_DIR)) return false;
    return readdirSync(WORKSPACES_DATA_DIR).length > 0;
  } catch (error) {
    debug('[config-recovery] traces probe failed:', error instanceof Error ? error.message : error);
    return false;
  }
}

/**
 * True when a deliberate reset marker guards all the evidence this module
 * could recover from: every existing last-good copy / identity anchor is not
 * newer than the marker. No evidence at all also counts as guarded (the
 * reset deleted it). An unreadable marker is treated as absent — it cannot
 * prove a reset, and recovery failing open here only risks restoring data
 * the user still sees on disk.
 */
function resetMarkerGuardsAllEvidence(): boolean {
  try {
    if (!existsSync(CONFIG_RESET_MARKER_FILE)) return false;
    const markerMs = Date.parse(readFileSync(CONFIG_RESET_MARKER_FILE, 'utf-8').trim());
    if (!Number.isFinite(markerMs)) return false;

    const evidenceTimes: number[] = [];
    if (existsSync(CONFIG_LAST_GOOD_FILE)) {
      evidenceTimes.push(statSync(CONFIG_LAST_GOOD_FILE).mtimeMs);
    }
    if (existsSync(WORKSPACES_DATA_DIR)) {
      for (const dirent of readdirSync(WORKSPACES_DATA_DIR, { withFileTypes: true })) {
        if (!dirent.isDirectory() || !WORKSPACE_ID_SHAPE.test(dirent.name)) continue;
        const identityPath = getWorkspaceIdentityPath(dirent.name);
        if (existsSync(identityPath)) {
          evidenceTimes.push(statSync(identityPath).mtimeMs);
        }
      }
    }
    if (evidenceTimes.length === 0) return true;
    return evidenceTimes.every(time => time <= markerMs);
  } catch (error) {
    debug('[config-recovery] reset marker check failed:', error instanceof Error ? error.message : error);
    return false;
  }
}

/** Same read hygiene loadStoredConfigFromDisk applies (paths, active fallback). */
function hydrateRecoveredConfig(config: StoredConfig): StoredConfig {
  for (const workspace of config.workspaces) {
    if (workspace && typeof workspace.rootPath === 'string') {
      workspace.rootPath = expandPath(workspace.rootPath);
    }
  }
  if (!config.workspaces.some(workspace => workspace?.id === config.activeWorkspaceId)) {
    config.activeWorkspaceId = config.workspaces[0]?.id ?? null;
  }
  return config;
}

/**
 * Step 1: restore the last-good copy. A copy that parses but carries an
 * incomplete structure still counts (恢复后由现有修复链处理), except a
 * parsed-but-EMPTY workspaces list — that is not a recoverable identity
 * (review 7): returning it as `recovered_backup` would misreport a fresh
 * start as a restore, so null flows on to anchor claiming / creation.
 *
 * POO-579 review 4: only a copy that fails to PARSE (SyntaxError) is deleted
 * — a corrupt copy must not block anchor claiming forever. Transient read
 * errors (EACCES / EBUSY / …) KEEP the copy: the next boot's self-rescue
 * should get another chance at it instead of losing the evidence.
 */
function recoverFromLastGoodCopy(): StoredConfig | null {
  if (!existsSync(CONFIG_LAST_GOOD_FILE)) return null;
  try {
    const backup = readJsonFileSync<StoredConfig>(CONFIG_LAST_GOOD_FILE);
    if (!backup || typeof backup !== 'object' || !Array.isArray(backup.workspaces)) {
      debug('[config-recovery] last-good copy has no workspaces array; ignoring it');
      return null;
    }
    if (backup.workspaces.length === 0) {
      debug('[config-recovery] last-good copy carries no workspaces; not a recoverable identity');
      return null;
    }
    debug('[config-recovery] recovered config from last-good copy');
    return hydrateRecoveredConfig(backup);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      // Transient read failure (permissions, EBUSY, …) — keep the evidence.
      debug('[config-recovery] last-good copy unreadable (kept for a later boot):', error instanceof Error ? error.message : error);
      return null;
    }
    debug('[config-recovery] dropping unparsable last-good copy:', error instanceof Error ? error.message : error);
    try {
      rmSync(CONFIG_LAST_GOOD_FILE, { force: true });
    } catch {
      // Best-effort; the next boot will try again.
    }
    return null;
  }
}

/** Parse one identity anchor; null when the file is absent or not a complete entry. */
function readIdentityAnchor(workspaceId: string): WorkspaceIdentity | null {
  const identityPath = getWorkspaceIdentityPath(workspaceId);
  if (!existsSync(identityPath)) return null;
  try {
    const identity = readJsonFileSync<Partial<WorkspaceIdentity>>(identityPath);
    if (
      !identity
      || typeof identity !== 'object'
      || typeof identity.name !== 'string' || identity.name.length === 0
      || typeof identity.rootPath !== 'string' || identity.rootPath.length === 0
    ) {
      debug(`[config-recovery] incomplete identity anchor in ${workspaceId}; treating as un-anchored`);
      return null;
    }
    return {
      // The data directory name IS the messaging namespace; it wins over any
      // stored id so a claimed id always brings its bindings back.
      id: workspaceId,
      name: identity.name,
      rootPath: identity.rootPath,
      slug: typeof identity.slug === 'string' && identity.slug.length > 0
        ? identity.slug
        : extractWorkspaceSlugFromPath(expandPath(identity.rootPath), workspaceId),
      createdAt: typeof identity.createdAt === 'number' ? identity.createdAt : Date.now(),
    };
  } catch (error) {
    debug(`[config-recovery] unreadable identity anchor in ${workspaceId}:`, error instanceof Error ? error.message : error);
    return null;
  }
}

function identityToWorkspace(identity: WorkspaceIdentity): Workspace {
  const rootPath = expandPath(identity.rootPath);
  return {
    id: identity.id,
    name: identity.name,
    slug: identity.slug || extractWorkspaceSlugFromPath(rootPath, identity.id),
    rootPath,
    createdAt: identity.createdAt,
  };
}

/**
 * Step 2: claim the workspace data directories. Anchored directories win;
 * a lone un-anchored legacy directory is claimed as the default workspace;
 * several un-anchored directories are left unclaimed (no way to know which
 * identity each belonged to — a guess would silently merge two users'
 * histories into one workspace).
 */
function claimFromWorkspaceDataDirs(): StoredConfigRecovery {
  let dirents: Dirent[];
  try {
    if (!existsSync(WORKSPACES_DATA_DIR)) return { config: null, source: 'created' };
    dirents = readdirSync(WORKSPACES_DATA_DIR, { withFileTypes: true });
  } catch (error) {
    debug('[config-recovery] data dir scan failed:', error instanceof Error ? error.message : error);
    return { config: null, source: 'created' };
  }

  const anchored: Workspace[] = [];
  const unanchoredDirNames: string[] = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    // Review 5: only directories named after a generateWorkspaceId-shaped id
    // (8-4-4-4-12 hex) are identity data directories at all. Everything else
    // — the default workspace FOLDER (my-workspace), user-created folders,
    // stray files — is workspace content, not a claim candidate.
    if (!WORKSPACE_ID_SHAPE.test(dirent.name)) continue;
    // Review 5: a directory that carries its own config.json is a user
    // workspace ROOT FOLDER dropped under the data dir (folder configs live
    // at <rootPath>/config.json), not an identity data directory — skip it.
    if (existsSync(join(WORKSPACES_DATA_DIR, dirent.name, 'config.json'))) {
      debug(`[config-recovery] skipping ${dirent.name}: carries its own config.json (workspace folder, not a data dir)`);
      continue;
    }
    const identity = readIdentityAnchor(dirent.name);
    if (identity) {
      anchored.push(identityToWorkspace(identity));
    } else {
      unanchoredDirNames.push(dirent.name);
    }
  }

  if (anchored.length > 0) {
    // Anchored candidates win; un-anchored leftovers stay unclaimed.
    const seenRootPaths = new Set<string>();
    const workspaces = anchored.filter(workspace => {
      if (seenRootPaths.has(workspace.rootPath)) return false;
      seenRootPaths.add(workspace.rootPath);
      return true;
    });
    debug(`[config-recovery] claimed ${workspaces.length} anchored workspace(s)`);
    return {
      config: {
        workspaces,
        activeWorkspaceId: workspaces[0]!.id,
        activeSessionId: null,
      },
      source: 'claimed_anchors',
    };
  }

  if (unanchoredDirNames.length === 1) {
    const id = unanchoredDirNames[0]!;
    debug(`[config-recovery] claiming lone un-anchored data dir as the default workspace (${id})`);
    return {
      config: {
        workspaces: [
          {
            id,
            name: DEFAULT_WORKSPACE_NAME,
            slug: extractWorkspaceSlugFromPath(DEFAULT_WORKSPACE_ROOT_PATH, id),
            rootPath: DEFAULT_WORKSPACE_ROOT_PATH,
            createdAt: Date.now(),
          },
        ],
        activeWorkspaceId: id,
        activeSessionId: null,
      },
      source: 'claimed_unique',
      notes: 'lone-unanchored-data-dir',
    };
  }

  return { config: null, source: 'created', notes: unanchoredDirNames.length > 1 ? 'ambiguous-unanchored-dirs' : undefined };
}

/**
 * The recovery entry point. Read-only against the user's data except for one
 * deliberate deletion: a last-good copy that fails to PARSE is removed (a
 * corrupt copy must not block anchor claiming forever). Never writes a new
 * config — see the StoredConfigRecovery doc.
 */
export function recoverStoredConfig(): StoredConfigRecovery {
  if (resetMarkerGuardsAllEvidence()) {
    debug('[config-recovery] deliberate reset marker guards all evidence; skipping recovery');
    return { config: null, source: 'created', notes: 'reset-marker' };
  }

  const fromBackup = recoverFromLastGoodCopy();
  if (fromBackup) {
    return { config: fromBackup, source: 'recovered_backup' };
  }

  return claimFromWorkspaceDataDirs();
}
