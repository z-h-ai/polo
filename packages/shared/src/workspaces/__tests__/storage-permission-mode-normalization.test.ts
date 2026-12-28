import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadWorkspaceConfig, saveWorkspaceConfig } from '../storage.ts';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors in tests
    }
  }
});

describe('workspace storage: config normalization', () => {
  it('maps canonical defaults.permissionMode and cyclablePermissionModes on read', () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'ws-mode-map-'));
    tempDirs.push(workspaceRoot);

    const rawConfig = {
      id: 'ws_123',
      name: 'Test Workspace',
      slug: 'test-workspace',
      defaults: {
        permissionMode: 'explore',
        cyclablePermissionModes: ['explore', 'ask', 'execute'],
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    writeFileSync(join(workspaceRoot, 'config.json'), JSON.stringify(rawConfig, null, 2), 'utf-8');

    const loaded = loadWorkspaceConfig(workspaceRoot);
    expect(loaded).not.toBeNull();
    // POO-565: the legacy explore/safe spellings decode to the 'ask' base mode.
    expect(loaded?.defaults?.permissionMode).toBe('ask');
    // legacy ['explore','ask','execute'] decodes+dedupes to the two base modes
    expect(loaded?.defaults?.cyclablePermissionModes).toEqual(['ask', 'allow-all']);
  });

  it('falls back to full cycle if persisted cyclablePermissionModes are invalid', () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'ws-mode-invalid-'));
    tempDirs.push(workspaceRoot);

    const rawConfig = {
      id: 'ws_456',
      name: 'Broken Modes',
      slug: 'broken-modes',
      defaults: {
        permissionMode: 'execute',
        cyclablePermissionModes: ['unknown'],
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    writeFileSync(join(workspaceRoot, 'config.json'), JSON.stringify(rawConfig, null, 2), 'utf-8');

    const loaded = loadWorkspaceConfig(workspaceRoot);
    expect(loaded).not.toBeNull();
    expect(loaded?.defaults?.permissionMode).toBe('allow-all');
    // POO-363 规则 01: an unusable (<2 valid) cycle falls back to the shared
    // two-mode default, not the full three-mode order. (POO-565: the base-mode
    // pair; SHIFT+TAB no longer cycles this list.)
    expect(loaded?.defaults?.cyclablePermissionModes).toEqual(['ask', 'allow-all']);
  });

  it('normalizes legacy defaults.thinkingLevel=think on read', () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'ws-thinking-legacy-'));
    tempDirs.push(workspaceRoot);

    const rawConfig = {
      id: 'ws_789',
      name: 'Legacy Thinking',
      slug: 'legacy-thinking',
      defaults: {
        thinkingLevel: 'think',
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    writeFileSync(join(workspaceRoot, 'config.json'), JSON.stringify(rawConfig, null, 2), 'utf-8');

    const loaded = loadWorkspaceConfig(workspaceRoot);
    expect(loaded).not.toBeNull();
    expect(loaded?.defaults?.thinkingLevel).toBe('medium');
  });

  it('a save round trip keeps the decoded legacy safe default as plan ON (review P1-2)', () => {
    // The review's ws-roundtrip2 scenario: a stored 'safe' decodes to
    // {ask, plan ON} on load; saving the loaded config after touching an
    // UNRELATED key must re-encode the gate ('safe' on disk), or the next
    // load silently loses the plan overlay.
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'ws-safe-roundtrip-'));
    tempDirs.push(workspaceRoot);

    writeFileSync(
      join(workspaceRoot, 'config.json'),
      JSON.stringify({
        id: 'ws_1',
        name: 'w',
        slug: 'w',
        defaults: { permissionMode: 'safe', cyclablePermissionModes: ['safe', 'allow-all'] },
      }, null, 2),
      'utf-8',
    );

    const load1 = loadWorkspaceConfig(workspaceRoot);
    expect(load1?.defaults?.permissionMode).toBe('ask');
    expect(load1?.defaults?.planMode).toBe(true);

    // A settings save that only touches a non-permission key.
    if (load1) {
      load1.defaults!.cyclablePermissionModes = ['ask', 'allow-all'];
      saveWorkspaceConfig(workspaceRoot, load1);

      // The disk encoding is the legacy 'safe' again (ask + plan ON).
      const onDisk = JSON.parse(readFileSync(join(workspaceRoot, 'config.json'), 'utf-8')) as { defaults?: Record<string, unknown> };
      expect(onDisk.defaults?.permissionMode).toBe('safe');
      expect(onDisk.defaults).not.toHaveProperty('planMode');

      // And the NEXT load still sees the plan overlay ON.
      const load2 = loadWorkspaceConfig(workspaceRoot);
      expect(load2?.defaults?.permissionMode).toBe('ask');
      expect(load2?.defaults?.planMode).toBe(true);
    }
  });
});
