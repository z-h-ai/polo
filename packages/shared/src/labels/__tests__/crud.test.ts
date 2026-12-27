import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createLabel, deleteLabel, ensureLabelsExist, LABEL_PROTECTED_ERROR, updateLabel } from '../crud.ts';
import { loadLabelConfig, saveLabelConfig, isValidLabelIdFormat } from '../storage.ts';
import { flattenLabels } from '../tree.ts';

// POO-514 V3: every loadLabelConfig idempotently seeds the four protected
// source presets, so count assertions here scope to USER labels (no
// sourceTag) to keep each test's original intent.
function userLabels(labels: ReturnType<typeof flattenLabels>): ReturnType<typeof flattenLabels> {
  return labels.filter(label => label.sourceTag === undefined);
}

let workspaceRoot: string;

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'labels-crud-test-'));
  // Seed with a minimal config (no defaults — we control the tree)
  saveLabelConfig(workspaceRoot, { version: 1, labels: [] });
});

afterEach(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe('ensureLabelsExist', () => {
  it('passes through labels that already exist', () => {
    createLabel(workspaceRoot, { name: 'Bug', color: 'foreground/50' });

    const result = ensureLabelsExist(workspaceRoot, ['bug']);
    expect(result).toEqual(['bug']);

    // No new labels created
    const all = flattenLabels(loadLabelConfig(workspaceRoot).labels);
    expect(userLabels(all)).toHaveLength(1);
  });

  it('auto-creates missing labels with titlecased name', () => {
    const result = ensureLabelsExist(workspaceRoot, ['morning-briefing']);
    expect(result).toEqual(['morning-briefing']);

    const config = loadLabelConfig(workspaceRoot);
    const created = flattenLabels(config.labels).find(l => l.id === 'morning-briefing');
    expect(created).toBeDefined();
    expect(created!.name).toBe('Morning Briefing');
    expect(created!.color).toBe('foreground/50');
  });

  it('preserves value on valued labels that need creation', () => {
    const result = ensureLabelsExist(workspaceRoot, ['priority::3']);
    expect(result).toEqual(['priority::3']);

    const config = loadLabelConfig(workspaceRoot);
    const created = flattenLabels(config.labels).find(l => l.id === 'priority');
    expect(created).toBeDefined();
    expect(created!.name).toBe('Priority');
  });

  it('passes through valued labels when the label already exists', () => {
    createLabel(workspaceRoot, { name: 'Priority', color: 'foreground/50' });

    const result = ensureLabelsExist(workspaceRoot, ['priority::high']);
    expect(result).toEqual(['priority::high']);

    // No new labels created
    const all = flattenLabels(loadLabelConfig(workspaceRoot).labels);
    expect(userLabels(all)).toHaveLength(1);
  });

  it('passes through entries with invalid ID format unchanged', () => {
    const result = ensureLabelsExist(workspaceRoot, ['INVALID_FORMAT', '--bad']);
    expect(result).toEqual(['INVALID_FORMAT', '--bad']);

    // No labels created
    const all = flattenLabels(loadLabelConfig(workspaceRoot).labels);
    expect(userLabels(all)).toHaveLength(0);
  });

  it('handles mixed labels (existing, new, invalid)', () => {
    createLabel(workspaceRoot, { name: 'Bug', color: 'foreground/50' });

    const result = ensureLabelsExist(workspaceRoot, ['bug', 'new-label', 'INVALID']);
    expect(result).toEqual(['bug', 'new-label', 'INVALID']);

    const all = flattenLabels(loadLabelConfig(workspaceRoot).labels);
    expect(userLabels(all)).toHaveLength(2); // bug + new-label
    expect(all.find(l => l.id === 'new-label')!.name).toBe('New Label');
  });

  it('uses created ID when slug differs from input', () => {
    // Pre-create 'test' so createLabel generates 'test-2' for a new "Test" label
    createLabel(workspaceRoot, { name: 'Test', color: 'foreground/50' });

    // 'test' already exists, so ensureLabelsExist passes it through
    const result1 = ensureLabelsExist(workspaceRoot, ['test']);
    expect(result1).toEqual(['test']);

    // Now create a scenario where the slug would collide:
    // Input 'test' exists, but if we force a new label with name "Test",
    // createLabel would give it 'test-2'. We test this indirectly by creating
    // a label whose slug matches an existing one.
    const manualLabel = createLabel(workspaceRoot, { name: 'Test', color: 'foreground/50' });
    expect(manualLabel.id).toBe('test-2');
  });

  it('returns empty array for empty input', () => {
    const result = ensureLabelsExist(workspaceRoot, []);
    expect(result).toEqual([]);
  });
});

// POO-510: non-English names must get stable, unique, format-valid ids.
describe('createLabel with non-English names (POO-510)', () => {
  it('Chinese name gets a valid u- id instead of an empty one', () => {
    const label = createLabel(workspaceRoot, { name: '已完成', color: 'foreground/50' });
    expect(label.id).not.toBe('');
    expect(label.id.startsWith('u-')).toBe(true);
    expect(isValidLabelIdFormat(label.id)).toBe(true);
  });

  it('empty name throws', () => {
    expect(() => createLabel(workspaceRoot, { name: '   ', color: 'foreground/50' }))
      .toThrow('Label name cannot be empty');
  });

  it('two different Chinese names get different valid ids (the old second-label "-2" bug)', () => {
    const first = createLabel(workspaceRoot, { name: '已完成', color: 'foreground/50' });
    const second = createLabel(workspaceRoot, { name: '待跟进', color: 'foreground/50' });
    expect(first.id).not.toBe(second.id);
    expect(first.id).not.toBe('');
    expect(second.id).not.toBe('-2');
    expect(isValidLabelIdFormat(first.id)).toBe(true);
    expect(isValidLabelIdFormat(second.id)).toBe(true);
  });

  it('English-name slugs are unchanged (legacy rule intact)', () => {
    const label = createLabel(workspaceRoot, { name: 'Morning Briefing', color: 'foreground/50' });
    expect(label.id).toBe('morning-briefing');
  });

  it('ensureLabelsExist still titlecases slug ids into identical labels', () => {
    const result = ensureLabelsExist(workspaceRoot, ['chinese-probe']);
    expect(result).toEqual(['chinese-probe']);
    const created = flattenLabels(loadLabelConfig(workspaceRoot).labels).find(l => l.id === 'chinese-probe');
    expect(created).toBeDefined();
    expect(created!.name).toBe('Chinese Probe');
  });
});

// ---------------------------------------------------------------------------
// POO-514 V3 — protected source presets: 改名/删除 throw LABEL_PROTECTED;
// unprotected labels are unaffected.
// ---------------------------------------------------------------------------

describe('protected label CRUD guards (POO-514 V3)', () => {
  it('renaming a protected preset throws LABEL_PROTECTED (config untouched)', () => {
    const config = loadLabelConfig(workspaceRoot); // seeds the presets
    const feishu = config.labels.find(l => l.sourceTag === 'feishu')!;
    expect(feishu.protected).toBe(true);

    expect(() => updateLabel(workspaceRoot, feishu.id, { name: '我的飞书' }))
      .toThrow(LABEL_PROTECTED_ERROR);

    // The failed rename left the tree untouched.
    expect(loadLabelConfig(workspaceRoot).labels.find(l => l.id === feishu.id)!.name).toBe('飞书');
  });

  it('deleting a protected preset throws LABEL_PROTECTED before stripping sessions', () => {
    const config = loadLabelConfig(workspaceRoot);
    const wecom = config.labels.find(l => l.sourceTag === 'wecom')!;

    expect(() => deleteLabel(workspaceRoot, wecom.id)).toThrow(LABEL_PROTECTED_ERROR);

    // The rejected delete left the preset in the tree on disk.
    const after = loadLabelConfig(workspaceRoot);
    expect(after.labels.some(l => l.id === wecom.id)).toBe(true);
  });

  it('color edits on a protected preset stay allowed (改名才叫改)', () => {
    const config = loadLabelConfig(workspaceRoot);
    const feishu = config.labels.find(l => l.sourceTag === 'feishu')!;
    const updated = updateLabel(workspaceRoot, feishu.id, { color: 'foreground/50' });
    expect(updated.color).toBe('foreground/50');
    expect(updated.name).toBe('飞书');
  });

  it('unprotected labels keep full rename + delete behavior', () => {
    const config = loadLabelConfig(workspaceRoot);
    const created = createLabel(workspaceRoot, { name: 'Side Quest', color: 'foreground/50' });

    const renamed = updateLabel(workspaceRoot, created.id, { name: 'Side Quest Renamed' });
    expect(renamed.name).toBe('Side Quest Renamed');

    const removed = deleteLabel(workspaceRoot, created.id);
    expect(removed.stripped).toBe(0);
    expect(loadLabelConfig(workspaceRoot).labels.some(l => l.id === created.id)).toBe(false);
  });

  it('deleting a user label that hangs under a protected preset still works', () => {
    const config = loadLabelConfig(workspaceRoot);
    const feishu = config.labels.find(l => l.sourceTag === 'feishu')!;
    const child = createLabel(workspaceRoot, { name: 'Child Doc', parentId: feishu.id });

    const removed = deleteLabel(workspaceRoot, child.id);
    expect(removed.stripped).toBe(0);
    // The protected parent stays.
    expect(loadLabelConfig(workspaceRoot).labels.some(l => l.id === feishu.id)).toBe(true);
  });
});
