import { afterAll, describe, expect, it, beforeEach, afterEach } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BRANCH_COPY_CONTENT_DIRS,
  BRANCH_COPY_MAX_BYTES,
  copySessionContentDirsForBranch,
  resolveBranchSessionFileFallback,
} from '../branch-session-files.ts'

let tmpRoot: string

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'branch-session-files-test-'))
})

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true })
})

const sessionDir = (name: string): string => {
  const p = join(tmpRoot, name)
  mkdirSync(p, { recursive: true })
  return p
}

const writeHeader = (dir: string, header: Record<string, unknown>): void => {
  writeFileSync(join(dir, 'session.jsonl'), `${JSON.stringify(header)}\n`)
}

const writeDataFile = (dir: string, rel: string, content: string): void => {
  const target = join(dir, rel)
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, content)
}

describe('copySessionContentDirsForBranch', () => {
  it('copies the five content dirs with Chinese names, nested dirs and empty dirs (BRF-01)', async () => {
    const source = sessionDir('source')
    const branch = sessionDir('branch')
    writeDataFile(source, 'data/md_1219_策划.md', '# 策划')
    writeDataFile(source, 'data/genui-apps/app1/index.html', '<html></html>')
    writeDataFile(source, 'data/empty-dir/.keep', '')
    rmSync(join(source, 'data/empty-dir/.keep'))
    writeDataFile(source, 'attachments/图片 一.png', 'png-bytes')
    writeDataFile(source, 'plans/plan.md', 'plan')
    writeDataFile(source, 'long_responses/long.txt', 'x'.repeat(100))
    writeDataFile(source, 'downloads/doc.pdf', 'pdf')

    const stats = await copySessionContentDirsForBranch(source, branch)

    expect(stats.copiedFiles).toBe(6)
    expect(stats.skippedFiles).toBe(0)
    expect(stats.truncated).toBe(false)
    expect(readFileSync(join(branch, 'data/md_1219_策划.md'), 'utf-8')).toBe('# 策划')
    expect(readFileSync(join(branch, 'data/genui-apps/app1/index.html'), 'utf-8')).toBe('<html></html>')
    expect(existsSync(join(branch, 'data/empty-dir'))).toBe(true)
    expect(existsSync(join(branch, 'attachments/图片 一.png'))).toBe(true)
    expect(readFileSync(join(branch, 'plans/plan.md'), 'utf-8')).toBe('plan')
    expect(readFileSync(join(branch, 'long_responses/long.txt'), 'utf-8')).toHaveLength(100)
    expect(readFileSync(join(branch, 'downloads/doc.pdf'), 'utf-8')).toBe('pdf')
  })

  it('never copies internal runtime files or dirs outside the five content dirs (BRF-02)', async () => {
    const source = sessionDir('source')
    const branch = sessionDir('branch')
    writeDataFile(source, 'data/keep.md', 'keep')
    writeFileSync(join(source, 'session.jsonl'), '{}\n')
    writeFileSync(join(source, 'session.jsonl.tmp'), '{}\n')
    writeFileSync(join(source, 'api-error.json'), '{}')
    writeFileSync(join(source, 'tool-metadata.json'), '{}')
    mkdirSync(join(source, '.pi-agent'))
    mkdirSync(join(source, '.pi-sessions'))
    mkdirSync(join(source, 'meta'))
    writeFileSync(join(source, 'meta/pi-turn-anchors.json'), '{}')

    await copySessionContentDirsForBranch(source, branch)

    expect(existsSync(join(branch, 'data/keep.md'))).toBe(true)
    expect(existsSync(join(branch, 'session.jsonl'))).toBe(false)
    expect(existsSync(join(branch, 'session.jsonl.tmp'))).toBe(false)
    expect(existsSync(join(branch, 'api-error.json'))).toBe(false)
    expect(existsSync(join(branch, 'tool-metadata.json'))).toBe(false)
    expect(existsSync(join(branch, '.pi-agent'))).toBe(false)
    expect(existsSync(join(branch, '.pi-sessions'))).toBe(false)
    expect(existsSync(join(branch, 'meta'))).toBe(false)
  })

  it('skips file and directory symlinks without following them (BRF-03)', async () => {
    const source = sessionDir('source')
    const branch = sessionDir('branch')
    const outside = sessionDir('outside-secret')
    writeDataFile(outside, 'secret.txt', 'secret')
    writeDataFile(source, 'data/real.md', 'real')
    symlinkSync(join(outside, 'secret.txt'), join(source, 'data/link.md'))
    symlinkSync(outside, join(source, 'data/link-dir'))
    symlinkSync(join(outside, 'nope.txt'), join(source, 'data/dangling.md'))

    const stats = await copySessionContentDirsForBranch(source, branch)

    expect(stats.skippedFiles).toBe(3)
    expect(existsSync(join(branch, 'data/real.md'))).toBe(true)
    expect(existsSync(join(branch, 'data/link.md'))).toBe(false)
    expect(existsSync(join(branch, 'data/link-dir'))).toBe(false)
    expect(existsSync(join(branch, 'data/dangling.md'))).toBe(false)
  })

  it('skips an over-budget file and keeps the two that fit, without throwing (BRF-04)', async () => {
    const source = sessionDir('source')
    const branch = sessionDir('branch')
    // Three 10-byte files with a 25-byte cap: exactly two fit whichever order
    // readdir returns — the third busts the remaining budget and is SKIPPED
    // (fix 2: skip-and-continue), which still marks truncated: the budget
    // actually refused a file.
    writeDataFile(source, 'data/a.txt', 'a'.repeat(10))
    writeDataFile(source, 'data/b.txt', 'b'.repeat(10))
    writeDataFile(source, 'data/c.txt', 'c'.repeat(10))

    const stats = await copySessionContentDirsForBranch(source, branch, { maxBytes: 25 })

    expect(stats.copiedFiles).toBe(2)
    expect(stats.truncated).toBe(true)
    const copied = ['a.txt', 'b.txt', 'c.txt'].filter(name => existsSync(join(branch, 'data', name)))
    expect(copied).toHaveLength(2)
  })

  it('an over-budget file in data/ does not stop later content dirs from copying (BRF-04, fix 2)', async () => {
    const source = sessionDir('source')
    const branch = sessionDir('branch')
    // The FIRST data/ file busts the whole budget — the old stop-at-first-cap
    // semantics abandoned everything after it; fix 2 (Q4-A 原意) skips it and
    // still copies the remaining (small) entries in data/ AND later dirs.
    writeDataFile(source, 'data/huge.bin', 'H'.repeat(100))
    writeDataFile(source, 'data/small.md', 'small')
    writeDataFile(source, 'plans/plan.md', 'plan')

    const stats = await copySessionContentDirsForBranch(source, branch, { maxBytes: 50 })

    expect(stats.truncated).toBe(true) // huge.bin was refused
    expect(existsSync(join(branch, 'data/huge.bin'))).toBe(false)
    expect(existsSync(join(branch, 'data/small.md'))).toBe(true)
    expect(readFileSync(join(branch, 'plans/plan.md'), 'utf-8')).toBe('plan')
    expect(stats.copiedFiles).toBe(2)
    expect(stats.totalBytes).toBe('small'.length + 'plan'.length)
  })

  it('marks truncated=false when every file fits the budget exactly (fix 2 edge)', async () => {
    const source = sessionDir('source')
    const branch = sessionDir('branch')
    writeDataFile(source, 'data/a.txt', 'a'.repeat(10))
    writeDataFile(source, 'data/b.txt', 'b'.repeat(15))

    const stats = await copySessionContentDirsForBranch(source, branch, { maxBytes: 25 })

    expect(stats.copiedFiles).toBe(2)
    expect(stats.truncated).toBe(false)
    expect(stats.totalBytes).toBe(25)
  })

  it('skips a failing file and keeps copying the rest (BRF-04)', async () => {
    if (process.platform === 'win32' || typeof process.getuid === 'function' && process.getuid() === 0) {
      return // permission-based failure simulation needs a non-root POSIX user
    }
    const source = sessionDir('source')
    const branch = sessionDir('branch')
    writeDataFile(source, 'data/locked.txt', 'locked')
    writeDataFile(source, 'data/after.txt', 'after')
    chmodSync(join(source, 'data/locked.txt'), 0o000)

    try {
      const stats = await copySessionContentDirsForBranch(source, branch)
      expect(stats.skippedFiles).toBe(1)
      expect(existsSync(join(branch, 'data/after.txt'))).toBe(true)
      expect(existsSync(join(branch, 'data/locked.txt'))).toBe(false)
    } finally {
      chmodSync(join(source, 'data/locked.txt'), 0o644)
    }
  })

  it('copies an independent snapshot: mutating the branch never touches the source (BRF-07)', async () => {
    const source = sessionDir('source')
    const branch = sessionDir('branch')
    writeDataFile(source, 'data/plan.md', 'v1')

    await copySessionContentDirsForBranch(source, branch)
    writeFileSync(join(branch, 'data/plan.md'), 'v2-branch')

    expect(readFileSync(join(source, 'data/plan.md'), 'utf-8')).toBe('v1')
    // Deleting the source entirely leaves the branch snapshot intact.
    rmSync(source, { recursive: true, force: true })
    expect(readFileSync(join(branch, 'data/plan.md'), 'utf-8')).toBe('v2-branch')
  })

  it('exports the five content dirs and the 500MB cap', () => {
    expect([...BRANCH_COPY_CONTENT_DIRS]).toEqual(['data', 'attachments', 'plans', 'long_responses', 'downloads'])
    expect(BRANCH_COPY_MAX_BYTES).toBe(500 * 1024 * 1024)
  })
})

describe('resolveBranchSessionFileFallback', () => {
  it('resolves a missing branch file through the ancestor chain, across generations (BRF-05/06)', () => {
    const s0 = sessionDir('261213-source')
    const s1 = sessionDir('261214-branch-one')
    const s2 = sessionDir('261214-branch-two')
    writeHeader(s1, { id: 's1', branchFromSessionPath: s0 })
    writeHeader(s2, { id: 's2', branchFromSessionPath: s1 })
    writeHeader(s0, { id: 's0' })
    // File lives only on the ROOT ancestor; S1 has a different data file.
    writeDataFile(s0, 'data/md_1219_策划.md', '# 祖先的策划')
    writeDataFile(s1, 'data/other.md', 'other')

    const fallback = resolveBranchSessionFileFallback(join(s2, 'data/md_1219_策划.md'), [tmpRoot])
    // The candidate comes back in realpath spelling (macOS /var → /private/var).
    expect(fallback).toBe(realpathSync.native(join(s0, 'data/md_1219_策划.md')))
  })

  it('resolves from the nearest ancestor that has the file, including non-data dirs and nested paths', () => {
    const s0 = sessionDir('s0')
    const s1 = sessionDir('s1')
    writeHeader(s1, { id: 's1', branchFromSessionPath: s0 })
    writeHeader(s0, { id: 's0' })
    writeDataFile(s0, 'attachments/图 片.bin', 'bin')
    writeDataFile(s0, 'data/nested/deep/x.html', '<p>x</p>')

    expect(resolveBranchSessionFileFallback(join(s1, 'attachments/图 片.bin'), [tmpRoot]))
      .toBe(realpathSync.native(join(s0, 'attachments/图 片.bin')))
    expect(resolveBranchSessionFileFallback(join(s1, 'data/nested/deep/x.html'), [tmpRoot]))
      .toBe(realpathSync.native(join(s0, 'data/nested/deep/x.html')))
  })

  it('returns null when the requested path already exists', () => {
    const s0 = sessionDir('s0')
    const s1 = sessionDir('s1')
    writeHeader(s1, { id: 's1', branchFromSessionPath: s0 })
    writeDataFile(s0, 'data/a.md', 'ancestor')
    writeDataFile(s1, 'data/a.md', 'branch copy')

    expect(resolveBranchSessionFileFallback(join(s1, 'data/a.md'), [tmpRoot])).toBeNull()
  })

  it('returns null when the path is not inside a session content dir', () => {
    const plain = sessionDir('plain')
    writeDataFile(plain, 'notes/a.md', 'x')
    expect(resolveBranchSessionFileFallback(join(plain, 'notes/a.md'), [tmpRoot])).toBeNull()
    expect(resolveBranchSessionFileFallback(join(tmpRoot, 'missing.md'), [tmpRoot])).toBeNull()
    expect(resolveBranchSessionFileFallback('relative/path/data/a.md', [tmpRoot])).toBeNull()
  })

  it('returns null when no ancestor dir owns a session.jsonl', () => {
    const orphan = sessionDir('orphan')
    writeDataFile(orphan, 'data/a.md', 'x')
    expect(resolveBranchSessionFileFallback(join(tmpRoot, 'ghost-session/data/a.md'), [tmpRoot])).toBeNull()
  })

  it('returns null at a chain end (no branchFromSessionPath); loops are terminated by the 10-hop cap (BRF-06)', () => {
    const s0 = sessionDir('s0')
    writeHeader(s0, { id: 's0' })
    writeDataFile(s0, 'data/a.md', 'root')
    const b1 = sessionDir('b1')
    const b2 = sessionDir('b2')
    writeHeader(b1, { id: 'b1', branchFromSessionPath: b2 })
    writeHeader(b2, { id: 'b2', branchFromSessionPath: b1 }) // loop — termination is guaranteed by the 10-hop cap (and the visited set)

    expect(resolveBranchSessionFileFallback(join(b1, 'data/a.md'), [tmpRoot])).toBeNull()
    expect(resolveBranchSessionFileFallback(join(b2, 'data/a.md'), [tmpRoot])).toBeNull()
  })

  it('pins the 10-hop cap: the file 10 ancestors up hits, 11 up is null (fix 7a)', () => {
    // b0 ← b1 ← … ← b11: each header points one generation up. From b11 the
    // root's file sits 11 ancestors deep — beyond the hop cap; from b10 it is
    // exactly 10 — the last hop the cap allows.
    const dirs: string[] = []
    for (let i = 0; i <= 11; i++) {
      const dir = sessionDir(`gen-${i}`)
      writeHeader(dir, { id: `gen-${i}`, branchFromSessionPath: i > 0 ? dirs[i - 1] : undefined })
      dirs.push(dir)
    }
    writeDataFile(dirs[0]!, 'data/deep.md', 'root-of-chain')

    // 10 ancestors up (b10 → b0): within the cap → hit.
    expect(resolveBranchSessionFileFallback(join(dirs[10]!, 'data/deep.md'), [tmpRoot]))
      .toBe(realpathSync.native(join(dirs[0]!, 'data/deep.md')))
    // 11 ancestors up (b11 → b0): the cap stops the walk before the root → null.
    expect(resolveBranchSessionFileFallback(join(dirs[11]!, 'data/deep.md'), [tmpRoot])).toBeNull()
  })

  it('refuses an ancestor outside the allowed dirs (BRF-06)', () => {
    const s0 = sessionDir('s0')
    writeDataFile(s0, 'data/a.md', 'root')
    const b1 = sessionDir('b1')
    // Pretend the ancestor lives outside every allowed dir.
    writeHeader(b1, { id: 'b1', branchFromSessionPath: '/etc/poloproject/sessions/s0' })

    expect(resolveBranchSessionFileFallback(join(b1, 'data/a.md'), [tmpRoot])).toBeNull()
  })

  it('refuses a REAL ancestor outside home∪tmp∪allowedDirs and accepts the same shape inside (fix 7b)', () => {
    if (process.platform === 'win32') return // /Users/Shared is the POSIX fixture location
    // A fixture dir OUTSIDE home ∪ temp ∪ tmpRoot: /Users/Shared is outside
    // every allowed dir on macOS and group-writable. If the machine cannot
    // host it, the out-of-tree half of the case is skipped (the in-tree
    // positive control still runs).
    const outsideRoot = join('/Users/Shared', `poo359-out-test-${process.pid}`)
    let outsideReady = false
    try {
      mkdirSync(join(outsideRoot, 'sessions', 's0', 'data'), { recursive: true })
      outsideReady = true
    } catch {
      return // no writable out-of-home location on this machine
    }
    try {
      const outS0 = join(outsideRoot, 'sessions', 's0')
      writeFileSync(join(outS0, 'session.jsonl'), `${JSON.stringify({ id: 's0' })}\n`)
      writeFileSync(join(outS0, 'data/a.md'), 'outside-root')
      const b1 = sessionDir('b1-out')
      // The header names a REAL ancestor outside every allowed dir.
      writeHeader(b1, { id: 'b1', branchFromSessionPath: outS0 })
      expect(resolveBranchSessionFileFallback(join(b1, 'data/a.md'), [tmpRoot])).toBeNull()

      // Positive control: the SAME structure inside tmpRoot resolves.
      const inS0 = sessionDir('s0-in')
      writeHeader(inS0, { id: 's0-in' })
      writeDataFile(inS0, 'data/a.md', 'inside-root')
      const b2 = sessionDir('b1-in')
      writeHeader(b2, { id: 'b2', branchFromSessionPath: inS0 })
      expect(resolveBranchSessionFileFallback(join(b2, 'data/a.md'), [tmpRoot]))
        .toBe(realpathSync.native(join(inS0, 'data/a.md')))
    } finally {
      if (outsideReady) rmSync(outsideRoot, { recursive: true, force: true })
    }
  })

  it('refuses sensitive, directory and symlink candidates', () => {
    const s0 = sessionDir('s0')
    const s1 = sessionDir('s1')
    writeHeader(s1, { id: 's1', branchFromSessionPath: s0 })
    writeDataFile(s0, 'data/.env', 'SECRET=1')
    writeDataFile(s0, 'data/adir/x.md', 'x')
    // fix 7c: the symlink candidate points at an ancestor file that is
    // perfectly readable — the refusal is because a symlink is never a valid
    // fallback target, not because of the sensitive list.
    writeDataFile(s0, 'data/real.md', 'readable ancestor file')
    symlinkSync(join(s0, 'data/real.md'), join(s0, 'data/link.md'))

    expect(resolveBranchSessionFileFallback(join(s1, 'data/.env'), [tmpRoot])).toBeNull()
    expect(resolveBranchSessionFileFallback(join(s1, 'data/adir'), [tmpRoot])).toBeNull()
    expect(resolveBranchSessionFileFallback(join(s1, 'data/link.md'), [tmpRoot])).toBeNull()
  })

  it('rejects a .. traversal spelling inside the content dir (fix 4)', () => {
    const s0 = sessionDir('s0')
    const s1 = sessionDir('s1')
    writeHeader(s1, { id: 's1', branchFromSessionPath: s0 })
    writeHeader(s0, { id: 's0' })
    writeDataFile(s0, 'data/a.md', 'root')

    // Slash-spelled traversal: normalize() already collapsed the `..`s at the
    // fallback entry, so the shape no longer matches the branch session — null.
    expect(resolveBranchSessionFileFallback(join(s1, 'data/../../' + 'outside/x.md'), [tmpRoot])).toBeNull()
    // POSIX: the backslash spelling survives normalize as ONE literal
    // filename; on Windows it splits into `..` segments. Both must refuse.
    expect(resolveBranchSessionFileFallback(join(s1, 'data/x\\..\\..\\..\\outside\\outside.txt'), [tmpRoot])).toBeNull()
  })

  it('treats a backslash filename as ONE POSIX file and hits it on the ancestor (fix 4)', () => {
    if (process.platform === 'win32') return // on Windows `a\b.md` IS a path, not a filename
    const s0 = sessionDir('s0')
    const s1 = sessionDir('s1')
    writeHeader(s1, { id: 's1', branchFromSessionPath: s0 })
    writeHeader(s0, { id: 's0' })
    // A file literally NAMED `a\b.md` (backslash in the filename — legal POSIX).
    writeDataFile(s0, 'data/a\\b.md', 'backslash-name')

    // macOS `realpathSync.native` ENOENTs on backslash spellings — the
    // fallback keeps the walked spelling in that case (its own try/catch).
    expect(resolveBranchSessionFileFallback(join(s1, 'data/a\\b.md'), [tmpRoot]))
      .toBe(join(s0, 'data/a\\b.md'))
  })
})
