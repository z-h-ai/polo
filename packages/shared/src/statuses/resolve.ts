/**
 * Status Resolver (POO-525)
 *
 * Pure module — browser-safe (no node-only imports; the `t` translator is
 * injected, never imported). Two responsibilities:
 *
 * 1. The single source for the "system default status" table: which ids are
 *    the five built-in defaults, their shipped English labels and i18n keys.
 *    Only an UNRENAMED system default (id in the table, still flagged
 *    fixed/default, label still the shipped English one) renders the
 *    translated name — the renderer's `getStatusLabel` defers here, so the
 *    display rule lives in exactly one place.
 *
 * 2. `resolveTriggerStatus`: the automations tools pass `trigger.status`
 *    through verbatim and the model has no tool to look up status ids, so
 *    the ref may be a NAME the user spoke. Resolution order: exact id, then
 *    case/whitespace-insensitive label, then the LOCALIZED display name the
 *    user actually sees (「完成」 must reach `done`). A name shared by
 *    multiple distinct statuses refuses instead of silently picking the
 *    first; on failure the error lists the available statuses.
 */

import type { StatusConfig } from './types.ts';

/** A system default's shipped English label plus its translation key. */
export interface SystemStatusLabel {
  label: string;
  key: string;
}

/** id → shipped English label + i18n key (the UI's translation source). */
export const SYSTEM_STATUS_LABELS: Record<string, SystemStatusLabel> = {
  backlog: { label: 'Backlog', key: 'status.backlog' },
  todo: { label: 'Todo', key: 'status.todo' },
  'needs-review': { label: 'Needs Review', key: 'status.needs-review' },
  done: { label: 'Done', key: 'status.done' },
  cancelled: { label: 'Cancelled', key: 'status.cancelled' },
};

/** Structural minimum shared by StatusConfig and the renderer's SessionStatus. */
export interface StatusLike {
  id: string;
  label: string;
  isFixed?: boolean;
  isDefault?: boolean;
}

function systemEntryFor(status: StatusLike): SystemStatusLabel | undefined {
  return Object.hasOwn(SYSTEM_STATUS_LABELS, status.id) ? SYSTEM_STATUS_LABELS[status.id] : undefined;
}

/**
 * True only for an UNRENAMED system default: the id is one of the five
 * built-ins, the status is still flagged fixed/default, and the label is
 * still the shipped English one. Renamed defaults and custom statuses with
 * a system id keep their own text.
 */
export function isUnrenamedSystemStatus(status: StatusLike): boolean {
  const system = systemEntryFor(status);
  return system !== undefined
    && Boolean(status.isFixed || status.isDefault)
    && status.label === system.label;
}

/**
 * What the UI shows: the translated name for unrenamed system defaults,
 * otherwise the configured label (falling back to the id). Same rule as the
 * renderer's `getStatusLabel`, which is a thin wrapper over this.
 */
export function getStatusDisplayName(status: StatusLike, t: (key: string) => string): string {
  if (isUnrenamedSystemStatus(status)) {
    return t(systemEntryFor(status)!.key);
  }
  return status.label || status.id;
}

// ============================================================
// Trigger Status Resolution (POO-525)
// ============================================================

export type ResolveTriggerStatusResult =
  | { ok: true; statusId: string; matchedBy: 'id' | 'label' | 'localizedName' }
  | { ok: false; error: string };

/**
 * Resolve a trigger's status reference (POO-525) against the workspace's
 * configured statuses. Pure function — safe for the browser barrel.
 *
 * Resolution order:
 *   (a) exact id;
 *   (b) label, case/whitespace-insensitively;
 *   (c) localized display name (through `t`), case/whitespace-insensitively —
 *       what the user SEES in the UI (「积压」 for Backlog on a Chinese
 *       interface). A renamed system default no longer matches its old
 *       translation, because the display name follows the rename.
 *
 * Hardening: a name matching MULTIPLE distinct statuses refuses with a
 * dedicated message instead of silently picking the first — exactly one
 * distinct id must match.
 *
 * On failure the error lists the available statuses (`id（显示名）`, or just
 * `id` when the display name equals the id) so the model can pick the right
 * one on the next attempt; with no statuses at all it says 「（还没有状态）」.
 */
export function resolveTriggerStatus(
  statusRef: string,
  statuses: StatusConfig[],
  t: (key: string) => string,
): ResolveTriggerStatusResult {
  const ref = statusRef.trim();

  const byId = statuses.find(s => s.id === ref);
  if (byId) return { ok: true, statusId: byId.id, matchedBy: 'id' };

  const byLabel = statuses.filter(s => s.label.trim().toLowerCase() === ref.toLowerCase());
  if (byLabel.length > 0) {
    const ids = [...new Set(byLabel.map(s => s.id))];
    if (ids.length > 1) {
      return {
        ok: false,
        error: `有不止一个叫「${ref}」的状态，说不清是哪一个。请先把它们改成不同的名字`,
      };
    }
    return { ok: true, statusId: ids[0]!, matchedBy: 'label' };
  }

  const byDisplayName = statuses.filter(
    s => getStatusDisplayName(s, t).trim().toLowerCase() === ref.toLowerCase(),
  );
  if (byDisplayName.length > 0) {
    const ids = [...new Set(byDisplayName.map(s => s.id))];
    if (ids.length > 1) {
      return {
        ok: false,
        error: `有不止一个叫「${ref}」的状态，说不清是哪一个。请先把它们改成不同的名字`,
      };
    }
    return { ok: true, statusId: ids[0]!, matchedBy: 'localizedName' };
  }

  const availableList = statuses.length === 0
    ? '（还没有状态）'
    : statuses
      .map(s => {
        const displayName = getStatusDisplayName(s, t);
        return displayName === s.id ? s.id : `${s.id}（${displayName}）`;
      })
      .join('、');
  return {
    ok: false,
    error: `没有叫「${ref}」的状态。这个工作区里可用的状态：${availableList}`,
  };
}
