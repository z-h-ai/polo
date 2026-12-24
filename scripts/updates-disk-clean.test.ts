import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'
import { planDiskClean, type VolumeEntry } from './updates-disk-clean'

const script = join(import.meta.dir, 'updates-disk-clean.ts')
const fixtures: string[] = []

// One fresh fixture per CLI test: the updates-server releases-volume layout
// (polo-release-pull.ts writes /data/releases/electron/releases/<version>;
// publish-electron-release.ts keeps electron/latest pointing at one).
function makeFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'polo-updates-disk-clean-'))
  fixtures.push(root)
  const versions = ['0.91.0', '0.92.0', '0.92.1', '0.93.0']
  for (const version of versions) {
    const dir = join(root, 'electron', 'releases', version)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'release-contract.json'), `{"version":"${version}"}\n`)
  }
  const releasesDir = join(root, 'electron', 'releases')
  // Non-version entries the cleaner must ignore, never touch: a symlink on
  // the releases level and an incoming staging dir.
  symlinkSync(join(releasesDir, '0.93.0'), join(releasesDir, 'latest-alias'))
  mkdirSync(join(releasesDir, '.incoming'), { recursive: true })
  writeFileSync(join(releasesDir, 'NOT-A-VERSION'), 'litter\n')
  return root
}

function volumeExists(fixture: string, name: string): boolean {
  return existsSync(join(fixture, 'electron', 'releases', name))
}

function runCli(args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('bun', [script, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
  })
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}

afterAll(() => {
  for (const fixture of fixtures) rmSync(fixture, { recursive: true, force: true })
})

describe('planDiskClean (pure judgement)', () => {
  const entries: VolumeEntry[] = [
    { name: '0.91.0', isDir: true },
    { name: '0.92.0', isDir: true },
    { name: '0.92.1', isDir: true },
    { name: '0.93.0', isDir: true },
    { name: 'latest-alias', isDir: false },
    { name: '.incoming', isDir: true },
  ]

  it('keeps the online version and the most recent superseded one for rollback', () => {
    const plan = planDiskClean({ entries, onlineVersion: '0.93.0', keepPrevious: 1 })
    expect(plan.current).toEqual(['0.93.0'])
    expect(plan.rollbackKeepers).toEqual(['0.92.1'])
    expect(plan.candidates).toEqual(['0.92.0', '0.91.0']) // newest superseded first
    expect(plan.ignored).toEqual(['latest-alias', '.incoming'])
  })

  it('never marks the online version a candidate even with keep-previous 0', () => {
    // Boundary: equal to online is not lower, so 0.92.1 stays.
    const plan = planDiskClean({ entries, onlineVersion: 'v0.92.1', keepPrevious: 0 })
    expect(plan.current).toEqual(['0.92.1', '0.93.0'])
    expect(plan.candidates).toEqual(['0.92.0', '0.91.0'])
    expect(plan.rollbackKeepers).toEqual([])
  })

  it('rejects an online version that is not strict SemVer (fail closed)', () => {
    expect(() => planDiskClean({ entries, onlineVersion: 'latest', keepPrevious: 1 })).toThrow('严格 SemVer')
  })
})

describe('updates-disk-clean CLI (RB-05, local fixture mode)', () => {
  it('dry-run lists the judgement without deleting anything', () => {
    const fixture = makeFixture()
    const result = runCli(['--mode', 'local', '--releases-dir', fixture, '--online-version', '0.93.0'])
    expect(result.status).toBe(0)
    // Audit lines name the action and the volume, never a bare number.
    expect(result.stdout).toContain(`would-remove ${join(fixture, 'electron', 'releases', '0.91.0')}`)
    expect(result.stdout).toContain(`would-remove ${join(fixture, 'electron', 'releases', '0.92.0')}`)
    expect(result.stdout).toContain(`keep-rollback ${join(fixture, 'electron', 'releases', '0.92.1')}`)
    expect(result.stdout).toContain(`keep-current ${join(fixture, 'electron', 'releases', '0.93.0')}`)
    expect(result.stdout).toContain(`ignore ${join(fixture, 'electron', 'releases', '.incoming')}`)
    expect(result.stdout).toContain('未删')
    expect(result.stdout).toContain('--apply')
    expect(result.stdout).not.toContain('removed ')
    // The dry run deleted nothing.
    for (const name of ['0.91.0', '0.92.0', '0.92.1', '0.93.0', '.incoming', 'NOT-A-VERSION', 'latest-alias']) {
      expect(volumeExists(fixture, name)).toBe(true)
    }
  })

  it('--apply removes exactly the superseded candidates', () => {
    const fixture = makeFixture()
    const result = runCli(['--mode', 'local', '--releases-dir', fixture, '--online-version', '0.93.0', '--apply'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`removed ${join(fixture, 'electron', 'releases', '0.91.0')}`)
    expect(result.stdout).toContain(`removed ${join(fixture, 'electron', 'releases', '0.92.0')}`)
    expect(result.stdout).toContain('已删')
    expect(volumeExists(fixture, '0.91.0')).toBe(false)
    expect(volumeExists(fixture, '0.92.0')).toBe(false)
    // Online version and the rollback keeper survive; litter is untouched.
    expect(volumeExists(fixture, '0.92.1')).toBe(true)
    expect(volumeExists(fixture, '0.93.0')).toBe(true)
    expect(volumeExists(fixture, 'NOT-A-VERSION')).toBe(true)
    expect(volumeExists(fixture, '.incoming')).toBe(true)
  })

  it('treats equal-to-online as not superseded even under --apply with keep-previous 0', () => {
    const fixture = makeFixture()
    const result = runCli([
      '--mode', 'local', '--releases-dir', fixture,
      '--online-version', '0.92.1', '--apply', '--keep-previous', '0',
    ])
    expect(result.status).toBe(0)
    // The boundary: 0.92.1 equals online, so it is kept, not removed.
    expect(result.stdout).toContain(`keep-current ${join(fixture, 'electron', 'releases', '0.92.1')}`)
    expect(volumeExists(fixture, '0.92.1')).toBe(true)
    expect(volumeExists(fixture, '0.93.0')).toBe(true)
    expect(volumeExists(fixture, '0.91.0')).toBe(false)
    expect(volumeExists(fixture, '0.92.0')).toBe(false)
  })

  it('refuses to judge without an online version and deletes nothing', () => {
    const fixture = makeFixture()
    const result = runCli(['--mode', 'local', '--releases-dir', fixture, '--apply'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('缺少 --online-version')
    expect(volumeExists(fixture, '0.91.0')).toBe(true)
    expect(volumeExists(fixture, '0.92.0')).toBe(true)
    expect(volumeExists(fixture, '0.93.0')).toBe(true)
  })
})
