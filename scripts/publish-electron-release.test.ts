import { createHash } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'
import { createReleaseContract } from './electron-release-contract'
import { RELEASE_ASSET_NAMES } from './electron-release-draft-identity'
import {
  confirmRelease,
  assertConfirmedRelease,
  assertFinalizedRelease,
  assertNotLatest,
  assertRollbackTarget,
  projectedDiskUsage,
  prepareReleaseRollback,
  publish,
  finalizeRelease,
  rollback,
  rollbackFailedRelease,
  sameContents,
  validateSource,
  type ReleaseArguments,
} from './publish-electron-release'

const repository = 'polo/polo'
const commitSha = 'a'.repeat(40)
const manifestNames = ['latest-mac.yml', 'latest-linux.yml'] as const
const testPublisherOptions = { capacityCheck: async () => {} }

interface Fixture {
  root: string
  source: string
  volume: string
  args: ReleaseArguments
}

async function createFixture(version = '1.0.0'): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'polo-release-'))
  const source = join(root, 'source')
  const volume = join(root, 'volume')
  await Promise.all([mkdir(source), mkdir(volume)])
  const files = {
    macosZip: join(source, 'Polo-AI-x64.zip'),
    macosArm64Zip: join(source, 'Polo-AI-arm64.zip'),
    macosX64Dmg: join(source, 'Polo-AI-x64.dmg'),
    macosArm64Dmg: join(source, 'Polo-AI-arm64.dmg'),
    linuxAppImage: join(source, 'Polo-AI-x64.AppImage'),
    windowsExe: join(source, 'Polo-AI-x64.exe'),
    installApp: join(source, 'install-app.sh'),
  }
  await Promise.all([
    writeFile(files.macosZip, 'macOS release'),
    writeFile(files.macosArm64Zip, 'macOS arm64 release'),
    writeFile(files.macosX64Dmg, 'macOS x64 DMG'),
    writeFile(files.macosArm64Dmg, 'macOS arm64 DMG'),
    writeFile(files.linuxAppImage, 'Linux release'),
    writeFile(files.windowsExe, 'Windows release'),
    writeFile(files.installApp, '#!/bin/sh\n'),
  ])
  const artifacts = [files.macosZip, files.linuxAppImage]
  for (let index = 0; index < manifestNames.length; index += 1) {
    const artifact = artifacts[index]!
    const contents = await readFile(artifact)
    const hash = createHash('sha512').update(contents).digest('base64')
    const name = artifact.split('/').pop()!
    await writeFile(
      join(source, manifestNames[index]!),
      `version: ${version}\nfiles:\n  - url: ${name}\n    sha512: ${hash}\n    size: ${contents.byteLength}\npath: ${name}\nsha512: ${hash}\n`,
    )
  }
  // The current contract schema requires the macOS updater manifest to carry
  // the arm64 updater ZIP (POL-268 recurrence gate).
  {
    const arm64Contents = await readFile(files.macosArm64Zip)
    const arm64Hash = createHash('sha512').update(arm64Contents).digest('base64')
    const manifestPath = join(source, 'latest-mac.yml')
    await writeFile(
      manifestPath,
      (await readFile(manifestPath, 'utf8')).replace(
        'files:\n',
        `files:\n  - url: Polo-AI-arm64.zip\n    sha512: ${arm64Hash}\n    size: ${arm64Contents.byteLength}\n`,
      ),
    )
  }
  const contract = await createReleaseContract({
    repository,
    tag: `v${version}`,
    version,
    commitSha,
    publishedAt: '2026-08-07T12:00:00.000Z',
    ...files,
  })
  await writeFile(join(source, 'release-contract.json'), `${JSON.stringify(contract, null, 2)}\n`)
  return {
    root,
    source,
    volume,
    args: { source, releasesDir: volume, version, repository, tag: `v${version}`, commitSha },
  }
}

async function destroy(fixture: Fixture): Promise<void> {
  await rm(fixture.root, { recursive: true, force: true })
}

describe('release publisher validation', () => {
  it('reports the deployed publisher capability for the release workflow probe', async () => {
    // POL-268: electron-release.yml runs this read-only command on the
    // updates server before pulling a Draft; an image built before the
    // dual-architecture contract exits non-zero on the unknown command.
    const probe = Bun.spawn([
      process.execPath,
      join(import.meta.dir, 'publish-electron-release.ts'),
      'capability',
    ], { stdout: 'pipe', stderr: 'pipe' })
    const [stdout, exitCode] = await Promise.all([
      new Response(probe.stdout).text(),
      probe.exited,
    ])
    expect(exitCode).toBe(0)
    expect(stdout).toContain('POLO_RELEASE_PUBLISHER_SCHEMA=3')
    expect(stdout).toContain(`POLO_RELEASE_PUBLISHER_ASSETS=${RELEASE_ASSET_NAMES.length}`)
  })

  it('accepts the complete curated release directory', async () => {
    const fixture = await createFixture()
    try {
      expect((await validateSource(fixture.source, fixture.args)).files).toHaveLength(10)
    } finally { await destroy(fixture) }
  })

  it('accepts the Electron Builder macOS ZIP and DMG manifest', async () => {
    const fixture = await createFixture()
    try {
      const manifestPath = join(fixture.source, 'latest-mac.yml')
      const manifest = await readFile(manifestPath, 'utf8')
      const dmgContents = await readFile(join(fixture.source, 'Polo-AI-x64.dmg'))
      const dmgHash = createHash('sha512').update(dmgContents).digest('base64')
      await writeFile(
        manifestPath,
        manifest.replace(
          'files:\n',
          `files:\n  - url: Polo-AI-x64.dmg\n    sha512: ${dmgHash}\n    size: ${dmgContents.byteLength}\n`,
        ),
      )

      const validated = await validateSource(fixture.source, fixture.args)

      expect(validated.manifests['latest-mac.yml'].files).toHaveLength(3)
      expect(validated.manifests['latest-mac.yml'].files.map(entry => entry.url)).toEqual([
        'Polo-AI-x64.dmg',
        'Polo-AI-arm64.zip',
        'Polo-AI-x64.zip',
      ])
    } finally { await destroy(fixture) }
  })

  it('rejects a current-schema macOS manifest without the arm64 updater ZIP', async () => {
    const fixture = await createFixture()
    try {
      const manifestPath = join(fixture.source, 'latest-mac.yml')
      await writeFile(
        manifestPath,
        (await readFile(manifestPath, 'utf8')).replace(
          /  - url: Polo-AI-arm64\.zip\n    sha512: [^\n]+\n    size: \d+\n/,
          '',
        ),
      )

      await expect(validateSource(fixture.source, fixture.args))
        .rejects.toThrow('must reference the arm64 updater ZIP')
    } finally { await destroy(fixture) }
  })

  it('rejects unsupported updater artifacts', async () => {
    const fixture = await createFixture()
    try {
      const manifestPath = join(fixture.source, 'latest-mac.yml')
      const manifest = await readFile(manifestPath, 'utf8')
      await writeFile(
        manifestPath,
        manifest.replace(
          'files:\n',
          `files:\n  - url: unexpected.pkg\n    sha512: ${'a'.repeat(88)}\n    size: 123\n`,
        ),
      )

      await expect(validateSource(fixture.source, fixture.args))
        .rejects.toThrow('references an unsupported artifact')
    } finally { await destroy(fixture) }
  })

  it('rejects incorrect manifest version, size, and hashes', async () => {
    const fixture = await createFixture()
    try {
      const manifest = join(fixture.source, 'latest-mac.yml')
      const original = await readFile(manifest, 'utf8')
      await writeFile(manifest, original.replace('version: 1.0.0', 'version: 2.0.0'))
      await expect(validateSource(fixture.source, fixture.args)).rejects.toThrow('has version')
      await writeFile(manifest, original.replace(/size: \d+/, 'size: 999'))
      await expect(validateSource(fixture.source, fixture.args)).rejects.toThrow('incorrect size')
      await writeFile(manifest, original.replace(/sha512: .+/g, 'sha512: invalid'))
      await expect(validateSource(fixture.source, fixture.args)).rejects.toThrow('incorrect SHA-512')
    } finally { await destroy(fixture) }
  })

  it('rejects missing, extra, and unsafe entries', async () => {
    const fixture = await createFixture()
    try {
      await rm(join(fixture.source, 'latest-linux.yml'))
      await expect(validateSource(fixture.source, fixture.args)).rejects.toThrow()
      await writeFile(join(fixture.source, 'latest-linux.yml'), 'invalid')
      await writeFile(join(fixture.source, 'extra.exe'), 'unexpected')
      await expect(validateSource(fixture.source, fixture.args)).rejects.toThrow('unexpected=[extra.exe]')
      await rm(join(fixture.source, 'extra.exe'))
      await symlink('../outside', join(fixture.source, 'Polo-AI-x64.AppImage.link'))
      await expect(validateSource(fixture.source, fixture.args)).rejects.toThrow('unexpected=')
    } finally { await destroy(fixture) }
  })

  it('rejects a contract SHA-256 mismatch', async () => {
    const fixture = await createFixture()
    try {
      await writeFile(join(fixture.source, 'Polo-AI-x64.zip'), 'changed')
      await expect(validateSource(fixture.source, fixture.args)).rejects.toThrow('incorrect SHA-256')
    } finally { await destroy(fixture) }
  })
})

describe('release publisher filesystem behavior', () => {
  it('publishes atomically and treats an identical retry as idempotent', async () => {
    const fixture = await createFixture()
    try {
      let capacityChecks = 0
      const options = { capacityCheck: async () => { capacityChecks += 1 } }
      expect(await publish(fixture.args, options)).toBe('published')
      expect(await readlink(join(fixture.volume, 'electron', 'latest'))).toBe('releases/1.0.0')
      expect(await publish(fixture.args, options)).toBe('idempotent')
      expect(capacityChecks).toBe(1)
      await confirmRelease(fixture.volume, '1.0.0')
    } finally { await destroy(fixture) }
  })

  it('rejects a same-version overwrite with different contents', async () => {
    const fixture = await createFixture()
    try {
      await publish(fixture.args, testPublisherOptions)
      await writeFile(join(fixture.volume, 'electron', 'releases', '1.0.0', 'install-app.sh'), 'changed')
      await expect(publish(fixture.args, testPublisherOptions)).rejects.toThrow('different contents')
    } finally { await destroy(fixture) }
  })

  it('rejects downgrade and an existing PVC lock', async () => {
    const newer = await createFixture('2.0.0')
    try {
      await publish(newer.args, testPublisherOptions)
      const older = await createFixture('1.0.0')
      try {
        older.args.releasesDir = newer.volume
        await expect(publish(older.args, testPublisherOptions)).rejects.toThrow('version downgrade')
      } finally { await destroy(older) }
      await mkdir(join(newer.volume, 'electron', '.publisher.lock'))
      await expect(publish(newer.args, testPublisherOptions)).rejects.toThrow('PVC lock')
    } finally { await destroy(newer) }
  })

  it('keeps three newest releases and can roll back without deletion', async () => {
    const first = await createFixture('1.0.0')
    try {
      for (const version of ['1.0.0', '1.1.0', '1.2.0', '1.3.0']) {
        const fixture = version === '1.0.0' ? first : await createFixture(version)
        fixture.args.releasesDir = first.volume
        await publish(fixture.args, testPublisherOptions)
        await confirmRelease(first.volume, version)
        if (fixture !== first) await destroy(fixture)
      }
      expect((await readdir(join(first.volume, 'electron', 'releases'))).sort()).toEqual([
        '1.1.0', '1.2.0', '1.3.0',
      ])
      await rollback(first.volume, '1.1.0')
      expect(await readlink(join(first.volume, 'electron', 'latest'))).toBe('releases/1.1.0')
      expect((await readdir(join(first.volume, 'electron', 'releases'))).sort()).toEqual([
        '1.1.0', '1.2.0', '1.3.0',
      ])
    } finally { await destroy(first) }
  })

  it('restores the exact pre-publish target after failed verification', async () => {
    const first = await createFixture('1.0.0')
    const second = await createFixture('1.1.0')
    try {
      second.args.releasesDir = first.volume
      await publish(first.args, testPublisherOptions)
      await confirmRelease(first.volume, '1.0.0')
      await publish(second.args, testPublisherOptions)
      await rollbackFailedRelease(first.volume, '1.1.0')
      expect(await readlink(join(first.volume, 'electron', 'latest'))).toBe('releases/1.0.0')
      await assertNotLatest(first.volume, '1.1.0')
      await assertRollbackTarget(first.volume, '1.1.0')
    } finally {
      await destroy(second)
      await destroy(first)
    }
  })

  it('restores the prepared exact predecessor when an asynchronous pull fails before switching latest', async () => {
    const first = await createFixture('1.0.0')
    try {
      await publish(first.args, testPublisherOptions)
      await confirmRelease(first.volume, '1.0.0')
      await prepareReleaseRollback(first.volume, '1.1.0')
      await rollbackFailedRelease(first.volume, '1.1.0')
      expect(await readlink(join(first.volume, 'electron', 'latest'))).toBe('releases/1.0.0')
      await assertRollbackTarget(first.volume, '1.1.0')
    } finally { await destroy(first) }
  })

  it('keeps a manually selected oldest release until an unconfirmed next release can roll back to it', async () => {
    const first = await createFixture('1.0.0')
    try {
      for (const version of ['1.0.0', '1.1.0', '1.2.0']) {
        const fixture = version === '1.0.0' ? first : await createFixture(version)
        fixture.args.releasesDir = first.volume
        await publish(fixture.args, testPublisherOptions)
        await confirmRelease(first.volume, version)
        if (fixture !== first) await destroy(fixture)
      }
      await rollback(first.volume, '1.0.0')
      const next = await createFixture('1.3.0')
      try {
        next.args.releasesDir = first.volume
        await publish(next.args, testPublisherOptions)
        await rollbackFailedRelease(first.volume, '1.3.0')
        expect(await readlink(join(first.volume, 'electron', 'latest'))).toBe('releases/1.0.0')
        expect(await readdir(join(first.volume, 'electron', 'releases'))).toContain('1.0.0')
      } finally { await destroy(next) }
    } finally { await destroy(first) }
  })

  it('keeps a durable confirmation marker for retriable finalization compensation', async () => {
    const first = await createFixture('1.0.0')
    try {
      await publish(first.args, testPublisherOptions)
      await confirmRelease(first.volume, '1.0.0')
      await confirmRelease(first.volume, '1.0.0')
      await assertConfirmedRelease(first.volume, '1.0.0')
      await rollbackFailedRelease(first.volume, '1.0.0')
      await expect(readlink(join(first.volume, 'electron', 'latest'))).rejects.toThrow()
    } finally { await destroy(first) }
  })

  it('archives an exactly asserted compensation without permanently pinning latest', async () => {
    const first = await createFixture('1.0.0')
    const second = await createFixture('1.1.0')
    try {
      second.args.releasesDir = first.volume
      await publish(first.args, testPublisherOptions)
      await confirmRelease(first.volume, '1.0.0')
      await publish(second.args, testPublisherOptions)
      await rollbackFailedRelease(first.volume, '1.1.0')
      await assertRollbackTarget(first.volume, '1.1.0')
      await rollback(first.volume, '1.1.0')
      await rollbackFailedRelease(first.volume, '1.1.0')
      await assertRollbackTarget(first.volume, '1.1.0')
      expect(await readlink(join(first.volume, 'electron', 'latest'))).toBe('releases/1.1.0')
      expect(await readFile(join(first.volume, 'electron', '.compensated-history-1.1.0.json'), 'utf8'))
        .toContain('releases/1.0.0')
    } finally {
      await destroy(second)
      await destroy(first)
    }
  })

  it('prefers a live same-version retry marker over archived compensation and restores its exact predecessor', async () => {
    const first = await createFixture('1.0.0')
    const second = await createFixture('1.1.0')
    try {
      second.args.releasesDir = first.volume
      await publish(first.args, testPublisherOptions)
      await confirmRelease(first.volume, '1.0.0')

      await publish(second.args, testPublisherOptions)
      await rollbackFailedRelease(first.volume, '1.1.0')
      await assertRollbackTarget(first.volume, '1.1.0')
      expect(await readlink(join(first.volume, 'electron', 'latest'))).toBe('releases/1.0.0')

      // The immutable directory is retried with a new live rollback marker.
      // Its predecessor must win over the old compensation archive, before
      // and after production confirmation changes it to .confirmed.
      expect(await publish(second.args, testPublisherOptions)).toBe('idempotent')
      await expect(assertRollbackTarget(first.volume, '1.1.0')).rejects.toThrow('not its exact predecessor')
      await confirmRelease(first.volume, '1.1.0')
      await expect(assertRollbackTarget(first.volume, '1.1.0')).rejects.toThrow('not its exact predecessor')
      await rollbackFailedRelease(first.volume, '1.1.0')
      await assertRollbackTarget(first.volume, '1.1.0')
      expect(await readlink(join(first.volume, 'electron', 'latest'))).toBe('releases/1.0.0')
    } finally {
      await destroy(second)
      await destroy(first)
    }
  })

  it('resumes a confirmed identical retry without overwriting its original rollback predecessor', async () => {
    const first = await createFixture('1.0.0')
    const second = await createFixture('1.1.0')
    try {
      second.args.releasesDir = first.volume
      await publish(first.args, testPublisherOptions)
      await confirmRelease(first.volume, '1.0.0')
      await publish(second.args, testPublisherOptions)
      await confirmRelease(first.volume, '1.1.0')

      expect(await publish(second.args, testPublisherOptions)).toBe('idempotent')
      await assertConfirmedRelease(first.volume, '1.1.0')
      await rollbackFailedRelease(first.volume, '1.1.0')
      expect(await readlink(join(first.volume, 'electron', 'latest'))).toBe('releases/1.0.0')
    } finally {
      await destroy(second)
      await destroy(first)
    }
  })

  it('records the actual manual rollback pointer as a later publish predecessor while retaining archival compensation history', async () => {
    const first = await createFixture('1.0.0')
    const second = await createFixture('1.1.0')
    const failed = await createFixture('1.2.0')
    const next = await createFixture('1.3.0')
    try {
      second.args.releasesDir = first.volume
      failed.args.releasesDir = first.volume
      next.args.releasesDir = first.volume
      await publish(first.args, testPublisherOptions)
      await confirmRelease(first.volume, '1.0.0')
      await finalizeRelease(first.volume, '1.0.0')
      await publish(second.args, testPublisherOptions)
      await confirmRelease(first.volume, '1.1.0')
      await finalizeRelease(first.volume, '1.1.0')
      await publish(failed.args, testPublisherOptions)
      await rollbackFailedRelease(first.volume, '1.2.0')
      await assertRollbackTarget(first.volume, '1.2.0')
      await rollback(first.volume, '1.0.0')

      await publish(next.args, testPublisherOptions)
      expect(JSON.parse(await readFile(join(first.volume, 'electron', '.rollback-1.3.0.json'), 'utf8')))
        .toMatchObject({ previousTarget: 'releases/1.0.0' })
      expect(await readFile(join(first.volume, 'electron', '.compensated-history-1.2.0.json'), 'utf8'))
        .toContain('releases/1.1.0')
      await confirmRelease(first.volume, '1.3.0')
      await finalizeRelease(first.volume, '1.3.0')
      await assertFinalizedRelease(first.volume, '1.3.0')
      expect((await readdir(join(first.volume, 'electron', 'releases'))).sort()).toEqual([
        '1.1.0', '1.2.0', '1.3.0',
      ])
    } finally {
      await destroy(next)
      await destroy(failed)
      await destroy(second)
      await destroy(first)
    }
  })

  it('finalizes a successful GitHub publication by returning retention to exactly three releases', async () => {
    const first = await createFixture('1.0.0')
    try {
      for (const version of ['1.0.0', '1.1.0', '1.2.0']) {
        const fixture = version === '1.0.0' ? first : await createFixture(version)
        fixture.args.releasesDir = first.volume
        await publish(fixture.args, testPublisherOptions)
        await confirmRelease(first.volume, version)
        if (fixture !== first) await destroy(fixture)
      }
      await rollback(first.volume, '1.0.0')
      const next = await createFixture('1.3.0')
      try {
        next.args.releasesDir = first.volume
        await publish(next.args, testPublisherOptions)
        await confirmRelease(first.volume, '1.3.0')
        await finalizeRelease(first.volume, '1.3.0')
        await finalizeRelease(first.volume, '1.3.0')
        await assertFinalizedRelease(first.volume, '1.3.0')
        expect((await readdir(join(first.volume, 'electron', 'releases'))).sort()).toEqual([
          '1.1.0', '1.2.0', '1.3.0',
        ])
      } finally { await destroy(next) }
    } finally { await destroy(first) }
  })

  it('persists and compares the complete finalized SemVer inventory, including bootstrap histories below three', async () => {
    const first = await createFixture('1.0.0')
    try {
      await publish(first.args, testPublisherOptions)
      await confirmRelease(first.volume, '1.0.0')
      await finalizeRelease(first.volume, '1.0.0')
      const markerPath = join(first.volume, 'electron', '.finalized-1.0.0.json')
      expect(JSON.parse(await readFile(markerPath, 'utf8'))).toMatchObject({
        sourceReleaseCount: 1,
        expectedVersions: ['1.0.0'],
      })
      await assertFinalizedRelease(first.volume, '1.0.0')
    } finally { await destroy(first) }
  })

  it('rejects a finalized marker whose complete retained SemVer set differs from disk', async () => {
    const first = await createFixture('1.0.0')
    const second = await createFixture('1.1.0')
    const third = await createFixture('1.2.0')
    try {
      second.args.releasesDir = first.volume
      third.args.releasesDir = first.volume
      for (const fixture of [first, second, third]) {
        await publish(fixture.args, testPublisherOptions)
        await confirmRelease(first.volume, fixture.args.version)
      }
      await finalizeRelease(first.volume, '1.2.0')
      const markerPath = join(first.volume, 'electron', '.finalized-1.2.0.json')
      await writeFile(markerPath, JSON.stringify({
        schemaVersion: 1,
        version: '1.2.0',
        latestTarget: 'releases/1.2.0',
        sourceReleaseCount: 3,
        expectedVersions: ['1.0.0', '1.2.0', '1.3.0'],
      }))
      await expect(assertFinalizedRelease(first.volume, '1.2.0')).rejects.toThrow('inventory differs')
    } finally {
      await destroy(third)
      await destroy(second)
      await destroy(first)
    }
  })

  it('keeps rollback history when retention fails and reports stale-marker cleanup failures for retry', async () => {
    const first = await createFixture('1.0.0')
    const second = await createFixture('1.1.0')
    try {
      second.args.releasesDir = first.volume
      await publish(first.args, testPublisherOptions)
      await confirmRelease(first.volume, '1.0.0')
      await publish(second.args, testPublisherOptions)
      await confirmRelease(first.volume, '1.1.0')

      await expect(finalizeRelease(first.volume, '1.1.0', {
        retentionCleanup: async () => { throw new Error('injected retention failure') },
      })).rejects.toThrow('injected retention failure')
      await assertConfirmedRelease(first.volume, '1.1.0')
      await rollbackFailedRelease(first.volume, '1.1.0')
      await assertRollbackTarget(first.volume, '1.1.0')

      // Recreate the confirmed state to exercise an injected marker-delete
      // failure; assert-finalized must surface it rather than report success.
      await publish(second.args, testPublisherOptions)
      await confirmRelease(first.volume, '1.1.0')
      await expect(finalizeRelease(first.volume, '1.1.0', {
        markerCleanup: async () => { throw new Error('injected marker cleanup failure') },
      })).rejects.toThrow('injected marker cleanup failure')
      await expect(assertFinalizedRelease(first.volume, '1.1.0')).rejects.toThrow('stale rollback markers remain')
      await finalizeRelease(first.volume, '1.1.0')
      await assertFinalizedRelease(first.volume, '1.1.0')
    } finally {
      await destroy(second)
      await destroy(first)
    }
  })

  it('removes latest on a failed bootstrap but retains its release directory', async () => {
    const fixture = await createFixture()
    try {
      await publish(fixture.args, testPublisherOptions)
      await rollbackFailedRelease(fixture.volume, '1.0.0')
      await expect(readlink(join(fixture.volume, 'electron', 'latest'))).rejects.toThrow()
      expect(await readdir(join(fixture.volume, 'electron', 'releases'))).toContain('1.0.0')
      await assertRollbackTarget(fixture.volume, '1.0.0')
    } finally { await destroy(fixture) }
  })

  it('treats a retried compensation as a no-op after the old latest is already restored', async () => {
    const first = await createFixture('1.0.0')
    const second = await createFixture('1.1.0')
    try {
      second.args.releasesDir = first.volume
      await publish(first.args, testPublisherOptions)
      await confirmRelease(first.volume, '1.0.0')
      await publish(second.args, testPublisherOptions)
      await rollbackFailedRelease(first.volume, '1.1.0')
      await rollbackFailedRelease(first.volume, '1.1.0')
      expect(await readlink(join(first.volume, 'electron', 'latest'))).toBe('releases/1.0.0')
      await assertNotLatest(first.volume, '1.1.0')
    } finally {
      await destroy(second)
      await destroy(first)
    }
  })

  it('calculates capacity from current usage plus incoming payload', () => {
    expect(projectedDiskUsage(100, 40, 10, 99)).toBeCloseTo(0.699)
    expect(projectedDiskUsage(100, 40, 10, 101)).toBeCloseTo(0.701)
  })

  it('rejects unsafe rollback version paths in the publisher itself', async () => {
    const fixture = await createFixture()
    try {
      await expect(rollback(fixture.volume, '../latest')).rejects.toThrow('strict SemVer')
      await expect(rollbackFailedRelease(fixture.volume, '../latest')).rejects.toThrow('strict SemVer')
    } finally { await destroy(fixture) }
  })
})

// POO-628 终轮（授权修的回归钉）：sameContents 曾用 JSON.stringify 直比
// inventory——键序＝readdir 序（卷相关），runner 卷上把幂等重试随机判成
// 「contents differ」（run cnb-71u-1kb4oeqeb 实录 4 用例红）。修后键排序再
// 比较：本钉用两个**插入序不同**的同内容目录锁死键序无关语义，并钉内容差异
// （任一字节改写、缺一个文件）照旧 false——安全性质不变。
describe('sameContents key-order independence (POO-628 终轮回归钉)', () => {
  const bytes: Record<string, string> = {
    'Polo-AI-x64.zip': 'macOS release',
    'Polo-AI-arm64.zip': 'macOS arm64 release',
    'Polo-AI-x64.dmg': 'macOS x64 DMG',
    'Polo-AI-arm64.dmg': 'macOS arm64 DMG',
    'latest-mac.yml': 'manifest mac',
    'latest-linux.yml': 'manifest linux',
    'release-contract.json': 'contract',
    'install-app.sh': '#!/bin/sh\n',
  }

  it('identical contents built in DIFFERENT insertion orders compare equal', async () => {
    const forward = await mkdtemp(join(tmpdir(), 'polo-same-forward-'))
    const reverse = await mkdtemp(join(tmpdir(), 'polo-same-reverse-'))
    try {
      // 同字节集、相反插入序：排序后键序无关，必须判等（readdir 序在
      // 创建序 FS 与 hash 序 FS 上都不得影响结论）。
      for (const [name, body] of Object.entries(bytes)) await writeFile(join(forward, name), body)
      for (const [name, body] of [...Object.entries(bytes)].reverse()) await writeFile(join(reverse, name), body)
      expect(await sameContents(forward, reverse)).toBe(true)
    } finally {
      await rm(forward, { recursive: true, force: true })
      await rm(reverse, { recursive: true, force: true })
    }
  })

  it('any value difference or an extra/missing key still compares unequal', async () => {
    const left = await mkdtemp(join(tmpdir(), 'polo-same-left-'))
    const right = await mkdtemp(join(tmpdir(), 'polo-same-right-'))
    try {
      for (const [name, body] of Object.entries(bytes)) {
        await writeFile(join(left, name), body)
        await writeFile(join(right, name), body)
      }
      // 任一键值不同（一字节改写）→ false。
      await writeFile(join(right, 'Polo-AI-x64.zip'), 'tampered')
      expect(await sameContents(left, right)).toBe(false)
      await writeFile(join(right, 'Polo-AI-x64.zip'), bytes['Polo-AI-x64.zip']!)
      // 多一个键（右侧多一个文件）→ false。
      await writeFile(join(right, 'unexpected.pkg'), 'extra')
      expect(await sameContents(left, right)).toBe(false)
      await rm(join(right, 'unexpected.pkg'))
      // 缺一个键（右侧少一个文件）→ false。
      await rm(join(right, 'install-app.sh'))
      expect(await sameContents(left, right)).toBe(false)
    } finally {
      await rm(left, { recursive: true, force: true })
      await rm(right, { recursive: true, force: true })
    }
  })
})
