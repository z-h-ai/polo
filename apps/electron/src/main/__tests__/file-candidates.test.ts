/**
 * POO-304 (D3) — `findFileCandidates`: the same-name lookup inside the
 * CURRENT session directory. Covered: the unique hit, multiple hits, no
 * hits, exact-name preference over case-insensitive, symlinks never
 * followed, the sensitive list excludes hits, and the 5000-entry walk cap.
 * Run per-file: `bun test apps/electron/src/main/__tests__/file-candidates.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { findFileCandidates } = await import('../file-candidates')

const roots: string[] = []

function makeSessionDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'poo304-candidates-'))
  roots.push(root)
  return root
}

function names(candidates: Array<{ path: string }>): string[] {
  return candidates.map((candidate) => candidate.path)
}

describe('findFileCandidates (POO-304 D3)', () => {
  it('finds the unique same-name file and reports its relative subfolder', () => {
    const sessionDir = makeSessionDir()
    mkdirSync(join(sessionDir, 'sub', 'deep'), { recursive: true })
    const target = join(sessionDir, 'sub', 'deep', 'report.md')
    writeFileSync(target, '# hi')
    writeFileSync(join(sessionDir, 'other.txt'), 'x')

    const candidates = findFileCandidates(sessionDir, 'report.md')
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.path).toBe(target)
    expect(candidates[0]?.dir).toBe(join('sub', 'deep'))
  })

  it('a file directly inside the session dir has an empty dir', () => {
    const sessionDir = makeSessionDir()
    const target = join(sessionDir, 'top.md')
    writeFileSync(target, 'x')
    const candidates = findFileCandidates(sessionDir, 'top.md')
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.path).toBe(target)
    expect(candidates[0]?.dir).toBe('')
  })

  it('lists multiple same-name files sorted by path', () => {
    const sessionDir = makeSessionDir()
    mkdirSync(join(sessionDir, 'b'), { recursive: true })
    mkdirSync(join(sessionDir, 'a'), { recursive: true })
    writeFileSync(join(sessionDir, 'a', 'notes.md'), 'x')
    writeFileSync(join(sessionDir, 'b', 'notes.md'), 'x')
    writeFileSync(join(sessionDir, 'notes.md'), 'x')

    const candidates = findFileCandidates(sessionDir, 'notes.md')
    expect(candidates).toHaveLength(3)
    expect(names(candidates)).toEqual([
      join(sessionDir, 'a', 'notes.md'),
      join(sessionDir, 'b', 'notes.md'),
      join(sessionDir, 'notes.md'),
    ])
    expect(candidates.map((c) => c.dir)).toEqual(['a', 'b', ''])
  })

  it('returns nothing when the session dir has no same-name file', () => {
    const sessionDir = makeSessionDir()
    writeFileSync(join(sessionDir, 'unrelated.md'), 'x')
    expect(findFileCandidates(sessionDir, '需求.md')).toEqual([])
  })

  it('falls back to a case-insensitive match only when no exact hit exists', () => {
    const sessionDir = makeSessionDir()
    // Case-variant spellings cannot coexist in ONE directory on a
    // case-insensitive filesystem (APFS) — the two variants live in siblings.
    mkdirSync(join(sessionDir, 'a'), { recursive: true })
    mkdirSync(join(sessionDir, 'b'), { recursive: true })
    writeFileSync(join(sessionDir, 'a', 'ReadMe.MD'), 'x')
    writeFileSync(join(sessionDir, 'b', 'readme.md'), 'y')
    // An exact hit wins wherever it sits — the case variant is ignored even
    // when its directory is walked first.
    expect(names(findFileCandidates(sessionDir, 'readme.md'))).toEqual([join(sessionDir, 'b', 'readme.md')])
    // No exact hit → the case-insensitive matches (both variants).
    expect(names(findFileCandidates(sessionDir, 'README.MD'))).toEqual([
      join(sessionDir, 'a', 'ReadMe.MD'),
      join(sessionDir, 'b', 'readme.md'),
    ])
  })

  it('never follows symbolic links (a linked directory elsewhere is invisible)', () => {
    const sessionDir = makeSessionDir()
    const outside = makeSessionDir()
    writeFileSync(join(outside, 'leak.md'), 'secret')
    symlinkSync(outside, join(sessionDir, 'linked'))
    // A symlinked FILE with a matching name is skipped too.
    symlinkSync(join(outside, 'leak.md'), join(sessionDir, 'leak.md'))

    expect(findFileCandidates(sessionDir, 'leak.md')).toEqual([])
  })

  it('excludes sensitive-list hits even inside the session dir', () => {
    const sessionDir = makeSessionDir()
    writeFileSync(join(sessionDir, '.env'), 'SECRET=1')
    writeFileSync(join(sessionDir, 'id_marked'), 'key material')
    // `id_marked` is not sensitive by name — it only proves the walk ran.
    writeFileSync(join(sessionDir, 'server.pem'), '-----BEGIN')
    const candidates = findFileCandidates(sessionDir, 'server.pem')
    expect(candidates).toEqual([])
    // Sanity: a non-sensitive sibling still resolves.
    expect(names(findFileCandidates(sessionDir, 'id_marked'))).toEqual([join(sessionDir, 'id_marked')])
  })

  it('stops the walk at the maxEntries cap (deterministic budget accounting)', () => {
    const sessionDir = makeSessionDir()
    // Every directory holds exactly ONE same-name file, so each candidate
    // costs exactly 2 visited entries (the dir entry + the file entry) —
    // the yield no longer depends on the OS enumeration order.
    for (let i = 0; i < 30; i++) {
      const dir = join(sessionDir, `d${String(i).padStart(2, '0')}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'same.txt'), 'x')
    }
    // Budget 10 entries → exactly 5 candidates even though maxResults is 20.
    expect(findFileCandidates(sessionDir, 'same.txt', { maxEntries: 10, maxResults: 20 })).toHaveLength(5)
    // One extra entry buys nothing (the 11th entry is never visited).
    expect(findFileCandidates(sessionDir, 'same.txt', { maxEntries: 11, maxResults: 20 })).toHaveLength(5)
    // A generous budget runs to the maxResults cap instead.
    expect(findFileCandidates(sessionDir, 'same.txt', { maxEntries: 5000 })).toHaveLength(20)
  })

  it('caps the RESULT list at maxResults (default 20)', () => {
    const sessionDir = makeSessionDir()
    for (let i = 0; i < 25; i++) {
      mkdirSync(join(sessionDir, `d${String(i).padStart(2, '0')}`), { recursive: true })
      writeFileSync(join(sessionDir, `d${String(i).padStart(2, '0')}`, 'same.md'), 'x')
    }
    expect(findFileCandidates(sessionDir, 'same.md')).toHaveLength(20)
    expect(findFileCandidates(sessionDir, 'same.md', { maxResults: 3 })).toHaveLength(3)
  })

  it('empty input fails closed', () => {
    const sessionDir = makeSessionDir()
    expect(findFileCandidates(sessionDir, '   ')).toEqual([])
    expect(findFileCandidates('', 'x.md')).toEqual([])
  })
})

import { afterAll } from 'bun:test'
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})
