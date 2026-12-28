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
 * last-good copy. The marker is compared against each piece of recovery
 * evidence INDIVIDUALLY (review round 2): a last-good copy or an anchor that
 * predates the marker is skipped even when newer evidence recovers — the
 * user asked for the reset, pre-reset remnants stay unrevived, and no newer
 * anchor can drag an older account's identity into the next account's list
 * on a shared machine. A `created` outcome under a readable marker is always
 * a deliberate reset (notes:'reset-marker') — unless it came from genuinely
 * ambiguous un-anchored directories, which is a refusal to guess, not a
 * reset (review round 3).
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
import type { StoredConfig, StoredConfigInitOutcome } from './storage.ts';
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
 * last-good copy). Consulted INSIDE initializeStoredConfigIfMissing's
 * transaction, BEFORE anything can mutate the evidence: it drives the
 * WSID-02 emptied-config self-heal and the desktop「工作区已重置」notice
 * (delivered via the renderer's `workspaces:recoveryTake` pull — the main
 * process parks the notice, the decision no longer probes here).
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
 * Timestamp of a readable deliberate-reset marker, or null when there is
 * none / it cannot prove a reset. Evidence is compared PER ITEM against this
 * timestamp (all-or-nothing guarding would let one newer anchor drag older
 * accounts' anchors back into the next account's workspace list on a shared
 * machine).
 */
function resetMarkerMs(): number | null {
  try {
    if (!existsSync(CONFIG_RESET_MARKER_FILE)) return null;
    const markerMs = Date.parse(readFileSync(CONFIG_RESET_MARKER_FILE, 'utf-8').trim());
    return Number.isFinite(markerMs) ? markerMs : null;
  } catch (error) {
    debug('[config-recovery] reset marker check failed:', error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * Whether this piece of reset evidence predates the deliberate-reset marker
 * (and is therefore skipped by recovery). `mtime <= markerMs` — the marker
 * is stamped BEFORE the remnants go away, so evidence written during the
 * reset itself counts as pre-reset. A null marker guards nothing.
 */
function predatesResetMarker(evidenceMs: number, markerMs: number | null): boolean {
  return markerMs !== null && evidenceMs <= markerMs;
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
 *
 * POO-579 review round 2 (per-evidence reset guard): a copy that predates
 * the deliberate-reset marker is SKIPPED (never used, never deleted) even
 * when newer evidence exists elsewhere — one newer anchor must not drag a
 * pre-reset account's copy back into the next account's workspace list.
 */
function recoverFromLastGoodCopy(resetMarker: number | null): StoredConfig | null {
  if (!existsSync(CONFIG_LAST_GOOD_FILE)) return null;
  try {
    if (predatesResetMarker(statSync(CONFIG_LAST_GOOD_FILE).mtimeMs, resetMarker)) {
      debug('[config-recovery] last-good copy predates the reset marker; skipping it');
      return null;
    }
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
function claimFromWorkspaceDataDirs(resetMarker: number | null): StoredConfigRecovery {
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
  let skippedByResetMarker = 0;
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
    // Review round 2 (per-evidence reset guard): each candidate is judged
    // against the reset marker ON ITS OWN timestamp — a newer anchor does not
    // drag pre-reset anchors along. Anchored candidates are judged by their
    // identity.json mtime; an un-anchored candidate by the directory's own
    // mtime (the same protection the previous all-or-nothing guard gave
    // anchor-less legacy directories after a logout).
    // Review round 3: the two stat calls sit inside their own try/catch —
    // an ENOENT race (dir removed between readdir and stat) or an EIO/EBUSY
    // hiccup must not crash the startup chain's config init. On failure the
    // timestamp is treated as unknown, which means "not provably pre-reset"
    // → the candidate stays in the claim scan (conservatively widening the
    // claim surface beats failing the boot).
    const identityPath = getWorkspaceIdentityPath(dirent.name);
    let evidenceMs: number | null = null;
    try {
      evidenceMs = existsSync(identityPath)
        ? statSync(identityPath).mtimeMs
        : statSync(join(WORKSPACES_DATA_DIR, dirent.name)).mtimeMs;
    } catch (error) {
      debug(`[config-recovery] could not stat ${dirent.name} for the reset guard; keeping it as a candidate:`, error instanceof Error ? error.message : error);
    }
    if (evidenceMs !== null && predatesResetMarker(evidenceMs, resetMarker)) {
      debug(`[config-recovery] skipping ${dirent.name}: predates the deliberate-reset marker`);
      skippedByResetMarker++;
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

  // Review round 2: when every piece of evidence was skipped because of the
  // deliberate-reset marker, keep the machine-readable reset diagnostic code
  // even though the outcome is still `created`.
  return {
    config: null,
    source: 'created',
    notes: skippedByResetMarker > 0
      ? 'reset-marker'
      : unanchoredDirNames.length > 1
        ? 'ambiguous-unanchored-dirs'
        : undefined,
  };
}

/**
 * The recovery entry point. Read-only against the user's data except for one
 * deliberate deletion: a last-good copy that fails to PARSE is removed (a
 * corrupt copy must not block anchor claiming forever). Never writes a new
 * config — see the StoredConfigRecovery doc.
 *
 * POO-579 review round 2: the deliberate-reset marker no longer gates
 * recovery all-or-nothing. EACH piece of evidence (the copy, each anchor) is
 * compared against the marker individually, so evidence written after the
 * reset recovers while pre-reset remnants stay unrevived — no matter what
 * mix of old and new exists on a shared machine.
 *
 * POO-579 review round 3: ANY `created` outcome under a readable reset
 * marker is a deliberate reset — stamped notes:'reset-marker' so
 * `deliberateReset` (and the desktop notice gate) fire even on machines
 * with NO id-shaped data directories at all (legacy upgrades, messaging
 * never configured, no workspace ever created — previously only a skipped
 * candidate set the note, so the「工作区已重置」toast misfired there). The
 * one exception is genuinely ambiguous un-anchored directories, which is a
 * refusal to guess rather than a reset; reset-marker outranks it whenever
 * the scan also skipped pre-reset candidates.
 */
export function recoverStoredConfig(): StoredConfigRecovery {
  const markerMs = resetMarkerMs();

  const fromBackup = recoverFromLastGoodCopy(markerMs);
  if (fromBackup) {
    return { config: fromBackup, source: 'recovered_backup' };
  }

  const claimed = claimFromWorkspaceDataDirs(markerMs);
  if (claimed.config) {
    return claimed;
  }
  if (markerMs !== null && claimed.notes !== 'ambiguous-unanchored-dirs') {
    return { ...claimed, notes: 'reset-marker' };
  }
  return claimed;
}

// ---------------------------------------------------------------------------
// POO-579 review 10 → review round 2: the desktop createInitialWindows
// recovery branch, extracted as a pure decision. Lives here (not in the
// Electron main) so the server-core auth-logout suite can compose it with
// the real init outcome in the same assertion.
//
// Input: how many workspaces the config now holds (AFTER the bootstrap's
// self-healing initialization) and that initialization's outcome
// (`instance.configInit`). Output: whether the default workspace is skipped
// and whether the「工作区已重置」notice must be parked for the renderer to
// pull via `workspaces:recoveryTake`.
//
// Rules (review 7 + review round 2):
// - The default workspace is skipped whenever entries exist — restored
//   identities land here regardless of whether an init action happened.
// - `initialized` gates only the TELLING: a brand-new identity created
//   DESPITE prior data traces on disk notifies (WSID-05/11); a genuine first
//   install (no traces) and an existing-but-empty config (user deleted all
//   workspaces) stay silent.
// - A DELIBERATE reset (logout / reset-app stamped the marker) NEVER
//   notifies: the user asked for the reset — a「nothing was deleted」toast
//   would contradict the logout confirmation's「all conversations will be
//   deleted」. `deliberateReset` is a typed outcome field, never derived
//   from the diagnostics-only `notes` string at the product-decision site.
// ---------------------------------------------------------------------------

export type WorkspaceStartupAction =
  | { kind: 'use-recovered' }
  | { kind: 'create-default'; notice: WorkspacesRecoveryNotice | null }

export function decideWorkspaceStartupAction(
  workspacesCount: number,
  configInit: StoredConfigInitOutcome,
): WorkspaceStartupAction {
  if (workspacesCount > 0) return { kind: 'use-recovered' }
  const notice: WorkspacesRecoveryNotice | null =
    configInit.initialized
    && !configInit.deliberateReset
    && configInit.source === 'created'
    && configInit.hadPriorData
      ? { source: 'created' }
      : null
  return { kind: 'create-default', notice }
}
