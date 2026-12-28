import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, statSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'

const STORAGE_MODULE_PATH = pathToFileURL(join(import.meta.dir, '..', 'storage.ts')).href

// POO-579 U2 — workspace identity self-healing. Each case runs in a
// subprocess with an isolated POLO_AI_CONFIG_DIR (same pattern as
// storage-startup-migration.test.ts / remove-workspace.test.ts) so the
// config paths captured at module load never leak between cases.
//
// Scenarios map to the card's acceptance matrix:
// - WSID-02/03/04: unreadable config (empty / bad JSON / deleted) recovers
//   the original identity from the last-good copy; messaging bindings ride
//   the unchanged UUID.
// - WSID-07: every successful write leaves a last-good copy; the copy never
//   breaks together with the main file (main renames in first, copy second).
// - Anchor claim / lone un-anchored claim / ambiguous → created.
// - Logout (clearAllConfig) stamps the reset marker: stale remnants stay
//   unrevived, evidence newer than the marker still recovers.

function makeConfigDir() {
  const configDir = mkdtempSync(join(tmpdir(), 'polo-ai-config-'))
  return { configDir }
}

function makeWorkspaceRoot(configDir: string, name: string) {
  const root = join(configDir, 'roots', name)
  mkdirSync(root, { recursive: true })
  return root
}

function makeDataDir(configDir: string, workspaceId: string) {
  const dir = join(configDir, 'workspaces', workspaceId)
  mkdirSync(dir, { recursive: true })
  return dir
}

interface RunResult<T> {
  result: T
  stdout: string
  stderr: string
  exitCode: number
}

function runStorage<T>(configDir: string, body: string): RunResult<T> {
  const run = Bun.spawnSync([
    process.execPath,
    '--eval',
    `import {
      initializeStoredConfigIfMissing,
      saveConfig,
      addWorkspace,
      clearAllConfig,
      loadStoredConfigReadonly,
      recoverStoredConfig,
      workspaceDataTracesExist,
    } from '${STORAGE_MODULE_PATH}';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const initial = { workspaces: [], activeWorkspaceId: null, activeSessionId: null };
process.stdout.write(JSON.stringify(await (${body})));`,
  ], {
    env: { ...process.env, POLO_AI_CONFIG_DIR: configDir },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (run.exitCode !== 0) {
    throw new Error(
      `storage subprocess failed (exit ${run.exitCode})\nstdout:\n${run.stdout.toString()}\nstderr:\n${run.stderr.toString()}`,
    )
  }
  const stdout = run.stdout.toString().trim()
  return { result: (stdout ? JSON.parse(stdout) : undefined) as T, stdout, stderr: run.stderr.toString(), exitCode: run.exitCode }
}

function saveIdentityConfig(configDir: string, workspaceId: string, workspaceRoot: string, extras?: Record<string, unknown>) {
  return runStorage(configDir, `(async () => {
  saveConfig({
    workspaces: [{ id: '${workspaceId}', name: 'Main', slug: 'main', rootPath: ${JSON.stringify(workspaceRoot)}, createdAt: 123 }],
    activeWorkspaceId: '${workspaceId}',
    activeSessionId: 'sess-1',
    defaultLlmConnection: 'conn-a',
    llmConnections: [],
    ...${JSON.stringify(extras ?? {})},
  });
  return 'saved';
})()`)
}

interface InitOutcome {
  initialized: boolean
  source?: string
  notes?: string | null
  config: { workspaces: Array<{ id: string; name: string; rootPath: string }>; activeWorkspaceId: string | null; activeSessionId: string | null; defaultLlmConnection?: string } | null
}

/** Probe the recovery source, then run the startup init, and report both. */
function runInit(configDir: string): RunResult<InitOutcome> {
  return runStorage(configDir, `(async () => {
  const probe = recoverStoredConfig();
  const initialized = initializeStoredConfigIfMissing(initial);
  return { initialized, source: probe.source, notes: probe.notes ?? null, config: loadStoredConfigReadonly() };
})()`)
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, 'utf-8'))
}

describe('config recovery (POO-579 U2)', () => {
  for (const mode of ['truncate', 'bad-json', 'delete'] as const) {
    it(`WSID-02/03/04: an unreadable config.json recovers the identity from the last-good copy (${mode})`, () => {
      const { configDir } = makeConfigDir()
      const workspaceRoot = makeWorkspaceRoot(configDir, 'main')
      const workspaceId = '5e1f4d3c-1111-4222-8333-444455556666'
      const messagingDir = join(configDir, 'workspaces', workspaceId, 'messaging')
      mkdirSync(messagingDir, { recursive: true })
      writeFileSync(join(messagingDir, 'binding.json'), '{"bound":true}', 'utf-8')

      saveIdentityConfig(configDir, workspaceId, workspaceRoot)
      const configPath = join(configDir, 'config.json')
      const lastGoodPath = join(configDir, 'config.last-good.json')
      expect(existsSync(configPath)).toBe(true)
      expect(existsSync(lastGoodPath)).toBe(true)

      // Damage ONLY the main file — the copy must carry the identity.
      if (mode === 'truncate') writeFileSync(configPath, '', 'utf-8')
      else if (mode === 'bad-json') writeFileSync(configPath, '{"workspaces": [broken', 'utf-8')
      else rmSync(configPath)

      const { result } = runInit(configDir)
      expect(result.initialized).toBe(true)
      expect(result.source).toBe('recovered_backup')
      expect(result.config?.workspaces.map(w => w.id)).toEqual([workspaceId])
      expect(result.config?.workspaces[0]?.rootPath).toBe(workspaceRoot)
      expect(result.config?.activeWorkspaceId).toBe(workspaceId)
      expect(result.config?.activeSessionId).toBe('sess-1')
      expect(result.config?.defaultLlmConnection).toBe('conn-a')
      // The messaging binding dir under the unchanged UUID is back — the
      // global-UUID messaging layout resolves to the pre-existing directory.
      expect(existsSync(join(configDir, 'workspaces', workspaceId, 'messaging', 'binding.json'))).toBe(true)
    })
  }

  it('WSID-07: every successful write leaves a last-good copy with the same content', () => {
    const { configDir } = makeConfigDir()
    const workspaceRoot = makeWorkspaceRoot(configDir, 'main')
    saveIdentityConfig(configDir, 'aaaaaaa1-0000-4000-8000-000000000001', workspaceRoot)

    const configPath = join(configDir, 'config.json')
    const lastGoodPath = join(configDir, 'config.last-good.json')
    expect(existsSync(configPath)).toBe(true)
    expect(existsSync(lastGoodPath)).toBe(true)
    expect(readJson(lastGoodPath)).toEqual(readJson(configPath))
  })

  it('WSID-07: a corrupt copy is deleted and anchor claiming takes over', () => {
    const { configDir } = makeConfigDir()
    const workspaceRoot = makeWorkspaceRoot(configDir, 'proj')
    const workspaceId = 'aaaaaaa2-0000-4000-8000-000000000002'
    const dataDir = makeDataDir(configDir, workspaceId)
    writeFileSync(join(dataDir, 'identity.json'), JSON.stringify({
      id: workspaceId, name: 'Proj', rootPath: workspaceRoot, slug: 'proj', createdAt: 42,
    }), 'utf-8')
    // A broken copy must not block anchor claiming on every later boot.
    writeFileSync(join(configDir, 'config.last-good.json'), '{not json', 'utf-8')

      const { result } = runInit(configDir)
      expect(result.source).toBe('claimed_anchors')
      expect(result.initialized).toBe(true)
      expect(result.config?.workspaces.map(w => w.id)).toEqual([workspaceId])
      expect(result.config?.workspaces[0]?.name).toBe('Proj')
      // The unreadable copy was dropped during the probe (it no longer
      // contains the stale junk), and the claiming init immediately laid a
      // fresh net with the claimed config — WSID-07's every-write rule.
      expect(readJson(join(configDir, 'config.last-good.json')).workspaces[0]?.id).toBe(workspaceId)
  })

  it('claims anchored data directories and restores their entries (WSID-09)', () => {
    const { configDir } = makeConfigDir()
    const rootA = makeWorkspaceRoot(configDir, 'alpha')
    const rootB = makeWorkspaceRoot(configDir, 'beta')
    const idA = 'aaaaaaa3-0000-4000-8000-000000000003'
    const idB = 'aaaaaaa4-0000-4000-8000-000000000004'
    writeFileSync(join(makeDataDir(configDir, idA), 'identity.json'), JSON.stringify({
      id: idA, name: 'Alpha', rootPath: rootA, slug: 'alpha', createdAt: 1,
    }), 'utf-8')
    writeFileSync(join(makeDataDir(configDir, idB), 'identity.json'), JSON.stringify({
      id: idB, name: 'Beta', rootPath: rootB, slug: 'beta', createdAt: 2,
    }), 'utf-8')

    const { result } = runInit(configDir)
    expect(result.source).toBe('claimed_anchors')
    expect(result.config?.workspaces.map(w => w.id)).toEqual([idA, idB])
    expect(result.config?.workspaces.map(w => w.name)).toEqual(['Alpha', 'Beta'])
    expect(result.config?.activeWorkspaceId).toBe(idA)
  })

  it('claims a lone un-anchored legacy data directory as the default workspace', () => {
    const { configDir } = makeConfigDir()
    const id = 'aaaaaaa5-0000-4000-8000-000000000005'
    makeDataDir(configDir, id) // no identity.json — historical leftover

    const { result } = runInit(configDir)
    expect(result.source).toBe('claimed_unique')
    expect(result.config?.workspaces.map(w => w.id)).toEqual([id])
    expect(result.config?.workspaces[0]?.name).toBe('My Workspace')
    expect(result.config?.workspaces[0]?.rootPath).toBe(join(configDir, 'workspaces', 'my-workspace'))
    expect(result.config?.activeWorkspaceId).toBe(id)
  })

  it('does not guess with several un-anchored candidates — fresh start instead', () => {
    const { configDir } = makeConfigDir()
    makeDataDir(configDir, 'aaaaaaa6-0000-4000-8000-000000000006')
    makeDataDir(configDir, 'aaaaaaa7-0000-4000-8000-000000000007')

    const { result } = runInit(configDir)
    expect(result.source).toBe('created')
    expect(result.initialized).toBe(true)
    // The caller's initial config landed verbatim; nothing was claimed.
    expect(result.config?.workspaces).toEqual([])
    expect(result.config?.activeWorkspaceId).toBeNull()
  })

  it('a genuine first install is created silently with no traces', () => {
    const { configDir } = makeConfigDir()
    const probe = runStorage<{ traces: boolean; source: string }>(configDir, `(async () => {
  return { traces: workspaceDataTracesExist(), source: recoverStoredConfig().source };
})()`)
    expect(probe.result.traces).toBe(false)
    expect(probe.result.source).toBe('created')

    const init = runInit(configDir)
    expect(init.result.initialized).toBe(true)
    expect(init.result.source).toBe('created')
    expect(init.result.config?.workspaces).toEqual([])
    // The first successful write already laid down the next recovery net.
    expect(existsSync(join(configDir, 'config.last-good.json'))).toBe(true)
    expect(runStorage<{ traces: boolean }>(configDir, `(async () => { return { traces: workspaceDataTracesExist() }; })()`).result.traces).toBe(true)
  })

  it('addWorkspace anchors every newly minted identity next to its data directory', () => {
    const { configDir } = makeConfigDir()
    const rootPath = makeWorkspaceRoot(configDir, 'alpha')
    const { result } = runStorage<{ id: string; name: string; rootPath: string; slug: string; createdAt: number; folderConfigExists: boolean; identityInFolder: boolean; storedId: string | null }>(
      configDir,
      `(async () => {
  await initializeStoredConfigIfMissing(initial);
  const ws = addWorkspace({ rootPath: ${JSON.stringify(rootPath)}, name: 'Alpha' });
  const identity = JSON.parse(readFileSync(join(process.env.POLO_AI_CONFIG_DIR!, 'workspaces', ws.id, 'identity.json'), 'utf-8'));
  const stored = loadStoredConfigReadonly();
  return {
    ...identity,
    folderConfigExists: existsSync(join(ws.rootPath, 'config.json')),
    identityInFolder: existsSync(join(ws.rootPath, 'identity.json')),
    storedId: stored?.workspaces[0]?.id ?? null,
  };
})()`,
    )
    expect(result.storedId).toBe(result.id)
    expect(result.name).toBe('Alpha')
    expect(result.rootPath).toBe(rootPath)
    expect(result.slug).toBe('alpha')
    expect(typeof result.createdAt).toBe('number')
    // The workspace FOLDER carries its own folder config, never the identity anchor.
    expect(result.folderConfigExists).toBe(true)
    expect(result.identityInFolder).toBe(false)
  })

  it('WSID-11: a logout reset keeps stale remnants unrevived, newer evidence still recovers', () => {
    const { configDir } = makeConfigDir()
    const workspaceRoot = makeWorkspaceRoot(configDir, 'main')
    const workspaceId = 'aaaaaaa8-0000-4000-8000-000000000008'
    const dataDir = makeDataDir(configDir, workspaceId)
    const identityPath = join(dataDir, 'identity.json')
    writeFileSync(identityPath, JSON.stringify({
      id: workspaceId, name: 'Main', rootPath: workspaceRoot, slug: 'main', createdAt: 123,
    }), 'utf-8')

    saveIdentityConfig(configDir, workspaceId, workspaceRoot)
    const cleared = runStorage<{ backupGone: boolean }>(configDir, `(async () => {
  await clearAllConfig();
  return { backupGone: !existsSync(join(process.env.POLO_AI_CONFIG_DIR!, 'config.last-good.json')) };
})()`)
    expect(cleared.result.backupGone).toBe(true)
    const markerPath = join(configDir, '.config-reset-at')
    expect(existsSync(markerPath)).toBe(true)
    const markerMs = statSync(markerPath).mtimeMs

    // Simulate the crash-mid-cleanup case: an old anchor survives the reset
    // (clearAllConfig removed the whole data dir, so recreate the remnant and
    // stamp it OLDER than the marker, as a leftover would be).
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(identityPath, JSON.stringify({
      id: workspaceId, name: 'Main', rootPath: workspaceRoot, slug: 'main', createdAt: 123,
    }), 'utf-8')
    utimesSync(identityPath, new Date(markerMs - 60_000), new Date(markerMs - 60_000))
    const stale = runInit(configDir)
    expect(stale.result.source).toBe('created')
    expect(stale.result.initialized).toBe(true)
    expect(stale.result.config?.workspaces).toEqual([])
    expect(stale.result.config?.activeWorkspaceId).toBeNull()

    // Evidence NEWER than the marker is not part of the reset — recover it.
    utimesSync(identityPath, new Date(markerMs + 60_000), new Date(markerMs + 60_000))
    rmSync(join(configDir, 'config.json'), { force: true })
    rmSync(join(configDir, 'config.last-good.json'), { force: true })
    const newer = runInit(configDir)
    expect(newer.result.source).toBe('claimed_anchors')
    expect(newer.result.config?.workspaces.map(w => w.id)).toEqual([workspaceId])
  })
})
