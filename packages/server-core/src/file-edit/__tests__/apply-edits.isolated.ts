/**
 * POO-450 (U4): `file:edit applyEdits` dispatch through the REAL handler
 * registration — text end-to-end (describe → apply → records → history →
 * rev → undo of the inverse), structured conflicts, pdf route, cross-format
 * anchors, and one REAL office run (xlsx set-value through the python
 * engine + zip gate + writeBinaryFile).
 * Isolated: mutates POLO_AI_CONFIG_DIR / POLO_AI_SCRIPTS, writes temp files,
 * and needs `uv` on PATH (same dev requirement as the SCR smoke suite).
 *
 * Run: bun test ./packages/server-core/src/file-edit/__tests__/apply-edits.isolated.ts
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs'
import { tmpdir, homedir } from 'os'
import { join } from 'path'
import { unzipSync, zipSync, strToU8 } from 'fflate'

const configDir = mkdtempSync(join(tmpdir(), 'polo450-apply-'))
process.env.POLO_AI_CONFIG_DIR = configDir
process.env.POLO_AI_SCRIPTS = join(import.meta.dir, '..', '..', '..', '..', 'apps', 'electron', 'resources', 'scripts')

const { registerFileEditHandlers } = await import('../../handlers/rpc/file-edit')
const { RPC_CHANNELS } = await import('@polo-ai/shared/protocol')
const { listHistoryFor, readTextFile, describeFile } = await import('../write-pipeline')
type WritePipelineContext = import('../write-pipeline').WritePipelineContext
const { describe: bunDescribe, it, expect, beforeAll, afterAll } = await import('bun:test')
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { RpcServer } from '../../transport/types'

// Files must sit in a RAW-allowed dir for the handler's own pipeline context
// (the fake workspace contributes no territory, so homedir() is the allowed
// base; macOS tmpdir() would realpath to /private/var and fail the compare).
const WORK = mkdtempSync(join(homedir(), '.polo450-apply-work-'))
const FILE = join(WORK, 'plan.md')
const ctx: WritePipelineContext = { sessionDir: join(configDir, 'sessions', 's1'), workspaceDir: WORK, sessionId: 's1', workspaceId: 'w1' }

/** Capture the handlers the registration wires, with a logging-only deps stub. */
const handlers = new Map<string, (rpcCtx: { workspaceId: string | null }, ...args: unknown[]) => Promise<unknown>>()
const fakeServer = {
  handle: (channel: string, handler: (rpcCtx: { workspaceId: string | null }, ...args: unknown[]) => Promise<unknown>) => {
    handlers.set(channel, handler)
  },
} as unknown as RpcServer
const fakeDeps = { platform: { logger: { warn: () => {}, error: () => {} } } } as unknown as HandlerDeps

const rpcCtx = { workspaceId: 'w1' }
async function fileEdit(request: unknown): Promise<any> {
  const handler = handlers.get(RPC_CHANNELS.file.EDIT)
  if (!handler) throw new Error('file:edit handler not registered')
  return handler(rpcCtx, request)
}

function wholeFileOp(find: string, text: string) {
  return { anchor: { kind: 'whole-file' }, find, set: { text } }
}

const ORIGINAL = '# 计划\n\n第一段 2026。\n'

bunDescribe('applyEdits dispatch (POO-450 U4)', () => {
  beforeAll(async () => {
    registerFileEditHandlers(fakeServer, fakeDeps)
    mkdirSync(WORK, { recursive: true })
    writeFileSync(FILE, ORIGINAL, 'utf-8')
    // The homedir temp dir is judged `own` (no grant needed) — assert the
    // writeGrant check channel, then grant anyway to exercise that channel.
    const check = await fileEdit({ op: 'writeGrant', action: 'check', path: FILE })
    expect(check.result.required).toBe(false)
    expect(check.result.granted).toBe(true)
    for (const path of [FILE, join(WORK, 'book.xlsx'), join(WORK, 'doc.pdf')]) {
      const granted = await fileEdit({ op: 'writeGrant', action: 'grant', path, level: 'project' })
      expect(granted.result.status).toBe('granted')
    }
  })

  afterAll(() => {
    rmSync(WORK, { recursive: true, force: true })
  })

  it('describes the file before editing', async () => {
    const described = await fileEdit({ op: 'describe', path: FILE })
    expect(described.result.kind).toBe('text')
    expect(described.result.textEditable).toBe(true)
    expect(described.result.rev).toMatch(/^[0-9a-f]{64}$/)
  })

  it('applies a whole-file edit: records, history, rev; the undo op restores the original', async () => {
    const before = await describeFile(FILE, ctx)
    void before

    const first = await fileEdit({
      op: 'applyEdits',
      path: FILE,
      edits: [wholeFileOp('2026', '2027')],
      reason: 'revert',
      origin: { kind: 'assistant', toolUseId: 'tool-1' },
    })
    expect(first.op).toBe('applyEdits')
    expect(first.result.status).toBe('applied')
    expect(first.result.changes.length).toBe(1)
    expect(first.result.notDone).toEqual([])
    // change record shape (plan mechanism 3): id from the originKey, post-edit anchor
    const record = first.result.changes[0]
    expect(record.id).toBe('tool-1:1')
    expect(record.before).toBe('2026')
    expect(record.after).toBe('2027')
    expect(record.op).toBe('replace-text')
    // UTF-16 offsets: '第一段 ' is 4 units, so '2026' starts at col 5 (1-based).
    expect(record.anchor).toEqual({ kind: 'text', line: 3, col: 5 })
    expect(readFileSync(FILE, 'utf-8')).toBe('# 计划\n\n第一段 2027。\n')

    // history: pre-change + post-change snapshots (two entries for this write)
    const history = listHistoryFor(FILE)
    expect(history.entries.length).toBe(2)
    expect(history.entries[0].reason).toBe('revert')
    expect(history.entries[1].reason).toBe('revert')
    expect(history.entries[1].origin).toEqual({ kind: 'assistant', toolUseId: 'tool-1' })

    // rev advanced
    const after = await describeFile(FILE, ctx)
    expect(after.rev).not.toBe(before.rev)
    expect(first.result.rev).toBe(after.rev)

    // the UNDO runs the inverse op through the same route and restores the bytes
    const undo = await fileEdit({
      op: 'applyEdits',
      path: FILE,
      edits: [wholeFileOp('2027', '2026')],
      reason: 'undo',
      origin: { kind: 'user' },
    })
    expect(undo.result.status).toBe('applied')
    expect(undo.result.changes[0].id).toBe('undo:1')
    expect(readFileSync(FILE, 'utf-8')).toBe(ORIGINAL)
    const restored = await describeFile(FILE, ctx)
    expect(restored.rev).toBe(before.rev)
    // 4 writes, 3 entries: U1 dedupes by blob content — the undo's
    // post-change snapshot reuses entry 1's ORIGINAL blob; the undo's
    // pre-change snapshot collapses into the newest 2027 blob.
    const historyAfter = listHistoryFor(FILE)
    expect(historyAfter.entries.length).toBe(3)
  })

  it('reports partial when some ops do not validate', async () => {
    const result = await fileEdit({
      op: 'applyEdits',
      path: FILE,
      edits: [wholeFileOp('第一段', '首段'), wholeFileOp('ABSENT', 'x')],
      reason: 'undo',
    })
    expect(result.result.status).toBe('partial')
    expect(result.result.changes.length).toBe(1)
    expect(result.result.notDone.length).toBe(1)
    expect(result.result.notDone[0].reason).toBe('anchor_not_found')
    // clean the file back up for the next cases (both edits reversed)
    await fileEdit({
      op: 'applyEdits',
      path: FILE,
      edits: [wholeFileOp('首段', '第一段'), wholeFileOp('2027', '2026')],
      reason: 'undo',
    })
    expect(readFileSync(FILE, 'utf-8')).toBe(ORIGINAL)
  })

  it('returns nothing-to-do when every op misses', async () => {
    const result = await fileEdit({
      op: 'applyEdits',
      path: FILE,
      edits: [wholeFileOp('STILL ABSENT', 'x')],
      reason: 'undo',
    })
    expect(result.result.status).toBe('nothing-to-do')
    expect(result.result.changes).toEqual([])
    expect(result.result.rev).toMatch(/^[0-9a-f]{64}$/)
  })

  it('surfaces the pipeline conflict (stale baseRev, file untouched)', async () => {
    const current = await readTextFile(FILE, ctx)
    if (current.status !== 'ok') throw new Error('read failed')
    const result = await fileEdit({
      op: 'applyEdits',
      path: FILE,
      edits: [wholeFileOp('第一段', '破坏')],
      baseRev: 'f'.repeat(64),
      reason: 'undo',
    })
    expect(result.result.status).toBe('conflict')
    expect(result.result.currentRev).toBe(current.rev)
    expect(readFileSync(FILE, 'utf-8')).toBe(ORIGINAL)
  })

  it('refuses missing paths and keeps the structured refusal set', async () => {
    const result = await fileEdit({
      op: 'applyEdits',
      path: join(WORK, 'nope.md'),
      edits: [wholeFileOp('a', 'b')],
      reason: 'undo',
    })
    expect(result.result.status).toBe('refused')
    expect(result.result.reason).toBe('missing')
  })

  it('routes pdf to per-op unsupported without writing', async () => {
    const pdf = join(WORK, 'doc.pdf')
    writeFileSync(pdf, Buffer.from('%PDF-1.4 minimal'))
    const result = await fileEdit({
      op: 'applyEdits',
      path: pdf,
      edits: [{ anchor: { kind: 'pdf', pageNumber: 1 }, find: 'x', set: { text: 'y' }, point: '翻译' }],
      reason: 'undo',
    })
    expect(result.result.status).toBe('nothing-to-do')
    expect(result.result.notDone.length).toBe(1)
    expect(result.result.notDone[0].reason).toBe('unsupported')
    expect(result.result.notDone[0].point).toBe('翻译')
    expect(readFileSync(pdf).equals(Buffer.from('%PDF-1.4 minimal'))).toBe(true)
  })

  it('runs the REAL office engine for xlsx: surgery artifact through the pipeline', async () => {
    // Minimal but valid workbook: inline string + an untouched styles part.
    const xlsx = join(WORK, 'book.xlsx')
    const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`
    const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Target 2026</t></is></c></row></sheetData></worksheet>`
    const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="1"><xf fontId="0"/></cellXfs></styleSheet>`
    const bytes = zipSync({
      '[Content_Types].xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
      ),
      '_rels/.rels': strToU8(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      ),
      'xl/workbook.xml': strToU8(workbook),
      'xl/_rels/workbook.xml.rels': strToU8(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      ),
      'xl/worksheets/sheet1.xml': strToU8(sheet),
      'xl/styles.xml': strToU8(styles),
    })
    writeFileSync(xlsx, bytes)

    const result = await fileEdit({
      op: 'applyEdits',
      path: xlsx,
      edits: [
        { anchor: { kind: 'xlsx', sheetName: 'Sheet1', range: 'A1' }, find: '2026', set: { text: '2027' }, point: '改年份' },
        { anchor: { kind: 'xlsx', sheetName: 'Sheet1', range: 'B1' }, set: { value: 42 } },
      ],
      reason: 'undo',
    })
    expect(result.result.status).toBe('applied')
    expect(result.result.changes.length).toBe(2)
    expect(result.result.notDone).toEqual([])
    expect(result.result.changes[0].op).toBe('replace-text')
    expect(result.result.changes[0].locate).toEqual({ sheetName: 'Sheet1', cell: 'A1' })
    expect(result.result.changes[1].op).toBe('set-value')
    expect(result.result.changes[1].id).toMatch(/^undo:\d$/)

    // the written file is a valid zip with the edits and fullCalcOnLoad
    const written = unzipSync(new Uint8Array(readFileSync(xlsx)))
    const sheetOut = Buffer.from(written['xl/worksheets/sheet1.xml']).toString('utf-8')
    expect(sheetOut).toContain('Target 2027')
    expect(sheetOut).toContain('<v>42</v>')
    const workbookOut = Buffer.from(written['xl/workbook.xml']).toString('utf-8')
    expect(workbookOut).toContain('fullCalcOnLoad="1"')
    // styles part untouched by these two ops
    expect(Buffer.from(written['xl/styles.xml']).toString('utf-8')).toBe(styles)
    // history recorded the binary snapshots
    const history = listHistoryFor(xlsx)
    expect(history.entries.length).toBe(2)
    expect(history.entries[0].sizeBytes).toBe(bytes.byteLength)
  })

  it('refuses cross-format anchors per-op without running the engine', async () => {
    const xlsx = join(WORK, 'book.xlsx')
    const result = await fileEdit({
      op: 'applyEdits',
      path: xlsx,
      edits: [{ anchor: { kind: 'docx', contextBefore: 'a' }, find: 'x', set: { text: 'y' } }],
      reason: 'undo',
    })
    expect(result.result.status).toBe('nothing-to-do')
    expect(result.result.notDone[0].reason).toBe('unsupported')
    expect(result.result.notDone[0].detail).toContain('does not match the xlsx file')
  })

  /* ---------------------------------------------------------------- */
  /* review P1-5: the engine output is validated + shaped BEFORE write */
  /* ---------------------------------------------------------------- */

  /** A stub engine script dir replaces POLO_AI_SCRIPTS for these cases. */
  const STUB_DIR = mkdtempSync(join(tmpdir(), 'polo450-stub-engine-'))
  const REAL_SCRIPTS = process.env.POLO_AI_SCRIPTS

  function stubEngine(stdoutLine: string, preSleep = 0): void {
    const { writeFileSync: write } = require('fs') as typeof import('fs')
    write(join(STUB_DIR, 'office_edit_at.py'), [
      'import sys, json, time, zipfile',
      `request = json.loads(sys.stdin.read())`,
      `time.sleep(${preSleep})`,
      `with zipfile.ZipFile(request["outPath"], "w") as z:`,
      `    z.writestr("stub.txt", "stub")`,
      `sys.stdout.write(${JSON.stringify(stdoutLine)})`,
      '',
    ].join('\n'), 'utf-8')
    process.env.POLO_AI_SCRIPTS = STUB_DIR
  }

  it('review P1-5: notDone entries re-attach the op point (engine keeps _editIndex)', async () => {
    stubEngine(JSON.stringify({
      changes: [],
      notDone: [
        { _editIndex: 0, reason: 'anchor_not_found', detail: 'stub miss A' },
        { _editIndex: 1, reason: 'anchor_not_found', detail: 'stub miss B' },
      ],
    }))
    const office = await fileEdit({
      op: 'applyEdits',
      path: join(WORK, 'book.xlsx'),
      edits: [
        { anchor: { kind: 'xlsx', sheetName: 'Sheet1', range: 'A1' }, find: '2026', set: { text: '2027' }, point: '改年份' },
        { anchor: { kind: 'xlsx', sheetName: 'Sheet1', range: 'B1' }, set: { value: 42 }, point: '改数值' },
      ],
      reason: 'undo',
    })
    expect(office.result.status).toBe('nothing-to-do')
    expect(office.result.notDone.length).toBe(2)
    // THE point rode back through the engine's kept `_editIndex` — the old
    // merged() popped it and every entry answered point-less (which made
    // undo bookkeeping mark FAILED rows as undone).
    expect(office.result.notDone[0].point).toBe('改年份')
    expect(office.result.notDone[1].point).toBe('改数值')
    process.env.POLO_AI_SCRIPTS = REAL_SCRIPTS
  })

  it('review P1-5: a malformed engine record answers failed(engine-error) and the FILE IS NOT WRITTEN', async () => {
    const xlsx = join(WORK, 'book.xlsx')
    const beforeBytes = readFileSync(xlsx)
    stubEngine(JSON.stringify({
      changes: [{
        _editIndex: 0,
        anchor: { kind: 'xlsx', sheetName: 'Sheet1', range: 'A1' },
        before: 'old', after: 'new',
        op: 'bogus-not-an-op', // fails the FileEditChangeRecord zod shape
        locate: { sheetName: 'Sheet1', cell: 'A1' },
      }],
      notDone: [],
    }))
    const result = await fileEdit({
      op: 'applyEdits',
      path: xlsx,
      edits: [{ anchor: { kind: 'xlsx', sheetName: 'Sheet1', range: 'A1' }, find: '2026', set: { text: '2027' } }],
      reason: 'undo',
    })
    expect(result.result.status).toBe('failed')
    if (result.result.status === 'failed') expect(result.result.reason).toBe('engine-error')
    // NOT A SINGLE BYTE touched — the validation gate is BEFORE the write.
    expect(readFileSync(xlsx).equals(beforeBytes)).toBe(true)
    process.env.POLO_AI_SCRIPTS = REAL_SCRIPTS
  })

  it('review P1-4: the office write carries the DESCRIBED rev — an edit racing the engine conflicts', async () => {
    const xlsx = join(WORK, 'book-race.xlsx')
    const { zipSync, strToU8 } = await import('fflate')
    const bytes = zipSync({ 'a.xml': strToU8('<a/>') })
    writeFileSync(xlsx, bytes)
    const crypto = await import('crypto')
    const revAt = (p: string): string => crypto.createHash('sha256').update(readFileSync(p)).digest('hex')
    const revBefore = revAt(xlsx)
    // The stub engine sleeps mid-run; the file changes UNDER it (the
    // ≤120s office run is exactly this window in production).
    stubEngine(JSON.stringify({
      changes: [{
        _editIndex: 0,
        anchor: { kind: 'xlsx', sheetName: 'Sheet1', range: 'A1' },
        before: 'old', after: 'new',
        op: 'replace-text',
        locate: { sheetName: 'Sheet1', cell: 'A1' },
      }],
      notDone: [],
    }), 0.4)
    const pending = fileEdit({
      op: 'applyEdits',
      path: xlsx,
      edits: [{ anchor: { kind: 'xlsx', sheetName: 'Sheet1', range: 'A1' }, find: 'old', set: { text: 'new' } }],
      reason: 'undo',
    })
    await new Promise((r) => setTimeout(r, 150))
    const external = Buffer.from(zipSync({ 'a.xml': strToU8('<changed/>') }))
    writeFileSync(xlsx, external) // someone else edits while the engine runs
    const result = await pending
    process.env.POLO_AI_SCRIPTS = REAL_SCRIPTS
    expect(result.result.status).toBe('conflict')
    if (result.result.status === 'conflict') expect(result.result.currentRev).toBe(revAt(xlsx))
    expect(revAt(xlsx)).not.toBe(revBefore)
    // The raced write did NOT clobber the concurrent edit.
    expect(readFileSync(xlsx).equals(external)).toBe(true)
  })
})
