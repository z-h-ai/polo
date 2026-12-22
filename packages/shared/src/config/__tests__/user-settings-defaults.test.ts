/**
 * POO-391 U0: the user-settings default keys must agree between the TWO
 * sources of "no settings written yet":
 *
 * 1. The bundled defaults file shipped with the app:
 *    apps/electron/resources/config-defaults.json
 * 2. The in-code fallback used when bundled assets aren't available:
 *    FALLBACK_CONFIG_DEFAULTS (config/storage.ts)
 *
 * Keys under test: notificationSoundEnabled, autoUpdateEnabled (both new,
 * default true), uiZoomLevel (deliberately ABSENT — never-written reads as
 * null), autoCapitalisation (the single default-value change: true→false), and
 * keepAwakeWhileRunning (POO-469: the single default-value change false→true —
 * 「电源默认开」; the runtime read is pinned in keep-awake-default.test.ts).
 * If these drift, fresh installs and fallback paths disagree on what the
 * settings pages show before the user touches anything. Mirrors
 * permission-mode-default.test.ts.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FALLBACK_CONFIG_DEFAULTS } from '../storage.ts';

// packages/shared/src/config/__tests__ -> repo root is 5 levels up.
const REPO_ROOT = join(import.meta.dir, '../../../../..');
const BUNDLED_DEFAULTS_PATH = join(REPO_ROOT, 'apps/electron/resources/config-defaults.json');

const USER_SETTINGS_KEYS = [
  'notificationSoundEnabled',
  'autoUpdateEnabled',
  'uiZoomLevel',
  'autoCapitalisation',
  'keepAwakeWhileRunning',
] as const;

type UserSettingsDefaults = {
  notificationSoundEnabled?: boolean;
  autoUpdateEnabled?: boolean;
  uiZoomLevel?: number;
  autoCapitalisation?: boolean;
  keepAwakeWhileRunning?: boolean;
};

describe('POO-391 user settings defaults (bundled file and fallback agree)', () => {
  const bundled = JSON.parse(readFileSync(BUNDLED_DEFAULTS_PATH, 'utf-8')) as {
    defaults: UserSettingsDefaults;
  };
  const fallback = FALLBACK_CONFIG_DEFAULTS.defaults as UserSettingsDefaults;

  it('the bundled config-defaults.json ships the POO-391 values', () => {
    expect(bundled.defaults.notificationSoundEnabled).toBe(true);
    expect(bundled.defaults.autoUpdateEnabled).toBe(true);
    // uiZoomLevel is intentionally absent: never written = null (100%).
    expect('uiZoomLevel' in bundled.defaults).toBe(false);
    expect(bundled.defaults.uiZoomLevel).toBeUndefined();
    // The single default-value change of POO-391 (Spec §4 rule 6).
    expect(bundled.defaults.autoCapitalisation).toBe(false);
    // POO-469 (Q5): keep-awake ships ON (prevent-app-suspension tier).
    expect(bundled.defaults.keepAwakeWhileRunning).toBe(true);
  });

  it('FALLBACK_CONFIG_DEFAULTS mirrors the bundled file for the five keys', () => {
    expect(fallback.notificationSoundEnabled).toBe(true);
    expect(fallback.autoUpdateEnabled).toBe(true);
    expect('uiZoomLevel' in fallback).toBe(false);
    expect(fallback.uiZoomLevel).toBeUndefined();
    expect(fallback.autoCapitalisation).toBe(false);
    // POO-469 (Q5): keep-awake ships ON.
    expect(fallback.keepAwakeWhileRunning).toBe(true);
    for (const key of USER_SETTINGS_KEYS) {
      expect(fallback[key]).toEqual(bundled.defaults[key]);
    }
  });
});
