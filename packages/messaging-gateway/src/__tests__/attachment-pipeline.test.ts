/**
 * POO-552 (U5) — attachment-pipeline tests.
 *
 * Covers:
 *   - materializeIncomingAttachments:
 *     · no localPath entries → empty result (legacy skip);
 *     · host WITHOUT the ingest seam → legacy inline FileAttachment[]
 *       (base64 model face), no stored;
 *     · ingest success → storedPath FileAttachment (no base64) +
 *       StoredAttachment pair;
 *     · ingest failure → legacy inline fallback + one messagingMedia.
 *       ingestFailed receipt line;
 *     · ingest throw → same fallback path;
 *     · file both ingest and inline cannot read → silently skipped.
 *   - startBackgroundArchive:
 *     · receipts per outcome: archived / archivedRenamed / no_project /
 *       too_large (formatBytes limit) / failed / thrown;
 *     · archives originalPath ?? storedPath;
 *     · per-session serialization (second message waits for the first);
 *     · no archive seam / no stored attachments → no-op.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  materializeIncomingAttachments,
  startBackgroundArchive,
} from '../attachment-pipeline'
import { attachmentCopy, setAttachmentCopyResolver } from '../attachment-copy'
import type { StoredAttachment } from '@polo-ai/core/types'
import type { ISessionManager } from '@polo-ai/server-core/handlers'
import type { IncomingMessage, MessagingLogger } from '../types'

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

let fileDir: string
let lines: string[]
const noopLogger: MessagingLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => noopLogger,
}

beforeEach(() => {
  fileDir = mkdtempSync(join(tmpdir(), 'att-pipeline-'))
  lines = []
})

afterEach(() => {
  rmSync(fileDir, { recursive: true, force: true })
})

function writePng(name: string): string {
  const p = join(fileDir, name)
  writeFileSync(p, Buffer.from(TINY_PNG_B64, 'base64'))
  return p
}

function msgWith(attachments: IncomingMessage['attachments']): IncomingMessage {
  return {
    platform: 'lark',
    channelId: 'chat-1',
    messageId: 'm-1',
    senderId: 'u-1',
    text: 'see this',
    timestamp: Date.now(),
    raw: {},
    ...(attachments ? { attachments } : {}),
  }
}

function sendLine(text: string): void {
  lines.push(text)
}

/** A minimal StoredAttachment carrying only what the pipeline touches. */
function stored(name: string, storedPath: string, originalPath?: string): StoredAttachment {
  return {
    id: `att-${Math.random().toString(36).slice(2, 8)}`,
    type: 'image',
    name,
    mimeType: 'image/png',
    size: 70,
    storedPath,
    ...(originalPath !== undefined ? { originalPath } : {}),
  } as StoredAttachment
}

describe('materializeIncomingAttachments', () => {
  it('returns empty for messages without localPath attachments', async () => {
    const sessionManager = {} as ISessionManager
    const result = await materializeIncomingAttachments({
      sessionManager,
      sessionId: 's1',
      msg: msgWith([{ type: 'photo', fileId: '1' }]),
      log: noopLogger,
    })
    expect(result.fileAttachments).toBeUndefined()
    expect(result.storedAttachments).toBeUndefined()
  })

  it('returns empty for a message with no attachments', async () => {
    const result = await materializeIncomingAttachments({
      sessionManager: {} as ISessionManager,
      sessionId: 's1',
      msg: msgWith(undefined),
      log: noopLogger,
    })
    expect(result.fileAttachments).toBeUndefined()
  })

  it('host without the ingest seam → legacy inline read (base64), no stored', async () => {
    const pngPath = writePng('legacy.png')
    const result = await materializeIncomingAttachments({
      sessionManager: {} as ISessionManager,
      sessionId: 's1',
      msg: msgWith([{ type: 'photo', fileId: '1', fileName: 'pic.png', localPath: pngPath }]),
      log: noopLogger,
    })
    expect(result.fileAttachments).toHaveLength(1)
    expect(result.fileAttachments![0]!.name).toBe('pic.png')
    expect(result.fileAttachments![0]!.base64?.length).toBeGreaterThan(0)
    expect(result.storedAttachments).toBeUndefined()
    expect(lines).toEqual([])
  })

  it('ingest success → storedPath pair, no base64, no receipt', async () => {
    const pngPath = writePng('ingest.png')
    const ingest = mock(async (..._args: unknown[]) => ({
      ok: true as const,
      fileAttachment: {
        type: 'image', path: '/store/x.png', name: 'pic.png',
        mimeType: 'image/png', size: 70, storedPath: '/store/x.png',
      },
      storedAttachment: stored('pic.png', '/store/x.png'),
    }))
    const sessionManager = { ingestInboundChatAttachment: ingest } as unknown as ISessionManager
    const result = await materializeIncomingAttachments({
      sessionManager,
      sessionId: 's1',
      msg: msgWith([{ type: 'photo', fileId: '1', fileName: 'pic.png', mimeType: 'image/png', localPath: pngPath }]),
      log: noopLogger,
      sendLine,
    })
    expect(result.fileAttachments).toHaveLength(1)
    expect(result.fileAttachments![0]!.storedPath).toBe('/store/x.png')
    expect(result.fileAttachments![0]!.base64).toBeUndefined()
    expect(result.storedAttachments).toHaveLength(1)
    expect(ingest).toHaveBeenCalledTimes(1)
    const call = ingest.mock.calls[0]![0] as Record<string, unknown>
    expect(call.sessionId).toBe('s1')
    expect(call.localPath).toBe(pngPath)
    expect(call.name).toBe('pic.png')
    expect(call.mimeType).toBe('image/png')
    expect(call.platform).toBe('lark')
    expect(lines).toEqual([])
  })

  it('ingest failure → legacy inline fallback + ingestFailed line', async () => {
    const pngPath = writePng('fallback.png')
    const sessionManager = {
      ingestInboundChatAttachment: async () => ({ ok: false as const, reason: 'store_failed' }),
    } as unknown as ISessionManager
    const result = await materializeIncomingAttachments({
      sessionManager,
      sessionId: 's1',
      msg: msgWith([{ type: 'photo', fileId: '1', fileName: 'doc.png', localPath: pngPath }]),
      log: noopLogger,
      sendLine,
    })
    expect(result.fileAttachments).toHaveLength(1)
    expect(result.fileAttachments![0]!.base64?.length).toBeGreaterThan(0)
    expect(result.storedAttachments).toBeUndefined()
    expect(lines).toEqual([attachmentCopy('messagingMedia.ingestFailed', { name: 'doc.png' })])
  })

  it('ingest throw → same fallback + receipt', async () => {
    const pngPath = writePng('throw.png')
    const sessionManager = {
      ingestInboundChatAttachment: async () => {
        throw new Error('boom')
      },
    } as unknown as ISessionManager
    const result = await materializeIncomingAttachments({
      sessionManager,
      sessionId: 's1',
      msg: msgWith([{ type: 'photo', fileId: '1', fileName: 'doc.png', localPath: pngPath }]),
      log: noopLogger,
      sendLine,
    })
    expect(result.fileAttachments).toHaveLength(1)
    expect(lines).toEqual([attachmentCopy('messagingMedia.ingestFailed', { name: 'doc.png' })])
  })

  it('unreadable file → silently skipped (no receipt)', async () => {
    const missing = join(fileDir, 'missing.png')
    const sessionManager = {
      ingestInboundChatAttachment: async () => ({ ok: false as const, reason: 'source_unreadable' }),
    } as unknown as ISessionManager
    const result = await materializeIncomingAttachments({
      sessionManager,
      sessionId: 's1',
      msg: msgWith([{ type: 'photo', fileId: '1', fileName: 'gone.png', localPath: missing }]),
      log: noopLogger,
      sendLine,
    })
    expect(result.fileAttachments).toBeUndefined()
    expect(lines).toEqual([])
  })
})

describe('startBackgroundArchive', () => {
  beforeEach(() => {
    // Deterministic copy resolution (no locale-table dependency).
    setAttachmentCopyResolver(null)
  })

  it('no stored attachments / no archive seam → no receipts', async () => {
    startBackgroundArchive({
      sessionManager: {} as ISessionManager,
      sessionId: 's1', platform: 'lark', storedAttachments: [], log: noopLogger, sendLine,
    })
    startBackgroundArchive({
      sessionManager: {} as ISessionManager,
      sessionId: 's1', platform: 'lark',
      storedAttachments: [stored('a.png', '/store/a.png')],
      log: noopLogger, sendLine,
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(lines).toEqual([])
  })

  it('archived → archived receipt with project name and file name', async () => {
    const archive = mock(async (..._args: unknown[]) => ({
      status: 'archived' as const, assetId: 'asset-1', version: 1, name: 'pic.png', projectName: '项目A',
    }))
    startBackgroundArchive({
      sessionManager: { archiveSessionAttachment: archive } as unknown as ISessionManager,
      sessionId: 's1', platform: 'lark',
      storedAttachments: [stored('pic.png', '/store/pic.png', '/store/orig-pic.png')],
      log: noopLogger, sendLine,
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(archive).toHaveBeenCalledTimes(1)
    const call = archive.mock.calls[0]![0] as Record<string, unknown>
    expect(call.storedPath).toBe('/store/orig-pic.png') // originalPath ?? storedPath
    expect(call.name).toBe('pic.png')
    expect(call.platform).toBe('lark')
    expect(lines).toEqual([attachmentCopy('messagingMedia.archived', { project: '项目A', name: 'pic.png' })])
  })

  it('renamed → archivedRenamed receipt with the final name', async () => {
    const archive = mock(async () => ({
      status: 'archived' as const, assetId: 'a2', version: 1, name: 'pic (2).png', projectName: '项目A',
    }))
    startBackgroundArchive({
      sessionManager: { archiveSessionAttachment: archive } as unknown as ISessionManager,
      sessionId: 's1', platform: 'lark',
      storedAttachments: [stored('pic.png', '/store/pic.png')],
      log: noopLogger, sendLine,
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(lines).toEqual([attachmentCopy('messagingMedia.archivedRenamed', { project: '项目A', newName: 'pic (2).png' })])
  })

  it('skipped outcomes → their own lines (no_project / too_large with limit)', async () => {
    const archive = mock(async (input: { name: string }) =>
      input.name === 'big.png'
        ? { status: 'skipped' as const, reason: 'too_large', maxBytes: 20 * 1024 * 1024 }
        : { status: 'skipped' as const, reason: 'no_project' },
    )
    startBackgroundArchive({
      sessionManager: { archiveSessionAttachment: archive } as unknown as ISessionManager,
      sessionId: 's1', platform: 'lark',
      storedAttachments: [stored('a.png', '/s/a.png'), stored('big.png', '/s/big.png')],
      log: noopLogger, sendLine,
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(lines).toEqual([
      attachmentCopy('messagingMedia.archiveSkippedNoProject', { name: 'a.png' }),
      attachmentCopy('messagingMedia.archiveSkippedTooLarge', { name: 'big.png', limit: '20.0 MB' }),
    ])
  })

  it('failed / thrown → archiveFailed line, queue never rejects', async () => {
    const archive = mock(async (input: { name: string }) => {
      if (input.name === 't.png') throw new Error('boom')
      return { status: 'failed' as const, reason: 'unexpected_error' }
    })
    startBackgroundArchive({
      sessionManager: { archiveSessionAttachment: archive } as unknown as ISessionManager,
      sessionId: 's1', platform: 'lark',
      storedAttachments: [stored('f.png', '/s/f.png'), stored('t.png', '/s/t.png')],
      log: noopLogger, sendLine,
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(lines).toEqual([
      attachmentCopy('messagingMedia.archiveFailed', { name: 'f.png' }),
      attachmentCopy('messagingMedia.archiveFailed', { name: 't.png' }),
    ])
  })

  it('serializes per session: the second archive starts after the first settles', async () => {
    const events: string[] = []
    let release1!: () => void
    const gate1 = new Promise<void>((resolve) => { release1 = resolve })
    let calls = 0
    const archive = mock(async () => {
      calls += 1
      if (calls === 1) await gate1
      events.push(`done-${calls}`)
      return { status: 'skipped' as const, reason: 'no_project' }
    })
    const sm = { archiveSessionAttachment: archive } as unknown as ISessionManager
    startBackgroundArchive({
      sessionManager: sm, sessionId: 's1', platform: 'lark',
      storedAttachments: [stored('1.png', '/s/1.png')], log: noopLogger, sendLine,
    })
    startBackgroundArchive({
      sessionManager: sm, sessionId: 's1', platform: 'lark',
      storedAttachments: [stored('2.png', '/s/2.png')], log: noopLogger, sendLine,
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(events).toEqual([]) // first still gated
    release1()
    await new Promise((r) => setTimeout(r, 30))
    expect(events).toEqual(['done-1', 'done-2'])
  })
})

// ---------------------------------------------------------------------------
// POO-665 — quote-role attachments ingest into the session but the archive
// subset EXCLUDES them (首次到达已归档; a second pass would fire 同名改名).
// ---------------------------------------------------------------------------

describe('materializeIncomingAttachments quote role (POO-665)', () => {
  it('role:"quote" ingests but archiveStoredAttachments excludes it; mixed batch keeps both sides', async () => {
    const pngPath = writePng('quoted.png')
    let n = 0
    const ingest = mock(async (..._args: unknown[]) => {
      n += 1
      return {
        ok: true as const,
        fileAttachment: {
          type: 'image', path: `/store/${n}.png`, name: `pic${n}.png`,
          mimeType: 'image/png', size: 70, storedPath: `/store/${n}.png`,
        },
        storedAttachment: stored(`pic${n}.png`, `/store/${n}.png`),
      }
    })
    const sessionManager = { ingestInboundChatAttachment: ingest } as unknown as ISessionManager
    const result = await materializeIncomingAttachments({
      sessionManager,
      sessionId: 's1',
      msg: msgWith([
        { type: 'photo', fileId: 'own', fileName: 'own.png', mimeType: 'image/png', localPath: pngPath },
        { type: 'photo', fileId: 'quoted', fileName: 'quoted.png', mimeType: 'image/png', localPath: pngPath, role: 'quote' },
      ]),
      log: noopLogger,
      sendLine,
    })
    expect(result.storedAttachments).toHaveLength(2)
    // Both ride sendMessage (the model sees the quoted image too)...
    expect(result.fileAttachments).toHaveLength(2)
    // ...but only the non-quote one is queued for the archive.
    expect(result.archiveStoredAttachments).toHaveLength(1)
    // The fake ingest names stored rows pic1/pic2 in order — the kept row is
    // the FIRST (own) entry; the quote one is excluded.
    expect(result.archiveStoredAttachments![0]!.name).toBe('pic1.png')
  })

  it('all-own batch: archiveStoredAttachments stays undefined (identical to storedAttachments)', async () => {
    const pngPath = writePng('plain.png')
    const sessionManager = {
      ingestInboundChatAttachment: async () => ({
        ok: true as const,
        fileAttachment: { type: 'image', path: '/store/p.png', name: 'plain.png', mimeType: 'image/png', size: 70, storedPath: '/store/p.png' },
        storedAttachment: stored('plain.png', '/store/p.png'),
      }),
    } as unknown as ISessionManager
    const result = await materializeIncomingAttachments({
      sessionManager,
      sessionId: 's1',
      msg: msgWith([{ type: 'photo', fileId: '1', fileName: 'plain.png', mimeType: 'image/png', localPath: pngPath }]),
      log: noopLogger,
    })
    expect(result.storedAttachments).toHaveLength(1)
    expect(result.archiveStoredAttachments).toBeUndefined()
  })
})
