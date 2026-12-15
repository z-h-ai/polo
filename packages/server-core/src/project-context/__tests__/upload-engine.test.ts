import { afterEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  PC_UPLOAD_PROGRESS_MIN_INTERVAL_MS,
  attachPcUploadControl,
  cancelPcUpload,
  preparePcUpload,
  releasePcUploadControl,
  resetPcUploadEngineForTests,
} from '../upload-engine'

/**
 * POO-385 — the upload engine's main-process core: ONE streamed
 * size+sha256 pass (identical digest to a one-shot hash, chunked so the
 * main process never holds the whole file), the throttled progress tap
 * (≥200 ms between pushes), and the cancel handle that aborts both the
 * prepare hashing and the later PUT through the SAME signal.
 */

let tempDir: string

afterEach(async () => {
  resetPcUploadEngineForTests()
  if (tempDir) await rm(tempDir, { recursive: true, force: true })
})

async function makeFile(name: string, bytes: Buffer): Promise<string> {
  tempDir = await mkdtemp(path.join(tmpdir(), 'pc-upload-engine-'))
  const filePath = path.join(tempDir, name)
  await writeFile(filePath, bytes)
  return filePath
}

describe('preparePcUpload (POO-385 streamed hash)', () => {
  it('hashes a multi-chunk (>1 MiB) file identically to a one-shot sha256', async () => {
    // 2.5 MiB of deterministic pseudo-random bytes — three hasher chunks.
    const bytes = Buffer.alloc(2.5 * 1024 * 1024)
    for (let index = 0; index < bytes.length; index += 4096) {
      bytes.writeUInt32LE((index * 2654435761) >>> 0, index)
    }
    const filePath = await makeFile('big-report.bin', bytes)
    const prepared = await preparePcUpload({ filePath })
    expect(prepared.sizeBytes).toBe(bytes.length)
    expect(prepared.checksumSha256).toBe(createHash('sha256').update(bytes).digest('hex'))
    // mime derives from the file name (the shared table).
    expect(prepared.mime).toBe('application/octet-stream')
  })

  it('derives the mime from the name and lets a declared mime win', async () => {
    const filePath = await makeFile('notes.md', Buffer.from('# hello', 'utf8'))
    const prepared = await preparePcUpload({ filePath })
    expect(prepared.mime).toBe('text/markdown')
    const declared = await preparePcUpload({ filePath, mime: 'text/x-custom' })
    expect(declared.mime).toBe('text/x-custom')
    expect(declared.sizeBytes).toBe(7)
    expect(declared.checksumSha256).toBe(createHash('sha256').update('# hello', 'utf8').digest('hex'))
  })

  it('a missing file rejects (the handler maps it to pc_file_unreadable)', async () => {
    await expect(preparePcUpload({ filePath: path.join(tmpdir(), `missing-${Date.now()}.md`) })).rejects.toThrow()
  })
})

describe('upload control (POO-385 progress + cancel)', () => {
  it('a prepare WITHOUT a token registers no control (legacy shape)', async () => {
    const filePath = await makeFile('plain.md', Buffer.from('plain', 'utf8'))
    await preparePcUpload({ filePath })
    expect(attachPcUploadControl('no-such-token', 5)).toBeNull()
  })

  it('the progress tap throttles to one push per ≥200 ms window', async () => {
    const filePath = await makeFile('progress.md', Buffer.from('progress', 'utf8'))
    const token = 'tok-progress-0001'
    const events: Array<{ uploadToken: string; sentBytes: number; totalBytes: number }> = []
    // preparePcUpload registers the control synchronously before its first
    // await — the attach below always finds it.
    const preparing = preparePcUpload({ filePath, uploadToken: token }, {
      notify: (event) => events.push(event),
    })
    const control = attachPcUploadControl(token, 8)
    expect(control).not.toBeNull()

    // Freeze the clock: five rapid byte ticks collapse into ONE push.
    const realNow = Date.now
    let fakeNow = 1_000_000
    Date.now = (() => fakeNow) as typeof Date.now
    try {
      for (let sent = 1; sent <= 5; sent++) control!.onProgress(sent)
      expect(events).toEqual([{ uploadToken: token, sentBytes: 1, totalBytes: 8 }])
      // A tick inside the window is still swallowed…
      fakeNow += PC_UPLOAD_PROGRESS_MIN_INTERVAL_MS - 1
      control!.onProgress(6)
      expect(events).toHaveLength(1)
      // …and the FIRST tick past the window passes immediately.
      fakeNow += 1
      control!.onProgress(7)
      expect(events).toEqual([
        { uploadToken: token, sentBytes: 1, totalBytes: 8 },
        { uploadToken: token, sentBytes: 7, totalBytes: 8 },
      ])
    } finally {
      Date.now = realNow
    }
    await preparing
    releasePcUploadControl(token)
  })

  it('cancel aborts the prepare hashing and answers cancelled:false after release', async () => {
    const filePath = await makeFile('cancel-me.md', Buffer.from('cancel me', 'utf8'))
    const token = 'tok-cancel-000001'
    // Register the control synchronously, then cancel BEFORE the hasher's
    // first chunk — the abort is deterministic, no race.
    const preparing = preparePcUpload({ filePath, uploadToken: token })
    const control = attachPcUploadControl(token, 9)
    expect(control).not.toBeNull()
    expect(cancelPcUpload(token)).toEqual({ cancelled: true })
    expect(control!.signal.aborted).toBe(true)
    // The streamed pass refuses to run under an aborted signal.
    await expect(preparing).rejects.toThrow()
    // Released controls answer a benign late cancel, never an error.
    releasePcUploadControl(token)
    expect(cancelPcUpload(token)).toEqual({ cancelled: false })
    expect(attachPcUploadControl(token, 9)).toBeNull()
  })
})
