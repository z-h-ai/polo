/** POO-330 (A4) focus tests: the transient storing-chip state machine.
 *
 *  begin → apply(progress events) → end(store RPC settled). Unknown keys are
 *  ignored (a late event for an already-settled store must not resurrect a
 *  chip), and per-session isolation follows the atom-family discipline. */
import { describe, expect, it } from 'bun:test'
import { getDefaultStore } from 'jotai'
import {
  applyAttachmentStoreProgress,
  attachmentStoreProgressAtomFamily,
  beginAttachmentStoreProgress,
  endAttachmentStoreProgress,
} from '../attachment-store'

const store = getDefaultStore()

function current(sessionId: string): Array<Record<string, unknown>> {
  return store.get(attachmentStoreProgressAtomFamily(sessionId)) as unknown as Array<Record<string, unknown>>
}

describe('attachment store progress atoms (POO-330 A4)', () => {
  it('registers, updates and clears one storing chip', () => {
    beginAttachmentStoreProgress(store, 's-chip', {
      progressKey: 'k1',
      name: 'big.mp4',
      type: 'unknown',
      mimeType: 'video/mp4',
      copiedBytes: 0,
      totalBytes: 1000,
    })
    expect(current('s-chip')).toHaveLength(1)
    expect(current('s-chip')[0]).toMatchObject({ progressKey: 'k1', copiedBytes: 0, totalBytes: 1000 })

    applyAttachmentStoreProgress(store, 's-chip', 'k1', 640, 1000)
    expect(current('s-chip')[0]).toMatchObject({ copiedBytes: 640, totalBytes: 1000 })

    endAttachmentStoreProgress(store, 's-chip', 'k1')
    expect(current('s-chip')).toHaveLength(0)
  })

  it('ignores events for unknown keys — a settled store is never resurrected', () => {
    beginAttachmentStoreProgress(store, 's-late', {
      progressKey: 'known',
      name: 'a.bin',
      type: 'unknown',
      mimeType: 'application/octet-stream',
      copiedBytes: 0,
      totalBytes: 10,
    })
    applyAttachmentStoreProgress(store, 's-late', 'unknown-key', 5, 10)
    expect(current('s-late')[0]!.copiedBytes).toBe(0)
    endAttachmentStoreProgress(store, 's-late', 'known')
    applyAttachmentStoreProgress(store, 's-late', 'known', 9, 10)
    expect(current('s-late')).toHaveLength(0)
    endAttachmentStoreProgress(store, 's-late', 'known') // idempotent
    expect(current('s-late')).toHaveLength(0)
  })

  it('keeps sessions isolated (atom family)', () => {
    beginAttachmentStoreProgress(store, 's-a', {
      progressKey: 'shared-key',
      name: 'a.bin',
      type: 'unknown',
      mimeType: 'application/octet-stream',
      copiedBytes: 0,
      totalBytes: 10,
    })
    beginAttachmentStoreProgress(store, 's-b', {
      progressKey: 'shared-key',
      name: 'b.bin',
      type: 'unknown',
      mimeType: 'application/octet-stream',
      copiedBytes: 0,
      totalBytes: 20,
    })
    applyAttachmentStoreProgress(store, 's-a', 'shared-key', 4, 10)
    expect(current('s-a')[0]!.copiedBytes).toBe(4)
    expect(current('s-b')[0]!.copiedBytes).toBe(0)
    endAttachmentStoreProgress(store, 's-a', 'shared-key')
    expect(current('s-a')).toHaveLength(0)
    expect(current('s-b')).toHaveLength(1)
  })

  it('does not duplicate a re-registered key (event + register race)', () => {
    beginAttachmentStoreProgress(store, 's-dup', {
      progressKey: 'dup',
      name: 'a.bin',
      type: 'unknown',
      mimeType: 'application/octet-stream',
      copiedBytes: 0,
      totalBytes: 10,
    })
    beginAttachmentStoreProgress(store, 's-dup', {
      progressKey: 'dup',
      name: 'a.bin',
      type: 'unknown',
      mimeType: 'application/octet-stream',
      copiedBytes: 0,
      totalBytes: 10,
    })
    expect(current('s-dup')).toHaveLength(1)
  })
})
