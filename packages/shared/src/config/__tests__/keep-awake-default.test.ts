/**
 * POO-469 (Q5, T1): 「电源默认开」runtime pin — when config.json never set
 * the key, getKeepAwakeWhileRunning() must read the config-defaults.json
 * default (true, prevent-app-suspension tier: tasks keep the machine awake,
 * the display may still turn off), and an explicit stored value still wins.
 *
 * The bundled file ↔ FALLBACK_CONFIG_DEFAULTS parity for this key is pinned in
 * user-settings-defaults.test.ts; this file proves the actual read path in a
 * throwaway POLO_AI_CONFIG_DIR (same subprocess pattern as
 * admin-url-default.test.ts — storage caches CONFIG_DIR at module load, so
 * the read runs in a fresh bun process per case).
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'

const STORAGE_MODULE_PATH = pathToFileURL(join(import.meta.dir, '..', 'storage.ts')).href

function setupConfigDir(options: { storedKeepAwake?: boolean; defaultsKeepAwake: boolean }) {
  const configDir = mkdtempSync(join(tmpdir(), 'polo-ai-config-keepawake-'))
  const workspaceRoot = join(configDir, 'workspaces', 'my-workspace')
  mkdirSync(workspaceRoot, { recursive: true })

  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({
      workspaces: [{ id: 'ws-1', name: 'My Workspace', rootPath: workspaceRoot, createdAt: Date.now() }],
      activeWorkspaceId: 'ws-1',
      activeSessionId: null,
      llmConnections: [],
      ...(options.storedKeepAwake !== undefined ? { keepAwakeWhileRunning: options.storedKeepAwake } : {}),
    }, null, 2),
    'utf-8',
  )

  // Mirrors the shape of the bundled apps/electron/resources/config-defaults.json.
  writeFileSync(
    join(configDir, 'config-defaults.json'),
    JSON.stringify({
      version: 'test',
      description: 'test defaults',
      defaults: {
        notificationsEnabled: true,
        colorTheme: 'default',
        autoCapitalisation: true,
        sendMessageKey: 'enter',
        spellCheck: false,
        keepAwakeWhileRunning: options.defaultsKeepAwake,
        richToolDescriptions: true,
        extendedPromptCache: false,
      },
      workspaceDefaults: {
        thinkingLevel: 'medium',
        permissionMode: 'allow-all',
        cyclablePermissionModes: ['safe', 'allow-all'],
        localMcpServers: { enabled: true },
      },
    }, null, 2),
    'utf-8',
  )

  return configDir
}

function readKeepAwake(configDir: string): boolean {
  const run = Bun.spawnSync([
    process.execPath,
    '--eval',
    `import { getKeepAwakeWhileRunning } from '${STORAGE_MODULE_PATH}'; console.log(getKeepAwakeWhileRunning())`,
  ], {
    env: { ...process.env, POLO_AI_CONFIG_DIR: configDir },
    stdout: 'pipe',
    stderr: 'pipe',
  })

  if (run.exitCode !== 0) {
    throw new Error(`subprocess failed (exit ${run.exitCode})\nstderr:\n${run.stderr.toString()}`)
  }

  return run.stdout.toString().trim() === 'true'
}

describe('POO-469 keep-awake default (Q5 「电源默认开」)', () => {
  it('reads true when config.json never set the key (shipped default ON)', () => {
    expect(readKeepAwake(setupConfigDir({ defaultsKeepAwake: true }))).toBe(true)
  })

  it('an explicit config.json value still wins over the default', () => {
    expect(readKeepAwake(setupConfigDir({ defaultsKeepAwake: true, storedKeepAwake: false }))).toBe(false)
    expect(readKeepAwake(setupConfigDir({ defaultsKeepAwake: true, storedKeepAwake: true }))).toBe(true)
  })
})
