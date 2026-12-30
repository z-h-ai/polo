import { describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, statSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'

import { decideWorkspaceStartupAction } from '../recovery.ts'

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
  source?: string | null
  hadPriorData?: boolean
  deliberateReset?: boolean
  notes?: string | null
  probeSource?: string
  config: { workspaces: Array<{ id: string; name: string; rootPath: string }>; activeWorkspaceId: string | null; activeSessionId: string | null; defaultLlmConnection?: string; llmConnections?: unknown[] } | null
}

/**
 * Probe the recovery source, then run the startup init, and report both —
 * POO-579 review round: `initializeStoredConfigIfMissing` now returns the
 * full outcome (initialized / source / hadPriorData / deliberateReset /
 * notes); the probe source is kept alongside for the corrupt-copy cases.
 */
function runInit(configDir: string): RunResult<InitOutcome> {
  return runStorage(configDir, `(async () => {
  const probe = recoverStoredConfig();
  const outcome = initializeStoredConfigIfMissing(initial);
  return { initialized: outcome.initialized, source: outcome.source, hadPriorData: outcome.hadPriorData, deliberateReset: outcome.deliberateReset, notes: outcome.notes ?? null, probeSource: probe.source, config: loadStoredConfigReadonly() };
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
    expect(stale.result.deliberateReset).toBe(true)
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

  // POO-579 review round 2 (shared-machine scenario): account A logged out
  // (marker stamped), account B logged in and deleted every workspace in the
  // UI (which leaves an EMPTY last-good copy behind), then the app restarts.
  // The per-evidence reset guard must keep A's pre-reset anchor unclaimed —
  // and the whole outcome must carry `deliberateReset` so the desktop never
  // shows the「工作区已重置」notice for a reset the user asked for.
  it('review round 2: B deleting every workspace does not resurrect A\'s pre-reset anchor (per-evidence guard)', () => {
    const { configDir } = makeConfigDir()
    const workspaceRoot = makeWorkspaceRoot(configDir, 'account-a')
    const workspaceId = 'aaaaaa20-0000-4000-8000-000000000020'
    const dataDir = makeDataDir(configDir, workspaceId)
    const identityPath = join(dataDir, 'identity.json')
    writeFileSync(identityPath, JSON.stringify({
      id: workspaceId, name: 'Account A', rootPath: workspaceRoot, slug: 'account-a', createdAt: 123,
    }), 'utf-8')

    saveIdentityConfig(configDir, workspaceId, workspaceRoot)

    // A logs out: marker stamped, last-good dropped, config.json unlinked.
    const loggedOut = runStorage<{ backupGone: boolean }>(configDir, `(async () => {
  await clearAllConfig();
  return { backupGone: !existsSync(join(process.env.POLO_AI_CONFIG_DIR!, 'config.last-good.json')) };
})()`)
    expect(loggedOut.result.backupGone).toBe(true)
    const markerPath = join(configDir, '.config-reset-at')
    const markerMs = statSync(markerPath).mtimeMs

    // B logs in, deletes every workspace in the UI: removeWorkspace deletes
    // each id-shaped data dir, and the emptied config write leaves an EMPTY
    // last-good copy — matching the real deleted-everything state.
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(identityPath, JSON.stringify({
      id: workspaceId, name: 'Account A', rootPath: workspaceRoot, slug: 'account-a', createdAt: 123,
    }), 'utf-8')
    utimesSync(identityPath, new Date(markerMs - 60_000), new Date(markerMs - 60_000))
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [],
      activeWorkspaceId: null,
      activeSessionId: null,
    }), 'utf-8')
    writeFileSync(join(configDir, 'config.last-good.json'), JSON.stringify({
      workspaces: [],
      activeWorkspaceId: null,
      activeSessionId: null,
    }), 'utf-8')
    utimesSync(join(configDir, 'config.last-good.json'), new Date(markerMs + 120_000), new Date(markerMs + 120_000))

    // Next startup: the empty copy (newer than the marker) is not a
    // recoverable identity (review 7), and A's pre-reset anchor is skipped
    // by the per-evidence guard. B's readable empty config stays as-is (no
    // init action) — but the outcome still reports the deliberate reset.
    const restart = runInit(configDir)
    expect(restart.result.initialized).toBe(false)
    expect(restart.result.source).toBeNull()
    expect(restart.result.notes).toBe('reset-marker')
    expect(restart.result.deliberateReset).toBe(true)
    expect(restart.result.config?.workspaces).toEqual([])
    expect(restart.result.config?.activeWorkspaceId).toBeNull()
    // A's identity never came back.
    expect(readJson(join(configDir, 'config.json')).workspaces).toEqual([])
  })

  // POO-579 review round 3: a `created` outcome under a readable reset
  // marker is a deliberate reset EVEN when the machine holds NO id-shaped
  // data directory at all (legacy upgrades, messaging never configured, no
  // workspace ever created — only the default my-workspace FOLDER exists).
  // Previously only a skipped candidate set notes:'reset-marker', so this
  // shape had deliberateReset:false and the「工作区已重置」toast misfired.
  it('review round 3: marker + only my-workspace + missing config → deliberate reset, no notice', () => {
    const { configDir } = makeConfigDir()
    // Only the default workspace FOLDER (content, not an identity data dir).
    mkdirSync(join(configDir, 'workspaces', 'my-workspace'), { recursive: true })
    // A logout stamped the marker; config.json is gone.
    writeFileSync(join(configDir, '.config-reset-at'), `${new Date().toISOString()}\n`, 'utf-8')

    const { result } = runInit(configDir)
    expect(result.initialized).toBe(true)
    expect(result.source).toBe('created')
    expect(result.notes).toBe('reset-marker')
    expect(result.deliberateReset).toBe(true)
    expect(result.config?.workspaces).toEqual([])

    // Composed (review round 2 item 1): that outcome must render as「create
    // the default workspace, tell nobody」— never the reset toast.
    expect(decideWorkspaceStartupAction(0, {
      initialized: true,
      source: 'created',
      hadPriorData: true,
      deliberateReset: true,
    })).toEqual({ kind: 'create-default', notice: null })
  })

  // Review round 3: the per-evidence guard also covers ANCHOR-LESS legacy
  // directories, judged by the directory's own mtime — an anchor-less dir
  // predating the logout marker is not claimed (its messaging bindings would
  // have ridden the claimed UUID back).
  it('review round 3: an anchor-less directory predating the reset marker is not claimed', () => {
    const { configDir } = makeConfigDir()
    const legacyId = 'aaaaaa30-0000-4000-8000-000000000030'
    makeDataDir(configDir, legacyId) // no identity.json — historical leftover
    // Marker stamped AFTER the directory landed.
    writeFileSync(join(configDir, '.config-reset-at'), `${new Date().toISOString()}\n`, 'utf-8')
    const markerMs = statSync(join(configDir, '.config-reset-at')).mtimeMs
    utimesSync(join(configDir, 'workspaces', legacyId), new Date(markerMs - 60_000), new Date(markerMs - 60_000))

    const { result } = runInit(configDir)
    expect(result.initialized).toBe(true)
    expect(result.source).toBe('created')
    expect(result.notes).toBe('reset-marker')
    expect(result.deliberateReset).toBe(true)
    expect(result.config?.workspaces).toEqual([])
  })

  // POO-579 review 6 (WSID-02, adjudicated): the REAL incident shape — the
  // main file was overwritten with a ~126-byte empty config while the
  // identity data stayed on disk. A readable-but-empty config self-heals via
  // the anchor claim instead of trusting the emptied file. Review round 2:
  // the self-heal must OVERLAY the loaded config — settings that survived on
  // the emptied file (llmConnections, preferences) are kept; only the
  // identity fields come from the recovery result.
  it('WSID-02: a readable config emptied to workspaces:[] self-heals from the anchored data dir, keeping surviving settings', () => {
    const { configDir } = makeConfigDir()
    const workspaceRoot = makeWorkspaceRoot(configDir, 'main')
    const workspaceId = 'aaaaaaa9-0000-4000-8000-000000000009'
    writeFileSync(join(makeDataDir(configDir, workspaceId), 'identity.json'), JSON.stringify({
      id: workspaceId, name: 'Main', rootPath: workspaceRoot, slug: 'main', createdAt: 123,
    }), 'utf-8')

    // The incident's exact main-file shape (empty workspaces, null actives)
    // plus the settings that were NOT destroyed by the overwrite.
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [],
      activeWorkspaceId: null,
      activeSessionId: null,
      adminUrl: 'https://polo-admin.example/',
      defaultLlmConnection: 'conn-a',
      llmConnections: [{ slug: 'conn-a', name: 'A' }],
      colorTheme: 'dracula',
    }), 'utf-8')

    const { result } = runInit(configDir)
    expect(result.initialized).toBe(true)
    expect(result.source).toBe('claimed_anchors')
    expect(result.hadPriorData).toBe(true)
    expect(result.deliberateReset).toBe(false)
    expect(result.config?.workspaces.map(w => w.id)).toEqual([workspaceId])
    expect(result.config?.workspaces[0]?.rootPath).toBe(workspaceRoot)
    expect(result.config?.activeWorkspaceId).toBe(workspaceId)
    // Surviving settings ride through the self-heal untouched.
    expect(result.config?.defaultLlmConnection).toBe('conn-a')
    expect(result.config?.llmConnections).toEqual([{ slug: 'conn-a', name: 'A' }])
    expect((result.config as unknown as { colorTheme?: string }).colorTheme).toBe('dracula')
    // The healed config landed on disk with the identity AND the settings.
    const stored = readJson(join(configDir, 'config.json'))
    expect(stored.workspaces[0]?.id).toBe(workspaceId)
    expect(stored.defaultLlmConnection).toBe('conn-a')
  })

  it('WSID-02: a deliberately emptied config with no claimable traces stays empty', () => {
    const { configDir } = makeConfigDir()
    // Only the default workspace FOLDER remains (user deleted all
    // workspaces) — no id-shaped data dir, nothing to claim.
    mkdirSync(join(configDir, 'workspaces', 'my-workspace'), { recursive: true })

    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [],
      activeWorkspaceId: null,
      activeSessionId: null,
    }), 'utf-8')

    const { result } = runInit(configDir)
    expect(result.initialized).toBe(false)
    expect(result.config?.workspaces).toEqual([])
  })

  // POO-579 review 4: an unreadable last-good copy is a TRANSIENT failure —
  // the copy must survive so the next boot can still self-rescue from it,
  // and recovery must fall through to anchor claiming.
  // CNB runner（linux 容器）以 root 跑（-u root）：chmod 权限位对 root 不生效，本用例的「权限位失效→可读写/可读」语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  it.skipIf(process.getuid?.() === 0)('an unreadable (chmod 000) last-good copy is kept, not deleted; anchor claiming takes over', () => {
    const { configDir } = makeConfigDir()
    const workspaceRoot = makeWorkspaceRoot(configDir, 'proj')
    const workspaceId = 'aaaaaa10-0000-4000-8000-000000000010'
    const lastGoodPath = join(configDir, 'config.last-good.json')
    writeFileSync(lastGoodPath, JSON.stringify({
      workspaces: [{ id: workspaceId, name: 'Proj', slug: 'proj', rootPath: workspaceRoot, createdAt: 1 }],
      activeWorkspaceId: workspaceId,
      activeSessionId: null,
    }), 'utf-8')
    // A second, anchored identity proves the fall-through reached claiming.
    const anchorId = 'aaaaaa11-0000-4000-8000-000000000011'
    const anchorRoot = makeWorkspaceRoot(configDir, 'beta')
    writeFileSync(join(makeDataDir(configDir, anchorId), 'identity.json'), JSON.stringify({
      id: anchorId, name: 'Beta', rootPath: anchorRoot, slug: 'beta', createdAt: 2,
    }), 'utf-8')

    chmodSync(lastGoodPath, 0o000)
    try {
      const { result } = runInit(configDir)
      expect(result.source).toBe('claimed_anchors')
      expect(result.config?.workspaces.map(w => w.id)).toEqual([anchorId])
      // The evidence was NOT destroyed — the next boot still gets a shot.
      expect(existsSync(lastGoodPath)).toBe(true)
    } finally {
      chmodSync(lastGoodPath, 0o644)
    }
  })

  // POO-579 review 5: only generateWorkspaceId-shaped directory names are
  // identity data directories; a user workspace root FOLDER dropped under
  // the data dir (its own config.json is the folder marker) is never a
  // claim candidate.
  it('root-folder-shaped directories (own config.json) are not claim candidates', () => {
    const { configDir } = makeConfigDir()
    // `workspaces/remote/` — a root-folder shape with its own folder config.
    const remoteDir = join(configDir, 'workspaces', 'remote')
    mkdirSync(remoteDir, { recursive: true })
    writeFileSync(join(remoteDir, 'config.json'), JSON.stringify({ id: 'folder-local', name: 'remote' }), 'utf-8')

    const { result } = runInit(configDir)
    expect(result.source).toBe('created')
    expect(result.config?.workspaces).toEqual([])
    // The folder was left untouched.
    expect(existsSync(join(remoteDir, 'config.json'))).toBe(true)
  })

  // POO-579 review 7: a parsed-but-EMPTY backup is not a recoverable
  // identity — reporting `recovered_backup` for it would misrepresent a
  // fresh start as a restore; it flows on to claiming/creation instead.
  it('a last-good copy with an empty workspaces array does not count as recovered_backup', () => {
    const { configDir } = makeConfigDir()
    writeFileSync(join(configDir, 'config.last-good.json'), JSON.stringify({
      workspaces: [],
      activeWorkspaceId: null,
      activeSessionId: null,
    }), 'utf-8')

    const { result } = runInit(configDir)
    expect(result.source).toBe('created')
    expect(result.config?.workspaces).toEqual([])
  })
})
