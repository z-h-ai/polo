/**
 * POO-449 (U10) — the legacy Office converter's behaviour suite (fake
 * engines) plus ONE real-library conversion (SheetJS .xls → .xlsx, the
 * always-available engine) and TWO real-binary integrations: the opt-in
 * macOS textutil run and the LibreOffice run (auto-gated on a working
 * soffice — the ONLY engine for .ppt).
 *
 * Proven here:
 * - engine ORDER: the first available applicable engine wins; an unavailable
 *   or failing engine falls through to the next one;
 * - IDEMPOTENCE: an existing non-empty product short-circuits BEFORE any
 *   engine runs (same source bytes → same sha-prefixed product name);
 * - TIMEOUT: an engine that never settles is abandoned at the budget and
 *   the next engine still runs;
 * - UNAVAILABLE vs FAILED: no usable converter → `unavailable`; a converter
 *   that ran and errored → `failed`; a non legacy extension → `unsupported`;
 * - the SOURCE FILE is only ever read: sha256 + mtime are identical across
 *   a conversion (including the REAL SheetJS run), and (review P2-7) the
 *   SOURCE DIRECTORY is never a working directory — the engines see a copy
 *   in a private staging dir and the source folder gains no files;
 * - the REAL SheetJS engine round-trips a genuine BIFF8 .xls into a valid
 *   .xlsx (cell values intact) — the U0' spike's GO, codified;
 * - the opt-in textutil integration (POO449_TEXTUTIL_IT=1, macOS) proves the
 *   real /usr/bin/textutil engine end-to-end;
 * - the LibreOffice integration (review P1-4) runs wherever a WORKING
 *   soffice exists (probed the same way the engine probes it), converts a
 *   real .ppt (built from the committed pptx fixture by soffice itself) and
 *   proves the product parses as OOXML.
 *
 * Run per-file:
 * `bun test ./packages/server-core/src/handlers/rpc/legacy-office-converter.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { LEGACY_OFFICE_CONVERT_LIMITS } from '@polo-ai/shared/utils'
import type { LegacyOfficeEngine, LegacyOfficeEngineContext } from './legacy-office-converter'
import {
  LIBREOFFICE_CANDIDATES,
  convertLegacyOfficeFile,
  legacyExtensionKind,
  legacyOfficeOutputName,
  legacyOfficeEngines,
  libreOfficeEngine,
  sha256File,
  sheetJsEngine,
  textutilEngine,
} from './legacy-office-converter'

const quietLogger = { info() {}, warn() {}, error() {} }

// validateFilePath containment uses the REAL home spelling — same pattern as
// the poo318 suites (a symlinked macOS $TMPDIR would be rejected otherwise).
const root = join(realpathSync.native(homedir()), `poo449-u10-convert-${process.pid}-${Date.now()}`)
const outDir = join(root, 'out')

function makeSource(name: string, bytes: Buffer): string {
  mkdirSync(root, { recursive: true })
  const path = join(root, name)
  writeFileSync(path, bytes)
  return path
}

/** A fake engine that writes a marker product and records its calls. */
function fakeEngine(id: string, opts: {
  applies?: (kind: string) => boolean
  available?: boolean
  fail?: boolean
  hang?: boolean
  marker?: string
  calls?: string[][]
} = {}): LegacyOfficeEngine {
  return {
    id: id as LegacyOfficeEngine['id'],
    appliesTo: opts.applies ?? (() => true),
    isAvailable: async () => opts.available ?? true,
    async convert(ctx: LegacyOfficeEngineContext) {
      opts.calls?.push([ctx.kind, ctx.outputName])
      if (opts.hang) await new Promise(() => { /* never settles */ })
      if (opts.fail) throw new Error(`${id} blew up`)
      writeFileSync(join(ctx.outputDir, ctx.outputName), Buffer.from(opts.marker ?? id))
    },
  }
}

function withEngines(list: LegacyOfficeEngine[]): void {
  legacyOfficeEngines.list = list
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

beforeEach(() => {
  mkdirSync(outDir, { recursive: true })
  // Never let the REAL default engines leak into a fake-engine test.
  withEngines([])
})

afterEach(() => {
  withEngines([])
  rmSync(root, { recursive: true, force: true })
})

describe('POO-449 U10: legacyOfficeKind / output name', () => {
  it('maps only .doc/.xls/.ppt (case-insensitive), nothing else', () => {
    expect(legacyExtensionKind('/tmp/a/report.DOC')).toBe('doc')
    expect(legacyExtensionKind('/tmp/a/b.xls')).toBe('xls')
    expect(legacyExtensionKind('/tmp/a/deck.ppt')).toBe('ppt')
    expect(legacyExtensionKind('/tmp/a/docx')).toBe(null)
    expect(legacyExtensionKind('/tmp/a/report.docx')).toBe(null)
    expect(legacyExtensionKind('/tmp/a/xlsx')).toBe(null)
    expect(legacyExtensionKind('/tmp/a/noext')).toBe(null)
  })

  it('names the product <sha16>-<sanitized stem>.<new ext> deterministically', () => {
    const bytes = Buffer.from('payload')
    const name = legacyOfficeOutputName('/tmp/данные отчёт.doc', sha(bytes), 'doc')
    expect(name).toBe(`${sha(bytes).slice(0, 16)}-данные отчёт.docx`)
    const same = legacyOfficeOutputName('/tmp/данные отчёт.doc', sha(bytes), 'doc')
    expect(same).toBe(name)
  })

  it('sanitizes hostile stems into a single flat file name', () => {
    const name = legacyOfficeOutputName('/tmp/..\\..\\evil<>:"|?*.doc', sha(Buffer.from('x')), 'doc')
    expect(name).not.toMatch(/[\\/<>:"|?*]/)
    expect(name.endsWith('.docx')).toBe(true)
  })

  it('exposes the Plan bounds (100 MB / 20 s / 25 MiB SheetJS cap)', () => {
    expect(LEGACY_OFFICE_CONVERT_LIMITS.maxBytes).toBe(100_000_000)
    expect(LEGACY_OFFICE_CONVERT_LIMITS.timeoutMs).toBe(20_000)
    expect(LEGACY_OFFICE_CONVERT_LIMITS.sheetJsMaxBytes).toBe(26_214_400)
  })
})

describe('POO-449 U10: engine order', () => {
  it('the first available applicable engine wins and writes the product', async () => {
    const callsB: string[][] = []
    withEngines([
      fakeEngine('first', { marker: 'from-first' }),
      fakeEngine('second', { marker: 'from-second', calls: callsB }),
    ])
    const bytes = Buffer.from('old word binary')
    const source = makeSource('report.doc', bytes)
    const result = await convertLegacyOfficeFile({ sourcePath: source, outputDir: outDir, logger: quietLogger })
    expect(result).toEqual({ status: 'ok', path: join(outDir, legacyOfficeOutputName(source, sha(bytes), 'doc')) })
    expect(readFileSync((result as { path: string }).path, 'utf8')).toBe('from-first')
    expect(callsB.length).toBe(0)
  })

  it('an unavailable first engine falls through to the next', async () => {
    withEngines([
      fakeEngine('dead', { available: false, marker: 'from-dead' }),
      fakeEngine('alive', { marker: 'from-alive' }),
    ])
    const source = makeSource('sheet.xls', Buffer.from('biff'))
    const result = await convertLegacyOfficeFile({ sourcePath: source, outputDir: outDir, logger: quietLogger })
    expect(result.status).toBe('ok')
    expect(readFileSync((result as { path: string }).path, 'utf8')).toBe('from-alive')
  })

  it('appliesTo filters engines per kind', async () => {
    const docOnly = fakeEngine('doc-only', { applies: (kind) => kind === 'doc', marker: 'from-doc-only' })
    withEngines([docOnly])
    const ppt = makeSource('deck.ppt', Buffer.from('ppt'))
    const result = await convertLegacyOfficeFile({ sourcePath: ppt, outputDir: outDir, logger: quietLogger })
    expect(result.status).toBe('unavailable')
  })
})

describe('POO-449 U10: idempotence', () => {
  it('an existing non-empty product short-circuits BEFORE any engine runs', async () => {
    const calls: string[][] = []
    withEngines([fakeEngine('probe', { calls, marker: 'SHOULD-NOT-RUN' })])
    const bytes = Buffer.from('stable bytes')
    const source = makeSource('memo.doc', bytes)
    const expected = join(outDir, legacyOfficeOutputName(source, sha(bytes), 'doc'))
    writeFileSync(expected, Buffer.from('the earlier product'))
    const result = await convertLegacyOfficeFile({ sourcePath: source, outputDir: outDir, logger: quietLogger })
    expect(result).toEqual({ status: 'ok', path: expected })
    expect(readFileSync(expected, 'utf8')).toBe('the earlier product')
    expect(calls.length).toBe(0)
  })

  it('an EMPTY product does not count as a hit', async () => {
    const bytes = Buffer.from('bytes')
    const source = makeSource('memo2.doc', bytes)
    const expected = join(outDir, legacyOfficeOutputName(source, sha(bytes), 'doc'))
    writeFileSync(expected, Buffer.alloc(0))
    withEngines([fakeEngine('fills', { marker: 'filled' })])
    const result = await convertLegacyOfficeFile({ sourcePath: source, outputDir: outDir, logger: quietLogger })
    expect(result.status).toBe('ok')
    expect(readFileSync(expected, 'utf8')).toBe('filled')
  })
})

describe('POO-449 U10: timeout / failure / unavailable statuses', () => {
  it('a hung engine is abandoned at the budget and the next engine still wins', async () => {
    withEngines([
      fakeEngine('hangs', { hang: true, marker: 'never' }),
      fakeEngine('rescues', { marker: 'rescued' }),
    ])
    const source = makeSource('doc-timeout.doc', Buffer.from('slow'))
    const result = await convertLegacyOfficeFile({ sourcePath: source, outputDir: outDir, logger: quietLogger, timeoutMs: 80 })
    expect(result.status).toBe('ok')
    expect(readFileSync((result as { path: string }).path, 'utf8')).toBe('rescued')
  }, 10_000)

  it('every usable engine failing answers failed (converter error, not unavailable)', async () => {
    withEngines([fakeEngine('explodes', { fail: true })])
    const source = makeSource('doc-fail.doc', Buffer.from('x'))
    const result = await convertLegacyOfficeFile({ sourcePath: source, outputDir: outDir, logger: quietLogger, timeoutMs: 5_000 })
    expect(result).toEqual({ status: 'failed' })
  })

  it('an engine that "succeeds" but leaves no product counts as a failure and falls through', async () => {
    const ghost: LegacyOfficeEngine = {
      id: 'ghost' as LegacyOfficeEngine['id'],
      appliesTo: () => true,
      isAvailable: async () => true,
      async convert() { /* writes nothing */ },
    }
    withEngines([ghost, fakeEngine('real', { marker: 'real bytes' })])
    const source = makeSource('ghost.doc', Buffer.from('g'))
    const result = await convertLegacyOfficeFile({ sourcePath: source, outputDir: outDir, logger: quietLogger })
    expect(result.status).toBe('ok')
    expect(readFileSync((result as { path: string }).path, 'utf8')).toBe('real bytes')
  })

  it('no applicable engine available answers unavailable', async () => {
    withEngines([fakeEngine('gone', { available: false })])
    const source = makeSource('doc-gone.doc', Buffer.from('g'))
    const result = await convertLegacyOfficeFile({ sourcePath: source, outputDir: outDir, logger: quietLogger })
    expect(result).toEqual({ status: 'unavailable' })
  })

  it('a non legacy extension answers unsupported', async () => {
    const source = makeSource('thing.docx', Buffer.from('already new'))
    const result = await convertLegacyOfficeFile({ sourcePath: source, outputDir: outDir, logger: quietLogger })
    expect(result).toEqual({ status: 'unsupported' })
  })
})

describe('POO-449 U10: the source file is only ever read', () => {
  it('sha256 and mtime are unchanged across a fake-engine conversion', async () => {
    withEngines([fakeEngine('writer', { marker: 'product' })])
    const bytes = Buffer.from('the original word document bytes')
    const source = makeSource('memo-unchanged.doc', bytes)
    utimesSync(source, new Date(2026, 0, 1), new Date(2026, 0, 1))
    const beforeSha = await sha256File(source)
    const beforeStat = statSync(source)
    const result = await convertLegacyOfficeFile({ sourcePath: source, outputDir: outDir, logger: quietLogger })
    expect(result.status).toBe('ok')
    expect(await sha256File(source)).toBe(beforeSha)
    const afterStat = statSync(source)
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs)
    expect(afterStat.size).toBe(beforeStat.size)
  })

  it('review P2-7: engines see a STAGED COPY in a private dir — the source directory gains no files', async () => {
    // The review's risk: LibreOffice writes `.~lock.*#` artifacts beside its
    // INPUT and cannot clean them when killed — so the pipeline must never
    // point an engine at the user's folder. The engine records what it was
    // handed (and reads the bytes DURING the run — the staging dir is gone
    // after the pipeline's cleanup); after the run the source directory
    // holds exactly the source.
    const seenSources: string[] = []
    const seenBytes: Buffer[] = []
    const spy: LegacyOfficeEngine = {
      id: 'spy' as LegacyOfficeEngine['id'],
      appliesTo: () => true,
      isAvailable: async () => true,
      async convert(ctx) {
        seenSources.push(ctx.sourcePath)
        seenBytes.push(readFileSync(ctx.sourcePath))
        writeFileSync(join(ctx.outputDir, ctx.outputName), Buffer.from('product'))
      },
    }
    withEngines([spy])
    const bytes = Buffer.from('staging isolation probe')
    const source = makeSource('staged.doc', bytes)
    const result = await convertLegacyOfficeFile({ sourcePath: source, outputDir: outDir, logger: quietLogger })
    expect(result.status).toBe('ok')
    expect(seenSources.length).toBe(1)
    // The engine ran against a copy: NOT the user's path, byte-identical,
    // outside the source dir.
    const seen = seenSources[0]!
    expect(seen).not.toBe(source)
    expect(seen.startsWith(tmpdir())).toBe(true)
    expect(seenBytes[0]).toEqual(bytes)
    // And the staging directory is cleaned up afterwards.
    expect(existsSync(seen)).toBe(false)
    // The source DIRECTORY contains exactly the source file — no locks, no
    // temporaries.
    expect([...readdirSync(root)].sort()).toEqual(['out', 'staged.doc'])
  })
})

describe('POO-449 U10: the REAL SheetJS engine (.xls → .xlsx)', () => {
  it('round-trips a genuine BIFF8 .xls into a valid .xlsx with intact values', async () => {
    // The engine's dynamic import must resolve the declared dependency.
    expect(await sheetJsEngine.isAvailable()).toBe(true)
    // Build a REAL legacy .xls (BIFF8) — the same way the U0' spike did.
    const XLSX = require('xlsx')
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
      ['项目', '预算', '实际'],
      ['服务器', 12000, 11800],
      ['差旅', 3000, 3450],
    ]), 'Budget')
    const xlsBytes = XLSX.write(wb, { type: 'buffer', bookType: 'biff8' }) as Buffer
    const source = makeSource('legacy-sheet.xls', xlsBytes)
    const beforeSha = await sha256File(source)

    withEngines([sheetJsEngine])
    const result = await convertLegacyOfficeFile({ sourcePath: source, outputDir: outDir, logger: quietLogger })
    expect(result.status).toBe('ok')
    const productPath = (result as { path: string }).path
    expect(productPath.startsWith(outDir)).toBe(true)
    expect(productPath.endsWith('.xlsx')).toBe(true)

    // The VIEWER's read path: XLSX.read on the product answers the values.
    const verified = XLSX.read(readFileSync(productPath), { type: 'buffer' })
    expect(verified.SheetNames[0]).toBe('Budget')
    const rows = XLSX.utils.sheet_to_json(verified.Sheets[verified.SheetNames[0]], { header: 1 })
    expect(rows[0]).toEqual(['项目', '预算', '实际'])
    expect(rows[1]).toEqual(['服务器', 12000, 11800])
    expect(rows[2]).toEqual(['差旅', 3000, 3450])

    // Source immutability across the REAL conversion.
    expect(await sha256File(source)).toBe(beforeSha)
    expect(statSync(source).size).toBe(xlsBytes.length)
  })

  it('refuses an .xls over the 25 MiB SheetJS input cap (failed, product never written)', async () => {
    // A >25MiB Buffer would be slow to build; instead prove the guard by
    // pointing the engine at a real file whose SIZE is judged before parse.
    // (The guard reads the bytes first — this test shims the size check via
    // the only seam available: a file that big. We accept the 26MB cost once.)
    const big = Buffer.alloc(LEGACY_OFFICE_CONVERT_LIMITS.sheetJsMaxBytes + 1, 0x41)
    const source = makeSource('huge.xls', big)
    withEngines([sheetJsEngine])
    const result = await convertLegacyOfficeFile({ sourcePath: source, outputDir: outDir, logger: quietLogger })
    expect(result).toEqual({ status: 'failed' })
  }, 30_000)
})

describe('POO-449 U10: the macOS textutil engine (opt-in integration)', () => {
  const shouldRun = process.platform === 'darwin' && process.env.POO449_TEXTUTIL_IT === '1'
  const maybeIt = shouldRun ? it : it.skip
  maybeIt('converts a real .doc to a valid .docx via /usr/bin/textutil', async () => {
    expect(await textutilEngine.isAvailable()).toBe(true)
    // textutil can build the .doc fixture itself (doc is a writable format).
    const txtPath = join(root, 'legacy-report.txt')
    writeFileSync(txtPath, 'POO-449 integration fixture\n\n第二段。')
    const docPath = join(root, 'legacy-report.doc')
    execFileSync('/usr/bin/textutil', ['-convert', 'doc', '-output', docPath, txtPath])
    expect(statSync(docPath).size).toBeGreaterThan(0)

    withEngines([textutilEngine])
    const result = await convertLegacyOfficeFile({ sourcePath: docPath, outputDir: outDir, logger: quietLogger })
    expect(result.status).toBe('ok')
    const product = readFileSync((result as { path: string }).path)
    // The docx-preview parse precondition: a zip whose [Content_Types].xml
    // and word/document.xml parts exist (verified in the U0' spike).
    expect(product[0]).toBe(0x50) // 'P' of PK
    expect(product.includes(Buffer.from('[Content_Types].xml'))).toBe(true)
    expect(product.includes(Buffer.from('word/document.xml'))).toBe(true)
  })
})

// ── review P1-4: the LibreOffice engine (auto-gated integration) ───────────
//
// .ppt has exactly ONE engine (LibreOffice) and no in-tree BIFF writer, so
// the U0' spike's LibreOffice leg had no executable proof. This integration
// runs WHEREVER A WORKING soffice EXISTS (probed through the same candidate
// list the engine itself uses — a dangling shim fails the probe): it builds
// a real .ppt by having soffice reverse-convert the committed pptx fixture,
// converts it through the real engine, and asserts the product is OOXML the
// pptx viewer's library reads (PK zip with the presentation + slide parts).
// On machines without LibreOffice it skips — the capability matrix makes
// that the documented `unavailable` shape, not a broken test.

const committedPptxFixture = join(
  import.meta.dir,
  '../../../../..',
  'apps/electron/e2e/poo449-pane-view/fixtures/deck-budget-12.pptx',
)

/** Sync probe of a WORKING soffice (existence + `--version` exit 0) — the
 * same candidate order the engine's async probe uses. */
function workingLibreOfficePath(): string | null {
  for (const candidate of LIBREOFFICE_CANDIDATES) {
    if (candidate !== 'soffice' && !existsSync(candidate)) continue
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore', timeout: 15_000 })
      return candidate
    } catch { /* dangling shim or broken install — next candidate */ }
  }
  return null
}

describe('POO-449 U10: the LibreOffice engine (auto-gated integration, review P1-4)', () => {
  const soffice = workingLibreOfficePath()
  const fixtureReady = existsSync(committedPptxFixture)
  const maybeIt = soffice && fixtureReady ? it : it.skip

  maybeIt('converts a real .ppt into a pptx the viewer library can parse', async () => {
    expect(fixtureReady).toBe(true)
    expect(await libreOfficeEngine.isAvailable()).toBe(true)

    // Build the real .ppt fixture: soffice reverse-converts the committed
    // 12-slide pptx (the same route tools/make-fixtures.py documents for
    // generating the committed legacy-deck.ppt).
    const { mkdtempSync } = require('node:fs') as typeof import('node:fs')
    const profile = mkdtempSync(join(tmpdir(), 'poo449-lo-profile-'))
    const out = mkdtempSync(join(tmpdir(), 'poo449-lo-out-'))
    execFileSync(soffice!, [
      `-env:UserInstallation=${require('node:url').pathToFileURL(profile).href}`,
      '--headless', '--norestore', '--convert-to', 'ppt', '--outdir', out,
      committedPptxFixture,
    ], { stdio: 'ignore', timeout: 60_000 })
    const pptPath = join(out, 'deck-budget-12.ppt')
    expect(statSync(pptPath).size).toBeGreaterThan(0)
    // A real CFB container: the OLE header magic (already .ppt, not a zip).
    const pptBytes = readFileSync(pptPath)
    expect(pptBytes[0]).toBe(0xd0)
    expect(pptBytes[1]).toBe(0xcf)

    const source = makeSource('legacy-deck.ppt', pptBytes)
    const beforeSha = await sha256File(source)
    withEngines([libreOfficeEngine])
    const result = await convertLegacyOfficeFile({ sourcePath: source, outputDir: outDir, logger: quietLogger })
    expect(result.status).toBe('ok')
    const productPath = (result as { path: string }).path
    expect(productPath.startsWith(outDir)).toBe(true)
    expect(productPath.endsWith('.pptx')).toBe(true)

    // Parseable by the pptx viewer's library: a PK zip carrying the
    // presentation part and 12 slide parts (the same precondition the U0'
    // spike verified for the pptx-renderer read path).
    const product = readFileSync(productPath)
    expect(product[0]).toBe(0x50) // 'P' of PK
    expect(product.includes(Buffer.from('ppt/presentation.xml'))).toBe(true)
    expect(product.includes(Buffer.from('ppt/slides/slide12.xml'))).toBe(true)
    // Source untouched through the REAL run.
    expect(await sha256File(source)).toBe(beforeSha)

    withEngines([])
    rmSync(profile, { recursive: true, force: true })
    rmSync(out, { recursive: true, force: true })
  }, 120_000)
})
