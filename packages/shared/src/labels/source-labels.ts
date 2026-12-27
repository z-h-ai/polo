/**
 * POO-514 V3 — Source Label Presets & Idempotent Seeding
 *
 * The four connector sources (飞书 / 微信 / 企业微信 / 钉钉) each get one
 * root-level label that the messaging front desk stamps onto sessions that
 * came in through that channel (未抑制时). The presets are PROTECTED:
 * users cannot delete them or rename them (label.source.protectedHint).
 *
 * Seeding rules (loadLabelConfig calls {@link seedSourceLabels} on EVERY
 * load, so this is IDEMPOTENT — running it twice changes nothing):
 *  1. A label already carrying the preset's `sourceTag` anywhere in the tree
 *     is left in place (only re-asserted `protected === true`).
 *  2. Otherwise, an existing label with the SAME NAME (存量同名, any depth)
 *     is upgraded IN PLACE — it keeps its id, position, color and children;
 *     it only gains `sourceTag` + `protected`. POO-514 升级兼容: a workspace
 *     whose user already made a「飞书」label does not get a duplicate.
 *  3. Otherwise the preset is appended at ROOT level with an id derived by
 *    {@link generateLabelId} — so a legacy label already holding the natural
 *    slug id ('feishu', 'wechat', 'wecom', 'dingtalk') forces the preset to a
 *    non-colliding id ('feishu-2', …) and every id stays unique.
 *
 * Pure tree transforms only — no filesystem access, so this module stays in
 * the renderer-safe barrel.
 */

import { generateLabelId } from './id.ts';
import { collectAllIds, flattenLabels } from './tree.ts';
import type { EntityColor } from '../colors/types.ts';
import type { LabelConfig, WorkspaceLabelConfig } from './types.ts';

/** One connector source preset. */
export interface SourceLabelPreset {
  /** The source tag the front desk stamps (matches PlatformType values). */
  sourceTag: 'feishu' | 'wechat' | 'wecom' | 'dingtalk'
  /** Display name (zh-Hans; every locale shows the source language name). */
  name: string
  color: EntityColor
}

/** The four fixed source label presets, in connector-page order. */
export const SOURCE_LABEL_PRESETS: readonly SourceLabelPreset[] = [
  { sourceTag: 'feishu', name: '飞书', color: { light: '#3370FF', dark: '#5B96FF' } },
  { sourceTag: 'wechat', name: '微信', color: { light: '#06AE56', dark: '#4FB877' } },
  { sourceTag: 'wecom', name: '企业微信', color: { light: '#0052D9', dark: '#4A87E8' } },
  { sourceTag: 'dingtalk', name: '钉钉', color: { light: '#0089FF', dark: '#4DABFF' } },
] as const;

/** The label node with the given sourceTag, anywhere in the tree. */
export function findLabelBySourceTag(
  labels: LabelConfig[],
  sourceTag: string,
): LabelConfig | undefined {
  return flattenLabels(labels).find(label => label.sourceTag === sourceTag);
}

/**
 * Idempotently ensure the four source presets exist in the config tree.
 * Mutates and returns the SAME config object; `changed` tells the caller
 * whether a re-persist is needed (so an unchanged second load writes nothing).
 */
export function seedSourceLabels(
  config: WorkspaceLabelConfig,
): { config: WorkspaceLabelConfig; changed: boolean } {
  let changed = false;

  for (const preset of SOURCE_LABEL_PRESETS) {
    // Rule 1 — already seeded: re-assert protection, nothing else.
    const byTag = findLabelBySourceTag(config.labels, preset.sourceTag);
    if (byTag) {
      if (byTag.protected !== true) {
        byTag.protected = true;
        changed = true;
      }
      continue;
    }

    // Rule 2 — a user label with the same name exists: upgrade in place.
    const byName = flattenLabels(config.labels).find(label => label.name === preset.name);
    if (byName) {
      byName.sourceTag = preset.sourceTag;
      byName.protected = true;
      changed = true;
      continue;
    }

    // Rule 3 — fresh seed at root level with a collision-free id.
    const existingIds = collectAllIds(config.labels);
    const label: LabelConfig = {
      id: generateLabelId(preset.name, existingIds),
      name: preset.name,
      color: preset.color,
      sourceTag: preset.sourceTag,
      protected: true,
    };
    config.labels.push(label);
    changed = true;
  }

  return { config, changed };
}
