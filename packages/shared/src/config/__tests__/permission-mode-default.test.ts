/**
 * POO-363 规则 01: the THREE sources of the default permission mode must agree.
 *
 * 1. The bundled defaults file shipped with the app:
 *    apps/electron/resources/config-defaults.json
 * 2. The in-code fallback used when bundled assets aren't available:
 *    FALLBACK_CONFIG_DEFAULTS (config/storage.ts)
 * 3. The shared fallback constants (the single source every code/UI fallback
 *    must reference): DEFAULT_PERMISSION_MODE / DEFAULT_CYCLABLE_PERMISSION_MODES
 *    (agent/mode-types.ts)
 *
 * If any of these drifts, fresh installs and fallback paths would disagree on
 * what "no settings at all" means. This test pins them together.
 *
 * POO-565: 'safe' retired as a permission mode — the bundled cycle list is the
 * two base modes ('ask' | 'allow-all'); SHIFT+TAB toggles the plan overlay
 * instead of cycling (DEFAULT_CYCLABLE_PERMISSION_MODES is deprecated and only
 * kept for the legacy settings selector).
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_PERMISSION_MODE, DEFAULT_CYCLABLE_PERMISSION_MODES, type PermissionMode } from '../../agent/mode-types.ts';
import { FALLBACK_CONFIG_DEFAULTS } from '../storage.ts';

// packages/shared/src/config/__tests__ -> repo root is 5 levels up.
const REPO_ROOT = join(import.meta.dir, '../../../../..');
const BUNDLED_DEFAULTS_PATH = join(REPO_ROOT, 'apps/electron/resources/config-defaults.json');

describe('POO-363 default permission mode (three sources agree)', () => {
  // Parsed fresh from disk; typed as unknown-shaped data cast to the mode
  // domain so the assertions below compare against the literal expectations.
  const bundled = JSON.parse(readFileSync(BUNDLED_DEFAULTS_PATH, 'utf-8')) as {
    workspaceDefaults: {
      permissionMode: PermissionMode;
      cyclablePermissionModes: PermissionMode[];
    };
  };

  it('the bundled config-defaults.json defaults to allow-all with the two-mode cycle', () => {
    expect(bundled.workspaceDefaults.permissionMode).toBe('allow-all');
    expect(bundled.workspaceDefaults.cyclablePermissionModes).toEqual(['ask', 'allow-all'] as PermissionMode[]);
  });

  it('the shared fallback constants match the bundled file', () => {
    expect(DEFAULT_PERMISSION_MODE).toBe('allow-all');
    expect(DEFAULT_PERMISSION_MODE).toBe(bundled.workspaceDefaults.permissionMode);
    expect(DEFAULT_CYCLABLE_PERMISSION_MODES).toEqual(['ask', 'allow-all'] as PermissionMode[]);
    expect(DEFAULT_CYCLABLE_PERMISSION_MODES).toEqual(bundled.workspaceDefaults.cyclablePermissionModes);
  });

  it('FALLBACK_CONFIG_DEFAULTS mirrors the bundled file for permission mode fields', () => {
    expect(FALLBACK_CONFIG_DEFAULTS.workspaceDefaults.permissionMode).toBe(bundled.workspaceDefaults.permissionMode);
    expect(FALLBACK_CONFIG_DEFAULTS.workspaceDefaults.permissionMode).toBe(DEFAULT_PERMISSION_MODE);
    expect(FALLBACK_CONFIG_DEFAULTS.workspaceDefaults.cyclablePermissionModes).toEqual(
      bundled.workspaceDefaults.cyclablePermissionModes,
    );
    expect(FALLBACK_CONFIG_DEFAULTS.workspaceDefaults.cyclablePermissionModes).toEqual(
      DEFAULT_CYCLABLE_PERMISSION_MODES,
    );
  });
});
