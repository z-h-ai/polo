import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'
import {
  markerPreviousTarget,
  parseServerMarkers,
  planDiskClean,
  protectedVersionsFromMarkers,
  type MarkerEntry,
  type VolumeEntry,
} from './updates-disk-clean'

const script = join(import.meta.dir, 'updates-disk-clean.ts')
const fixtures: string[] = []

// One fresh fixture per CLI test: the updates-server releases-volume layout
// (polo-release-pull.ts writes /data/releases/electron/releases/<version>;
// publish-electron-release.ts keeps electron/latest pointing at one).
function makeFixture(options: { latest?: boolean } = {}): string {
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
  if (options.latest !== false) {
    symlinkSync(join('releases', '0.93.0'), join(root, 'electron', 'latest'))
  }
  return root
}

function volumeExists(fixture: string, name: string): boolean {
  return existsSync(join(fixture, 'electron', 'releases', name))
}

function runCli(args: string[], env: Record<string, string> = {}): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('bun', [script, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
  })
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}

/**
 * A fake ssh binary for server-mode tests (P1-14): updates-server-exec.sh
 * builds the remote command as its final argument, so the stub dispatches on
 * the snippet content and replays canned answers from env vars.
 */
function makeFakeSsh(): string {
  const path = join(mkdtempSync(join(tmpdir(), 'polo-updates-disk-clean-ssh-')), 'fake-ssh')
  fixtures.push(path)
  writeFileSync(
    path,
    [
      '#!/bin/bash',
      '# fake ssh: the last argument is the whole remote command',
      '# (updates-server-exec.sh %q-escapes it, so match space-free anchors)',
      'cmd="${*: -1}"',
      'case "$cmd" in',
      "*release-contract.json*) printf '%s\\n' \"$FAKE_LATEST\"; exit \"${FAKE_LATEST_EXIT:-0}\";;",
      "*rollback-*|*confirmed-*|*compensated-*) printf '%s\\n' \"$FAKE_MARKERS\"; exit \"${FAKE_MARKERS_EXIT:-0}\";;",
      '*-1a*) printf "%s\\n" "$FAKE_LISTING"; exit "${FAKE_LIST_EXIT:-0}";;',
      'esac',
      'exit 0',
      '',
    ].join('\n'),
  )
  chmodSync(path, 0o755)
  return path
}

function serverEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    UPDATES_SSH_BIN: makeFakeSsh(),
    UPDATES_SSH_HOST: 'updates.example',
    UPDATES_SSH_KEY: 'not-a-key',
    FAKE_LISTING: 'd 0.91.0\nd 0.92.0\nd 0.92.1\nd 0.93.0\nd .incoming\n- NOT-A-VERSION',
    FAKE_LATEST: '{"version":"0.93.0"}',
    FAKE_MARKERS: 'MARKER .rollback-0.93.0.json\n{"previousTarget":"releases/0.92.1"}',
    ...overrides,
  }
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
    // No electron/latest in this fixture: with one, judging online=0.92.1
    // against a latest at 0.93.0 would refuse as a mismatch (P1-6).
    const fixture = makeFixture({ latest: false })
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

describe('publisher protection set (P1-6, pure parse)', () => {
  it('reads the previousTarget version out of a live rollback marker', () => {
    expect(
      markerPreviousTarget({ name: '.rollback-0.93.0.json', content: '{"previousTarget":"releases/0.92.1"}' }),
    ).toBe('0.92.1')
    expect(
      markerPreviousTarget({ name: '.confirmed-0.92.0.json', content: '{"previousTarget":"releases/0.91.0"}' }),
    ).toBe('0.91.0')
    // A bootstrap marker legitimately has no predecessor: valid, protects nothing.
    expect(markerPreviousTarget({ name: '.rollback-0.80.0.json', content: '{"previousTarget":null}' })).toBe('')
    // History archives are not live markers.
    expect(markerPreviousTarget({ name: '.compensated-history-0.93.0.json', content: '{"previousTarget":"releases/0.1.0"}' })).toBe('')
  })

  it('reports malformed markers instead of trusting them', () => {
    expect(markerPreviousTarget({ name: '.rollback-0.93.0.json', content: 'not json' })).toBeUndefined()
    expect(markerPreviousTarget({ name: '.rollback-0.93.0.json', content: '{}' })).toBeUndefined()
    expect(markerPreviousTarget({ name: '.rollback-latest.json', content: '{"previousTarget":"releases/0.92.1"}' })).toBeUndefined()
    expect(
      markerPreviousTarget({ name: '.rollback-0.93.0.json', content: '{"previousTarget":"releases/outside"}' }),
    ).toBeUndefined()
  })

  it('protects everything when any marker cannot be trusted (publisher fail-closed parity)', () => {
    const candidates = ['0.91.0', '0.92.0', '0.92.1']
    expect(
      protectedVersionsFromMarkers(
        [{ name: '.rollback-0.93.0.json', content: '{"previousTarget":"releases/0.92.1"}' }],
        candidates,
      ),
    ).toEqual(['0.92.1'])
    expect(protectedVersionsFromMarkers([{ name: '.rollback-0.93.0.json', content: 'garbage' }], candidates)).toEqual(
      candidates,
    )
  })

  it('keeps protected superseded volumes out of the candidates however few slots remain', () => {
    const entries: VolumeEntry[] = [
      { name: '0.91.0', isDir: true },
      { name: '0.92.0', isDir: true },
      { name: '0.92.1', isDir: true },
      { name: '0.93.0', isDir: true },
    ]
    const plan = planDiskClean({
      entries,
      onlineVersion: '0.93.0',
      keepPrevious: 0,
      protectedVersions: ['0.92.1'],
    })
    expect(plan.protectedKeepers).toEqual(['0.92.1'])
    expect(plan.candidates).toEqual(['0.92.0', '0.91.0'])
    expect(plan.rollbackKeepers).toEqual([])
  })

  it('parses the server marker listing including unreadable entries', () => {
    const markers: MarkerEntry[] = parseServerMarkers(
      'MARKER .rollback-0.93.0.json\n{"previousTarget":"releases/0.92.1"}\nMARKER .confirmed-0.92.0.json\n{"previousTarget":"releases/0.91.0"}\nMARKER .compensated-0.91.1.json\nMARKER-UNREADABLE\n',
    )
    expect(markers).toEqual([
      { name: '.rollback-0.93.0.json', content: '{"previousTarget":"releases/0.92.1"}' },
      { name: '.confirmed-0.92.0.json', content: '{"previousTarget":"releases/0.91.0"}' },
      { name: '.compensated-0.91.1.json', content: '' },
    ])
    expect(protectedVersionsFromMarkers(markers, ['0.91.0', '0.92.0', '0.92.1'])).toEqual([
      '0.91.0',
      '0.92.0',
      '0.92.1',
    ]) // the unreadable compensated marker protects everything
  })
})

describe('updates-disk-clean CLI server mode (P1-7/P1-14, fake ssh stub)', () => {
  it('refuses when the remote volume directory is missing (exit 3), judging nothing', () => {
    const result = runCli(['--online-version', '0.93.0'], serverEnv({ FAKE_LIST_EXIT: '3' }))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('远端目录不存在')
    expect(result.stdout).not.toContain('AUDIT')
  })

  it('refuses when --online-version disagrees with the server latest pointer', () => {
    // The classic mistake the review called out: passing the IN-FLIGHT
    // version where the online version belongs. latest says 0.92.1.
    const result = runCli(['--online-version', '0.93.0'], serverEnv({ FAKE_LATEST: '{"version":"0.92.1"}' }))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('线上版本与 electron/latest 不一致')
    expect(result.stderr).toContain('0.93.0')
    expect(result.stderr).toContain('0.92.1')
    expect(result.stdout).not.toContain('AUDIT')
  })

  it('force-keeps the rollback marker previousTarget even with --keep-previous 0', () => {
    const result = runCli(
      ['--online-version', '0.93.0', '--keep-previous', '0'],
      serverEnv({ FAKE_MARKERS: 'MARKER .rollback-0.93.0.json\n{"previousTarget":"releases/0.92.1"}' }),
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('keep-protected /data/releases/electron/releases/0.92.1')
    expect(result.stdout).toContain('would-remove /data/releases/electron/releases/0.92.0')
    expect(result.stdout).toContain('would-remove /data/releases/electron/releases/0.91.0')
    expect(result.stdout).toContain('保护集保留 1 个')
  })

  it('protects every version dir when a remote marker is unreadable (fail closed)', () => {
    const result = runCli(
      ['--online-version', '0.93.0', '--keep-previous', '0'],
      serverEnv({ FAKE_MARKERS: 'MARKER .rollback-0.93.0.json\nMARKER-UNREADABLE\n' }),
    )
    expect(result.status).toBe(0)
    expect(result.stdout).not.toContain('would-remove')
    expect(result.stdout).toContain('keep-protected /data/releases/electron/releases/0.92.1')
    expect(result.stdout).toContain('keep-protected /data/releases/electron/releases/0.92.0')
    expect(result.stdout).toContain('keep-protected /data/releases/electron/releases/0.91.0')
  })

  it('resolves the online version from the server latest with --resolve-online (P1-8)', () => {
    const result = runCli(['--resolve-online'], serverEnv({}))
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('线上（electron/latest）v0.93.0')
    expect(result.stdout).toContain('keep-current /data/releases/electron/releases/0.93.0')
  })
})
