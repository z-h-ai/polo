/**
 * Legacy Label ID Repair (POO-510)
 *
 * Labels created before POO-510 from non-English names got an EMPTY id: the
 * legacy slug rule kept only [a-z0-9], so e.g. 「已完成」 produced '' and the
 * second such label produced '-2'. Both persist in labels/config.json and in
 * session headers (entries are '' or ''::value for the '' id).
 *
 * repairLegacyLabelIds() assigns the FIRST empty-id node a fresh stable id
 * (via generateLabelId, same algorithm as createLabel) and rewrites every
 * session entry that references the empty id, preserving any ::value part.
 *
 * Ordering is crash-safe ON PURPOSE: sessions are rewritten BEFORE the
 * config. If the process dies after the session writes but before
 * saveLabelConfig, the next boot recomputes THE SAME new id (the algorithm
 * is deterministic and the config still holds the old tree) and redoes the
 * work — writing the config first could instead leave sessions pointing at
 * an id that no longer exists anywhere.
 */

import { loadLabelConfig, saveLabelConfig } from './storage.ts';
import { flattenLabels, collectAllIds } from './tree.ts';
import { extractLabelId, parseLabelEntry, formatLabelEntry } from './values.ts';
import { generateLabelId } from './id.ts';
import type { LabelConfig } from './types.ts';

export interface RepairLegacyLabelIdsResult {
  /** 1 when the first empty-id node was renamed, 0 otherwise. */
  repaired: number;
  /** Sessions whose label entries were rewritten. */
  sessionsUpdated: number;
}

export async function repairLegacyLabelIds(
  workspaceRootPath: string,
): Promise<RepairLegacyLabelIdsResult> {
  const config = loadLabelConfig(workspaceRootPath);

  // Tree order (root layer first, then each node's children — exactly
  // flattenLabels' depth-first walk). No empty id → nothing to do, and we
  // must not write ANY file (keeps the no-op run a true no-op).
  const emptyNode = flattenLabels(config.labels).find((node: LabelConfig) => node.id === '');
  if (!emptyNode) {
    return { repaired: 0, sessionsUpdated: 0 };
  }

  // Only the FIRST empty-id node is repaired. Further empty-id nodes stay
  // untouched: sessions carrying an empty-string entry cannot be attributed
  // to one empty-id node vs another, so renaming more than one would guess
  // which entries belong where. In practice a workspace only ever has ONE —
  // the legacy uniqueness loop handed the second Chinese-named label '-2'.
  // ('-2' and friends are ids the old collision loop bumped out of an EMPTY
  // base. They are NOT format-valid — isValidLabelIdFormat('-2') is false,
  // the first character is '-' — but session entries still match them by
  // exact id equality, so they keep resolving. This hot fix deliberately
  // leaves them alone.)
  const existing = collectAllIds(config.labels);
  existing.delete('');
  const newId = generateLabelId(emptyNode.name, existing);

  // Dynamic require, same pattern as crud.ts, to avoid a static circular
  // dependency between the labels and sessions modules.
  const { listSessions, updateSessionMetadata } = require('../sessions/storage.ts') as {
    listSessions(workspaceRootPath: string): import('../sessions/types.ts').SessionMetadata[];
    updateSessionMetadata(
      workspaceRootPath: string,
      sessionId: string,
      updates: { labels?: string[] },
    ): Promise<void>;
  };

  // 1) Sessions first, config second (crash-safety rationale above).
  let sessionsUpdated = 0;
  for (const session of listSessions(workspaceRootPath)) {
    if (!session.labels || !session.labels.some(entry => extractLabelId(entry) === '')) {
      continue;
    }
    const updatedLabels = session.labels.map(entry => {
      if (extractLabelId(entry) !== '') return entry;
      const { rawValue } = parseLabelEntry(entry);
      // No value → bare new id; ''::v → newId::v.
      return formatLabelEntry(newId, rawValue);
    });
    await updateSessionMetadata(workspaceRootPath, session.id, { labels: updatedLabels });
    sessionsUpdated++;
  }

  // 2) Then the config (the rename becomes visible).
  emptyNode.id = newId;
  saveLabelConfig(workspaceRootPath, config);

  return { repaired: 1, sessionsUpdated };
}
