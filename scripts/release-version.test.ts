import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  VERSION_FILES,
  checkReleaseVersion,
  defaultRunContentGuard,
  runReleaseCheck,
  setReleaseVersion,
} from './release-version'
import type { ContentGuardSpawnResult, ContentGuardSpawnSync } from './release-version'

const roots: string[] = []
const targetVersion = '1.2.3'

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'polo-release-version-'))
  roots.push(root)
  for (const relativePath of VERSION_FILES) {
    const path = join(root, relativePath)
    const directory = path.slice(0, path.lastIndexOf('/'))
    if (directory !== root) mkdirSync(directory, { recursive: true })
    writeFileSync(path, JSON.stringify({ name: relativePath, version: '0.1.0', private: true }, null, 2) + '\n')
  }
  mkdirSync(join(root, 'packages', 'core'), { recursive: true })
  writeFileSync(join(root, 'packages', 'core', 'package.json'), '{"name":"@polo-ai/core","version":"9.9.9"}\n')
  writeFileSync(join(root, 'bun.lock'), `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "polo-ai",
      "version": "0.1.0",
    },
    "apps/cli": {
      "name": "@polo-ai/cli",
      "version": "0.1.0",
    },
    "apps/electron": {
      "name": "@polo-ai/electron",
      "version": "0.1.0",
    },
    "packages/server": {
      "name": "@polo-ai/server",
      "version": "0.1.0",
    },
    "packages/shared": {
      "name": "@polo-ai/shared",
      "version": "0.1.0",
    },
  },
}\n`)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('release version commands', () => {
  it('synchronizes the five release packages and the lockfile without touching other packages', () => {
    const root = fixture()
    const untouched = readFileSync(join(root, 'packages/core/package.json'), 'utf8')
    setReleaseVersion(root, `v${targetVersion}`, {
      refreshLockfile: () => undefined,
    })

    for (const relativePath of VERSION_FILES) {
      expect(JSON.parse(readFileSync(join(root, relativePath), 'utf8')).version).toBe(targetVersion)
    }
    expect(readFileSync(join(root, 'packages/core/package.json'), 'utf8')).toBe(untouched)
    expect(() => checkReleaseVersion(root, `v${targetVersion}`)).not.toThrow()
  })

  it('rejects malformed requested versions before changing files', () => {
    const root = fixture()
    const before = VERSION_FILES.map((path) => readFileSync(join(root, path), 'utf8'))
    expect(() => setReleaseVersion(root, 'v1.02.3', { refreshLockfile: () => undefined })).toThrow('Invalid strict SemVer')
    expect(VERSION_FILES.map((path) => readFileSync(join(root, path), 'utf8'))).toEqual(before)
  })

  it('rejects a single package drift during check', () => {
    const root = fixture()
    writeFileSync(join(root, 'apps/cli/package.json'), '{"name":"cli","version":"1.2.4"}\n')
    expect(() => checkReleaseVersion(root, `v${targetVersion}`)).toThrow('Version mismatch')
  })

  it('rolls back package and lockfile changes when lockfile refresh fails', () => {
    const root = fixture()
    const beforePackages = VERSION_FILES.map((path) => readFileSync(join(root, path), 'utf8'))
    const beforeLockfile = readFileSync(join(root, 'bun.lock'), 'utf8')
    expect(() => setReleaseVersion(root, `v${targetVersion}`, {
      refreshLockfile: (cwd) => {
        writeFileSync(join(cwd, 'bun.lock'), 'partially-written-lockfile')
        throw new Error('simulated bun failure')
      },
    })).toThrow('simulated bun failure')
    expect(VERSION_FILES.map((path) => readFileSync(join(root, path), 'utf8'))).toEqual(beforePackages)
    expect(readFileSync(join(root, 'bun.lock'), 'utf8')).toBe(beforeLockfile)
  })
})

// POO-593 U2: the CLI `check` branch = version sync first, then the release
// content guard. These tests pin the ordering and the failure semantics with
// an injected guard runner — no real subprocess is spawned here. The real
// end-to-end (`bun run release:version:check` on this repo) is a manual
// verification step, because the CLI resolves the repo root from its own file
// location and would run the guard on the real repository.
describe('runReleaseCheck (CLI check branch: version check, then content guard)', () => {
  it('fails on version drift without ever invoking the content guard', () => {
    const root = fixture()
    writeFileSync(join(root, 'apps/cli/package.json'), '{"name":"cli","version":"1.2.4"}\n')
    let guardCalls = 0
    expect(() => runReleaseCheck(root, 'v0.1.0', {
      runContentGuard: () => {
        guardCalls++
        return 0
      },
    })).toThrow('Version mismatch')
    expect(guardCalls).toBe(0)
  })

  it('runs the guard after versions match and fails the whole check when the guard is red', () => {
    const root = fixture()
    const guardRoots: string[] = []
    const logError = spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() => runReleaseCheck(root, 'v0.1.0', {
        runContentGuard: (guardRoot) => {
          guardRoots.push(guardRoot)
          return 1
        },
      })).toThrow('release content guard failed')
      expect(guardRoots).toEqual([root])
      expect(logError).toHaveBeenCalledWith('发车前守卫未通过（exit 1）；上方若无逐条报告，说明守卫自身没跑起来，同样按红处理')
    } finally {
      logError.mockRestore()
    }
  })

  it('prints the success line when versions and the guard are all green', () => {
    const root = fixture()
    let guardCalls = 0
    const logError = spyOn(console, 'error').mockImplementation(() => {})
    const logInfo = spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(() => runReleaseCheck(root, 'v0.1.0', {
        runContentGuard: () => {
          guardCalls++
          return 0
        },
      })).not.toThrow()
      expect(guardCalls).toBe(1)
      expect(logInfo).toHaveBeenCalledWith('Release version check passed: v0.1.0')
      expect(logError).not.toHaveBeenCalled()
    } finally {
      logError.mockRestore()
      logInfo.mockRestore()
    }
  })
})

// POO-593 U3 review: pin the production spawn contract with a fake spawn —
// exact argv, no `env` key (the guard must inherit the dispatcher's exported
// GIT_FLOW_RELEASE_BRANCH / RELEASE_NOTES; a hand-built env would silently
// blank them and turn the post-merge check into "did not run"), and the
// status→outcome mapping that keeps spawn-level failures from masquerading as
// guard findings.
describe('defaultRunContentGuard (production spawn contract, POO-593 U3 review)', () => {
  it('spawns exactly `bun scripts/release-content-guard.ts check` with cwd+stdio and no env key', () => {
    const root = fixture()
    const calls: Array<{ file: string; args: readonly string[]; options: Record<string, unknown> }> = []
    const fakeSpawn: ContentGuardSpawnSync = (file, args, options) => {
      calls.push({ file, args: [...args], options: { ...options } })
      return { status: 0 }
    }
    expect(defaultRunContentGuard(root, fakeSpawn)).toEqual({ ran: true, status: 0 })
    // toEqual pins the entire options object: adding `env: {}` in production
    // makes the recorded options carry the extra key and fails right here.
    expect(calls).toEqual([{
      file: 'bun',
      args: ['scripts/release-content-guard.ts', 'check'],
      options: { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] },
    }])
  })

  it('maps spawn results: exit 0 green; exit 1 red-as-findings; null status / signal / error not-runnable', () => {
    const root = fixture()
    const spawnWith = (result: ContentGuardSpawnResult): ContentGuardSpawnSync => () => result
    expect(defaultRunContentGuard(root, spawnWith({ status: 0 }))).toEqual({ ran: true, status: 0 })
    expect(defaultRunContentGuard(root, spawnWith({ status: 1 }))).toEqual({ ran: true, status: 1 })
    expect(defaultRunContentGuard(root, spawnWith({ status: null }))).toEqual({ ran: false, reason: 'spawn status null' })
    expect(defaultRunContentGuard(root, spawnWith({ status: null, signal: 'SIGKILL' }))).toEqual({ ran: false, reason: 'signal SIGKILL' })
    expect(defaultRunContentGuard(root, spawnWith({ status: null, error: new Error('spawn bun ENOENT') }))).toEqual({ ran: false, reason: 'spawn bun ENOENT' })
  })
})

// POO-593 U3 review: the red verdict wording must not assert that per-item
// findings exist above — exit non-zero can also mean the guard crashed before
// reporting (e.g. failed dependency auto-install), and a spawn-level failure
// gets its own verdict line with the reason.
describe('runReleaseCheck red verdicts distinguish findings from not-ran (POO-593 U3 review)', () => {
  it('a red exit keeps the verdict red and points above without asserting findings exist', () => {
    const root = fixture()
    const logError = spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() => runReleaseCheck(root, 'v0.1.0', {
        runContentGuard: () => 1,
      })).toThrow('release content guard failed (exit 1)')
      expect(logError).toHaveBeenCalledWith('发车前守卫未通过（exit 1）；上方若无逐条报告，说明守卫自身没跑起来，同样按红处理')
    } finally {
      logError.mockRestore()
    }
  })

  it('a guard that could not run is red too, with the reason on its own verdict line', () => {
    const root = fixture()
    const logError = spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() => runReleaseCheck(root, 'v0.1.0', {
        runContentGuard: () => ({ ran: false, reason: 'spawn bun ENOENT' }),
      })).toThrow('release content guard did not run (spawn bun ENOENT)')
      expect(logError).toHaveBeenCalledWith('发车前守卫未能运行（spawn bun ENOENT）——同样按红处理')
    } finally {
      logError.mockRestore()
    }
  })
})

// POO-593 U3 review: source pin, same convention as release-gate.test.ts —
// the CLI `set` branch must stay guard-free (the version dispatcher's
// renumbering path), and only the `check` branch runs the guard-bearing
// check. Moving the guard into the set path or dropping it from check both
// fail here without spawning anything.
describe('release-version.ts CLI branch source pin (POO-593 U3 review)', () => {
  const source = readFileSync(join(import.meta.dir, 'release-version.ts'), 'utf8')
  const cliBlock = source.slice(source.indexOf('if (import.meta.main)'))

  it('set branch only calls setReleaseVersion; the guard-bearing check stays in the else branch', () => {
    expect(cliBlock).toContain("if (command === 'set') setReleaseVersion(join(import.meta.dir, '..'), input)")
    expect(cliBlock).toContain("else runReleaseCheck(join(import.meta.dir, '..'), input)")
  })
})
