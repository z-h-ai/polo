/**
 * POO-391 U6 regression guard — importing the main auto-update module must
 * NOT read the config.
 *
 * The removed module-evaluation `applyAutoUpdateMode(getAutoUpdateEnabled())`
 * read `~/.polo-ai/config-defaults.json`, which does not exist on a fresh
 * machine before `ensureConfigDir()` runs (post app-ready). The throw escaped
 * module evaluation, Electron showed its modal "A JavaScript error occurred"
 * dialog and the packaged app never finished booting — the CI packaged-boot
 * probes on all three platforms hung deterministically (v0.83.0).
 *
 * Unlike auto-update-toggle.isolated.ts (which doubles the config module),
 * this file loads the REAL `@polo-ai/shared/config` against a throwaway EMPTY
 * config dir, so any config read during module evaluation of ../auto-update
 * throws exactly like the packaged repro — and the import below fails.
 */
import { describe, expect, it, mock } from 'bun:test'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A brand-new empty config dir: no config.json, no config-defaults.json.
// Set BEFORE any config import — paths.ts caches CONFIG_DIR at module load.
const freshConfigDir = mkdtempSync(join(tmpdir(), 'poo391-fresh-home-'))
process.env.POLO_AI_CONFIG_DIR = freshConfigDir

mock.module('electron', () => ({
  app: {
    isPackaged: true,
    getName: () => 'Polo',
    getVersion: () => '0.83.0',
    getPath: (_name: string) => freshConfigDir,
  },
  BrowserWindow: { getAllWindows: () => [] },
}))

// The real electron-updater package needs an Electron runtime — a record-only
// double with exactly what auto-update.ts's module evaluation touches.
const autoUpdaterDouble = {
  autoDownload: true,
  autoInstallOnAppQuit: true,
  logger: null as unknown,
  on: () => {},
}
mock.module('electron-updater', () => ({ autoUpdater: autoUpdaterDouble }))

mock.module('../logger', () => ({
  mainLog: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} },
  isDebugMode: false,
}))

describe('auto-update module import on a fresh HOME (POO-391 U6 regression)', () => {
  it('environment guard: on the fresh dir the config loader really throws (the packaged-repro condition)', async () => {
    const config = await import('@polo-ai/shared/config')
    expect(existsSync(join(freshConfigDir, 'config-defaults.json'))).toBe(false)
    // Any module-evaluation config read by ../auto-update would hit this
    // same throw — proving the simulation matches the packaged repro.
    expect(() => config.getAutoUpdateEnabled()).toThrow(/config-defaults\.json not found/)
  })

  it('importing ../auto-update with no config-defaults.json does not throw', async () => {
    const autoUpdate = await import('../auto-update')
    expect(typeof autoUpdate.checkForUpdatesOnLaunch).toBe('function')
    expect(typeof autoUpdate.setAutoUpdateMode).toBe('function')
  })
})
