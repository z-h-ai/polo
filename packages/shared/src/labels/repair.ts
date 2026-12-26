/**
 * Legacy Label ID Repair (POO-523)
 *
 * Labels created before POO-510 from non-English names got an EMPTY id: the
 * legacy slug rule kept only [a-z0-9], so e.g. 「已完成」 produced '' (and the
 * second such label '-2'). The empty id persists in labels/config.json and in
 * session headers as entries '' or ''::value — which no longer resolve to any
 * configured label.
 *
 * repairLegacyLabelIds() assigns the FIRST empty-id node a fresh stable id
 * (via generateLabelId, the same deterministic algorithm as createLabel) and
 * rewrites every session entry that references the empty id across BOTH
 * session stores — the personal {workspace}/sessions/ root AND every
 * {workspace}/project-sessions/{projectId}/sessions/ store — which is exactly
 * what the reverted POO-510 hot fix got wrong (it only scanned the personal
 * root, so project sessions were left dangling with no self-heal).
 *
 * Session rewrites are byte-surgical: only the labels array inside the FIRST
 * line (the session header) is replaced; lastUsedAt, message lines (including
 * ones that fail to parse) and every other header field stay byte-identical.
 * updateSessionMetadata is deliberately NOT used — it rewrites the whole file
 * (refreshes lastUsedAt, drops unparsable message lines).
 *
 * Ordering is crash-safe ON PURPOSE (LREPAIR-05): sessions are rewritten
 * BEFORE the config. If the process dies after the session writes but before
 * the config save, the next boot recomputes THE SAME new id (the algorithm is
 * deterministic and the config still holds the old tree) and finds the
 * sessions already migrated — a convergence no-op. Saving the config first
 * could instead leave sessions pointing at an id that exists nowhere.
 *
 * Failure atomicity (LREPAIR-02): if any session write fails, every session
 * already rewritten in this run is rolled back to its original bytes and the
 * config is NOT saved — no half-repaired workspace. The rollback itself is
 * best-effort: a session whose rollback write fails even after one retry
 * KEEPS the new id and is reported via RepairLegacyLabelIdsResult.
 * rollbackFailed.
 */

import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { loadLabelConfigReadOnly, saveLabelConfig } from './storage.ts';
import { flattenLabels, collectAllIds } from './tree.ts';
import { extractLabelId, parseLabelEntry, formatLabelEntry } from './values.ts';
import { generateLabelId } from './id.ts';
import { atomicWriteFileSync, safeJsonParse } from '../utils/files.ts';
import { debug } from '../utils/debug.ts';
import type { LabelConfig } from './types.ts';

export interface RepairLegacyLabelIdsResult {
  /** 1 when the first empty-id node was renamed and the config saved, 0 otherwise. */
  repaired: number;
  /** Sessions whose header labels were rewritten (0 when rolled back). */
  sessionsUpdated: number;
  /** false when a session read/write failed: config untouched, rewrites rolled back. */
  ok: boolean;
  /** Path of the session whose read/write failed (present only when ok=false). */
  failedSessionPath?: string;
  /**
   * Sessions whose rollback write failed even after one retry (present only
   * when ok=false and non-empty). Each such file KEEPS THE NEW id — its
   * original forward write had already succeeded — and the config is not
   * saved, so the deterministic next boot recomputes the same id and
   * converges. Callers must surface these paths.
   */
  rollbackFailed?: string[];
}

const NO_REPAIR: RepairLegacyLabelIdsResult = { repaired: 0, sessionsUpdated: 0, ok: true };

/**
 * Repair the legacy empty label id of one workspace. Idempotent: a workspace
 * whose config has no empty-id node is a ZERO-WRITE no-op — the config is
 * read through loadLabelConfigReadOnly, so no labels/config.json, no labels/
 * directory, and no session file is created or touched (LREPAIR-04/06).
 */
export function repairLegacyLabelIds(
  workspaceRootPath: string,
  /** Test seam only: the session write primitive (defaults to atomicWriteFileSync). */
  writeSessionFile: (path: string, data: Buffer) => void = atomicWriteFileSync,
): RepairLegacyLabelIdsResult {
  // READ-ONLY config access: never seeds defaults, never creates files.
  const config = loadLabelConfigReadOnly(workspaceRootPath);
  if (!config) return NO_REPAIR;

  // Tree order (flattenLabels' depth-first walk). Only the FIRST empty-id
  // node is repaired: empty-string session entries cannot be attributed to
  // one empty-id node over another. (The legacy uniqueness loop handed the
  // second Chinese-named label '-2'; those ids are not format-valid but still
  // match by exact id equality, and fixing them is out of scope — decision
  // recorded on POO-523.)
  const emptyNode = flattenLabels(config.labels).find(
    (node: LabelConfig) => node.id === '',
  );
  if (!emptyNode) return NO_REPAIR;

  // Deterministic new id (LREPAIR-05): the existing-id set comes from the
  // unchanged config, so an interrupted run recomputes the same id next boot.
  const existing = collectAllIds(config.labels);
  existing.delete('');
  const newId = generateLabelId(emptyNode.name, existing);

  // 1) Sessions first, config second (crash-safety rationale above).
  const rewritten: Array<{ path: string; original: Buffer }> = [];
  for (const sessionFile of listLegacySessionFiles(workspaceRootPath)) {
    let original: Buffer;
    try {
      original = readFileSync(sessionFile);
    } catch (error) {
      debug('[repairLegacyLabelIds] Cannot read session, failing:', sessionFile, error);
      return failRun(rewritten, sessionFile, writeSessionFile);
    }

    // First line only; UTF-8 multibyte sequences never contain 0x0a, so the
    // byte boundary is always a character boundary.
    const firstNewline = original.indexOf(0x0a);
    const headerEnd = firstNewline === -1 ? original.length : firstNewline;
    const rawHeader = original.toString('utf8', 0, headerEnd);

    let header: { labels?: unknown };
    try {
      // safeJsonParse (not bare JSON.parse): some editors prepend a UTF-8 BOM
      // to session files, which makes JSON.parse throw and would leave those
      // sessions permanently unrepaired. The BOM sits BEFORE the "labels"
      // needle, so the byte-surgical splice below preserves it.
      header = safeJsonParse(rawHeader) as { labels?: unknown };
    } catch {
      // Unparsable header: nothing to attribute or rewrite safely — skip.
      debug('[repairLegacyLabelIds] Skipping session with unparsable header:', sessionFile);
      continue;
    }
    if (
      !header
      || !Array.isArray(header.labels)
      || !header.labels.every(entry => typeof entry === 'string')
    ) {
      debug('[repairLegacyLabelIds] Skipping session without a valid labels array:', sessionFile);
      continue;
    }
    const labels = header.labels as string[];
    if (!labels.some(entry => extractLabelId(entry) === '')) continue; // already migrated

    const newLabels = labels.map(entry =>
      extractLabelId(entry) === ''
        ? formatLabelEntry(newId, parseLabelEntry(entry).rawValue)
        : entry,
    );
    const updated = Buffer.concat([
      Buffer.from(spliceHeaderLabelsLine(rawHeader, labels, newLabels), 'utf8'),
      original.subarray(headerEnd),
    ]);

    try {
      writeSessionFile(sessionFile, updated);
    } catch (error) {
      debug('[repairLegacyLabelIds] Failed to rewrite session, rolling back:', sessionFile, error);
      return failRun([...rewritten, { path: sessionFile, original }], sessionFile, writeSessionFile);
    }
    rewritten.push({ path: sessionFile, original });
  }

  // 2) Then the config (the rename becomes visible).
  emptyNode.id = newId;
  saveLabelConfig(workspaceRootPath, config);

  debug(
    '[repairLegacyLabelIds] Repaired empty label id',
    emptyNode.name,
    '→',
    newId,
    `(${rewritten.length} session(s) rewritten)`,
  );
  return { repaired: 1, sessionsUpdated: rewritten.length, ok: true };
}

/**
 * Enumerate every session.jsonl across BOTH stores: the personal
 * {workspace}/sessions/ root and every project store under
 * {workspace}/project-sessions/ (same aggregation loadSessionsFromDisk uses).
 */
function listLegacySessionFiles(workspaceRootPath: string): string[] {
  const roots = [join(workspaceRootPath, 'sessions')];
  // Dynamic require, same pattern as crud.ts, to avoid a static circular
  // dependency between the labels and sessions modules.
  const { listProjectSessionStoreRoots } = require('../sessions/session-storage.ts') as {
    listProjectSessionStoreRoots(workspaceRootPath: string): string[];
  };
  for (const projectRoot of listProjectSessionStoreRoots(workspaceRootPath)) {
    roots.push(join(projectRoot, 'sessions'));
  }

  const files: string[] = [];
  for (const root of roots) {
    let entries: Array<{ name: string; isDirectory(): boolean }>;
    try {
      if (!existsSync(root)) continue;
      entries = readdirSync(root, { withFileTypes: true });
    } catch (error) {
      debug('[repairLegacyLabelIds] Cannot list session store, skipping:', root, error);
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = join(root, entry.name, 'session.jsonl');
      if (existsSync(candidate)) files.push(candidate);
    }
  }
  return files;
}

/**
 * Replace ONLY the labels array inside the raw header line. The needle is the
 * exact canonical serialization of the parsed old labels — session headers are
 * written by JSON.stringify (writeSessionJsonl), so that byte span exists
 * verbatim; splicing it keeps every other byte of the line untouched
 * (LREPAIR-03). A file with non-canonical formatting (e.g. hand-edited)
 * falls back to re-serializing the parsed header, which is still
 * metadata-preserving.
 */
function spliceHeaderLabelsLine(rawHeader: string, oldLabels: string[], newLabels: string[]): string {
  const needle = '"labels":' + JSON.stringify(oldLabels);
  const start = rawHeader.indexOf(needle);
  if (start !== -1 && rawHeader.indexOf(needle, start + 1) === -1) {
    return rawHeader.slice(0, start)
      + '"labels":' + JSON.stringify(newLabels)
      + rawHeader.slice(start + needle.length);
  }
  // Fallback (non-canonical formatting): safeJsonParse too — a BOM-prefixed
  // header reaches here when its formatting is non-canonical, and a bare
  // JSON.parse would crash the whole run.
  const header = safeJsonParse(rawHeader) as Record<string, unknown>;
  header.labels = newLabels;
  return JSON.stringify(header);
}

/**
 * Roll every session rewritten in this run back to its original bytes, then
 * report failure WITHOUT saving the config (LREPAIR-02). A rollback write is
 * retried ONCE synchronously (atomicWriteFileSync already fsyncs); when it
 * fails both times (e.g. the directory stays unwritable) the file KEEPS THE
 * NEW id — its original forward write had already succeeded, so the rewritten
 * state is the only one on disk — and its path is collected in rollbackFailed
 * for the caller to surface. The id is deterministic, so once the write
 * condition clears the next boot recomputes the same id and converges.
 */
function failRun(
  rewritten: Array<{ path: string; original: Buffer }>,
  failedSessionPath: string,
  writeSessionFile: (path: string, data: Buffer) => void,
): RepairLegacyLabelIdsResult {
  const rollbackFailed: string[] = [];
  for (const { path, original } of rewritten) {
    let rolledBack = false;
    for (let attempt = 0; attempt < 2 && !rolledBack; attempt++) {
      try {
        writeSessionFile(path, original);
        rolledBack = true;
      } catch (error) {
        debug(
          attempt === 0
            ? '[repairLegacyLabelIds] Rollback write failed, retrying once:'
            : '[repairLegacyLabelIds] Rollback write failed again (file keeps the new id):',
          path,
          error,
        );
      }
    }
    if (!rolledBack) rollbackFailed.push(path);
  }
  const result: RepairLegacyLabelIdsResult = {
    repaired: 0,
    sessionsUpdated: 0,
    ok: false,
    failedSessionPath,
  };
  if (rollbackFailed.length > 0) result.rollbackFailed = rollbackFailed;
  return result;
}
