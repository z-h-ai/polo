/**
 * Session Label Resolver
 *
 * Pure resolver used by set_session_labels (and anywhere else that needs to
 * validate user-supplied label strings against the workspace's configured
 * label tree).
 *
 * Accepts plain IDs (`"bug"`), display names (`"Bug"`), and valued entries
 * (`"priority::3"`, `"due::2026-01-30"`). Preserves the original value part
 * verbatim so downstream storage can parse it via `parseLabelEntry()`.
 *
 * Validation rules:
 *   1. Base ID must match a configured label by ID or case-insensitive name.
 *   2. Valued input (`id::value`) is only accepted when the matched label
 *      has `valueType` configured — boolean labels refuse values outright.
 *   3. When `valueType` is set, the raw value is checked against that type
 *      via `validateLabelValue()` (strict: `"priority::high"` fails on
 *      `valueType: number`).
 *
 * Rejections come with a per-entry `reason` string so the handler can
 * surface a clear message to the caller.
 */

import type { LabelConfig } from './types.ts';
import { flattenLabels } from './tree.ts';
import { parseLabelEntry, validateLabelValue } from './values.ts';

export interface ResolveLabelsResult {
  /** Canonical label entries ready for storage (ID form, preserving `::value`). */
  resolved: string[];
  /** Inputs that couldn't be resolved. */
  unknown: string[];
  /** All valid label IDs — included in error messages. */
  available: string[];
  /** Per-input explanation keyed by the original input string. */
  reasons: Record<string, string>;
}

export function resolveSessionLabels(
  inputs: string[],
  labels: LabelConfig[],
): ResolveLabelsResult {
  const flat = flattenLabels(labels);
  const available = flat.map(l => l.id);
  const resolved: string[] = [];
  const unknown: string[] = [];
  const reasons: Record<string, string> = {};

  for (const input of inputs) {
    const { id: baseId, rawValue } = parseLabelEntry(input);
    const hasValue = rawValue !== undefined;

    const match =
      flat.find(l => l.id === baseId) ??
      flat.find(l => l.name.toLowerCase() === baseId.toLowerCase());

    if (!match) {
      unknown.push(input);
      reasons[input] = hasValue
        ? `label "${baseId}" is not configured`
        : `unknown label`;
      continue;
    }

    if (hasValue && !match.valueType) {
      unknown.push(input);
      reasons[input] = `label "${match.id}" doesn't accept a value (no valueType configured)`;
      continue;
    }

    if (hasValue && match.valueType && !validateLabelValue(rawValue!, match.valueType)) {
      unknown.push(input);
      reasons[input] = `label "${match.id}" expects a ${match.valueType} value, got "${rawValue}"`;
      continue;
    }

    resolved.push(hasValue ? `${match.id}::${rawValue}` : match.id);
  }

  return { resolved, unknown, available, reasons };
}

// ============================================================
// Trigger Label Resolution (POO-510)
// ============================================================

export type ResolveTriggerLabelResult =
  | { ok: true; labelId: string; matchedBy: 'id' | 'name' }
  | { ok: false; error: string };

/**
 * Resolve a trigger's label reference (POO-510) against the workspace's
 * configured label tree. Pure function — safe for the browser barrel.
 *
 * The automations tools pass `trigger.labelId` through verbatim and the model
 * has no way to look up label ids, so the ref may be a NAME the user spoke.
 * Resolution order: exact ID first, then case/whitespace-insensitive name —
 * matching the resolveSessionLabels precedence.
 *
 * Hardening (POO-510 review round 3):
 * - a name that matches a label with an EMPTY id (pre-POO-510 broken data)
 *   refuses with a dedicated message — returning '' as the resolved id would
 *   only die later in the contract's generic schema error, which the model
 *   cannot recover from by retrying;
 * - a name shared by MULTIPLE labels refuses instead of silently picking the
 *   first — exactly one match is required to pass;
 * - the available-names list in failure messages excludes empty-id labels:
 *   they cannot back a trigger, so offering them baits the model into
 *   picking one and failing again.
 *
 * On failure the error lists the available label names so the model can pick
 * the right one on the next attempt (first 30, then 「等」; an empty tree
 * says 「（还没有标签）」).
 */
export function resolveTriggerLabel(
  labelRef: string,
  labels: LabelConfig[],
): ResolveTriggerLabelResult {
  const ref = labelRef.trim();
  const flat = flattenLabels(labels);

  const noUsableId = (label: LabelConfig): ResolveTriggerLabelResult => ({
    ok: false,
    error: `标签「${label.name.trim()}」还没有可用的编号，暂时不能用来设置触发任务`,
  });

  const byId = flat.find(l => l.id === ref);
  if (byId) {
    // Defensive: a non-blank ref can only match a non-empty id here, but a
    // blank ref would otherwise resolve to the empty-id node as {ok:true}.
    if (byId.id === '') return noUsableId(byId);
    return { ok: true, labelId: byId.id, matchedBy: 'id' };
  }

  const byName = flat.filter(l => l.name.trim().toLowerCase() === ref.toLowerCase());
  if (byName.length > 1) {
    const spoken = byName[0]!.name.trim();
    return {
      ok: false,
      error: `有不止一个叫「${spoken}」的标签，说不清是哪一个。请先在标签管理里合并或改名`,
    };
  }
  if (byName.length === 1) {
    const match = byName[0]!;
    if (match.id === '') return noUsableId(match);
    return { ok: true, labelId: match.id, matchedBy: 'name' };
  }

  const names = flat.filter(l => l.id !== '').map(l => l.name.trim());
  const availableList = names.length === 0
    ? '（还没有标签）'
    : names.length > 30
      ? `${names.slice(0, 30).join('、')} 等`
      : names.join('、');
  return {
    ok: false,
    error: `没有叫「${ref}」的标签。这个工作区里可用的标签：${availableList}`,
  };
}
