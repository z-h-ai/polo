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
 *    the LOCALIZED display name the user actually sees (「完成」 must reach
 *    `done`), and only when no display name matched the case/whitespace-
 *    insensitive raw label (「Done」 still reaches `done` on a Chinese UI).
 *    A name shared by multiple distinct statuses refuses instead of silently
 *    picking the first; on failure the error lists the available statuses.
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
 *   (b) LOCALIZED display name (through `t`), case/whitespace-insensitively —
 *       what the user SEES in the UI (「完成」 for Done on a Chinese
 *       interface). Display names go BEFORE raw labels: on the user's screen
 *       a custom status labelled "Done" and an unrenamed system Done are both
 *       "called Done", so a label-first pass would either mis-report an
 *       ambiguity (label text colliding with an unrelated system default) or
 *       silently prefer one of two statuses that display identically;
 *   (c) raw configured label, only when NO display name matched — a Chinese-
 *       UI user may still speak the English original (「Done」 → done).
 *
 * Hardening (POO-525 review, mirroring the label resolver):
 * - a name matching MULTIPLE distinct statuses refuses with the conflicting
 *   statuses listed (`id（显示名）`, or just `id` when the display name
 *   equals the id) instead of silently picking the first;
 * - statuses with an EMPTY/blank id — or a MISSING/non-string id, which
 *   reads as empty — join no matching layer and appear in no list; they
 *   cannot back a trigger. A name matched only by such a status gets a
 *   dedicated error (labels/resolve.ts:131-149 precedent);
 * - a status with a MISSING (undefined) or NON-STRING label (e.g. 123)
 *   never throws — the label layer treats it as unmatched, and the
 *   display-name text is coerced to a string before matching and listing
 *   (String(v ?? ''), falling back to the id when the label is absent);
 * - a blank ref fails with 「没有指定状态」 plus the available list (the
 *   facade never sends one, but the pure function stays robust).
 *
 * On failure the error lists the available statuses so the model can pick
 * the right one on the next attempt; with no statuses at all it says
 * 「（还没有状态）」.
 */
export function resolveTriggerStatus(
  statusRef: string,
  statuses: StatusConfig[],
  t: (key: string) => string,
): ResolveTriggerStatusResult {
  const ref = statusRef.trim();

  /** Text of a status's id: a MISSING or non-string id (broken config entry)
   * reads as empty — such statuses are treated exactly like empty-id ones
   * (no matching layer, no list) instead of crashing the resolution. */
  const idText = (s: StatusConfig): string => (typeof s.id === 'string' ? s.id : '');
  /** Text guard for display-name consumption: `getStatusDisplayName` follows
   * the UI rule (`label || id`) and may hand back a non-string truthy label
   * (e.g. 123) — coerce before trim/compare instead of throwing. */
  const asText = (v: unknown): string => (typeof v === 'string' ? v : String(v ?? ''));

  // An empty/blank id cannot back a trigger: excluded from every matching
  // layer and from every list. Kept aside so a name matching ONLY such a
  // status can get the dedicated no-usable-id error.
  const usable = statuses.filter(s => idText(s).trim() !== '');
  const noUsableId = statuses.filter(s => idText(s).trim() === '');

  const formatEntry = (s: StatusConfig): string => {
    const id = idText(s);
    const displayName = asText(getStatusDisplayName(s, t));
    return displayName === id ? id : `${id}（${displayName}）`;
  };
  const availableList = usable.length === 0
    ? '（还没有状态）'
    : usable.map(formatEntry).join('、');

  if (ref === '') {
    return { ok: false, error: `没有指定状态。这个工作区里可用的状态：${availableList}` };
  }

  const byId = usable.find(s => idText(s) === ref);
  if (byId) return { ok: true, statusId: idText(byId), matchedBy: 'id' };

  /** One name-matching layer over the usable statuses: exactly one distinct
   * id wins; more than one refuses with the conflicting statuses listed;
   * none passes to the next layer. */
  const matchLayer = (
    nameOf: (s: StatusConfig) => string,
    matchedBy: 'label' | 'localizedName',
  ): ResolveTriggerStatusResult | null => {
    const needle = ref.toLowerCase();
    const byName = usable.filter(s => nameOf(s).trim().toLowerCase() === needle);
    if (byName.length === 0) return null;
    const distinct: StatusConfig[] = [];
    for (const s of byName) {
      if (!distinct.some(d => idText(d) === idText(s))) distinct.push(s);
    }
    if (distinct.length > 1) {
      return {
        ok: false,
        error: `有不止一个叫「${ref}」的状态，说不清是哪一个：${distinct.map(formatEntry).join('、')}。请先向用户确认是哪一个，确认后用状态编号重试；或换一个只对应一个状态的说法`,
      };
    }
    return { ok: true, statusId: idText(distinct[0]!), matchedBy };
  };

  // (b) the localized display name the user actually sees.
  const byDisplayName = matchLayer(s => asText(getStatusDisplayName(s, t)), 'localizedName');
  if (byDisplayName) return byDisplayName;

  // (c) the raw configured label (missing label → unmatched, never throws).
  const byLabel = matchLayer(s => (typeof s.label === 'string' ? s.label : ''), 'label');
  if (byLabel) return byLabel;

  // The name matched ONLY an empty-id status — it cannot back a trigger.
  const excludedMatch = noUsableId.find(
    s => asText(getStatusDisplayName(s, t)).trim().toLowerCase() === ref.toLowerCase(),
  );
  if (excludedMatch) {
    return {
      ok: false,
      error: `状态「${asText(getStatusDisplayName(excludedMatch, t)).trim()}」还没有可用的编号，暂时不能用来设置触发任务`,
    };
  }

  return {
    ok: false,
    error: `没有叫「${ref}」的状态。这个工作区里可用的状态：${availableList}`,
  };
}
