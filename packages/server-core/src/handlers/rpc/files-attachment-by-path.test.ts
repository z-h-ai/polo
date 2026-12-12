import { afterEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS, type DescribeAttachmentRequest, type DescribeAttachmentResult, type StoreAttachmentByPathInput } from '@polo-ai/shared/protocol'
import {
  projectSessionStoreRoot,
  RootedSessionStorage,
  WorkspaceSessionStorage,
  type SessionStorage,
} from '@polo-ai/shared/sessions'
import type { StoredAttachment } from '@polo-ai/core/types'
import type { RpcServer } from '../../transport'
import { SessionManager, createManagedSession } from '../../sessions/SessionManager.ts'
import type { HandlerDeps } from '../handler-deps'
import { ATTACHMENT_STORE_PROGRESS_LIMITS, DESCRIBE_FOLDER_STATS_LIMITS, registerFilesHandlers } from './files.ts'

/** A4 — the shape of one captured `attachment_store_progress` event. */
interface StoreProgressEvent {
  type: 'attachment_store_progress'
  sessionId: string
  progressKey: string
  copiedBytes: number
  totalBytes: number
}

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(path => rm(path, { recursive: true, force: true })),
  )
})

type FakeImageProcessor = {
  getMetadata: (buffer: Buffer) => Promise<{ width: number; height: number } | null>
  process: (input: Buffer | string, opts?: Record<string, unknown>) => Promise<Buffer>
}

function makeImageProcessor(overrides: Partial<FakeImageProcessor> = {}): FakeImageProcessor {
  return {
    getMetadata: async () => null,
    process: async () => Buffer.from('private-thumbnail'),
    ...overrides,
  }
}

function registerPathHandlers(input: {
  storage: SessionStorage
  /** The OWNING workspace root (where the session's store lives). */
  workspaceRoot: string
  sessionId: string
  projectId?: string
  callerWorkspaceId?: string
  callerWorkspaceRoot?: string
  imageProcessor?: FakeImageProcessor
}) {
  const storeRoot = input.projectId
    ? projectSessionStoreRoot(input.workspaceRoot, input.projectId)
    : input.workspaceRoot
  const callerWorkspaceId = input.callerWorkspaceId ?? 'workspace-1'
  const callerWorkspaceRoot = input.callerWorkspaceRoot ?? input.workspaceRoot
  const handlers = new Map<string, (...args: any[]) => Promise<unknown>>()
  // POO-330 (A4): captured pushes — progress events ride
  // RPC_CHANNELS.sessions.EVENT targeted at the invoking client.
  const pushes: Array<{ channel: string; target: unknown; args: unknown[] }> = []
  const server = {
    handle(channel: string, handler: (...args: any[]) => Promise<unknown>) {
      handlers.set(channel, handler)
    },
    push(channel: string, target: unknown, ...args: unknown[]) {
      pushes.push({ channel, target, args })
    },
  } as unknown as RpcServer
  const logger = {
    info() {},
    warn() {},
    error() {},
    debug() {},
  }
  const deps = {
    sessionStorage: input.storage,
    sessionManager: {
      getWorkspaces: () => [
        { id: callerWorkspaceId, name: 'Caller Workspace', rootPath: callerWorkspaceRoot },
        { id: 'workspace-b', name: 'Owning Workspace B', rootPath: input.workspaceRoot },
      ],
      getSessionStoreRoot: (sessionId: string) =>
        sessionId === input.sessionId ? storeRoot : null,
      getSessionPath: (sessionId: string) =>
        sessionId === input.sessionId
          ? input.storage.getSessionPath(storeRoot, sessionId)
          : null,
    },
    platform: {
      appRootPath: callerWorkspaceRoot,
      resourcesPath: callerWorkspaceRoot,
      isPackaged: false,
      appVersion: 'test',
      isDebugMode: false,
      logger,
      imageProcessor: input.imageProcessor ?? makeImageProcessor(),
    },
    oauthFlowStore: {},
  } as unknown as HandlerDeps
  registerFilesHandlers(server, deps)
  const describeHandler = handlers.get(RPC_CHANNELS.file.DESCRIBE_ATTACHMENT)
  const storeHandler = handlers.get(RPC_CHANNELS.file.STORE_ATTACHMENT_BY_PATH)
  if (!describeHandler || !storeHandler) throw new Error('path-flow handlers were not registered')
  const ctx = { clientId: 'client-1', workspaceId: callerWorkspaceId }
  return {
    describe: (req: DescribeAttachmentRequest) =>
      describeHandler(ctx, req) as Promise<DescribeAttachmentResult>,
    storeByPath: (sessionId: string, req: StoreAttachmentByPathInput) =>
      storeHandler(ctx, sessionId, req) as Promise<StoredAttachment>,
    /** A4 — sessions.EVENT pushes captured from the fake server. */
    pushes,
  }
}

function setupWorkspaceFixture() {
  const temp = mkdtempSync(join(tmpdir(), 'polo-files-by-path-'))
  tempDirs.push(temp)
  const workspaceRoot = join(temp, 'configuration-snapshot')
  mkdirSync(workspaceRoot, { recursive: true })
  // Source files live under the REAL home spelling (same pattern as the
  // POO-304 extract-document-text tests): validateFilePath contains a file's
  // REALPATH against the RAW homedir/tmpdir spellings, so a macOS symlinked
  // $TMPDIR (/var/… → /private/var/…) would reject every EXISTING fixture
  // file under tmpdir with "outside allowed directories". Under the real
  // home spelling containment holds on every host.
  const sourceDir = join(realpathSync.native(homedir()), `poo330-test-by-path-${process.pid}-${Date.now()}`)
  mkdirSync(sourceDir, { recursive: true })
  tempDirs.push(sourceDir)
  return { temp, workspaceRoot, sourceDir }
}

async function sha256OfFile(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

describe('file:describeAttachment (POO-330 A1)', () => {
  it('answers missing for a nonexistent path and for malformed input', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-desc-missing'
    storage.ensureSession(workspaceRoot, sessionId)
    const { describe } = registerPathHandlers({ storage, workspaceRoot, sessionId })

    expect(await describe({ path: join(sourceDir, 'nope.txt') })).toEqual({ status: 'missing' })
    expect(await describe({ path: 'relative/path.txt' })).toEqual({ status: 'missing' })
    expect(await describe({ path: '' })).toEqual({ status: 'missing' })
  })

  it('describes a regular file inside allowed dirs with name/size/mime and NO thumbnail for non-images', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-desc-file'
    storage.ensureSession(workspaceRoot, sessionId)
    const { describe } = registerPathHandlers({ storage, workspaceRoot, sessionId })

    const filePath = join(sourceDir, 'notes.txt')
    await Bun.write(filePath, 'hello notes')

    const result = await describe({ path: filePath })
    expect(result.status).toBe('file')
    if (result.status !== 'file') return
    expect(result.allowed).toBe(true)
    expect(result.name).toBe('notes.txt')
    expect(result.size).toBe('hello notes'.length)
    expect(result.mimeType).toBe('text/plain')
    expect(result.type).toBe('text')
    expect(result.thumbnailBase64).toBeUndefined()
  })

  it('POO-332: a zip under the RAW tmpdir (macOS /var symlink ancestor) is allowed AND stores — describe and storeByPath verdicts agree', async () => {
    const { workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-desc-tmpdir-zip'
    storage.ensureSession(workspaceRoot, sessionId)
    const { describe, storeByPath } = registerPathHandlers({ storage, workspaceRoot, sessionId })

    // The acceptance/E2E fixtures root is the RAW `tmpdir()/polo-ai-e2e/…`
    // (journeys/skill-import.ts fixturesBaseDir) — on macOS /var → /private/var
    // makes every file there realpath to /private/var/… while the pre-POO-332
    // handlers compared against the RAW tmpdir spelling: describe answered
    // allowed:false AND storeAttachmentByPath rejected with "Access denied:
    // file path is outside allowed directories". A composer gate allowed:true
    // verdict paired with that store rejection is the shape that silently
    // dropped the staged-by-position zip from the send (message persisted
    // without attachments, session attachments dir empty). The真机 smoke zip
    // rode exactly this drift.
    const fixtureDir = mkdtempSync(join(tmpdir(), 'polo-poo332-zip-'))
    tempDirs.push(fixtureDir)
    const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00])
    const zipPath = join(fixtureDir, 'accept-smoke-skill.zip')
    await Bun.write(zipPath, zipBytes)

    const described = await describe({ path: zipPath })
    expect(described.status).toBe('file')
    if (described.status !== 'file') return
    // POO-325: an archive is an unknown-type attachment — it rides the
    // position flow exactly like the .bin control, so the gate verdict must
    // be allowed and the type stays the unknown-extension 'text' default.
    expect(described.allowed).toBe(true)
    expect(described.type).toBe('text')

    // The verdict AGREEMENT is the invariant: what the gate was told is
    // allowed must store, or the renderer (which never received the bytes)
    // cannot recover the attachment at send time.
    const stored = await storeByPath(sessionId, {
      sourcePath: zipPath,
      name: 'accept-smoke-skill.zip',
      mimeType: described.mimeType,
      type: described.type,
    })
    expect(stored.storedPath).toBeDefined()
    expect(existsSync(stored.storedPath)).toBe(true)
    expect(stored.contentSha256).toBe(createHash('sha256').update(zipBytes).digest('hex'))
  })

  it('marks sensitive-list paths as NOT allowed (renderer falls back to the base64 flow)', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-desc-sensitive'
    storage.ensureSession(workspaceRoot, sessionId)
    const { describe } = registerPathHandlers({ storage, workspaceRoot, sessionId })

    const secretPath = join(sourceDir, '.env')
    await Bun.write(secretPath, 'TOKEN=1')

    const result = await describe({ path: secretPath })
    expect(result.status).toBe('file')
    if (result.status !== 'file') return
    expect(result.allowed).toBe(false)
  })

  it('generates a thumbnail for an IMAGE file only', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-desc-image'
    storage.ensureSession(workspaceRoot, sessionId)
    const { describe } = registerPathHandlers({ storage, workspaceRoot, sessionId })

    const imagePath = join(sourceDir, 'photo.jpeg')
    await Bun.write(imagePath, Buffer.from('fake-jpeg-bytes'))
    const textPath = join(sourceDir, 'doc.txt')
    await Bun.write(textPath, 'plain')

    const imageResult = await describe({ path: imagePath })
    expect(imageResult.status).toBe('file')
    if (imageResult.status === 'file') {
      expect(imageResult.type).toBe('image')
      expect(imageResult.mimeType).toBe('image/jpeg')
      expect(imageResult.thumbnailBase64).toBe(Buffer.from('private-thumbnail').toString('base64'))
    }
    const textResult = await describe({ path: textPath })
    expect(textResult.status).toBe('file')
    if (textResult.status === 'file') {
      expect(textResult.thumbnailBase64).toBeUndefined()
    }
  })

  it('returns bounded folder stats and never follows symlinks', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-desc-dir'
    storage.ensureSession(workspaceRoot, sessionId)
    const { describe } = registerPathHandlers({ storage, workspaceRoot, sessionId })

    const folder = join(sourceDir, 'DropHere')
    const sub = join(folder, 'nested')
    await mkdir(sub, { recursive: true })
    await Bun.write(join(folder, 'a.txt'), 'aaaa')
    await Bun.write(join(sub, 'b.txt'), 'bbbbbb')
    const outside = join(sourceDir, 'outside-secret.txt')
    await Bun.write(outside, 'outside-bytes')
    await symlink(outside, join(folder, 'c-link.txt'))

    const result = await describe({ path: folder })
    expect(result.status).toBe('directory')
    if (result.status !== 'directory') return
    expect(result.allowed).toBe(true)
    expect(result.name).toBe('DropHere')
    expect(result.statsIncluded).toBe(true)
    expect(result.truncated).toBe(false)
    expect(result.fileCount).toBe(2)
    expect(result.totalBytes).toBe(4 + 6)

    const skipped = await describe({ path: folder, includeFolderStats: false })
    expect(skipped.status).toBe('directory')
    if (skipped.status !== 'directory') return
    expect(skipped.statsIncluded).toBe(false)
    expect(skipped.fileCount).toBe(0)
    expect(skipped.totalBytes).toBe(0)
  })

  it('stops the walk at the 10k file cap and reports truncated', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-desc-cap'
    storage.ensureSession(workspaceRoot, sessionId)
    const { describe } = registerPathHandlers({ storage, workspaceRoot, sessionId })

    const folder = join(sourceDir, 'ManyFiles')
    await mkdir(folder, { recursive: true })
    for (let i = 0; i < 5; i += 1) {
      await Bun.write(join(folder, `f${i}.txt`), 'x')
    }

    const previousCap = DESCRIBE_FOLDER_STATS_LIMITS.maxFiles
    DESCRIBE_FOLDER_STATS_LIMITS.maxFiles = 3
    try {
      const result = await describe({ path: folder })
      expect(result.status).toBe('directory')
      if (result.status !== 'directory') return
      expect(result.fileCount).toBe(3)
      expect(result.totalBytes).toBe(3)
      expect(result.truncated).toBe(true)
    } finally {
      DESCRIBE_FOLDER_STATS_LIMITS.maxFiles = previousCap
    }
  })

  it('POO-330 (D2): a directory OUTSIDE allowed dirs answers allowed=false with no stats walk', async () => {
    const { workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-desc-outside-dir'
    storage.ensureSession(workspaceRoot, sessionId)
    const { describe } = registerPathHandlers({ storage, workspaceRoot, sessionId })

    // /usr exists as a REAL directory outside home ∪ tmp ∪ workspace — the
    // renderer must fall back to the current flow for a dropped folder from
    // such a location (no stats walk runs).
    const result = await describe({ path: '/usr' })
    expect(result.status).toBe('directory')
    if (result.status !== 'directory') return
    expect(result.allowed).toBe(false)
    expect(result.name).toBe('usr')
    expect(result.statsIncluded).toBe(false)
    expect(result.fileCount).toBe(0)
    expect(result.totalBytes).toBe(0)
  })

  it('answers missing for a special file (directory read as file branch is impossible)', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-desc-special'
    storage.ensureSession(workspaceRoot, sessionId)
    const { describe } = registerPathHandlers({ storage, workspaceRoot, sessionId })
    // A broken symlink is neither directory nor regular file → not describable.
    const broken = join(sourceDir, 'broken-link')
    await symlink(join(workspaceRoot, 'gone-target'), broken)
    expect(await describe({ path: broken })).toEqual({ status: 'missing' })
  })
})

describe('file:storeAttachmentByPath (POO-330 A1)', () => {
  it('stream-copies a text file into the private session dir with the source sha256 and NO originalPath/resizedBase64', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-store-text'
    storage.ensureSession(workspaceRoot, sessionId)
    const { storeByPath } = registerPathHandlers({ storage, workspaceRoot, sessionId })
    const attachmentsDir = storage.getAttachmentsPath(workspaceRoot, sessionId)

    const sourcePath = join(sourceDir, 'report.txt')
    await Bun.write(sourcePath, 'hello by path')

    const stored = await storeByPath(sessionId, {
      sourcePath,
      name: 'report.txt',
      mimeType: 'text/plain',
      type: 'text',
    })

    expect(stored.storedPath).toStartWith(attachmentsDir)
    expect(stored.contentSha256).toBe(await sha256OfFile(sourcePath))
    expect(stored.originalPath).toBeUndefined()
    expect(stored.wasResized).toBe(false)
    expect(stored.resizedBase64).toBeUndefined()
    expect(stored.type).toBe('text')
    expect(stored.name).toBe('report.txt')
    expect(await readFile(stored.storedPath, 'utf8')).toBe('hello by path')
    if (process.platform !== 'win32') {
      expect((await stat(stored.storedPath)).mode & 0o777).toBe(0o600)
    }
  })

  it('copies a larger file byte-exactly (chunked copy, not whole-file read)', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-store-chunked'
    storage.ensureSession(workspaceRoot, sessionId)
    const { storeByPath } = registerPathHandlers({ storage, workspaceRoot, sessionId })
    const attachmentsDir = storage.getAttachmentsPath(workspaceRoot, sessionId)

    // ~2.5 MB: spans several 1 MiB chunks, well under any inline limit.
    const payload = Buffer.alloc(2_500_000)
    for (let i = 0; i < payload.length; i += 4096) payload[i] = i % 251
    const sourcePath = join(sourceDir, 'big.bin')
    await Bun.write(sourcePath, payload)

    const stored = await storeByPath(sessionId, {
      sourcePath,
      name: 'big.bin',
      mimeType: 'application/octet-stream',
      type: 'unknown',
    })

    expect(stored.size).toBe(payload.length)
    expect(stored.contentSha256).toBe(createHash('sha256').update(payload).digest('hex'))
    const copied = await readFile(stored.storedPath)
    expect(copied.equals(payload)).toBe(true)
    expect(stored.storedPath).toStartWith(attachmentsDir)
  })

  it('keeps the resized version in storedPath, saves the original beside it, and hashes the ORIGINAL bytes', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-store-image'
    storage.ensureSession(workspaceRoot, sessionId)
    const originalBytes = Buffer.from('original-jpeg-payload')
    const resizedBytes = Buffer.from('resized-small')
    // 9000×9000 exceeds the 8000px hard limit → dimension_exceeded → resize path.
    const imageProcessor = makeImageProcessor({
      getMetadata: async () => ({ width: 9000, height: 9000 }),
      process: async (_input, opts) =>
        opts && 'resize' in opts ? resizedBytes : Buffer.from('private-thumbnail'),
    })
    const { storeByPath } = registerPathHandlers({ storage, workspaceRoot, sessionId, imageProcessor })
    const attachmentsDir = storage.getAttachmentsPath(workspaceRoot, sessionId)

    const sourcePath = join(sourceDir, 'photo.jpg')
    await Bun.write(sourcePath, originalBytes)

    const stored = await storeByPath(sessionId, {
      sourcePath,
      name: 'photo.jpg',
      mimeType: 'image/jpeg',
      type: 'image',
    })

    expect(stored.wasResized).toBe(true)
    expect(stored.originalSize).toBe(originalBytes.length)
    expect(await readFile(stored.storedPath)).toEqual(resizedBytes)
    expect(stored.originalPath).toBeTruthy()
    expect(await readFile(stored.originalPath!)).toEqual(originalBytes)
    expect(stored.originalPath!.startsWith(attachmentsDir)).toBe(true)
    expect(stored.contentSha256).toBe(createHash('sha256').update(originalBytes).digest('hex'))
    expect(stored.resizedBase64).toBeUndefined()
    expect(stored.thumbnailPath).toBeTruthy()
  })

  it('stores an UNRESIZED image with a thumbnail and no originalPath', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-store-image-small'
    storage.ensureSession(workspaceRoot, sessionId)
    const originalBytes = Buffer.from('tiny-png-payload')
    const imageProcessor = makeImageProcessor({
      getMetadata: async () => ({ width: 64, height: 64 }),
    })
    const { storeByPath } = registerPathHandlers({ storage, workspaceRoot, sessionId, imageProcessor })

    const sourcePath = join(sourceDir, 'tiny.png')
    await Bun.write(sourcePath, originalBytes)

    const stored = await storeByPath(sessionId, {
      sourcePath,
      name: 'tiny.png',
      mimeType: 'image/png',
      type: 'image',
    })

    expect(stored.wasResized).toBe(false)
    expect(await readFile(stored.storedPath)).toEqual(originalBytes)
    expect(stored.originalPath).toBeUndefined()
    expect(stored.contentSha256).toBe(createHash('sha256').update(originalBytes).digest('hex'))
    expect(stored.thumbnailPath).toBeTruthy()
  })

  it('rejects a source on the sensitive list and leaves the attachments dir empty', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-store-sensitive'
    storage.ensureSession(workspaceRoot, sessionId)
    const { storeByPath } = registerPathHandlers({ storage, workspaceRoot, sessionId })
    const attachmentsDir = storage.getAttachmentsPath(workspaceRoot, sessionId)

    const secretPath = join(sourceDir, '.env')
    await Bun.write(secretPath, 'TOKEN=1')

    await expect(storeByPath(sessionId, {
      sourcePath: secretPath,
      name: '.env',
      mimeType: 'text/plain',
      type: 'text',
    })).rejects.toThrow('Failed to store attachment')
    expect(existsSync(attachmentsDir) ? await readdir(attachmentsDir) : []).toEqual([])
  })

  it('rejects a source outside allowed dirs', async () => {
    const { workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-store-outside'
    storage.ensureSession(workspaceRoot, sessionId)
    const { storeByPath } = registerPathHandlers({ storage, workspaceRoot, sessionId })

    // /usr is outside home ∪ tmp ∪ workspace — refused before any file access.
    await expect(storeByPath(sessionId, {
      sourcePath: '/usr/local/etc/polo-attachment.txt',
      name: 'polo-attachment.txt',
      mimeType: 'text/plain',
      type: 'text',
    })).rejects.toThrow('Access denied')
  })

  it('rejects empty files, directories and vanished sources explicitly', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-store-bad-source'
    storage.ensureSession(workspaceRoot, sessionId)
    const { storeByPath } = registerPathHandlers({ storage, workspaceRoot, sessionId })

    const emptyPath = join(sourceDir, 'empty.txt')
    await Bun.write(emptyPath, '')
    await expect(storeByPath(sessionId, {
      sourcePath: emptyPath,
      name: 'empty.txt',
      mimeType: 'text/plain',
      type: 'text',
    })).rejects.toThrow('Cannot attach empty file')

    const dirPath = join(sourceDir, 'a-folder')
    await mkdir(dirPath)
    await expect(storeByPath(sessionId, {
      sourcePath: dirPath,
      name: 'a-folder',
      mimeType: 'application/octet-stream',
      type: 'unknown',
    })).rejects.toThrow('Refusing non-file attachment source')

    const ghostPath = join(sourceDir, 'ghost.txt')
    await Bun.write(ghostPath, 'temp')
    await rm(ghostPath)
    await expect(storeByPath(sessionId, {
      sourcePath: ghostPath,
      name: 'ghost.txt',
      mimeType: 'text/plain',
      type: 'text',
    })).rejects.toThrow('Failed to store attachment')
  })

  it('refuses when the attachments directory was replaced by a symlink and leaves the target untouched', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'polo-files-by-path-symlink-'))
    tempDirs.push(temp)
    const controlledRoot = join(temp, 'cli-sessions')
    const sessionsRoot = join(controlledRoot, 'scope', 'executions', 'thread', 'sessions')
    const storage = new RootedSessionStorage(sessionsRoot, { controlledRoot })
    const sessionId = 'session-by-path-symlink'
    const workspaceRoot = join(temp, 'configuration-snapshot')
    storage.ensureSession(workspaceRoot, sessionId)
    await rm(storage.getAttachmentsPath(workspaceRoot, sessionId), { recursive: true, force: true })
    const outside = join(temp, 'outside')
    await mkdir(outside)
    await Bun.write(join(outside, '.keep'), '')
    await symlink(outside, storage.getAttachmentsPath(workspaceRoot, sessionId), 'dir')
    const { storeByPath } = registerPathHandlers({ storage, workspaceRoot, sessionId })

    const sourceDir = join(realpathSync.native(homedir()), `poo330-test-by-path-symlink-${process.pid}-${Date.now()}`)
    mkdirSync(sourceDir, { recursive: true })
    tempDirs.push(sourceDir)
    const sourcePath = join(sourceDir, 'note.txt')
    await Bun.write(sourcePath, 'hello')
    await expect(storeByPath(sessionId, {
      sourcePath,
      name: 'note.txt',
      mimeType: 'text/plain',
      type: 'text',
    })).rejects.toThrow('symlink')
    expect(await readdir(outside)).toEqual(['.keep'])
  })

  it('refuses a session that belongs to another workspace (shared identity gate)', async () => {
    const { sourceDir, temp, workspaceRoot } = setupWorkspaceFixture()
    const callerWorkspaceRoot = workspaceRoot
    const otherWorkspaceRoot = join(temp, 'workspace-b')
    mkdirSync(otherWorkspaceRoot, { recursive: true })
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-by-path-xws'
    const projectId = 'prj_by_path'
    const owningStoreRoot = projectSessionStoreRoot(otherWorkspaceRoot, projectId)
    storage.ensureSession(owningStoreRoot, sessionId)
    const { storeByPath } = registerPathHandlers({
      storage,
      workspaceRoot: otherWorkspaceRoot,
      sessionId,
      callerWorkspaceId: 'workspace-1',
      callerWorkspaceRoot,
    })

    const sourcePath = join(sourceDir, 'note.txt')
    await Bun.write(sourcePath, 'hello')
    await expect(storeByPath(sessionId, {
      sourcePath,
      name: 'note.txt',
      mimeType: 'text/plain',
      type: 'text',
    })).rejects.toThrow('identity mismatch')
    // The seeded session dir exists, but the refused store wrote NOTHING into it.
    const seededAttachments = join(owningStoreRoot, 'sessions', sessionId, 'attachments')
    expect(existsSync(seededAttachments) ? await readdir(seededAttachments) : []).toEqual([])
  })

  it('stores a project-session attachment in the project store via real SessionManager', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'polo-files-by-path-sm-'))
    tempDirs.push(tmpRoot)
    const workspace = {
      id: 'ws_test',
      name: 'Test Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    } as never
    const sm = new SessionManager({ workspace })
    const storage = sm.sessionStorage
    const sessionId = 'session-by-path-real-project'
    const projectId = 'prj_by_path_real'
    const managed = createManagedSession(
      { id: sessionId, name: `session ${sessionId}`, projectId, createdAt: Date.now() },
      workspace,
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    storage.ensureSession(sm.getSessionStoreRoot(sessionId)!, sessionId)

    const handlers = new Map<string, (...args: any[]) => Promise<unknown>>()
    const server = {
      handle(channel: string, handler: (...args: any[]) => Promise<unknown>) {
        handlers.set(channel, handler)
      },
    } as unknown as RpcServer
    const logger = { info() {}, warn() {}, error() {}, debug() {} }
    const deps = {
      sessionStorage: storage,
      sessionManager: sm,
      platform: {
        appRootPath: tmpRoot,
        resourcesPath: tmpRoot,
        isPackaged: false,
        appVersion: 'test',
        isDebugMode: false,
        logger,
        imageProcessor: makeImageProcessor(),
      },
      oauthFlowStore: {},
    } as unknown as HandlerDeps
    registerFilesHandlers(server, deps)
    const storeHandler = handlers.get(RPC_CHANNELS.file.STORE_ATTACHMENT_BY_PATH)
    if (!storeHandler) throw new Error('STORE_ATTACHMENT_BY_PATH handler was not registered')

    const sourceDir = join(realpathSync.native(homedir()), `poo330-test-by-path-sm-${process.pid}-${Date.now()}`)
    mkdirSync(sourceDir, { recursive: true })
    tempDirs.push(sourceDir)
    const sourcePath = join(sourceDir, 'project-doc.md')
    await Bun.write(sourcePath, '# From Project Store\n')
    const stored = await storeHandler(
      { clientId: 'client-1', workspaceId: 'ws_test' },
      sessionId,
      { sourcePath, name: 'project-doc.md', mimeType: 'text/markdown', type: 'text' },
    ) as StoredAttachment

    const expectedStoreRoot = projectSessionStoreRoot(tmpRoot, projectId)
    expect(stored.storedPath).toStartWith(join(expectedStoreRoot, 'sessions', sessionId, 'attachments'))
    expect(await readFile(stored.storedPath, 'utf8')).toBe('# From Project Store\n')
    expect(stored.contentSha256).toBe(await sha256OfFile(sourcePath))
    if (process.platform !== 'win32') {
      expect((await stat(stored.storedPath)).mode & 0o777).toBe(0o600)
    }
  })
})

describe('file:storeAttachmentByPath progress events (POO-330 A4)', () => {
  function readProgressEvents(pushes: Array<{ channel: string; target: unknown; args: unknown[] }>): StoreProgressEvent[] {
    return pushes
      .filter(p => p.channel === RPC_CHANNELS.sessions.EVENT)
      .map(p => p.args[0] as StoreProgressEvent)
      .filter(e => e?.type === 'attachment_store_progress')
  }

  it('emits the FIRST block immediately and one COMPLETION event for a multi-chunk copy', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-progress-first-done'
    storage.ensureSession(workspaceRoot, sessionId)
    const { storeByPath, pushes } = registerPathHandlers({ storage, workspaceRoot, sessionId })

    // ~2.5 MB → three 1 MiB blocks (first immediate, middle throttled out,
    // completion forced at the end — at least first + done, per the plan).
    const payload = Buffer.alloc(2_500_000, 7)
    const sourcePath = join(sourceDir, 'progress-big.bin')
    await Bun.write(sourcePath, payload)

    const stored = await storeByPath(sessionId, {
      sourcePath,
      name: 'progress-big.bin',
      mimeType: 'application/octet-stream',
      type: 'unknown',
      progressKey: 'key-first-done',
    })
    expect(stored.size).toBe(payload.length)

    const events = readProgressEvents(pushes)
    expect(events.length).toBeGreaterThanOrEqual(2)
    // FIRST block: emitted immediately, exactly one chunk in.
    const first = events[0]!
    expect(first).toMatchObject({
      type: 'attachment_store_progress',
      sessionId,
      progressKey: 'key-first-done',
      copiedBytes: 1024 * 1024,
      totalBytes: payload.length,
    })
    // COMPLETION: the final emission carries the whole file.
    const last = events[events.length - 1]!
    expect(last).toMatchObject({
      type: 'attachment_store_progress',
      sessionId,
      progressKey: 'key-first-done',
      copiedBytes: payload.length,
      totalBytes: payload.length,
    })
    // Monotonic progress between the ends.
    for (let i = 1; i < events.length; i += 1) {
      expect(events[i]!.copiedBytes).toBeGreaterThan(events[i - 1]!.copiedBytes)
    }
    // Client-targeted to the invoking renderer, on the session event stream.
    const targets = pushes
      .filter(p => p.channel === RPC_CHANNELS.sessions.EVENT)
      .map(p => p.target) as Array<{ to: string; clientId?: string }>
    expect(targets.every(t => t.to === 'client' && t.clientId === 'client-1')).toBe(true)
  })

  it('THROTTLES to first + completion when every block lands inside the interval window', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-progress-throttle'
    storage.ensureSession(workspaceRoot, sessionId)
    const { storeByPath, pushes } = registerPathHandlers({ storage, workspaceRoot, sessionId })

    const payload = Buffer.alloc(2_500_000, 3)
    const sourcePath = join(sourceDir, 'progress-throttled.bin')
    await Bun.write(sourcePath, payload)

    const previousInterval = ATTACHMENT_STORE_PROGRESS_LIMITS.minIntervalMs
    // Every block copies within a second of the first → only the first block
    // and the forced completion may pass the gate (plan: 节流不低于 200ms).
    ATTACHMENT_STORE_PROGRESS_LIMITS.minIntervalMs = 1000
    try {
      await storeByPath(sessionId, {
        sourcePath,
        name: 'progress-throttled.bin',
        mimeType: 'application/octet-stream',
        type: 'unknown',
        progressKey: 'key-throttled',
      })
    } finally {
      ATTACHMENT_STORE_PROGRESS_LIMITS.minIntervalMs = previousInterval
    }

    const events = readProgressEvents(pushes)
    expect(events).toHaveLength(2) // first block + completion, nothing between
    expect(events[0]!.copiedBytes).toBe(1024 * 1024)
    expect(events[1]!.copiedBytes).toBe(payload.length)
    expect(events[0]!.progressKey).toBe('key-throttled')
    expect(events[1]!.progressKey).toBe('key-throttled')
  })

  it('emits NO progress events without a progressKey, and none from the IMAGE branch', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-progress-silent'
    storage.ensureSession(workspaceRoot, sessionId)
    // Small dimensions → the image stays on the in-memory (no-resize) branch.
    const imageProcessor = makeImageProcessor({ getMetadata: async () => ({ width: 64, height: 64 }) })
    const { storeByPath, pushes } = registerPathHandlers({ storage, workspaceRoot, sessionId, imageProcessor })

    const payload = Buffer.alloc(2_500_000, 5)
    const plainPath = join(sourceDir, 'progress-plain.bin')
    await Bun.write(plainPath, payload)
    await storeByPath(sessionId, {
      sourcePath: plainPath,
      name: 'progress-plain.bin',
      mimeType: 'application/octet-stream',
      type: 'unknown',
    })
    expect(readProgressEvents(pushes)).toHaveLength(0) // no progressKey → silent

    const imagePath = join(sourceDir, 'progress-photo.png')
    await Bun.write(imagePath, Buffer.from('fake-png-bytes'))
    await storeByPath(sessionId, {
      sourcePath: imagePath,
      name: 'progress-photo.png',
      mimeType: 'image/png',
      type: 'image',
      progressKey: 'key-image',
    })
    expect(readProgressEvents(pushes)).toHaveLength(0) // in-memory image branch → no copy events
  })

  it('emits NO completion event when the copy FAILS — the RPC rejection is the terminal signal', async () => {
    const { sourceDir, workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-progress-failed'
    storage.ensureSession(workspaceRoot, sessionId)
    const { storeByPath, pushes } = registerPathHandlers({ storage, workspaceRoot, sessionId })

    const missingPath = join(sourceDir, 'progress-gone.bin')
    await expect(storeByPath(sessionId, {
      sourcePath: missingPath,
      name: 'progress-gone.bin',
      mimeType: 'application/octet-stream',
      type: 'unknown',
      progressKey: 'key-failed',
    })).rejects.toThrow()

    expect(readProgressEvents(pushes)).toHaveLength(0)
  })
})

describe('old attachment channels keep their contract (POO-330 guard)', () => {
  it('STORE_ATTACHMENT still requires in-band content and still returns resizedBase64 for resized images', async () => {
    const { workspaceRoot } = setupWorkspaceFixture()
    const storage = new WorkspaceSessionStorage()
    const sessionId = 'session-guard-old-channel'
    storage.ensureSession(workspaceRoot, sessionId)
    const originalBytes = Buffer.from('old-channel-original')
    const resizedBytes = Buffer.from('old-channel-resized')
    const imageProcessor = makeImageProcessor({
      getMetadata: async () => ({ width: 9000, height: 9000 }),
      process: async (_input, opts) =>
        opts && 'resize' in opts ? resizedBytes : Buffer.from('private-thumbnail'),
    })
    // Reuse the path fixture's registration but grab the OLD channel handler.
    const storeRoot = workspaceRoot
    const handlers = new Map<string, (...args: any[]) => Promise<unknown>>()
    const server = {
      handle(channel: string, handler: (...args: any[]) => Promise<unknown>) {
        handlers.set(channel, handler)
      },
    } as unknown as RpcServer
    const logger = { info() {}, warn() {}, error() {}, debug() {} }
    const deps = {
      sessionStorage: storage,
      sessionManager: {
        getWorkspaces: () => [{ id: 'workspace-1', name: 'Caller Workspace', rootPath: workspaceRoot }],
        getSessionStoreRoot: (id: string) => (id === sessionId ? storeRoot : null),
        getSessionPath: (id: string) => (id === sessionId ? storage.getSessionPath(storeRoot, id) : null),
      },
      platform: {
        appRootPath: workspaceRoot,
        resourcesPath: workspaceRoot,
        isPackaged: false,
        appVersion: 'test',
        isDebugMode: false,
        logger,
        imageProcessor,
      },
      oauthFlowStore: {},
    } as unknown as HandlerDeps
    registerFilesHandlers(server, deps)
    const oldHandler = handlers.get(RPC_CHANNELS.file.STORE_ATTACHMENT)
    if (!oldHandler) throw new Error('STORE_ATTACHMENT handler was not registered')
    const ctx = { clientId: 'client-1', workspaceId: 'workspace-1' }

    // No content → the OLD rejection message, unchanged.
    await expect(oldHandler(ctx, sessionId, {
      type: 'text',
      path: 'note.txt',
      name: 'note.txt',
      mimeType: 'text/plain',
      size: 5,
    })).rejects.toThrow('Attachment has no content (neither base64 nor text)')

    // Resized image → resizedBase64 still crosses (old contract).
    const stored = await oldHandler(ctx, sessionId, {
      type: 'image',
      path: '/user-selected/photo.jpg',
      name: 'photo.jpg',
      mimeType: 'image/jpeg',
      size: originalBytes.length,
      base64: originalBytes.toString('base64'),
    }) as StoredAttachment
    expect(stored.wasResized).toBe(true)
    expect(stored.resizedBase64).toBe(resizedBytes.toString('base64'))
    expect(stored.contentSha256).toBeUndefined()
    expect(stored.originalPath).toBeUndefined()
  })
})
