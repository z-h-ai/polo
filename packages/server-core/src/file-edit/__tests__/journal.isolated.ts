/**
 * POO-450 (U5): the pending-upload journal — upsert semantics, attempt
 * marks, removal, corrupt-file tolerance. Isolated: mutates POLO_AI_CONFIG_DIR.
 *
 * Run: bun test ./packages/server-core/src/file-edit/__tests__/journal.isolated.ts
 */
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// The env var must be set BEFORE the first shared-config import in the
// process; when another isolated suite (file-history) already set it, this
// suite must follow THAT dir — so the journal's own paths derive from the
// module's CONFIG_DIR, not a second mkdtemp.
process.env.POLO_AI_CONFIG_DIR ??= mkdtempSync(join(tmpdir(), 'polo450-journal-'))

const { listPendingUploads, enqueuePendingUpload, markPendingUploadAttempt, removePendingUpload, resetPendingUploadsForTests } = await import('../journal')
const { CONFIG_DIR: configDir } = await import('@polo-ai/shared/config')
const { describe: bunDescribe, it, expect } = await import('bun:test')

const base = {
  realPath: '/tmp/w/plan.md',
  productSpaceId: 'sp1',
  projectId: 'pj1',
  assetId: 'asset-1',
  name: 'plan.md',
  mime: 'text/markdown',
  sizeBytes: 12,
  checksumSha256: 'a'.repeat(64),
  reason: 'self-save' as const,
}

bunDescribe('pending-upload journal (POO-450 U5)', () => {
  it('enqueues, upserts by (realPath, assetId) and keeps limits', () => {
    resetPendingUploadsForTests()
    const first = enqueuePendingUpload(base)
    expect(first.attempts).toBe(0)
    const newer = enqueuePendingUpload({ ...base, checksumSha256: 'b'.repeat(64), expectedRevision: 3 })
    expect(newer.id).toBe(first.id)
    expect(newer.checksumSha256).toBe('b'.repeat(64))
    expect(newer.expectedRevision).toBe(3)
    expect(listPendingUploads().length).toBe(1)
    // A different asset is a different entry; the newest sits first.
    enqueuePendingUpload({ ...base, assetId: 'asset-2', realPath: '/tmp/w/other.md' })
    const list = listPendingUploads()
    expect(list.length).toBe(2)
    expect(list[0].assetId).toBe('asset-2')
  })

  it('marks attempts and removes published entries', () => {
    resetPendingUploadsForTests()
    const entry = enqueuePendingUpload(base)
    markPendingUploadAttempt(entry.id, 'pc_network_unreachable')
    const after = listPendingUploads().find((e) => e.id === entry.id)!
    expect(after.attempts).toBe(1)
    expect(after.lastError).toBe('pc_network_unreachable')
    removePendingUpload(entry.id)
    expect(listPendingUploads().some((e) => e.id === entry.id)).toBe(false)
  })

  it('review P1-7: the workspaceId persists on the entry (and survives the upsert)', () => {
    resetPendingUploadsForTests()
    const entry = enqueuePendingUpload({ ...base, workspaceId: 'ws-7' })
    expect(entry.workspaceId).toBe('ws-7')
    // The upsert keeps the workspace when the newer write carries none.
    const newer = enqueuePendingUpload({ ...base, checksumSha256: 'c'.repeat(64) })
    expect(newer.id).toBe(entry.id)
    expect(newer.workspaceId).toBe('ws-7')
    // And an explicit new workspace wins.
    const newest = enqueuePendingUpload({ ...base, workspaceId: 'ws-8' })
    expect(listPendingUploads()[0].workspaceId).toBe('ws-8')
    void newest
  })

  it('a corrupt journal reads as empty and accepts new entries', () => {
    resetPendingUploadsForTests()
    enqueuePendingUpload(base)
    const { writeFileSync: write } = require('fs')
    write(join(configDir, 'file-edit', 'pending-uploads.json'), '{{{')
    expect(listPendingUploads().length).toBe(0)
    const entry = enqueuePendingUpload(base)
    expect(entry.id).toBeTruthy()
    expect(listPendingUploads().length).toBe(1)
  })
})
