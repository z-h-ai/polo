import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  SOURCE_LABEL_PRESETS,
  findLabelBySourceTag,
  seedSourceLabels,
} from '../source-labels.ts';
import { generateLabelId } from '../id.ts';
import { loadLabelConfig, saveLabelConfig } from '../storage.ts';
import { flattenLabels } from '../tree.ts';
import type { LabelConfig, WorkspaceLabelConfig } from '../types.ts';

/**
 * POO-514 V3 — source label presets: idempotent seeding, 存量同名原地升级,
 * id 避让存量, and the load-time hookup in storage.loadLabelConfig.
 */

let workspaceRoot: string;

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'labels-source-test-'));
});

afterEach(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe('seedSourceLabels (pure)', () => {
  it('seeds the four presets at root level with generateLabelId ids on an empty tree', () => {
    const config: WorkspaceLabelConfig = { version: 1, labels: [] };
    const { changed } = seedSourceLabels(config);

    expect(changed).toBe(true);
    // The zh-Hans names produce `u-` hash ids (POO-510 rule); the preset ids
    // are exactly what generateLabelId derives — unique across the tree.
    expect(config.labels.map(label => label.name)).toEqual(['飞书', '微信', '企业微信', '钉钉']);
    expect(config.labels.map(label => label.sourceTag)).toEqual(['feishu', 'wechat', 'wecom', 'dingtalk']);
    const expectedIds = SOURCE_LABEL_PRESETS.map(preset => generateLabelId(preset.name, new Set()));
    expect(config.labels.map(label => label.id)).toEqual(expectedIds);
    expect(new Set(config.labels.map(label => label.id)).size).toBe(4);
    for (const label of config.labels) {
      expect(label.protected).toBe(true);
      expect(label.color).toBeDefined();
    }
  });

  it('is idempotent — the second run changes nothing', () => {
    const config: WorkspaceLabelConfig = { version: 1, labels: [] };
    seedSourceLabels(config);
    const snapshot = JSON.stringify(config);

    const second = seedSourceLabels(config);
    expect(second.changed).toBe(false);
    expect(JSON.stringify(config)).toBe(snapshot);
  });

  it('upgrades a 存量同名 label in place (keeps id, position, color, children)', () => {
    const existing: LabelConfig = {
      id: 'my-own-feishu',
      name: '飞书',
      color: { light: '#123456', dark: '#654321' },
      children: [{ id: 'doc', name: 'Doc' }],
    };
    const config: WorkspaceLabelConfig = {
      version: 1,
      labels: [{ id: 'work', name: 'Work' }, existing],
    };
    const { changed } = seedSourceLabels(config);

    expect(changed).toBe(true);
    // Exactly ONE 飞书 label — upgraded, not duplicated.
    const named = flattenLabels(config.labels).filter(label => label.name === '飞书');
    expect(named).toHaveLength(1);
    expect(named[0]).toMatchObject({
      id: 'my-own-feishu',
      name: '飞书',
      sourceTag: 'feishu',
      protected: true,
      color: { light: '#123456', dark: '#654321' },
    });
    expect(named[0]!.children).toEqual([{ id: 'doc', name: 'Doc' }]);
    // Root position preserved (the upgraded label is still the second root).
    expect(config.labels[1]!.id).toBe('my-own-feishu');
    // The other three presets are still seeded fresh.
    expect(config.labels.map(label => label.name)).toEqual(['Work', '飞书', '微信', '企业微信', '钉钉']);
  });

  it('avoids 存量 ids — a legacy label holding the derived id forces the -2 form', () => {
    // A legacy label that happens to hold the exact id generateLabelId would
    // derive for 飞书 (or any id — the loop avoids every existing id).
    const derived = generateLabelId('飞书', new Set());
    const config: WorkspaceLabelConfig = {
      version: 1,
      labels: [{ id: derived, name: 'Feishu Projects' }],
    };
    seedSourceLabels(config);

    const legacy = config.labels.find(label => label.id === derived)!;
    expect(legacy.name).toBe('Feishu Projects');
    expect(legacy.sourceTag).toBeUndefined();
    expect(legacy.protected).toBeUndefined();

    const preset = findLabelBySourceTag(config.labels, 'feishu')!;
    expect(preset.id).toBe(`${derived}-2`);
    expect(preset.name).toBe('飞书');
    expect(preset.protected).toBe(true);
    expect(config.labels).toHaveLength(5);
  });

  it('re-asserts protection when a seeded preset was somehow left unprotected', () => {
    const config: WorkspaceLabelConfig = {
      version: 1,
      labels: [{ id: 'dingtalk', name: '钉钉', sourceTag: 'dingtalk' }],
    };
    const { changed } = seedSourceLabels(config);
    expect(changed).toBe(true);
    expect(config.labels[0]!.protected).toBe(true);
    // Still exactly one dingtalk label.
    expect(flattenLabels(config.labels).filter(l => l.sourceTag === 'dingtalk')).toHaveLength(1);
  });

  it('declares exactly the four connector sources in page order', () => {
    expect(SOURCE_LABEL_PRESETS.map(preset => preset.sourceTag))
      .toEqual(['feishu', 'wechat', 'wecom', 'dingtalk']);
  });
});

describe('loadLabelConfig seeding hookup (storage)', () => {
  it('a fresh workspace gets defaults + the four protected presets on first load', () => {
    const config = loadLabelConfig(workspaceRoot);
    // Defaults + four seeded presets.
    expect(config.labels).toHaveLength(8);
    for (const preset of SOURCE_LABEL_PRESETS) {
      const label = findLabelBySourceTag(config.labels, preset.sourceTag)!;
      expect(label).toBeDefined();
      expect(label.protected).toBe(true);
      expect(label.name).toBe(preset.name);
    }
    // And the seed persisted to disk.
    expect(existsSync(join(workspaceRoot, 'labels', 'config.json'))).toBe(true);
    const onDisk = JSON.parse(
      readFileSync(join(workspaceRoot, 'labels', 'config.json'), 'utf-8'),
    ) as WorkspaceLabelConfig;
    expect(onDisk.labels.some(label => label.sourceTag === 'feishu')).toBe(true);
  });

  it('an existing config file is upgraded in place on load and stays stable across loads', () => {
    saveLabelConfig(workspaceRoot, {
      version: 1,
      labels: [{ id: 'bugs', name: 'Bugs' }],
    });

    const first = loadLabelConfig(workspaceRoot);
    expect(first.labels.some(label => label.name === 'Bugs')).toBe(true);
    expect(first.labels.filter(label => label.sourceTag !== undefined)).toHaveLength(4);

    // Second load: idempotent — the on-disk file is byte-stable.
    const before = readFileSync(join(workspaceRoot, 'labels', 'config.json'), 'utf-8');
    loadLabelConfig(workspaceRoot);
    const after = readFileSync(join(workspaceRoot, 'labels', 'config.json'), 'utf-8');
    expect(after).toBe(before);
  });
});
