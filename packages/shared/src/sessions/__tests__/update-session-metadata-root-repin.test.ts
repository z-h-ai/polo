import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readSessionHeader } from '../jsonl.ts'
import { createSession, updateSessionMetadata } from '../storage.ts'
import { toPortablePath } from '../../utils/paths.ts'

/**
 * POO-417 review M1 — updateSessionMetadata must persist into the SAME store
 * the call addressed, and re-pin the record's header root to it. The
 * persistence queue materializes at the record's OWN embedded
 * `workspaceRootPath`, so a record whose header still carries a stale legacy
 * root (exactly what a personal-history migration copy keeps — the migrated
 * header deliberately preserves the legacy root, see the header-minimality
 * contract) would otherwise be written back to the OLD root: the update would
 * vanish from the addressed store and resurrect a directory that migration
 * had removed.
 *
 * These tests pin the storage layer directly (the server-core regression
 * only covers this indirectly through a higher-level flow).
 */

function makeTmpDir(label: string): string {
  const dir = join(tmpdir(), `poo417-repin-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

describe('updateSessionMetadata store-root re-pin (POO-417 review M1)', () => {
  let currentRoot: string
  let legacyRoot: string

  beforeEach(() => {
    currentRoot = makeTmpDir('current')
    legacyRoot = makeTmpDir('legacy')
  })

  afterEach(() => {
    rmSync(currentRoot, { recursive: true, force: true })
    rmSync(legacyRoot, { recursive: true, force: true })
  })

  it('persists into the ADDRESSED store and re-pins a stale legacy header root', async () => {
    // Born in the legacy store (header carries it), then migrated: copied
    // into the current store and the legacy copy removed — the header keeps
    // pointing at the legacy root.
    const created = await createSession(legacyRoot)
    const sessionId = created.id
    cpSync(join(legacyRoot, 'sessions', sessionId), join(currentRoot, 'sessions', sessionId), { recursive: true })
    rmSync(join(legacyRoot, 'sessions'), { recursive: true, force: true })

    // Sanity: the copy really still carries the stale legacy header root.
    expect(readSessionHeader(join(currentRoot, 'sessions', sessionId, 'session.jsonl'))?.workspaceRootPath)
      .toBe(toPortablePath(legacyRoot))

    await updateSessionMetadata(currentRoot, sessionId, { name: 'repinned' })

    // The save landed in the addressed store, and the removed legacy root
    // was NOT re-materialized by the persistence queue.
    expect(existsSync(join(legacyRoot, 'sessions', sessionId))).toBe(false)
    const header = readSessionHeader(join(currentRoot, 'sessions', sessionId, 'session.jsonl'))
    expect(header?.name).toBe('repinned')
    expect(header?.workspaceRootPath).toBe(toPortablePath(currentRoot))
  })

  it('mirror: addressing the legacy store re-pins the header to it instead', async () => {
    // Same pin-follows-the-address symmetry in the other direction: a record
    // whose header says CURRENT, addressed at the legacy store, is written
    // there and the header re-pins to the legacy root — while the current
    // store's record stays untouched.
    const created = await createSession(currentRoot)
    const sessionId = created.id
    cpSync(join(currentRoot, 'sessions', sessionId), join(legacyRoot, 'sessions', sessionId), { recursive: true })

    await updateSessionMetadata(legacyRoot, sessionId, { name: 'addressed-legacy' })

    const legacyHeader = readSessionHeader(join(legacyRoot, 'sessions', sessionId, 'session.jsonl'))
    expect(legacyHeader?.name).toBe('addressed-legacy')
    expect(legacyHeader?.workspaceRootPath).toBe(toPortablePath(legacyRoot))

    const currentHeader = readSessionHeader(join(currentRoot, 'sessions', sessionId, 'session.jsonl'))
    expect(currentHeader?.name).toBe(created.name)
    expect(currentHeader?.workspaceRootPath).toBe(toPortablePath(currentRoot))
  })
})
