/**
 * POO-363 规则 04: one-time migration of old workspace permission-mode
 * defaults (safe/ask + 3-mode SHIFT+TAB cycle) to allow-all + the 2-mode
 * cycle, tracked with one marker per workspace in the global config's
 * `migrationsApplied` list.
 *
 * CONFIG_DIR (and therefore DEFAULT_WORKSPACES_DIR) is a module-level
 * constant, so the migration must run in a subprocess with POLO_AI_CONFIG_DIR
 * pinned to a throwaway directory — same pattern as
 * config/__tests__/storage-startup-migration.test.ts.
 *
 * Covered acceptance scenarios:
 * - PMD-03: old defaults get migrated to allow-all + 2-mode cycle.
 * - PMD-04: migration runs once; user changes stick afterwards.
 * - PMD-08: corrupt config is skipped, others still migrate, no throw.
 * - PMD-12: missing workspace folder is skipped and retried next boot.
 * - PMD-15: updatedAt (and thinkingLevel) survive the migration byte-identical.
 */
import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const WORKSPACES_STORAGE_MODULE_PATH = pathToFileURL(join(import.meta.dir, '..', 'storage.ts')).href
const PI_RESOLVER_SETUP_PATH = pathToFileURL(join(import.meta.dir, '..', '..', '..', 'tests', 'setup', 'register-pi-model-resolver.ts')).href

const MARKER_PREFIX = 'workspace-permission-mode-default-allow-all:'

// Fixed, recognizable timestamps: the migration must re-write the exact same
// updatedAt (PMD-15), so every fixture uses these instead of Date.now().
const FIXED_CREATED_AT = 1700000000000
const FIXED_UPDATED_AT = 1700000042000
const USER_UPDATED_AT = 1700000900000

interface MigrationSummary {
  migrated: string[]
  skipped: string[]
  failed: string[]
}

function markerFor(workspaceId: string): string {
  return MARKER_PREFIX + workspaceId
}

interface WorkspaceFixture {
  rootPath: string
  configPath: string
  configJson: Record<string, any>
}

/** Pre-upgrade workspace config: old default mode + the legacy 3-mode cycle. */
function makeOldDefaultsConfig(id: string, name: string, slug: string): Record<string, any> {
  return {
    id,
    name,
    slug,
    defaults: {
      permissionMode: 'safe',
      cyclablePermissionModes: ['safe', 'ask', 'allow-all'],
      thinkingLevel: 'high',
    },
    createdAt: FIXED_CREATED_AT,
    updatedAt: FIXED_UPDATED_AT,
  }
}

/** Create a workspace folder with config.json under an arbitrary parent dir. */
function createWorkspaceFolder(parentDir: string, folderName: string, configJson: Record<string, any>): WorkspaceFixture {
  const rootPath = join(parentDir, folderName)
  mkdirSync(rootPath, { recursive: true })
  const configPath = join(rootPath, 'config.json')
  writeFileSync(configPath, JSON.stringify(configJson, null, 2), 'utf-8')
  return { rootPath, configPath, configJson }
}

interface GlobalConfigOptions {
  registeredWorkspaces?: Array<{ id: string; name: string; rootPath: string }>
  migrationsApplied?: string[]
}

function writeGlobalConfig(configDir: string, options: GlobalConfigOptions = {}): string {
  const configPath = join(configDir, 'config.json')
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        workspaces: options.registeredWorkspaces ?? [],
        activeWorkspaceId: options.registeredWorkspaces?.[0]?.id ?? null,
        activeSessionId: null,
        ...(options.migrationsApplied ? { migrationsApplied: options.migrationsApplied } : {}),
        llmConnections: [],
      },
      null,
      2,
    ),
    'utf-8',
  )
  return configPath
}

function readGlobalConfig(configPath: string): Record<string, any> {
  return JSON.parse(readFileSync(configPath, 'utf-8'))
}

function readMigrationsApplied(configPath: string): string[] {
  return readGlobalConfig(configPath).migrationsApplied ?? []
}

function readWorkspaceConfig(configPath: string): Record<string, any> {
  return JSON.parse(readFileSync(configPath, 'utf-8'))
}

/**
 * Run migrateWorkspacePermissionModeDefaults() in a child process with
 * POLO_AI_CONFIG_DIR pinned to configDir, and return its summary. The child
 * exiting non-zero fails the test — which also proves the migration never
 * throws out to the caller.
 */
function runMigration(configDir: string): MigrationSummary {
  const run = Bun.spawnSync([
    process.execPath,
    '--eval',
    `import '${PI_RESOLVER_SETUP_PATH}'; import { migrateWorkspacePermissionModeDefaults } from '${WORKSPACES_STORAGE_MODULE_PATH}'; console.log(JSON.stringify(migrateWorkspacePermissionModeDefaults()));`,
  ], {
    env: {
      ...process.env,
      POLO_AI_CONFIG_DIR: configDir,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })

  if (run.exitCode !== 0) {
    throw new Error(
      `migration subprocess failed (exit ${run.exitCode})\nstdout:\n${run.stdout.toString()}\nstderr:\n${run.stderr.toString()}`,
    )
  }

  // The summary is the last stdout line that parses as the summary object.
  const lines = run.stdout.toString().trim().split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]!)
      if (parsed && Array.isArray(parsed.migrated) && Array.isArray(parsed.skipped) && Array.isArray(parsed.failed)) {
        return parsed as MigrationSummary
      }
    } catch {
      // not JSON — skip (debug noise or unrelated logs)
    }
  }
  throw new Error(`migration subprocess printed no summary\nstdout:\n${run.stdout.toString()}\nstderr:\n${run.stderr.toString()}`)
}

function sorted(paths: string[]): string[] {
  return [...paths].sort()
}

describe('workspace permission-mode default migration (POO-363 规则 04, subprocess)', () => {
  it('migrates old defaults to allow-all + 2-mode cycle, preserving updatedAt (PMD-03, PMD-15)', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'polo-ws-migration-'))

    // Default-location workspaces: one registered in the global config, one
    // only discoverable on disk (not yet registered).
    const registered = createWorkspaceFolder(
      join(configDir, 'workspaces'),
      'alpha',
      makeOldDefaultsConfig('ws_alpha', 'Alpha', 'alpha'),
    )
    const discovered = createWorkspaceFolder(
      join(configDir, 'workspaces'),
      'beta',
      makeOldDefaultsConfig('ws_beta', 'Beta', 'beta'),
    )
    // Externally-registered workspace: folder outside the default location.
    const externalDir = mkdtempSync(join(tmpdir(), 'polo-ws-migration-ext-'))
    const external = createWorkspaceFolder(
      externalDir,
      'gamma',
      makeOldDefaultsConfig('ws_gamma', 'Gamma', 'gamma'),
    )

    const configPath = writeGlobalConfig(configDir, {
      registeredWorkspaces: [
        { id: 'ws_alpha', name: 'Alpha', rootPath: registered.rootPath },
        { id: 'ws_gamma', name: 'Gamma', rootPath: external.rootPath },
      ],
    })

    try {
      const summary = runMigration(configDir)

      // All three workspaces migrated exactly once each (dedupe by rootPath:
      // alpha is both registered and discovered).
      expect(sorted(summary.migrated)).toEqual(sorted([registered.rootPath, discovered.rootPath, external.rootPath]))
      expect(summary.skipped).toEqual([])
      expect(summary.failed).toEqual([])

      for (const fixture of [registered, discovered, external]) {
        const migrated = readWorkspaceConfig(fixture.configPath)
        expect(migrated.defaults.permissionMode).toBe('allow-all')
        // POO-565: the cycle list converges on the two base modes.
        expect(migrated.defaults.cyclablePermissionModes).toEqual(['ask', 'allow-all'])
        // PMD-15: only the two defaults fields change — timestamps and
        // thinkingLevel stay byte-identical.
        expect(migrated.updatedAt).toBe(FIXED_UPDATED_AT)
        expect(migrated.createdAt).toBe(FIXED_CREATED_AT)
        expect(migrated.defaults.thinkingLevel).toBe('high')
      }

      // One marker per workspace (成功一个记一个), including the discovered-only
      // workspace keyed by its config.json id.
      const applied = readMigrationsApplied(configPath)
      expect(applied).toContain(markerFor('ws_alpha'))
      expect(applied).toContain(markerFor('ws_beta'))
      expect(applied).toContain(markerFor('ws_gamma'))
    } finally {
      rmSync(configDir, { recursive: true, force: true })
      rmSync(externalDir, { recursive: true, force: true })
    }
  })

  it('second run is a no-op once markers are recorded (PMD-04)', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'polo-ws-migration-noop-'))
    const workspace = createWorkspaceFolder(
      join(configDir, 'workspaces'),
      'alpha',
      makeOldDefaultsConfig('ws_alpha', 'Alpha', 'alpha'),
    )
    const configPath = writeGlobalConfig(configDir, {
      registeredWorkspaces: [{ id: 'ws_alpha', name: 'Alpha', rootPath: workspace.rootPath }],
    })

    try {
      const firstRun = runMigration(configDir)
      expect(firstRun.migrated).toEqual([workspace.rootPath])

      const secondRun = runMigration(configDir)
      expect(secondRun.migrated).toEqual([])
      expect(sorted(secondRun.skipped)).toEqual([workspace.rootPath])
      expect(secondRun.failed).toEqual([])

      // Values stay migrated, updatedAt untouched.
      const config = readWorkspaceConfig(workspace.configPath)
      expect(config.defaults.permissionMode).toBe('allow-all')
      expect(config.defaults.cyclablePermissionModes).toEqual(['ask', 'allow-all'])
      expect(config.updatedAt).toBe(FIXED_UPDATED_AT)

      // Marker list does not grow on the second run.
      expect(readMigrationsApplied(configPath)).toEqual([markerFor('ws_alpha')])
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  it('skips a corrupt config without a marker while others still migrate (PMD-08)', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'polo-ws-migration-corrupt-'))

    const broken = createWorkspaceFolder(join(configDir, 'workspaces'), 'broken', {})
    // Corrupt the config AFTER creating the folder (createWorkspaceFolder would
    // stringify the object); an unparseable config.json simulates PMD-08.
    writeFileSync(broken.configPath, '{ not valid json !!', 'utf-8')
    const good1 = createWorkspaceFolder(
      join(configDir, 'workspaces'),
      'good-one',
      makeOldDefaultsConfig('ws_good1', 'Good One', 'good-one'),
    )
    const good2 = createWorkspaceFolder(
      join(configDir, 'workspaces'),
      'good-two',
      makeOldDefaultsConfig('ws_good2', 'Good Two', 'good-two'),
    )

    const configPath = writeGlobalConfig(configDir)

    try {
      // Must resolve (subprocess exit 0) despite the broken workspace.
      const summary = runMigration(configDir)

      expect(sorted(summary.migrated)).toEqual(sorted([good1.rootPath, good2.rootPath]))
      expect(summary.skipped).toEqual([broken.rootPath])
      expect(summary.failed).toEqual([])

      // Others were migrated with markers…
      const applied = readMigrationsApplied(configPath)
      expect(sorted(applied)).toEqual(sorted([markerFor('ws_good1'), markerFor('ws_good2')]))
      // …while the broken workspace got NO marker (retried next boot).
      expect(applied.some(marker => marker.includes('broken'))).toBe(false)
      expect(readWorkspaceConfig(good1.configPath).defaults.permissionMode).toBe('allow-all')
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  it('skips a missing workspace folder without a marker and migrates the rest (PMD-12)', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'polo-ws-migration-missing-'))

    // Registered workspace whose folder is gone (e.g. unmounted external drive).
    const ghostRootPath = join(configDir, 'workspaces', 'ghost')
    const present = createWorkspaceFolder(
      join(configDir, 'workspaces'),
      'present',
      makeOldDefaultsConfig('ws_present', 'Present', 'present'),
    )
    expect(existsSync(ghostRootPath)).toBe(false)

    const configPath = writeGlobalConfig(configDir, {
      registeredWorkspaces: [{ id: 'ws_ghost', name: 'Ghost', rootPath: ghostRootPath }],
    })

    try {
      const summary = runMigration(configDir)

      expect(summary.migrated).toEqual([present.rootPath])
      expect(summary.skipped).toEqual([ghostRootPath])
      expect(summary.failed).toEqual([])

      // Ghost is NOT marked — when the folder comes back, it gets migrated.
      const applied = readMigrationsApplied(configPath)
      expect(applied).toEqual([markerFor('ws_present')])
      expect(applied).not.toContain(markerFor('ws_ghost'))
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  it('never touches a user-changed default on later runs (PMD-04, not value-equality luck)', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'polo-ws-migration-user-'))
    // Pre-migration default is 'safe'; after migration the user switches to
    // 'ask' — different from BOTH the pre-migration value and the migrated
    // 'allow-all', so surviving runs prove the marker (not a value check)
    // protects the user's choice.
    const workspace = createWorkspaceFolder(
      join(configDir, 'workspaces'),
      'alpha',
      makeOldDefaultsConfig('ws_alpha', 'Alpha', 'alpha'),
    )
    const configPath = writeGlobalConfig(configDir, {
      registeredWorkspaces: [{ id: 'ws_alpha', name: 'Alpha', rootPath: workspace.rootPath }],
    })

    try {
      expect(readWorkspaceConfig(workspace.configPath).defaults.permissionMode).toBe('safe')
      runMigration(configDir)
      expect(readWorkspaceConfig(workspace.configPath).defaults.permissionMode).toBe('allow-all')

      // User changes the default to 'ask' (with their own updatedAt) after migration.
      const userEdited = readWorkspaceConfig(workspace.configPath)
      userEdited.defaults.permissionMode = 'ask'
      userEdited.updatedAt = USER_UPDATED_AT
      writeFileSync(workspace.configPath, JSON.stringify(userEdited, null, 2), 'utf-8')

      const secondRun = runMigration(configDir)
      expect(secondRun.migrated).toEqual([])

      // The user's 'ask' and their updatedAt survive untouched.
      const after = readWorkspaceConfig(workspace.configPath)
      expect(after.defaults.permissionMode).toBe('ask')
      expect(after.defaults.cyclablePermissionModes).toEqual(['ask', 'allow-all'])
      expect(after.updatedAt).toBe(USER_UPDATED_AT)
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })
})
