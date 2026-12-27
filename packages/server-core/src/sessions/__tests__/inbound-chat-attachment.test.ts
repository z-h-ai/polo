/**
 * POO-552 (U3) — ingestInboundChatAttachment tests.
 *
 * Plan §5 U3 acceptance:
 *   - source gate: tmpdir-contained REGULAR file only — symlinks, dirs,
 *     empty files, outside paths and symlinked ancestors all fail closed
 *     with the closed reason vocabulary
 *   - StoredAttachment is the DESKTOP path-flow shape (rides
 *     storeAttachmentFromPath — sha256, session attachments dir, private
 *     mode), never hand-assembled
 *   - resized images keep originalPath with byte-identical original bytes
 *     + sha256 of those bytes
 *   - Office files go through the SAME text conversion (markdownPath)
 *   - no imageProcessor → small images still ingest (degraded, unresized)
 *   - the FileAttachment projection carries storedPath and NO base64/text
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StoredAttachment } from '@polo-ai/core/types'
import { WorkspaceSessionStorage } from '@polo-ai/shared/sessions'
import { SessionManager, createManagedSession } from '../SessionManager.ts'
import type { HandlerDeps } from '../../handlers/handler-deps'
import { officeConversionFallback } from '../../handlers/rpc/files.ts'
import { ingestInboundChatAttachment } from '../inbound-chat-attachment.ts'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(path => rmSync(path, { recursive: true, force: true })),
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

function makeDeps(input: {
  storage: WorkspaceSessionStorage
  workspaceRoot: string
  sessionId: string
  workspaceId?: string
  imageProcessor?: FakeImageProcessor | null
}): HandlerDeps {
  const logger = { info() {}, warn() {}, error() {}, debug() {} }
  return {
    sessionStorage: input.storage,
    sessionManager: {
      getWorkspaces: () => [
        { id: input.workspaceId ?? 'workspace-1', name: 'Test Workspace', rootPath: input.workspaceRoot },
      ],
      getSessionStoreRoot: (sessionId: string) =>
        sessionId === input.sessionId ? input.workspaceRoot : null,
      getSessionPath: (sessionId: string) =>
        sessionId === input.sessionId ? input.storage.getSessionPath(input.workspaceRoot, sessionId) : null,
    },
    platform: {
      appRootPath: input.workspaceRoot,
      resourcesPath: input.workspaceRoot,
      isPackaged: false,
      appVersion: 'test',
      isDebugMode: false,
      logger,
      ...(input.imageProcessor !== null ? { imageProcessor: input.imageProcessor ?? makeImageProcessor() } : {}),
    },
    oauthFlowStore: {},
  } as unknown as HandlerDeps
}

function setupSessionFixture(options: { imageProcessor?: FakeImageProcessor | null } = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'polo-inbound-chat-'))
  tempDirs.push(temp)
  const workspaceRoot = join(temp, 'configuration-snapshot')
  mkdirSync(workspaceRoot, { recursive: true })
  const sessionId = 'session-inbound-chat'
  const storage = new WorkspaceSessionStorage()
  storage.ensureSession(workspaceRoot, sessionId)
  const deps = makeDeps({ storage, workspaceRoot, sessionId, imageProcessor: options.imageProcessor })
  return { temp, workspaceRoot, sessionId, deps, attachmentsDir: storage.getAttachmentsPath(workspaceRoot, sessionId) }
}

function writeTmpFile(name: string, bytes: Buffer | string): string {
  const path = join(tmpdir(), `polo-inbound-${Date.now()}-${Math.floor(Math.random() * 1e6)}-${name}`)
  writeFileSync(path, bytes)
  tempDirs.push(path)
  return path
}

// ---------------------------------------------------------------------------
// Source gate
// ---------------------------------------------------------------------------

describe('ingestInboundChatAttachment — source gate (U3)', () => {
  it('accepts a regular non-empty file inside the OS tmpdir', async () => {
    const { sessionId, deps, attachmentsDir } = setupSessionFixture()
    const source = writeTmpFile('report.txt', 'hello chat')

    const result = await ingestInboundChatAttachment(deps, {
      sessionId,
      workspaceId: 'workspace-1',
      localPath: source,
      name: 'report.txt',
      platform: 'lark',
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.storedAttachment.storedPath).toStartWith(attachmentsDir)
    expect(result.storedAttachment.contentSha256).toBe(createHash('sha256').update('hello chat').digest('hex'))
    expect(readFileSync(result.storedAttachment.storedPath, 'utf8')).toBe('hello chat')
    rmSync(result.storedAttachment.storedPath, { force: true })
  })

  it('rejects a symlink even when its target is a regular file in tmp', async () => {
    const { sessionId, deps } = setupSessionFixture()
    const target = writeTmpFile('target.txt', 'bytes')
    const link = `${target}.link`
    symlinkSync(target, link)
    tempDirs.push(link)

    const result = await ingestInboundChatAttachment(deps, {
      sessionId,
      workspaceId: 'workspace-1',
      localPath: link,
      name: 'target.txt',
      platform: 'lark',
    })

    expect(result).toEqual({ ok: false, reason: 'source_rejected' })
  })

  it('rejects a directory and a relative path', async () => {
    const { sessionId, deps } = setupSessionFixture()
    const dir = mkdtempSync(join(tmpdir(), 'polo-inbound-dir-'))
    tempDirs.push(dir)

    const dirResult = await ingestInboundChatAttachment(deps, {
      sessionId, workspaceId: 'workspace-1', localPath: dir, name: 'dir', platform: 'lark',
    })
    expect(dirResult).toEqual({ ok: false, reason: 'source_rejected' })

    const relResult = await ingestInboundChatAttachment(deps, {
      sessionId, workspaceId: 'workspace-1', localPath: 'relative/file.txt', name: 'file.txt', platform: 'lark',
    })
    expect(relResult).toEqual({ ok: false, reason: 'source_rejected' })
  })

  it('rejects an empty file with the dedicated reason', async () => {
    const { sessionId, deps } = setupSessionFixture()
    const empty = writeTmpFile('empty.txt', '')

    const result = await ingestInboundChatAttachment(deps, {
      sessionId, workspaceId: 'workspace-1', localPath: empty, name: 'empty.txt', platform: 'lark',
    })

    expect(result).toEqual({ ok: false, reason: 'empty' })
  })

  it('rejects a file outside the OS tmpdir', async () => {
    const { sessionId, deps } = setupSessionFixture()
    const outside = join(realpathSync.native(homedir()), `poo552-outside-${process.pid}-${Date.now()}.txt`)
    writeFileSync(outside, 'outside bytes')
    tempDirs.push(outside)

    const result = await ingestInboundChatAttachment(deps, {
      sessionId, workspaceId: 'workspace-1', localPath: outside, name: 'outside.txt', platform: 'lark',
    })

    expect(result).toEqual({ ok: false, reason: 'source_rejected' })
  })

  it('rejects a tmp file whose ANCESTOR is a symlink pointing outside tmp', async () => {
    const { sessionId, deps } = setupSessionFixture()
    const outsideDir = mkdtempSync(join(realpathSync.native(homedir()), 'poo552-outside-dir-'))
    tempDirs.push(outsideDir)
    const outsideFile = join(outsideDir, 'smuggled.txt')
    writeFileSync(outsideFile, 'smuggled')
    const linkDir = join(tmpdir(), `polo-inbound-linkdir-${Date.now()}`)
    symlinkSync(outsideDir, linkDir)
    tempDirs.push(linkDir)

    const result = await ingestInboundChatAttachment(deps, {
      sessionId, workspaceId: 'workspace-1', localPath: join(linkDir, 'smuggled.txt'), name: 'smuggled.txt', platform: 'lark',
    })

    expect(result).toEqual({ ok: false, reason: 'source_rejected' })
  })

  it('reports a vanished source as source_unreadable', async () => {
    const { sessionId, deps } = setupSessionFixture()
    const ghost = writeTmpFile('ghost.txt', 'gone soon')
    rmSync(ghost, { force: true })

    const result = await ingestInboundChatAttachment(deps, {
      sessionId, workspaceId: 'workspace-1', localPath: ghost, name: 'ghost.txt', platform: 'lark',
    })

    expect(result).toEqual({ ok: false, reason: 'source_unreadable' })
  })
})

// ---------------------------------------------------------------------------
// StoredAttachment parity with the desktop path flow
// ---------------------------------------------------------------------------

describe('ingestInboundChatAttachment — store parity (U3)', () => {
  it('projects the FileAttachment with storedPath and NO base64/text', async () => {
    const { sessionId, deps } = setupSessionFixture()
    const source = writeTmpFile('notes.txt', 'file attachment body')

    const result = await ingestInboundChatAttachment(deps, {
      sessionId, workspaceId: 'workspace-1', localPath: source, name: 'notes.txt', platform: 'lark',
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    const { fileAttachment, storedAttachment } = result
    expect(fileAttachment.type).toBe('text')
    expect(fileAttachment.name).toBe('notes.txt')
    expect(fileAttachment.storedPath).toBe(storedAttachment.storedPath)
    expect(fileAttachment.path).toBe(storedAttachment.storedPath)
    expect(fileAttachment.base64).toBeUndefined()
    expect(fileAttachment.text).toBeUndefined()
    expect(fileAttachment.size).toBe(storedAttachment.size)
  })

  it('keeps the resized copy in storedPath and the byte-identical original beside it (originalPath + sha256)', async () => {
    const originalBytes = Buffer.from('original-chat-image-payload')
    const resizedBytes = Buffer.from('resized-model-face')
    const imageProcessor = makeImageProcessor({
      getMetadata: async () => ({ width: 9000, height: 9000 }),
      process: async (_input, opts) =>
        opts && 'resize' in opts ? resizedBytes : Buffer.from('private-thumbnail'),
    })
    const { sessionId, deps } = setupSessionFixture({ imageProcessor })
    const source = writeTmpFile('photo.jpg', originalBytes)

    const result = await ingestInboundChatAttachment(deps, {
      sessionId, workspaceId: 'workspace-1', localPath: source, name: 'photo.jpg', mimeType: 'image/jpeg', platform: 'lark',
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    const stored: StoredAttachment = result.storedAttachment
    expect(stored.wasResized).toBe(true)
    expect(stored.originalPath).toBeTruthy()
    expect(readFileSync(stored.originalPath!).equals(originalBytes)).toBe(true)
    expect(stored.contentSha256).toBe(createHash('sha256').update(originalBytes).digest('hex'))
    expect(readFileSync(stored.storedPath).equals(resizedBytes)).toBe(true)
  })

  it('converts an Office attachment to text through the SAME conversion pipeline (markdownPath)', async () => {
    const { sessionId, deps } = setupSessionFixture()
    const source = writeTmpFile('报价单.docx', 'fake docx bytes — conversion is stubbed')
    const originalLoader = officeConversionFallback.loadMarkItDown
    officeConversionFallback.loadMarkItDown = () =>
      ({ MarkItDown: class { async convert(): Promise<{ textContent: string }> { return { textContent: '# 转换后的报价单文本' } } } }) as never
    try {
      const result = await ingestInboundChatAttachment(deps, {
        sessionId, workspaceId: 'workspace-1', localPath: source, name: '报价单.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', platform: 'lark',
      })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.storedAttachment.markdownPath).toBeTruthy()
      expect(readFileSync(result.storedAttachment.markdownPath!, 'utf8')).toBe('# 转换后的报价单文本')
      expect(result.storedAttachment.type).toBe('office')
      rmSync(result.storedAttachment.markdownPath!, { force: true })
      rmSync(result.storedAttachment.storedPath, { force: true })
    } finally {
      officeConversionFallback.loadMarkItDown = originalLoader
    }
  })

  it('degrades WITHOUT an imageProcessor: a small image still stores unresized', async () => {
    const { sessionId, deps } = setupSessionFixture({ imageProcessor: null })
    const bytes = Buffer.from('small-chat-png-bytes')
    const source = writeTmpFile('pic.png', bytes)

    const result = await ingestInboundChatAttachment(deps, {
      sessionId, workspaceId: 'workspace-1', localPath: source, name: 'pic.png', mimeType: 'image/png', platform: 'lark',
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.storedAttachment.wasResized).toBe(false)
    expect(result.storedAttachment.originalPath).toBeUndefined()
    expect(readFileSync(result.storedAttachment.storedPath).equals(bytes)).toBe(true)
    expect(result.storedAttachment.contentSha256).toBe(createHash('sha256').update(bytes).digest('hex'))
    rmSync(result.storedAttachment.storedPath, { force: true })
  })
})

// ---------------------------------------------------------------------------
// SessionManager wiring
// ---------------------------------------------------------------------------

describe('SessionManager.ingestInboundChatAttachment (U3 wiring)', () => {
  it('resolves the owning workspace from the managed session and fails closed on unknown sessions', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'polo-inbound-sm-'))
    tempDirs.push(temp)
    const workspaceRoot = join(temp, 'configuration-snapshot')
    mkdirSync(workspaceRoot, { recursive: true })
    const workspace = { id: 'ws_inbound', name: 'Inbound WS', rootPath: workspaceRoot, createdAt: Date.now() } as never
    const sm = new SessionManager({ workspace })
    const storage = sm.sessionStorage as WorkspaceSessionStorage
    const sessionId = 'session-inbound-sm'
    const managed = createManagedSession(
      { id: sessionId, name: `session ${sessionId}`, createdAt: Date.now() },
      workspace,
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    storage.ensureSession(sm.getSessionStoreRoot(sessionId)!, sessionId)
    ;(sm as unknown as { projectContextFacadeDeps: unknown }).projectContextFacadeDeps = makeDeps({
      storage,
      workspaceRoot,
      sessionId,
      workspaceId: 'ws_inbound',
    })

    const unknown = await sm.ingestInboundChatAttachment!({
      sessionId: 'no-such-session',
      localPath: join(tmpdir(), 'whatever.txt'),
      name: 'whatever.txt',
      platform: 'lark',
    })
    expect(unknown).toEqual({ ok: false, reason: 'store_failed' })

    const source = writeTmpFile('sm-notes.txt', 'via session manager')
    const result = await sm.ingestInboundChatAttachment!({
      sessionId,
      localPath: source,
      name: 'sm-notes.txt',
      platform: 'lark',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const storeRoot = sm.getSessionStoreRoot(sessionId)!
    expect(result.storedAttachment.storedPath).toStartWith(storage.getAttachmentsPath(storeRoot, sessionId))
    expect(readFileSync(result.storedAttachment.storedPath, 'utf8')).toBe('via session manager')
    rmSync(result.storedAttachment.storedPath, { force: true })
  })

  it('uses the platform name only as diagnostics — a hostile platform string cannot widen the source gate', async () => {
    const { sessionId, deps } = setupSessionFixture()
    const source = writeTmpFile('diag.txt', 'platform is not a trust input')

    const result = await ingestInboundChatAttachment(deps, {
      sessionId, workspaceId: 'workspace-1', localPath: source, name: 'diag.txt', platform: 'not-a-platform',
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    rmSync(result.storedAttachment.storedPath, { force: true })
  })
})
