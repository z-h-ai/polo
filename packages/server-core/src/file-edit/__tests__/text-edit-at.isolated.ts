/**
 * POO-450 (U4): the text engine — anchors with drift, whole-file with the
 * 200 cap, record shaping, EOL/BOM round-trip through the write pipeline.
 * Isolated: mutates POLO_AI_CONFIG_DIR and writes temp files.
 *
 * Run: bun test packages/server-core/src/file-edit/__tests__/text-edit-at.isolated.ts
 */
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const configDir = mkdtempSync(join(tmpdir(), 'polo450-text-edit-'))
process.env.POLO_AI_CONFIG_DIR = configDir

const { applyTextEdits } = await import('../text-edit-at')
const { readTextFile, writeTextFile } = await import('../write-pipeline')
const { describe: bunDescribe, it, expect, beforeAll } = await import('bun:test')

const WORK = join(configDir, 'workspace')
const FILE = join(WORK, 'notes.md')
const ctx = { sessionDir: join(configDir, 'sessions', 's1'), workspaceDir: WORK, sessionId: 's1' }

const SAMPLE = ['first line', 'second line with target', 'third line', 'fourth', 'fifth', 'sixth target later', 'seventh'].join('\n')

function op(anchor: unknown, find: string, text: string, extra: Record<string, unknown> = {}) {
  return { anchor, find, set: { text }, ...extra } as Parameters<typeof applyTextEdits>[1][number]
}

function outcome(content: string, edits: Parameters<typeof applyTextEdits>[1]) {
  return applyTextEdits(content, edits, { originKey: 'undo' })
}

bunDescribe('text-edit-at (POO-450 U4)', () => {
  beforeAll(() => mkdirSync(WORK, { recursive: true }))

  it('replaces at the exact text anchor (line/col, 1-based)', () => {
    const result = outcome(SAMPLE, [op({ kind: 'text', line: 2, col: 18 }, 'target', 'TARGET')])
    expect(result.changes.length).toBe(1)
    expect(result.notDone.length).toBe(0)
    expect(result.output).toContain('second line with TARGET')
    expect(result.output).toContain('sixth target later') // other occurrences untouched (one op = one place)
    expect(result.changes[0].id).toBe('undo:1')
    expect(result.changes[0].anchor).toEqual({ kind: 'text', line: 2, col: 18 })
    expect(result.changes[0].op).toBe('replace-text')
  })

  it('tolerates a ±5 line drift and records the real position', () => {
    // Anchor says line 2, the text actually lives on line 6 (drift 4).
    const result = outcome(SAMPLE, [op({ kind: 'text', line: 2, col: 1 }, 'target later', 'TARGET LATER')])
    expect(result.changes.length).toBe(1)
    expect((result.changes[0].anchor as { line: number }).line).toBe(6)
    expect(result.output).toContain('sixth TARGET LATER')
  })

  it('refuses drift beyond 5 lines with anchor_not_found and no change', () => {
    // 'first line' lives on line 1; the anchor claims line 7 → drift 6 > 5.
    const result = outcome(SAMPLE, [op({ kind: 'text', line: 7, col: 1 }, 'first line', 'x')])
    expect(result.changes.length).toBe(0)
    expect(result.notDone.length).toBe(1)
    expect(result.notDone[0].reason).toBe('anchor_not_found')
    expect(result.output).toBe(SAMPLE)
  })

  it('prefers the exact position over a nearer drifted duplicate', () => {
    const text = 'same\nsame\nsame'
    const result = outcome(text, [op({ kind: 'text', line: 2, col: 1 }, 'same', 'HIT')])
    expect(result.output).toBe('same\nHIT\nsame')
    expect((result.changes[0].anchor as { line: number }).line).toBe(2)
  })

  it('whole-file replaces every occurrence with per-place records', () => {
    const text = 'a 2026 b\n2026 c\nd 2026'
    const result = outcome(text, [op({ kind: 'whole-file' }, '2026', '2027')])
    expect(result.changes.length).toBe(3)
    expect(result.notDone.length).toBe(0)
    expect(result.output).toBe('a 2027 b\n2027 c\nd 2027')
    // ids are sequential from the originKey
    expect(result.changes.map((c) => c.id)).toEqual(['undo:1', 'undo:2', 'undo:3'])
    // records carry the post-edit positions
    expect(result.changes[1].anchor).toEqual({ kind: 'text', line: 2, col: 1 })
    expect(result.changes[2].anchor).toEqual({ kind: 'text', line: 3, col: 3 })
  })

  it('refuses whole-file beyond the cap (max, default 200) without changing anything', () => {
    const text = 'x\n'.repeat(250)
    const withMax = outcome(text, [op({ kind: 'whole-file' }, 'x', 'y', { max: 200 })])
    expect(withMax.changes.length).toBe(0)
    expect(withMax.notDone[0].reason).toBe('too_many_matches')
    expect(withMax.output).toBe(text)
    const defaultMax = outcome(text, [op({ kind: 'whole-file' }, 'x', 'y')])
    expect(defaultMax.notDone[0].reason).toBe('too_many_matches')
    const withinMax = outcome('x\nx\nx', [op({ kind: 'whole-file' }, 'x', 'y', { max: 3 })])
    expect(withinMax.changes.length).toBe(3)
  })

  it('review P1-3: ops COMPOSE — whole-file sees the anchored op result (and vice versa)', () => {
    const text = 'Title here\nbody A\nfoot A\n'
    // A two-op batch: first the anchored title rename, then the rule edit.
    // The old whole-file searched the ORIGINAL content and dropped op 1
    // from the output while still reporting it applied.
    const result = outcome(text, [
      op({ kind: 'text', line: 1, col: 1 }, 'Title here', 'Title now'),
      op({ kind: 'whole-file' }, 'A', 'B'),
    ])
    expect(result.notDone.length).toBe(0)
    expect(result.output).toBe('Title now\nbody B\nfoot B\n')
    expect(result.changes.length).toBe(3)
    expect(result.changes[0].before).toBe('Title here')
    // Two whole-file ops in one batch also compose (op 2 runs on op 1's
    // output — here a disjoint find keeps the counts clean).
    const two = outcome('v1 v1\nx\n', [op({ kind: 'whole-file' }, 'v1', 'v2'), op({ kind: 'whole-file' }, 'x', 'y')])
    expect(two.output).toBe('v2 v2\ny\n')
    expect(two.changes.length).toBe(3)
  })

  it('review P1-3: a CROSS-LINE find is located on the joined text and replaced', () => {
    const text = 'alpha\nbeta target\ngamma\ndelta\n'
    // A two-line selection the old per-line matcher answered anchor_not_found for.
    const result = outcome(text, [op({ kind: 'text', line: 2, col: 6 }, 'beta target\ngamma', 'REPLACED')])
    expect(result.notDone.length).toBe(0)
    expect(result.output).toBe('alpha\nREPLACED\ndelta\n')
    expect(result.changes.length).toBe(1)
    expect(result.changes[0].before).toBe('beta target\ngamma')
    expect(result.changes[0].after).toBe('REPLACED')
    // The record anchors the match start in the EDITED text (line 2, col 1 —
    // the find begins there).
    expect(result.changes[0].anchor).toEqual({ kind: 'text', line: 2, col: 1 })
    // A replacement spanning lines also works.
    const multi = outcome('one\ntwo\nthree\n', [op({ kind: 'text', line: 1, col: 1 }, 'one\ntwo', 'X\nY\nZ')])
    expect(multi.output).toBe('X\nY\nZ\nthree\n')
    // A multi-line find beyond the ±drift window (distance 7 lines) is
    // refused honestly.
    const long = ['l1 alpha', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8 beta'].join('\n')
    const miss = outcome(long, [op({ kind: 'text', line: 8, col: 1 }, 'l1 alpha', 'x')])
    expect(miss.changes.length).toBe(0)
    expect(miss.notDone[0].reason).toBe('anchor_not_found')
    expect(miss.output).toBe(long)
  })

  it('marks style/value sets unsupported and leaves text ops intact', () => {
    const styled = outcome(SAMPLE, [
      { anchor: { kind: 'text', line: 1, col: 1 }, find: 'first', set: { bold: true } } as never,
    ])
    expect(styled.notDone[0].reason).toBe('unsupported')
    expect(styled.output).toBe(SAMPLE)
  })

  it('refuses office anchors (they belong to the office engine)', () => {
    const result = outcome(SAMPLE, [{ anchor: { kind: 'pdf', pageNumber: 1 }, set: { text: 'x' } } as never])
    expect(result.notDone[0].reason).toBe('unsupported')
  })

  it('EOL/BOM survive an apply round-trip through the write pipeline', async () => {
    mkdirSync(WORK, { recursive: true })
    // Seed with CRLF + BOM the way a Windows-authored file looks on disk.
    const body = SAMPLE.replace(/\n/g, '\r\n')
    writeFileSync(FILE, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, 'utf-8')]))

    const read = await readTextFile(FILE, ctx)
    expect(read.status).toBe('ok')
    if (read.status !== 'ok') return
    expect(read.eol).toBe('crlf')
    expect(read.bom).toBe(true)

    // Engine works on the LF-normalized content…
    const edited = applyTextEdits(read.content, [op({ kind: 'text', line: 2, col: 18 }, 'target', 'TARGET')], { originKey: 'revert' })
    expect(edited.changes.length).toBe(1)
    // …and the pipeline restores CRLF + BOM on write (revert reason).
    const written = await writeTextFile(
      { path: FILE, content: edited.output, baseRev: read.rev, eol: read.eol, bom: read.bom, reason: 'revert' },
      ctx,
    )
    expect(written.status).toBe('written')
    const raw = readFileSync(FILE)
    expect(raw[0]).toBe(0xef)
    expect(raw.includes(Buffer.from('second line with TARGET\r\n', 'utf-8'))).toBe(true)
    // every LF rides a CRLF — nothing was denormalized to bare LF
    const text = raw.toString('latin1').slice(3)
    expect((text.match(/\r\n/g) ?? []).length).toBe((text.match(/\n/g) ?? []).length)
  })
})
