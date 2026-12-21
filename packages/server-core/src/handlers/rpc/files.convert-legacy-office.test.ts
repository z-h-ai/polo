/**
 * POO-449 (U10) — the `file:convert-legacy-office` handler's boundary
 * behaviours, against the REAL `registerFilesHandlers` wiring:
 *
 * - `unsupported` — the extension is not .doc/.xls/.ppt (checked BEFORE the
 *   path gate, so a hostile non-legacy path learns nothing about the tree);
 * - `failed`      — validateFilePath refuses the path, or the file is gone;
 * - `too-large`   — the source exceeds the 100 MB cap (UEV-16: the conversion
 *   sits under the same render gate);
 * - `ok`          — the product lands under the INJECTED
 *   `legacyOfficeConvertedRoot` (the desktop's userData dir), never beside
 *   the source; a second call with the same source short-circuits (the
 *   sha-prefixed idempotent product) without running any engine again;
 * - the closed status set — no raw converter error ever crosses.
 *
 * The conversion itself is the isolated suite's subject
 * (legacy-office-converter.isolated.ts); here the engines bundle is swapped
 * for a recording fake so the HANDLER's decisions stay the assertions.
 *
 * Run per-file:
 * `bun test ./packages/server-core/src/handlers/rpc/files.convert-legacy-office.test.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import type { LegacyOfficeEngine } from './legacy-office-converter'
import { legacyOfficeEngines } from './legacy-office-converter'

const routes = new Map<string, (ctx: unknown, ...args: unknown[]) => Promise<unknown>>()
const fakeServer = { handle: (channel: string, handler: (ctx: unknown, ...args: unknown[]) => Promise<unknown>) => { routes.set(channel, handler) } } as unknown as RpcServer

const injectedRoot = join(realpathSync.native(homedir()), `poo449-u10-handler-root-${process.pid}-${Date.now()}`)
const fakeDeps = {
  platform: { logger: { debug() {}, info() {}, warn() {}, error() {} } },
  legacyOfficeConvertedRoot: injectedRoot,
} as unknown as HandlerDeps

const { registerFilesHandlers } = await import('./files')
registerFilesHandlers(fakeServer, fakeDeps)
const handler = routes.get(RPC_CHANNELS.file.CONVERT_LEGACY_OFFICE)!
if (!handler) throw new Error('convertLegacyOffice handler not registered')

const ctx = { workspaceId: undefined, webContentsId: undefined }
const convert = (path: string) => handler(ctx, path) as Promise<{ status: string; path?: string }>

// Fixtures live under the REAL home (the validateFilePath containment set).
const root = join(realpathSync.native(homedir()), `poo449-u10-handler-src-${process.pid}-${Date.now()}`)
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function recordingEngine(marker: string): LegacyOfficeEngine {
  return {
    id: 'recording' as LegacyOfficeEngine['id'],
    appliesTo: () => true,
    isAvailable: async () => true,
    async convert(ctx) {
      const { writeFileSync } = await import('node:fs')
      writeFileSync(join(ctx.outputDir, ctx.outputName), Buffer.from(marker))
    },
  }
}

beforeEach(() => {
  mkdirSync(root, { recursive: true })
  mkdirSync(injectedRoot, { recursive: true })
  legacyOfficeEngines.list = [recordingEngine('product bytes')]
})

afterEach(() => {
  legacyOfficeEngines.list = []
  rmSync(root, { recursive: true, force: true })
  rmSync(injectedRoot, { recursive: true, force: true })
})

describe('POO-449 U10: the convert-legacy-office handler boundary', () => {
  it('answers unsupported for a non legacy extension BEFORE any path gate', async () => {
    // A path that would FAIL validation if it got that far — the verdict
    // must still be `unsupported`.
    expect(await convert('relative/thing.txt')).toEqual({ status: 'unsupported' })
    expect(await convert(join(root, 'sheet.xlsx'))).toEqual({ status: 'unsupported' })
  })

  it('answers failed when validateFilePath refuses the path', async () => {
    // A relative path (never absolute) with a legacy extension.
    expect(await convert('some/relative/report.doc')).toEqual({ status: 'failed' })
  })

  it('answers failed when the file is missing', async () => {
    expect(await convert(join(root, 'ghost.doc'))).toEqual({ status: 'failed' })
  })

  it('answers too-large over the 100 MB cap and never runs an engine', async () => {
    const huge = join(root, 'huge.ppt')
    // Sparse-ish write: 100 MB + 1 byte of zeros is the cheapest exact pass.
    const { openSync, writeSync, closeSync, ftruncateSync } = await import('node:fs')
    const fd = openSync(huge, 'w')
    writeSync(fd, Buffer.alloc(1))
    ftruncateSync(fd, 100_000_001)
    closeSync(fd)
    const result = await convert(huge)
    expect(result).toEqual({ status: 'too-large' })
    expect(existsSync(join(injectedRoot, `${sha(Buffer.alloc(0)).slice(0, 16)}-huge.pptx`))).toBe(false)
  }, 30_000)

  it('writes the product under the INJECTED root (never beside the source) and answers ok', async () => {
    const bytes = Buffer.from('legacy workbook bytes')
    const source = join(root, 'legacy-sheet.xls')
    writeFileSync(source, bytes)
    const result = await convert(source)
    expect(result.status).toBe('ok')
    const productPath = result.path!
    expect(productPath.startsWith(injectedRoot)).toBe(true)
    expect(productPath.endsWith(`${sha(bytes).slice(0, 16)}-legacy-sheet.xlsx`)).toBe(true)
    expect(readFileSync(productPath, 'utf8')).toBe('product bytes')
    // Nothing landed beside the source.
    const siblings = (await import('node:fs')).readdirSync(root)
    expect(siblings).toEqual(['legacy-sheet.xls'])
  })

  it('is idempotent: a second call short-circuits on the existing product', async () => {
    const bytes = Buffer.from('memo bytes')
    const source = join(root, 'memo.doc')
    writeFileSync(source, bytes)
    const first = await convert(source)
    expect(first.status).toBe('ok')
    // Corrupt the product to prove the second call does NOT re-run engines
    // (it returns the existing file verbatim).
    writeFileSync(first.path!, Buffer.from('clobbered to prove no rerun'))
    const second = await convert(source)
    expect(second).toEqual({ status: 'ok', path: first.path })
    expect(readFileSync(first.path!, 'utf8')).toBe('clobbered to prove no rerun')
  })
})
