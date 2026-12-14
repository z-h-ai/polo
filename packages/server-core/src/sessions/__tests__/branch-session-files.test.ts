import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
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
  it('copies the five content dirs with Chinese names, nested dirs and empty dirs (BRF-01)', () => {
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

    const stats = copySessionContentDirsForBranch(source, branch)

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

  it('never copies internal runtime files or dirs outside the five content dirs (BRF-02)', () => {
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

    copySessionContentDirsForBranch(source, branch)

    expect(existsSync(join(branch, 'data/keep.md'))).toBe(true)
    expect(existsSync(join(branch, 'session.jsonl'))).toBe(false)
    expect(existsSync(join(branch, 'session.jsonl.tmp'))).toBe(false)
    expect(existsSync(join(branch, 'api-error.json'))).toBe(false)
    expect(existsSync(join(branch, 'tool-metadata.json'))).toBe(false)
    expect(existsSync(join(branch, '.pi-agent'))).toBe(false)
    expect(existsSync(join(branch, '.pi-sessions'))).toBe(false)
    expect(existsSync(join(branch, 'meta'))).toBe(false)
  })

  it('skips file and directory symlinks without following them (BRF-03)', () => {
    const source = sessionDir('source')
    const branch = sessionDir('branch')
    const outside = sessionDir('outside-secret')
    writeDataFile(outside, 'secret.txt', 'secret')
    writeDataFile(source, 'data/real.md', 'real')
    symlinkSync(join(outside, 'secret.txt'), join(source, 'data/link.md'))
    symlinkSync(outside, join(source, 'data/link-dir'))
    symlinkSync(join(outside, 'nope.txt'), join(source, 'data/dangling.md'))

    const stats = copySessionContentDirsForBranch(source, branch)

    expect(stats.skippedFiles).toBe(3)
    expect(existsSync(join(branch, 'data/real.md'))).toBe(true)
    expect(existsSync(join(branch, 'data/link.md'))).toBe(false)
    expect(existsSync(join(branch, 'data/link-dir'))).toBe(false)
    expect(existsSync(join(branch, 'data/dangling.md'))).toBe(false)
  })

  it('stops at the size cap keeping what was copied, without throwing (BRF-04)', () => {
    const source = sessionDir('source')
    const branch = sessionDir('branch')
    // Three 10-byte files with a 25-byte cap: exactly two fit whichever order
    // readdir returns — the third would exceed and truncates the copy.
    writeDataFile(source, 'data/a.txt', 'a'.repeat(10))
    writeDataFile(source, 'data/b.txt', 'b'.repeat(10))
    writeDataFile(source, 'data/c.txt', 'c'.repeat(10))

    const stats = copySessionContentDirsForBranch(source, branch, { maxBytes: 25 })

    expect(stats.copiedFiles).toBe(2)
    expect(stats.truncated).toBe(true)
    const copied = ['a.txt', 'b.txt', 'c.txt'].filter(name => existsSync(join(branch, 'data', name)))
    expect(copied).toHaveLength(2)
  })

  it('skips a failing file and keeps copying the rest (BRF-04)', () => {
    if (process.platform === 'win32' || typeof process.getuid === 'function' && process.getuid() === 0) {
      return // permission-based failure simulation needs a non-root POSIX user
    }
    const source = sessionDir('source')
    const branch = sessionDir('branch')
    writeDataFile(source, 'data/locked.txt', 'locked')
    writeDataFile(source, 'data/after.txt', 'after')
    chmodSync(join(source, 'data/locked.txt'), 0o000)

    try {
      const stats = copySessionContentDirsForBranch(source, branch)
      expect(stats.skippedFiles).toBe(1)
      expect(existsSync(join(branch, 'data/after.txt'))).toBe(true)
      expect(existsSync(join(branch, 'data/locked.txt'))).toBe(false)
    } finally {
      chmodSync(join(source, 'data/locked.txt'), 0o644)
    }
  })

  it('copies an independent snapshot: mutating the branch never touches the source (BRF-07)', () => {
    const source = sessionDir('source')
    const branch = sessionDir('branch')
    writeDataFile(source, 'data/plan.md', 'v1')

    copySessionContentDirsForBranch(source, branch)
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

  it('returns null at a chain end (no branchFromSessionPath) and on loops (BRF-06)', () => {
    const s0 = sessionDir('s0')
    writeHeader(s0, { id: 's0' })
    writeDataFile(s0, 'data/a.md', 'root')
    const b1 = sessionDir('b1')
    const b2 = sessionDir('b2')
    writeHeader(b1, { id: 'b1', branchFromSessionPath: b2 })
    writeHeader(b2, { id: 'b2', branchFromSessionPath: b1 }) // loop

    expect(resolveBranchSessionFileFallback(join(b1, 'data/a.md'), [tmpRoot])).toBeNull()
    expect(resolveBranchSessionFileFallback(join(b2, 'data/a.md'), [tmpRoot])).toBeNull()
  })

  it('refuses an ancestor outside the allowed dirs (BRF-06)', () => {
    const s0 = sessionDir('s0')
    writeDataFile(s0, 'data/a.md', 'root')
    const b1 = sessionDir('b1')
    // Pretend the ancestor lives outside every allowed dir.
    writeHeader(b1, { id: 'b1', branchFromSessionPath: '/etc/poloproject/sessions/s0' })

    expect(resolveBranchSessionFileFallback(join(b1, 'data/a.md'), [tmpRoot])).toBeNull()
  })

  it('refuses sensitive, directory and symlink candidates', () => {
    const s0 = sessionDir('s0')
    const s1 = sessionDir('s1')
    writeHeader(s1, { id: 's1', branchFromSessionPath: s0 })
    writeDataFile(s0, 'data/.env', 'SECRET=1')
    writeDataFile(s0, 'data/adir/x.md', 'x')
    symlinkSync(join(s0, 'data/.env'), join(s0, 'data/link.env'))

    expect(resolveBranchSessionFileFallback(join(s1, 'data/.env'), [tmpRoot])).toBeNull()
    expect(resolveBranchSessionFileFallback(join(s1, 'data/adir'), [tmpRoot])).toBeNull()
    expect(resolveBranchSessionFileFallback(join(s1, 'data/link.env'), [tmpRoot])).toBeNull()
  })
})
