import { describe, it, expect } from 'bun:test'
import { isPathInsideDirectory, isPathInsideSessionDataDirectory } from '../session-dir-containment'

/**
 * POO-367 (PFU-14) — the confirm-exemption boundary judgment, narrowed in
 * the review round (P2-6) to the POO-325 posture: ONLY the session
 * directory's `data/` subdirectory is exempt (the Agent's artifact area);
 * the session ROOT, attachments/ and siblings still walk the confirm card.
 * Pinned table-driven: the data/ dir itself, ../ escapes, case folding,
 * trailing slashes, sibling-prefix traps, attachments/ rejection and
 * relative inputs. Pure and FS-free — the judgment is lexical by contract;
 * the facade feeds it the REAL path (symlink escapes therefore confirm).
 * Run per-file: `bun test ./packages/server-core/src/project-context/__tests__/session-dir-containment.test.ts`
 */

const SESSION_DIR = '/home/tester/sessions/sess-abc'

describe('isPathInsideSessionDataDirectory (POO-367 confirm exemption, P2-6)', () => {
  it('files inside the data/ subdirectory — at any depth — are contained', () => {
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/data/agent-output.json`, SESSION_DIR)).toBe(true)
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/data/deep/nested/table.csv`, SESSION_DIR)).toBe(true)
  })

  it('the session ROOT is NOT exempt: a plain generated file still confirms', () => {
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/方案.md`, SESSION_DIR)).toBe(false)
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/notes/out.md`, SESSION_DIR)).toBe(false)
  })

  it('attachments/ and session.jsonl stay outside the exemption', () => {
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/attachments/pic.png`, SESSION_DIR)).toBe(false)
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/session.jsonl`, SESSION_DIR)).toBe(false)
  })

  it('the data/ directory itself (and the session dir) are not contained', () => {
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/data`, SESSION_DIR)).toBe(false)
    expect(isPathInsideSessionDataDirectory(SESSION_DIR, SESSION_DIR)).toBe(false)
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/data/`, SESSION_DIR)).toBe(false)
  })

  it('a ../ escape never pretends to be inside (lexically folded)', () => {
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/data/../outside.md`, SESSION_DIR)).toBe(false)
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/../outside.md`, SESSION_DIR)).toBe(false)
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/data/../../etc/passwd`, SESSION_DIR)).toBe(false)
    // A dot-segment that stays inside data/ is fine.
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/data/./x.json`, SESSION_DIR)).toBe(true)
  })

  it('sibling directories with a shared prefix are NOT contained', () => {
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/data-backup/x.json`, SESSION_DIR)).toBe(false)
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/database/x.db`, SESSION_DIR)).toBe(false)
  })

  it('trailing slashes on the session directory do not change the answer', () => {
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/data/out.json`, `${SESSION_DIR}/`)).toBe(true)
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/data-backup/x.json`, `${SESSION_DIR}/`)).toBe(false)
  })

  it('case folding matches case-insensitive filesystems (macOS default)', () => {
    expect(isPathInsideSessionDataDirectory('/Home/Tester/Sessions/SESS-ABC/DATA/out.json', SESSION_DIR)).toBe(true)
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/DATA/OUT.json`, SESSION_DIR)).toBe(true)
  })

  it('fails closed on empty inputs', () => {
    expect(isPathInsideSessionDataDirectory('', SESSION_DIR)).toBe(false)
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/data/x.json`, '')).toBe(false)
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/data/x.json`, null)).toBe(false)
    expect(isPathInsideSessionDataDirectory(`${SESSION_DIR}/data/x.json`, undefined)).toBe(false)
  })
})

describe('isPathInsideDirectory (the generic lexical containment)', () => {
  it('handles the same boundaries for an arbitrary directory', () => {
    expect(isPathInsideDirectory('/tmp/other/inner.md', '/tmp/other')).toBe(true)
    expect(isPathInsideDirectory('/tmp/other/../escape.md', '/tmp/other')).toBe(false)
    expect(isPathInsideDirectory('/tmp/other', '/tmp/other')).toBe(false)
    expect(isPathInsideDirectory('/tmp/other-other/x.md', '/tmp/other')).toBe(false)
  })
})
