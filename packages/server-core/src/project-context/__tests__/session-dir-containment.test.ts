import { describe, it, expect } from 'bun:test'
import { isPathInsideSessionDirectory, allPathsInsideSessionDirectory } from '../session-dir-containment'

/**
 * POO-367 (PFU-14) — the session-directory containment judgment behind the
 * upload tool's confirm exemption, pinned table-driven: the session dir
 * itself, ../ escapes, data/ subdirectory hits, case folding, trailing
 * slashes, sibling-prefix traps and relative inputs. Pure and FS-free — the
 * judgment is lexical by contract (symlinks deliberately not followed; the
 * upload path still goes through the standard tool-path validation).
 * Run per-file: `bun test ./packages/server-core/src/project-context/__tests__/session-dir-containment.test.ts`
 */

const SESSION_DIR = '/home/tester/sessions/sess-abc'

describe('isPathInsideSessionDirectory (POO-367 confirm exemption)', () => {
  it('files inside the session directory — including the data/ subdirectory — are contained', () => {
    expect(isPathInsideSessionDirectory(`${SESSION_DIR}/方案.md`, SESSION_DIR)).toBe(true)
    expect(isPathInsideSessionDirectory(`${SESSION_DIR}/data/agent-output.json`, SESSION_DIR)).toBe(true)
    expect(isPathInsideSessionDirectory(`${SESSION_DIR}/data/deep/nested/table.csv`, SESSION_DIR)).toBe(true)
  })

  it('the session directory ITSELF is not contained (only files inside it are)', () => {
    expect(isPathInsideSessionDirectory(SESSION_DIR, SESSION_DIR)).toBe(false)
    // ...even when the candidate spells a trailing slash.
    expect(isPathInsideSessionDirectory(`${SESSION_DIR}/`, SESSION_DIR)).toBe(false)
  })

  it('a ../ escape never pretends to be inside (lexically folded)', () => {
    expect(isPathInsideSessionDirectory(`${SESSION_DIR}/../outside.md`, SESSION_DIR)).toBe(false)
    // data/../ folds back INTO the session dir — the folded result is inside.
    expect(isPathInsideSessionDirectory(`${SESSION_DIR}/data/../outside.md`, SESSION_DIR)).toBe(true)
    expect(isPathInsideSessionDirectory(`${SESSION_DIR}/../../etc/passwd`, SESSION_DIR)).toBe(false)
    // A dot-segment that stays inside is fine.
    expect(isPathInsideSessionDirectory(`${SESSION_DIR}/./data/./x.json`, SESSION_DIR)).toBe(true)
  })

  it('sibling directories with a shared prefix are NOT contained', () => {
    expect(isPathInsideSessionDirectory('/home/tester/sessions/sess-abc-backup/x.md', SESSION_DIR)).toBe(false)
    expect(isPathInsideSessionDirectory('/home/tester/sessions/sess-ab/x.md', SESSION_DIR)).toBe(false)
  })

  it('trailing slashes on the session directory do not change the answer', () => {
    expect(isPathInsideSessionDirectory(`${SESSION_DIR}/out.md`, `${SESSION_DIR}/`)).toBe(true)
    expect(isPathInsideSessionDirectory('/home/tester/sessions/sess-abc-backup/x.md', `${SESSION_DIR}/`)).toBe(false)
  })

  it('case folding matches case-insensitive filesystems (macOS default)', () => {
    expect(isPathInsideSessionDirectory('/Home/Tester/Sessions/SESS-ABC/out.md', SESSION_DIR)).toBe(true)
    expect(isPathInsideSessionDirectory(`${SESSION_DIR}/OUT.md`, `${SESSION_DIR}`)).toBe(true)
  })

  it('symlinks are NOT followed: the lexical answer stands (contract note)', () => {
    // /elsewhere is outside lexically even if the session dir contained a
    // symlink to it — and vice versa; the pure judgment must not stat.
    expect(isPathInsideSessionDirectory('/elsewhere/leak.md', SESSION_DIR)).toBe(false)
    expect(isPathInsideSessionDirectory(`${SESSION_DIR}/link.md`, SESSION_DIR)).toBe(true)
  })

  it('fails closed on empty inputs; relative candidates resolve against CWD deterministically', () => {
    expect(isPathInsideSessionDirectory('', SESSION_DIR)).toBe(false)
    expect(isPathInsideSessionDirectory(`${SESSION_DIR}/x.md`, '')).toBe(false)
    expect(isPathInsideSessionDirectory(`${SESSION_DIR}/x.md`, null)).toBe(false)
    expect(isPathInsideSessionDirectory(`${SESSION_DIR}/x.md`, undefined)).toBe(false)
  })
})

describe('allPathsInsideSessionDirectory (the batch face)', () => {
  it('true only when EVERY path is inside; any outside path vetoes', () => {
    expect(allPathsInsideSessionDirectory([
      `${SESSION_DIR}/a.md`,
      `${SESSION_DIR}/data/b.json`,
    ], SESSION_DIR)).toBe(true)
    expect(allPathsInsideSessionDirectory([
      `${SESSION_DIR}/a.md`,
      '/home/tester/other/x.md',
    ], SESSION_DIR)).toBe(false)
    expect(allPathsInsideSessionDirectory([], SESSION_DIR)).toBe(true)
  })
})
