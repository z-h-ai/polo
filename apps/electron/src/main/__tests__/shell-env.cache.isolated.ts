/**
 * POO-413 (PERF-M3) — the shell-environment cache:
 *
 * - pure helpers: parseShellEnvOutput (verbatim-equivalent to the pre-POO-413
 *   inline loop), applyShellEnvVars (VITE_ skip), computeShellEnvCacheKey
 *   (shell path + fixed child env + CONTENT-hashed startup files),
 *   diffShellEnv, shellStartupFilePaths (zsh/bash lists, ZDOTDIR swap);
 * - the four load paths with stubbed shells: miss → synchronous collect +
 *   cache write (0600, atomic), hit → synchronous cache apply + background
 *   re-collect, hit with differences → guarded fold-back + cache rewrite,
 *   failure → the unchanged fallback PATH and NO cache write. Dev-mode /
 *   non-macOS skips. Every log line carries counts only — never a value.
 *
 * Isolated: mock.module('electron' / './logger') pollutes the process
 * registry — never run in the shared parallel lane.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/main/__tests__/shell-env.cache.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const logLines: string[] = []
mock.module('../logger', () => ({
  mainLog: {
    info: (message: string) => logLines.push(message),
    warn: (message: string) => logLines.push(message),
    error: (message: string) => logLines.push(message),
  },
}))

let fakeUserDataDir = '/nonexistent-poo413-user-data'
mock.module('electron', () => ({
  app: {
    getPath: (_name: string) => fakeUserDataDir,
  },
}))

const {
  applyShellEnvVars,
  computeShellEnvCacheKey,
  diffShellEnv,
  loadShellEnv,
  parseShellEnvOutput,
  readShellEnvCache,
  registerShellEnvBaseline,
  shellEnvRuntime,
  shellStartupFilePaths,
} = await import('../shell-env')

// ── saved process state (every test restores it) ─────────────────────────────
const savedEnv: Record<string, string | undefined> = {}
const TOUCHED_ENV_KEYS = [
  'SHELL',
  'HOME',
  'VITE_DEV_SERVER_URL',
  'ZDOTDIR',
  'POLO_AI_INSTANCE',
  'POLO_SV_TEST_A',
  'POLO_SV_TEST_B',
  'POLO_SV_SEKRET',
  'PATH',
]
const savedPath = process.env.PATH

// The REAL default seams — restored after every test so a leak cannot make a
// later suite silently run against stubs (or spawn real shells).
const realRunShellSync = shellEnvRuntime.runShellSync
const realRunShellAsync = shellEnvRuntime.runShellAsync
const realRefreshDelayMs = shellEnvRuntime.refreshDelayMs

beforeEach(() => {
  for (const key of TOUCHED_ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  delete process.env.PATH // the loader starts from the launchd-minimal env
  logLines.length = 0
  shellEnvRuntime.refreshDelayMs = 0
  // No test may reach the REAL shells through an unstubbed seam.
  shellEnvRuntime.runShellSync = () => {
    throw new Error('unstubbed runShellSync — every test must pin its shell behavior')
  }
  shellEnvRuntime.runShellAsync = () => {
    throw new Error('unstubbed runShellAsync — every test must pin its shell behavior')
  }
})

afterEach(() => {
  for (const key of TOUCHED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  if (savedPath !== undefined) process.env.PATH = savedPath
  shellEnvRuntime.runShellSync = realRunShellSync
  shellEnvRuntime.runShellAsync = realRunShellAsync
  shellEnvRuntime.refreshDelayMs = realRefreshDelayMs
})

const stubOutput = (vars: Record<string, string>): string =>
  `zsh:1: no such file or directory: some-noise\n__ENV_START__\n${Object.entries(vars)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')}\n`

/** The shell-environment variables the stubs introduce (for env restore). */
const STUB_VAR_KEYS = ['POLO_SV_TEST_A', 'POLO_SV_TEST_B', 'POLO_SV_SEKRET', 'PATH', 'VITE_SV_TEST']

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('parseShellEnvOutput (verbatim-equivalent to the pre-POO-413 loop)', () => {
  it('keeps the section after the marker, one key=value per line, `=` past index 0', () => {
    const output = 'startup noise\n__ENV_START__\nA=1\nB=two=parts\nnovalue\n=invisible\n'
    expect(parseShellEnvOutput(output)).toEqual({ A: '1', B: 'two=parts' })
  })

  it('returns nothing without the marker or after an empty section', () => {
    expect(parseShellEnvOutput('no marker at all')).toEqual({})
    expect(parseShellEnvOutput('__ENV_START__')).toEqual({})
  })

  it('keeps VITE_ keys in the RAW map — the VITE_ filter lives in applyShellEnvVars', () => {
    expect(parseShellEnvOutput('__ENV_START__\nVITE_X=1\nA=2')).toEqual({ VITE_X: '1', A: '2' })
  })
})

describe('applyShellEnvVars', () => {
  it('sets non-VITE_ vars, skips VITE_, returns the applied count', () => {
    const applied = applyShellEnvVars({ POLO_SV_TEST_A: 'one', VITE_SV_TEST: 'dev-url' })
    expect(applied).toBe(1)
    expect(process.env.POLO_SV_TEST_A).toBe('one')
    expect(process.env.VITE_SV_TEST).toBeUndefined()
  })
})

describe('diffShellEnv', () => {
  it('reports changed and introduced keys with their fresh values; dropped keys are differences too (value null, H1)', () => {
    const changes = diffShellEnv({ KEEP: 'x', CHANGE: 'old', DROP: 'gone' }, { KEEP: 'x', CHANGE: 'new', ADD: 'arrived' })
    expect(changes).toEqual([
      { key: 'CHANGE', value: 'new' },
      { key: 'ADD', value: 'arrived' },
      { key: 'DROP', value: null },
    ])
  })

  it('returns nothing when the collections are identical', () => {
    expect(diffShellEnv({ A: '1' }, { A: '1' })).toEqual([])
  })
})

describe('computeShellEnvCacheKey (content hashes, never mtimes)', () => {
  const file = (hash: string) => ({ path: '/home/.zshrc', hash })

  it('is stable for the same inputs and changes with every input group', () => {
    // 以下都是喂给纯哈希函数的字面量 fixture（/h、/other），不会 spawn 子进程。
    const base = { shellPath: '/bin/zsh', shellEnv: { HOME: '/h', TERM: 'xterm' }, startupFiles: [file('a')] } // real-config-exempt: 纯哈希 fixture，不 spawn
    const key = computeShellEnvCacheKey(base)
    expect(computeShellEnvCacheKey(base)).toBe(key)
    // Shell path.
    expect(computeShellEnvCacheKey({ ...base, shellPath: '/bin/bash' })).not.toBe(key)
    // A child-env value changed (HOME / SHELL / TMPDIR changes must miss).
    expect(computeShellEnvCacheKey({ ...base, shellEnv: { HOME: '/other', TERM: 'xterm' } })).not.toBe(key) // real-config-exempt: 同上，纯哈希 fixture
    // A startup file's CONTENT changed.
    expect(computeShellEnvCacheKey({ ...base, startupFiles: [file('b')] })).not.toBe(key)
    // A startup file appears or disappears.
    expect(computeShellEnvCacheKey({ ...base, startupFiles: [] })).not.toBe(key)
  })

  it('does not depend on the env object’s key order', () => {
    // real-config-exempt: 两个输入都是喂给纯哈希函数的字面量 fixture，不会 spawn 子进程
    expect(computeShellEnvCacheKey({
      shellPath: '/bin/zsh',
      shellEnv: { HOME: '/h', TERM: 'xterm' }, // real-config-exempt: 纯哈希 fixture，不 spawn
      startupFiles: [],
    })).toBe(computeShellEnvCacheKey({
      shellPath: '/bin/zsh',
      shellEnv: { TERM: 'xterm', HOME: '/h' }, // real-config-exempt: 纯哈希 fixture，不 spawn
      startupFiles: [],
    }))
  })
})

describe('shellStartupFilePaths (zsh / bash lists, ZDOTDIR swap)', () => {
  it('zsh: the /etc group plus the HOME group', () => {
    const paths = shellStartupFilePaths('/bin/zsh', undefined)
    expect(paths).toEqual([
      '/etc/zshenv', '/etc/zprofile', '/etc/zshrc',
      join(homedir(), '.zshenv'), join(homedir(), '.zprofile'), join(homedir(), '.zshrc'), join(homedir(), '.zlogin'),
    ])
  })

  it('bash: /etc/profile plus the bash HOME group', () => {
    const paths = shellStartupFilePaths('/bin/bash', undefined)
    expect(paths).toEqual([
      '/etc/profile',
      join(homedir(), '.bash_profile'), join(homedir(), '.bashrc'), join(homedir(), '.profile'),
    ])
  })

  it('a parent ZDOTDIR replaces the zsh HOME group, not the /etc group', () => {
    const paths = shellStartupFilePaths('/bin/zsh', '/custom/zdot')
    expect(paths).toEqual([
      '/etc/zshenv', '/etc/zprofile', '/etc/zshrc',
      '/custom/zdot/.zshenv', '/custom/zdot/.zprofile', '/custom/zdot/.zshrc', '/custom/zdot/.zlogin',
    ])
  })

  it('the real $ZDOTDIR of this process is honored', () => {
    process.env.ZDOTDIR = '/from-process-env'
    expect(shellStartupFilePaths('/bin/zsh', process.env.ZDOTDIR).some(path => path.startsWith('/from-process-env'))).toBe(true)
  })
})

describe('loadShellEnv — cache paths (stubbed shell, stubbed Electron)', () => {
  let temp: string

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), 'poo413-shell-env-'))
    fakeUserDataDir = temp
  })

  afterEach(() => {
    rmSync(temp, { recursive: true, force: true })
  })

  const cachePath = () => join(temp, 'shell-env-cache.json')

  it('dev mode skips everything (no collection, no cache)', () => {
    process.env.VITE_DEV_SERVER_URL = 'http://localhost:5173'
    let calls = 0
    shellEnvRuntime.runShellSync = () => {
      calls += 1
      return ''
    }
    loadShellEnv()
    expect(calls).toBe(0)
    expect(existsSync(cachePath())).toBe(false)
  })

  it('non-macOS skips everything', () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'linux' })
    let calls = 0
    shellEnvRuntime.runShellSync = () => {
      calls += 1
      return ''
    }
    try {
      loadShellEnv()
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform })
    }
    expect(calls).toBe(0)
    expect(existsSync(cachePath())).toBe(false)
  })

  it('MISS: collects synchronously, applies, writes the cache atomically with 0600', async () => {
    let calls = 0
    let seenCommand = ''
    shellEnvRuntime.runShellSync = (command) => {
      calls += 1
      seenCommand = command
      return stubOutput({
        POLO_SV_TEST_A: 'one',
        PATH: '/stub/bin:/usr/bin',
        POLO_SV_SEKRET: 'super-secret-value',
        VITE_SV_TEST: 'dev-url',
      })
    }
    loadShellEnv()

    // The env was applied (VITE_ skipped).
    expect(process.env.POLO_SV_TEST_A).toBe('one')
    expect(process.env.PATH).toBe('/stub/bin:/usr/bin')
    expect(process.env.VITE_SV_TEST).toBeUndefined()
    // The command is unchanged.
    expect(seenCommand).toBe(`${process.env.SHELL ?? '/bin/zsh'} -l -i -c 'echo __ENV_START__ && env'`)
    // The cache landed, is valid JSON { key, vars }, and is 0600.
    expect(calls).toBe(1)
    expect(existsSync(cachePath())).toBe(true)
    const mode = statSync(cachePath()).mode & 0o777
    expect(mode).toBe(0o600)
    const cache = readShellEnvCache(cachePath())
    expect(cache).not.toBeNull()
    expect(cache!.vars.POLO_SV_TEST_A).toBe('one')
    // Logs carry counts only — never a variable value.
    const allLogs = logLines.join('\n')
    expect(allLogs).not.toContain('super-secret-value')
    expect(allLogs).not.toContain('/stub/bin')
    expect(allLogs).toContain('[shell-env] Loaded 3 environment variables')
  })

  it('HIT: applies the cache synchronously, never spawns the shell, refreshes in background', async () => {
    // First load: a MISS that writes the cache.
    shellEnvRuntime.runShellSync = () => stubOutput({ POLO_SV_TEST_A: 'one', PATH: '/stub/bin:/usr/bin' })
    loadShellEnv()
    expect(existsSync(cachePath())).toBe(true)

    // Second load: the cache key still matches → no sync spawn, instant apply.
    let syncCalls = 0
    shellEnvRuntime.runShellSync = () => {
      syncCalls += 1
      throw new Error('the hit path must not spawn the shell')
    }
    process.env.POLO_SV_TEST_A = 'stale-value-that-must-be-overwritten'
    loadShellEnv()
    expect(syncCalls).toBe(0)
    expect(process.env.POLO_SV_TEST_A).toBe('one')
    expect(process.env.PATH).toBe('/stub/bin:/usr/bin')
    expect(logLines.join('\n')).toContain('[shell-env] Applied')

    // Background re-collection with an UNCHANGED output → nothing re-applied,
    // and the process.env stays exactly the cached-applied one.
    shellEnvRuntime.runShellAsync = (_command, _options, onResult) => {
      onResult(null, stubOutput({ POLO_SV_TEST_A: 'one', PATH: '/stub/bin:/usr/bin' }))
    }
    await sleep(20)
    expect(process.env.POLO_SV_TEST_A).toBe('one')
    // The cache rewrite may or may not fire (identical key + vars → no-op).
    expect(readShellEnvCache(cachePath())).not.toBeNull()
  })

  it('HIT with differences: fold-back only under the guard, then the cache is rewritten', async () => {
    // MISS first (writes the cache), then a HIT, then the background
    // collection answers a CHANGED environment while the app has also LAYERED
    // onto the applied PATH (re-anchoring the guard, like main/index.ts).
    shellEnvRuntime.runShellSync = () => stubOutput({
      POLO_SV_TEST_A: 'one',
      PATH: '/stub/bin:/usr/bin',
    })
    loadShellEnv()

    process.env.POLO_SV_TEST_A = 'stale-value-that-must-be-overwritten'
    loadShellEnv() // HIT
    expect(process.env.POLO_SV_TEST_A).toBe('one')

    // The "app" prepended its own dir onto the applied PATH and re-anchored
    // the refresh guard — exactly what main/index.ts does for its bin dirs.
    process.env.PATH = `/app-layered:${process.env.PATH}`
    registerShellEnvBaseline(['PATH'])
    // …and the shell now answers with a changed A, a changed PATH and a NEW key.
    shellEnvRuntime.runShellAsync = (_command, _options, onResult) => {
      onResult(null, stubOutput({
        POLO_SV_TEST_A: 'two',
        PATH: '/fresh/bin:/usr/bin',
        POLO_SV_TEST_B: 'arrived',
      }))
    }
    await sleep(20)

    // A: current value was still the cached-applied one → updated.
    expect(process.env.POLO_SV_TEST_A).toBe('two')
    // PATH: the drift folded in AND the app's layer stays in front (H2) —
    // a PATH changed outside the hashed startup files reaches this process.
    expect(process.env.PATH).toBe('/app-layered:/fresh/bin:/usr/bin')
    // B: a new key nothing claimed → applied.
    expect(process.env.POLO_SV_TEST_B).toBe('arrived')
    // The cache now holds the fresh vars.
    const cache = readShellEnvCache(cachePath())
    expect(cache!.vars.POLO_SV_TEST_A).toBe('two')
    expect(cache!.vars.POLO_SV_TEST_B).toBe('arrived')
    // Logs carry counts only.
    expect(logLines.join('\n')).not.toContain('arrived')
    expect(logLines.join('\n')).toContain('[shell-env] Background re-collection updated 3 environment variables')
  })

  it('HIT with an OPAQUE app modification of PATH (no re-anchor): the refresh never clobbers it', async () => {
    shellEnvRuntime.runShellSync = () => stubOutput({ PATH: '/stub/bin:/usr/bin' })
    loadShellEnv()
    loadShellEnv() // HIT

    // The app replaced the applied PATH wholesale WITHOUT registering a
    // baseline: the guard cannot separate an app-owned value from drift, so
    // it keeps refusing to overwrite it.
    process.env.PATH = '/app-modified:/usr/bin'
    shellEnvRuntime.runShellAsync = (_command, _options, onResult) => {
      onResult(null, stubOutput({ PATH: '/fresh/bin:/usr/bin' }))
    }
    await sleep(20)

    expect(process.env.PATH).toBe('/app-modified:/usr/bin')
    // The drift IS a difference — the cache still moves forward.
    expect(readShellEnvCache(cachePath())!.vars.PATH).toBe('/fresh/bin:/usr/bin')
  })

  it('registerShellEnvBaseline is idempotent and ACCUMULATES layers across calls (N1)', async () => {
    shellEnvRuntime.runShellSync = () => stubOutput({ PATH: '/usr/bin' })
    loadShellEnv() // MISS — cached PATH '/usr/bin'
    loadShellEnv() // HIT

    // The app layers its bin dirs and registers…
    process.env.PATH = `/app/bin:/app/uv:${process.env.PATH}`
    registerShellEnvBaseline(['PATH'])
    // …re-registers the UNCHANGED value (must be a no-op for the layer)…
    registerShellEnvBaseline(['PATH'])
    // …then prepends ANOTHER layer and registers again.
    process.env.PATH = `/new/tool/dir:${process.env.PATH}`
    registerShellEnvBaseline(['PATH'])

    // The shell now answers a drifted PATH.
    shellEnvRuntime.runShellAsync = (_command, _options, onResult) => {
      onResult(null, stubOutput({ PATH: '/freshshell/bin:/usr/bin' }))
    }
    await sleep(20)

    // EVERY registered layer stays in front of the folded fresh value — the
    // bundled bin dirs cannot disappear from the folded PATH (N1).
    expect(process.env.PATH).toBe('/new/tool/dir:/app/bin:/app/uv:/freshshell/bin:/usr/bin')
    // And the cache moves forward with the fresh value.
    expect(readShellEnvCache(cachePath())!.vars.PATH).toBe('/freshshell/bin:/usr/bin')
  })

  it('the refresh re-hashes the startup files and rewrites the cache key when they changed after launch (M1)', async () => {
    const zdot = join(temp, 'zdot-drift')
    mkdirSync(zdot, { recursive: true })
    const zshrc = join(zdot, '.zshrc')
    writeFileSync(zshrc, 'export POLO_SV_TEST_A=one')
    process.env.ZDOTDIR = zdot

    shellEnvRuntime.runShellSync = () => stubOutput({ POLO_SV_TEST_A: 'one' })
    loadShellEnv() // MISS — the cache carries the CURRENT file hash
    const firstKey = readShellEnvCache(cachePath())!.key

    loadShellEnv() // HIT
    // The startup file changes AFTER launch; the background collection
    // answers the SAME variables.
    writeFileSync(zshrc, 'export POLO_SV_TEST_A=changed')
    shellEnvRuntime.runShellAsync = (_command, _options, onResult) => {
      onResult(null, stubOutput({ POLO_SV_TEST_A: 'one' }))
    }
    await sleep(20)

    // The cache is rewritten under the NEW key: the next launch hits instead
    // of re-collecting (M1), even though the variables did not change.
    const cache = readShellEnvCache(cachePath())!
    expect(cache.key).not.toBe(firstKey)
    expect(cache.key).toMatch(/^[0-9a-f]{64}$/)
    expect(cache.vars.POLO_SV_TEST_A).toBe('one')
  })

  it('the refresh runs with the FROZEN startup child env and key inputs, not the mid-process env (M1)', async () => {
    shellEnvRuntime.runShellSync = () => stubOutput({ POLO_SV_TEST_A: 'one' })
    loadShellEnv() // MISS
    const cacheBefore = readShellEnvCache(cachePath())

    loadShellEnv() // HIT
    // The parent env drifts after launch: HOME changes and a ZDOTDIR appears.
    // The refresh must keep the STARTUP inputs (the exact env the key was
    // computed from) — otherwise the recomputed key would differ from the
    // startup one and the rewritten cache would miss again next launch.
    process.env.HOME = '/poo413/elsewhere'
    process.env.ZDOTDIR = '/poo413/elsewhere-zdot'
    let seenAsyncEnv: Record<string, string | undefined> | null = null
    shellEnvRuntime.runShellAsync = (_command, options, onResult) => {
      seenAsyncEnv = (options as { env?: Record<string, string | undefined> }).env ?? null
      onResult(null, stubOutput({ POLO_SV_TEST_A: 'one' }))
    }
    await sleep(20)

    // The spawned refresh runs under the FROZEN child env…
    expect(seenAsyncEnv).not.toBeNull()
    expect(seenAsyncEnv!.HOME).not.toBe('/poo413/elsewhere')
    // …and an identical collection over unchanged key inputs leaves the
    // cache untouched (no rewrite, no bogus new key).
    expect(readShellEnvCache(cachePath())).toEqual(cacheBefore)
  })

  it('HIT and the shell DROPPED a key: the injection is undone and the rewritten cache loses the key (H1)', async () => {
    // MISS writes the cache with two keys.
    shellEnvRuntime.runShellSync = () => stubOutput({ POLO_SV_TEST_A: 'one', POLO_SV_TEST_B: 'two' })
    loadShellEnv()
    expect(process.env.POLO_SV_TEST_B).toBe('two')
    // Simulate a key the shell environment INJECTED: before this process ran,
    // it did not exist — the HIT's pre-application snapshot records undefined.
    delete process.env.POLO_SV_TEST_B
    loadShellEnv() // HIT

    // The background collection now answers WITHOUT POLO_SV_TEST_B.
    shellEnvRuntime.runShellAsync = (_command, _options, onResult) => {
      onResult(null, stubOutput({ POLO_SV_TEST_A: 'one' }))
    }
    await sleep(20)

    // The dropped key left process.env (the snapshot had none to restore)…
    expect(process.env.POLO_SV_TEST_B).toBeUndefined()
    expect(process.env.POLO_SV_TEST_A).toBe('one')
    // …and the REWRITTEN cache no longer carries it — the next launch cannot
    // re-inject what the user deleted (H1).
    const cache = readShellEnvCache(cachePath())
    expect(cache!.vars.POLO_SV_TEST_A).toBe('one')
    expect(cache!.vars.POLO_SV_TEST_B).toBeUndefined()
  })

  it('HIT and the shell dropped a key the app changed meanwhile: no restore, but the cache is still rewritten (H1)', async () => {
    shellEnvRuntime.runShellSync = () => stubOutput({ POLO_SV_TEST_A: 'one', POLO_SV_TEST_B: 'two' })
    loadShellEnv()
    delete process.env.POLO_SV_TEST_B
    loadShellEnv() // HIT — applies the cached values again
    // The app overwrote the cached-applied value after startup.
    process.env.POLO_SV_TEST_B = 'app-owned'

    shellEnvRuntime.runShellAsync = (_command, _options, onResult) => {
      onResult(null, stubOutput({ POLO_SV_TEST_A: 'one' }))
    }
    await sleep(20)

    // The app-owned value is never clobbered by the restore…
    expect(process.env.POLO_SV_TEST_B).toBe('app-owned')
    // …but the deletion IS a difference: the cache is rewritten without the key.
    const cache = readShellEnvCache(cachePath())
    expect(cache!.vars.POLO_SV_TEST_A).toBe('one')
    expect(cache!.vars.POLO_SV_TEST_B).toBeUndefined()
  })

  it('HIT and the shell dropped a key the PARENT env carried: restored to that value (N3)', async () => {
    shellEnvRuntime.runShellSync = () => stubOutput({ POLO_SV_TEST_A: 'one', POLO_SV_TEST_B: 'cached-two' })
    loadShellEnv() // MISS
    // The parent process carried its own value before the HIT re-applied the
    // cached one — the pre-application snapshot must record it.
    process.env.POLO_SV_TEST_B = 'from-parent'
    loadShellEnv() // HIT

    shellEnvRuntime.runShellAsync = (_command, _options, onResult) => {
      onResult(null, stubOutput({ POLO_SV_TEST_A: 'one' }))
    }
    await sleep(20)

    // The restore goes back to the snapshot, not to "deleted".
    expect(process.env.POLO_SV_TEST_B).toBe('from-parent')
    expect(process.env.POLO_SV_TEST_A).toBe('one')
    // The rewritten cache still loses the dropped key.
    expect(readShellEnvCache(cachePath())!.vars.POLO_SV_TEST_B).toBeUndefined()
  })

  it('HIT and the shell dropped a key whose original value was the EMPTY string: restored to empty (N3)', async () => {
    shellEnvRuntime.runShellSync = () => stubOutput({ POLO_SV_TEST_A: 'one', POLO_SV_TEST_B: 'cached-two' })
    loadShellEnv() // MISS
    // A defined-but-empty original must not be treated as "nothing to
    // restore" (falsy-but-defined).
    process.env.POLO_SV_TEST_B = ''
    loadShellEnv() // HIT

    shellEnvRuntime.runShellAsync = (_command, _options, onResult) => {
      onResult(null, stubOutput({ POLO_SV_TEST_A: 'one' }))
    }
    await sleep(20)

    expect(process.env.POLO_SV_TEST_B).toBe('')
    expect(readShellEnvCache(cachePath())!.vars.POLO_SV_TEST_B).toBeUndefined()
  })

  it('collection failure: the unchanged fallback PATH applies and NO cache is written', () => {
    shellEnvRuntime.runShellSync = () => {
      throw new Error('stub shell failed')
    }
    loadShellEnv()
    expect(process.env.PATH).toContain('/opt/homebrew/bin')
    expect(process.env.PATH!.startsWith('/opt/homebrew/bin:/opt/homebrew/sbin')).toBe(true)
    expect(existsSync(cachePath())).toBe(false)
    expect(logLines.join('\n')).toContain('[shell-env] Adding common paths as fallback')
  })

  it('the refresh NEVER applies VITE_ keys — introduced or changed (L7)', async () => {
    // MISS collects a VITE_ key into the RAW cache (the filter is apply-time).
    shellEnvRuntime.runShellSync = () => stubOutput({ POLO_SV_TEST_A: 'one', VITE_SV_TEST: 'dev-url' })
    loadShellEnv()
    expect(process.env.VITE_SV_TEST).toBeUndefined()

    loadShellEnv() // HIT
    // The background collection CHANGES the VITE_ value and INTRODUCES another.
    shellEnvRuntime.runShellAsync = (_command, _options, onResult) => {
      onResult(null, stubOutput({ POLO_SV_TEST_A: 'two', VITE_SV_TEST: 'other-url', VITE_SV_OTHER: 'new-url' }))
    }
    await sleep(20)

    // The dev-mode protection holds on the refresh path: no VITE_ value ever
    // reaches process.env of a packaged app.
    expect(process.env.VITE_SV_TEST).toBeUndefined()
    expect(process.env.VITE_SV_OTHER).toBeUndefined()
    expect(process.env.POLO_SV_TEST_A).toBe('two')
    // The raw keys still land in the rewritten cache (apply-time filter).
    const cache = readShellEnvCache(cachePath())!
    expect(cache.vars.VITE_SV_TEST).toBe('other-url')
    expect(cache.vars.VITE_SV_OTHER).toBe('new-url')
  })

  it('the background re-collection FAILS: warning only, environment and cache untouched (M4)', async () => {
    shellEnvRuntime.runShellSync = () => stubOutput({ POLO_SV_TEST_A: 'one', PATH: '/stub/bin:/usr/bin' })
    loadShellEnv() // MISS — cache written
    const cacheBefore = readShellEnvCache(cachePath())

    loadShellEnv() // HIT
    // The background collection errors out (shell crashed / budget expiry).
    shellEnvRuntime.runShellAsync = (_command, _options, onResult) => {
      onResult(new Error('stub async shell failed'), undefined)
    }
    await sleep(20)

    expect(process.env.POLO_SV_TEST_A).toBe('one')
    expect(process.env.PATH).toBe('/stub/bin:/usr/bin')
    expect(logLines.join('\n')).toContain('[shell-env] Background re-collection failed; keeping the cached environment')
    expect(readShellEnvCache(cachePath())).toEqual(cacheBefore)

    // Same branch for a callback without stdout (undefined is not a string).
    loadShellEnv() // HIT again
    shellEnvRuntime.runShellAsync = (_command, _options, onResult) => {
      onResult(null, undefined)
    }
    await sleep(20)
    expect(process.env.POLO_SV_TEST_A).toBe('one')
    expect(readShellEnvCache(cachePath())).toEqual(cacheBefore)
  })

  it('a corrupt cache file is a MISS: the sync path runs and rebuilds the cache', () => {
    writeFileSync(cachePath(), 'this is not json {{{')
    shellEnvRuntime.runShellSync = () => stubOutput({ POLO_SV_TEST_A: 'recovered' })
    loadShellEnv()
    expect(process.env.POLO_SV_TEST_A).toBe('recovered')
    expect(readShellEnvCache(cachePath())!.vars.POLO_SV_TEST_A).toBe('recovered')
  })

  it('an EMPTY synchronous collection is NOT cached (L8)', () => {
    shellEnvRuntime.runShellSync = () => stubOutput({})
    loadShellEnv()
    // Caching an empty environment would make the next launch "hit" nothing
    // and never re-collect.
    expect(existsSync(cachePath())).toBe(false)
    expect(logLines.join('\n')).toContain('[shell-env] The shell reported no variables; nothing was cached')
  })

  it('a cache with EMPTY vars is a MISS (L8)', () => {
    writeFileSync(cachePath(), `${JSON.stringify({ key: 'any-key', vars: {} })}\n`, { mode: 0o600 })
    // The reader itself rejects an empty vars map…
    expect(readShellEnvCache(cachePath())).toBeNull()
    // …so the loader takes the sync path instead of "hitting" nothing.
    let calls = 0
    shellEnvRuntime.runShellSync = () => {
      calls += 1
      return stubOutput({ POLO_SV_TEST_A: 'freshly-collected' })
    }
    loadShellEnv()
    expect(calls).toBe(1)
    expect(process.env.POLO_SV_TEST_A).toBe('freshly-collected')
  })

  it('an EMPTY background re-collection keeps the cached environment and cache (L8)', async () => {
    shellEnvRuntime.runShellSync = () => stubOutput({ POLO_SV_TEST_A: 'one' })
    loadShellEnv() // MISS
    const cacheBefore = readShellEnvCache(cachePath())

    loadShellEnv() // HIT
    shellEnvRuntime.runShellAsync = (_command, _options, onResult) => {
      onResult(null, stubOutput({}))
    }
    await sleep(20)

    expect(process.env.POLO_SV_TEST_A).toBe('one')
    expect(logLines.join('\n')).toContain('[shell-env] Background re-collection produced no variables; keeping the cached environment')
    expect(readShellEnvCache(cachePath())).toEqual(cacheBefore)
  })

  it('a cache whose key does not match (changed startup files) is a MISS', () => {
    // A cache written under a DIFFERENT key (as a changed .zshrc produces).
    writeFileSync(cachePath(), `${JSON.stringify({ key: 'a-different-key', vars: { POLO_SV_TEST_A: 'from-old-cache' } })}\n`, { mode: 0o600 })
    let calls = 0
    shellEnvRuntime.runShellSync = () => {
      calls += 1
      return stubOutput({ POLO_SV_TEST_A: 'freshly-collected' })
    }
    loadShellEnv()
    expect(calls).toBe(1)
    expect(process.env.POLO_SV_TEST_A).toBe('freshly-collected')
  })

  it('the real $SHELL of this process is not required: the default is /bin/zsh', () => {
    let seenCommand = ''
    shellEnvRuntime.runShellSync = (command) => {
      seenCommand = command
      return stubOutput({ POLO_SV_TEST_A: 'one' })
    }
    delete process.env.SHELL
    loadShellEnv()
    expect(seenCommand.startsWith('/bin/zsh -l -i -c ')).toBe(true)
  })

  it('ZDOTDIR changes what the key hashes (a changed ZDOTDIR set misses)', () => {
    const zdot = join(temp, 'zdot')
    mkdirSync(zdot, { recursive: true })
    writeFileSync(join(zdot, '.zshrc'), 'export POLO_SV_FROM_ZDOTDIR=1')
    process.env.ZDOTDIR = zdot
    const paths = shellStartupFilePaths('/bin/zsh', process.env.ZDOTDIR)
    expect(paths).toContain(join(zdot, '.zshrc'))
    // And the real file hashes into the key inputs without throwing.
    const hashed: Array<{ path: string; hash: string }> = []
    for (const path of paths) {
      try {
        hashed.push({ path, hash: createHash('sha256').update(readFileSync(path)).digest('hex') })
      } catch {
        // unreadable == absent
      }
    }
    const key = computeShellEnvCacheKey({
      shellPath: '/bin/zsh',
      shellEnv: {},
      startupFiles: hashed,
    })
    expect(key).toMatch(/^[0-9a-f]{64}$/)
  })
})
