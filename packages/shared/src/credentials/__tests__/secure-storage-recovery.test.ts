import { afterEach, describe, expect, it, setSystemTime } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CredentialBackend } from '../backends/types.ts'
import {
  CredentialStorageError,
  SecureStorageBackend,
} from '../backends/secure-storage.ts'
import { CredentialManager } from '../manager.ts'

const tempDirs: string[] = []
const adminCredential = { type: 'admin_token' as const }
/** Pinned clock so backup file names are deterministic. */
const PINNED_INSTANT = new Date('2026-11-29T09:30:12.000Z')
const PINNED_STAMP = '20261129T093012Z'
/** Garbage with a valid size but wrong magic: the file backend treats it as unreadable. */
const UNREADABLE_BYTES = Buffer.alloc(256, 0x5a)

function temporaryDirectory(name: string): string {
  const directory = mkdtempSync(join(tmpdir(), `polo-credential-recovery-${name}-`))
  tempDirs.push(directory)
  return directory
}

/** A legacy path that is never supposed to be read; keeps tests away from ~/.polo-ai. */
function unusedLegacyDirectory(): string {
  return temporaryDirectory('unused-legacy')
}

function isolatedBackend(credentialsDir: string, legacyCredentialsDir = unusedLegacyDirectory()) {
  return new SecureStorageBackend({ credentialsDir, legacyCredentialsDir })
}

/** Await a promise that must reject and hand back the typed error. */
async function captureStorageError(promise: Promise<unknown>): Promise<CredentialStorageError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(CredentialStorageError)
    return error as CredentialStorageError
  }
  throw new Error('expected the credential operation to reject')
}

function namesMatching(directory: string, fragment: string): string[] {
  return readdirSync(directory).filter(name => name.includes(fragment))
}

afterEach(() => {
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true })
  setSystemTime()
  delete process.env.POLO_AI_SHARED_CREDENTIALS_DIR
})

describe('SecureStorageBackend.inspectStore (POO-225)', () => {
  it('tells absent, ready and unreadable apart for the instance file', async () => {
    const credentialsDir = temporaryDirectory('inspect')
    const storePath = join(credentialsDir, 'credentials.enc')
    const backend = isolatedBackend(credentialsDir)
    expect(await backend.inspectStore()).toEqual({ status: 'absent' })

    await backend.set(adminCredential, { value: 'token' })
    expect(await backend.inspectStore()).toEqual({ status: 'ready' })

    writeFileSync(storePath, UNREADABLE_BYTES)
    const unreadable = await backend.inspectStore()
    expect(unreadable).toMatchObject({ status: 'unreadable' })
    if (unreadable.status !== 'unreadable') throw new Error('expected the store to be unreadable')
    expect(unreadable.reason).not.toContain(credentialsDir)
    // list() collapses the very same file into an empty result — which is why
    // the startup health check could not see it before POO-225.
    expect(await backend.list()).toEqual([])
  })

  it('treats a file it cannot read as unreadable, never as absent', async () => {
    const credentialsDir = temporaryDirectory('inspect-unreadable-file')
    writeFileSync(join(credentialsDir, 'credentials.enc'), UNREADABLE_BYTES, { mode: 0o000 })
    expect(await isolatedBackend(credentialsDir).inspectStore()).toMatchObject({ status: 'unreadable' })
  })

  it('looks at the legacy fixed-path file only for a host that allowed legacy migration', async () => {
    const credentialsDir = temporaryDirectory('inspect-custom')
    const legacyDir = temporaryDirectory('inspect-legacy')
    writeFileSync(join(legacyDir, 'credentials.enc'), UNREADABLE_BYTES)

    expect(await isolatedBackend(credentialsDir, legacyDir).inspectStore()).toEqual({ status: 'absent' })
    expect(
      await new SecureStorageBackend({
        credentialsDir,
        legacyCredentialsDir: legacyDir,
        allowLegacyPathMigration: true,
      }).inspectStore(),
    ).toMatchObject({ status: 'unreadable' })
  })
})

describe('CredentialManager.checkHealth store readability (POO-225 OBS-REC-02)', () => {
  it('reports store_unreadable for a store that exists but cannot be read, then clears after reset', async () => {
    const credentialsDir = temporaryDirectory('health')
    process.env.POLO_AI_SHARED_CREDENTIALS_DIR = credentialsDir
    writeFileSync(join(credentialsDir, 'credentials.enc'), UNREADABLE_BYTES)
    const manager = new CredentialManager()

    const before = await manager.checkHealth()
    expect(before.healthy).toBe(false)
    expect(before.issues.map(issue => issue.type)).toEqual(['store_unreadable'])

    await manager.backupAndResetStore()

    const after = await manager.checkHealth()
    expect(after.issues.map(issue => issue.type)).not.toContain('store_unreadable')
    expect(await manager.getAdminTokens()).toBeNull()
  })

  it('rejects backupAndResetStore with LOCAL_CREDENTIAL_WRITE_FAILED when no backend supports it', async () => {
    const credentialsDir = temporaryDirectory('health-unsupported')
    process.env.POLO_AI_SHARED_CREDENTIALS_DIR = credentialsDir
    const manager = new CredentialManager()
    await manager.initialize()
    ;(manager as unknown as { writeBackend: CredentialBackend | null }).writeBackend = {
      name: 'memoryless',
      priority: 1,
      isAvailable: async () => true,
      get: async () => null,
      set: async () => {},
      delete: async () => false,
      list: async () => [],
    }

    const failure = await captureStorageError(manager.backupAndResetStore())
    expect(failure.errorCode).toBe('LOCAL_CREDENTIAL_WRITE_FAILED')
  })
})

describe('SecureStorageBackend.backupAndReset (POO-225)', () => {
  it('backs up the unreadable file byte-for-byte and rebuilds an empty, writable store', async () => {
    setSystemTime(PINNED_INSTANT)
    const credentialsDir = temporaryDirectory('reset')
    const storePath = join(credentialsDir, 'credentials.enc')
    writeFileSync(storePath, UNREADABLE_BYTES, { mode: 0o600 })
    const backend = isolatedBackend(credentialsDir)
    const setFailure = await captureStorageError(backend.set(adminCredential, { value: 'v' }))
    expect(setFailure.errorCode).toBe('LOCAL_CREDENTIAL_STORE_UNREADABLE')

    const result = await backend.backupAndReset()

    const backupPath = `${storePath}.backup-${PINNED_STAMP}`
    expect(result.backups).toEqual([backupPath])
    expect(readFileSync(backupPath)).toEqual(UNREADABLE_BYTES)
    expect(statSync(backupPath).mode & 0o777).toBe(0o600)
    // The rebuilt store is empty and writable again: a sign-in can persist tokens.
    expect(await backend.list()).toEqual([])
    expect(await backend.inspectStore()).toEqual({ status: 'ready' })
    await backend.set(adminCredential, { value: 'new-token' })
    expect(await isolatedBackend(credentialsDir).get(adminCredential)).toEqual({ value: 'new-token' })
    expect(namesMatching(credentialsDir, '.tmp')).toEqual([])
    // The legacy lock claim is released (the native lock file may remain).
    expect(readdirSync(credentialsDir)).not.toContain('.credentials.write.lock')
  })

  it('keeps an earlier same-second backup instead of replacing it', async () => {
    setSystemTime(PINNED_INSTANT)
    const credentialsDir = temporaryDirectory('reset-collision')
    const storePath = join(credentialsDir, 'credentials.enc')
    const earlierBackup = `${storePath}.backup-${PINNED_STAMP}`
    writeFileSync(earlierBackup, Buffer.from('earlier backup'), { mode: 0o600 })
    writeFileSync(storePath, UNREADABLE_BYTES)

    const result = await isolatedBackend(credentialsDir).backupAndReset()

    expect(result.backups).toEqual([`${earlierBackup}.1`])
    expect(readFileSync(earlierBackup).toString()).toBe('earlier backup')
    expect(readFileSync(result.backups[0]!)).toEqual(UNREADABLE_BYTES)
  })

  it('creates an empty store without inventing a backup when no store exists yet', async () => {
    const credentialsDir = temporaryDirectory('reset-empty')
    const backend = isolatedBackend(credentialsDir)

    expect(await backend.backupAndReset()).toEqual({ backups: [] })
    expect(await backend.list()).toEqual([])
    expect(namesMatching(credentialsDir, 'backup')).toEqual([])
  })

  it('restores the original file when the rebuilt store cannot be written', async () => {
    const credentialsDir = temporaryDirectory('reset-rebuild-failure')
    const storePath = join(credentialsDir, 'credentials.enc')
    writeFileSync(storePath, UNREADABLE_BYTES)
    const failing = new SecureStorageBackend({
      credentialsDir,
      legacyCredentialsDir: unusedLegacyDirectory(),
      beforeAtomicRename: () => { throw new Error('injected rename failure') },
    })

    const failure = await captureStorageError(failing.backupAndReset())

    expect(failure.errorCode).toBe('LOCAL_CREDENTIAL_WRITE_FAILED')
    expect(failure.message).toBe('Credential store could not be rebuilt; the original files were restored')
    expect((failure.cause as Error).message).toBe('injected rename failure')
    expect(failure.message).not.toContain(credentialsDir)
    expect(failure.backups).toEqual([])
    expect(readFileSync(storePath)).toEqual(UNREADABLE_BYTES)
    expect(namesMatching(credentialsDir, 'backup')).toEqual([])
    expect(namesMatching(credentialsDir, '.tmp')).toEqual([])
  })

  it('keeps the backup as the only copy when the original path cannot be restored either', async () => {
    const credentialsDir = temporaryDirectory('reset-double-failure')
    const storePath = join(credentialsDir, 'credentials.enc')
    writeFileSync(storePath, UNREADABLE_BYTES)
    // After the backup exists, block the original path with a directory so both
    // the rebuild and the rollback rename fail.
    const blocking = new SecureStorageBackend({
      credentialsDir,
      legacyCredentialsDir: unusedLegacyDirectory(),
      beforeStoreRebuild: () => { mkdirSync(storePath) },
    })

    const failure = await captureStorageError(blocking.backupAndReset())

    expect(failure.errorCode).toBe('LOCAL_CREDENTIAL_WRITE_FAILED')
    expect(failure.message).toBe('Credential store could not be rebuilt; the original files were kept as backups')
    // The surviving backup is reported so the UI can tell the user where it is.
    expect(failure.backups).toHaveLength(1)
    expect(readFileSync(failure.backups[0]!)).toEqual(UNREADABLE_BYTES)
    expect(namesMatching(credentialsDir, 'credentials.enc.backup-')).toHaveLength(1)
    rmSync(storePath, { recursive: true, force: true })
  })

  // CNB runner（linux 容器）以 root 跑（-u root）：chmod 权限位对 root 不生效，本用例的「权限位失效→可读写/可读」语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  it.skipIf(process.getuid?.() === 0)('rolls the instance file back when a later backup cannot be created', async () => {
    const credentialsDir = temporaryDirectory('reset-backup-failure')
    const legacyDir = temporaryDirectory('reset-backup-failure-legacy')
    const storePath = join(credentialsDir, 'credentials.enc')
    const legacyPath = join(legacyDir, 'credentials.enc')
    writeFileSync(storePath, UNREADABLE_BYTES)
    writeFileSync(legacyPath, UNREADABLE_BYTES)
    chmodSync(legacyDir, 0o500)
    try {
      const backend = new SecureStorageBackend({
        credentialsDir,
        legacyCredentialsDir: legacyDir,
        allowLegacyPathMigration: true,
      })
      const failure = await captureStorageError(backend.backupAndReset())

      expect(failure.errorCode).toBe('LOCAL_CREDENTIAL_WRITE_FAILED')
      expect(failure.message).toBe('Credential store could not be backed up; nothing was reset')
      expect(failure.backups).toEqual([])
      expect(readFileSync(storePath)).toEqual(UNREADABLE_BYTES)
      expect(namesMatching(credentialsDir, 'backup')).toEqual([])
    } finally {
      chmodSync(legacyDir, 0o700)
    }
    expect(readFileSync(legacyPath)).toEqual(UNREADABLE_BYTES)
  })

  it('backs up the legacy fixed-path file too when the host allowed legacy migration', async () => {
    setSystemTime(PINNED_INSTANT)
    const credentialsDir = temporaryDirectory('reset-legacy-on')
    const legacyDir = temporaryDirectory('reset-legacy-on-source')
    const storePath = join(credentialsDir, 'credentials.enc')
    const legacyPath = join(legacyDir, 'credentials.enc')
    const legacyBytes = Buffer.alloc(300, 0x3c)
    writeFileSync(storePath, UNREADABLE_BYTES)
    writeFileSync(legacyPath, legacyBytes)
    const backend = new SecureStorageBackend({
      credentialsDir,
      legacyCredentialsDir: legacyDir,
      allowLegacyPathMigration: true,
    })

    const result = await backend.backupAndReset()

    expect(result.backups).toEqual([
      `${storePath}.backup-${PINNED_STAMP}`,
      `${legacyPath}.backup-${PINNED_STAMP}`,
    ])
    expect(existsSync(legacyPath)).toBe(false)
    expect(readFileSync(`${legacyPath}.backup-${PINNED_STAMP}`)).toEqual(legacyBytes)
    // With both old files out of the way the rebuilt instance file is what loads.
    expect(await backend.inspectStore()).toEqual({ status: 'ready' })
  })

  it('never touches the legacy fixed-path file by default', async () => {
    const credentialsDir = temporaryDirectory('reset-legacy-off')
    const legacyDir = temporaryDirectory('reset-legacy-off-source')
    const legacyPath = join(legacyDir, 'credentials.enc')
    writeFileSync(join(credentialsDir, 'credentials.enc'), UNREADABLE_BYTES)
    writeFileSync(legacyPath, UNREADABLE_BYTES)

    const result = await isolatedBackend(credentialsDir, legacyDir).backupAndReset()

    expect(result.backups).toHaveLength(1)
    expect(result.backups[0]!.startsWith(credentialsDir)).toBe(true)
    expect(readdirSync(legacyDir)).toEqual(['credentials.enc'])
    expect(readFileSync(legacyPath)).toEqual(UNREADABLE_BYTES)
  })

  it('holds the cross-process write lock until the rebuilt store is in place', async () => {
    const credentialsDir = temporaryDirectory('reset-locked')
    const storePath = join(credentialsDir, 'credentials.enc')
    writeFileSync(storePath, UNREADABLE_BYTES)
    let announcePause!: () => void
    let unblock!: () => void
    const paused = new Promise<void>(resolve => { announcePause = resolve })
    const gate = new Promise<void>(resolve => { unblock = resolve })
    const resetting = new SecureStorageBackend({
      credentialsDir,
      legacyCredentialsDir: unusedLegacyDirectory(),
      beforeStoreRebuild: async () => {
        announcePause()
        await gate
      },
    })

    const resetPromise = resetting.backupAndReset()
    await paused
    // Backups exist, the corrupted file is gone, the rebuilt one is not written
    // yet — and the writer lock is still held.
    expect(existsSync(join(credentialsDir, '.credentials.write.lock'))).toBe(true)
    expect(existsSync(storePath)).toBe(false)
    expect(namesMatching(credentialsDir, 'credentials.enc.backup-')).toHaveLength(1)

    let writerSettled = false
    const writer = isolatedBackend(credentialsDir)
      .set(adminCredential, { value: 'written-after-reset' })
      .then(() => { writerSettled = true })
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(writerSettled).toBe(false)

    unblock()
    expect((await resetPromise).backups).toHaveLength(1)
    await writer
    // The queued writer landed on the rebuilt store instead of failing with
    // LOCAL_CREDENTIAL_STORE_UNREADABLE.
    expect(await isolatedBackend(credentialsDir).get(adminCredential)).toEqual({ value: 'written-after-reset' })
    expect(readdirSync(credentialsDir)).not.toContain('.credentials.write.lock')
  })
})
