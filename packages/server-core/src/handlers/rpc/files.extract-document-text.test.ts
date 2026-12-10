/**
 * POO-304 (D8 / rule 11) — the `file:extract-document-text` handler, the ONE
 * new channel this card adds (the Office preview's TEXT VERSION):
 *
 * - `ok`        — the converter's markdown text, capped at the character limit
 *                 with `truncated` set;
 * - `unsupported` — the converter answers null / empty (e.g. .doc/.xls/.ppt);
 * - `timeout`   — the conversion exceeds its budget (shrunk here to keep the
 *                 test fast);
 * - `failed`    — the converter threw, the path was refused by
 *                 `validateFilePath`, or the file is over the 100 MB cap
 *                 (decimal, rule 15's wording);
 * the raw converter error NEVER appears in any returned value (rule: 错误原文
 * 不进界面).
 *
 * Run per-file:
 * `bun test ./packages/server-core/src/handlers/rpc/files.extract-document-text.test.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdirSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'

// --- the converter double: behaviour is switched per test ------------------
type FakeBehaviour =
  | { kind: 'text'; text: string }
  | { kind: 'null' }
  | { kind: 'throw'; message: string }
  | { kind: 'hang' }
  | { kind: 'sync-block-then-hang'; blockMs: number }

let fakeBehaviour: FakeBehaviour = { kind: 'null' }
let convertCalls: string[] = []

mock.module('markitdown-js', () => ({
  MarkItDown: class {
    async convert(path: string) {
      convertCalls.push(path)
      switch (fakeBehaviour.kind) {
        case 'text':
          return { textContent: fakeBehaviour.text }
        case 'null':
          return null
        case 'throw':
          throw new Error(fakeBehaviour.message)
        case 'hang':
          return new Promise(() => { /* never settles — exercises the budget */ })
        case 'sync-block-then-hang':
          // The REAL markitdown-js shape (U4 review P1): a SYNCHRONOUS parse
          // segment (the xlsx branch calls the sync `XLSX.readFile`) blocks
          // the event loop before any promise exists. The budget's timer
          // cannot fire during the block — the timeout must still win once
          // the loop is free and the (here hung) async tail never settles.
          {
            const start = Date.now()
            while (Date.now() - start < fakeBehaviour.blockMs) { /* sync block */ }
          }
          return new Promise(() => { /* hung async tail */ })
      }
    }
  },
}))

// Registering the files handlers only wires closures; the heavy imports the
// other handlers need are not exercised here.
const routes = new Map<string, (ctx: unknown, ...args: unknown[]) => Promise<unknown>>()
const fakeServer = { handle: (channel: string, handler: (ctx: unknown, ...args: unknown[]) => Promise<unknown>) => { routes.set(channel, handler) } } as unknown as RpcServer
const fakeDeps = {
  platform: { logger: { debug() {}, info() {}, warn() {}, error() {} } },
} as unknown as HandlerDeps

const { registerFilesHandlers, EXTRACT_DOCUMENT_TEXT_LIMITS } = await import('./files')
registerFilesHandlers(fakeServer, fakeDeps)
const handler = routes.get(RPC_CHANNELS.file.EXTRACT_DOCUMENT_TEXT)!
if (!handler) throw new Error('extractDocumentText handler not registered')

const ctx = { workspaceId: undefined, webContentsId: undefined }
const extract = (path: string) => handler(ctx, path) as Promise<{ status: string; text?: string; truncated?: boolean }>

// The probe files live under the REAL home spelling (修复批五's HOME probe
// pattern): validateFilePath contains the file's REALPATH against the RAW
// homedir/tmpdir spellings, so a macOS symlinked $TMPDIR (/var/… →
// /private/var/…) would reject every EXISTING fixture file with
// `outside-allowed-dirs` — the pre-existing behavior this card must not
// change. Under the real home spelling the containment holds on every host.
const dir = join(realpathSync.native(homedir()), `poo304-test-extract-${process.pid}-${Date.now()}`)
const file = (name: string) => join(dir, name)

beforeEach(() => {
  mkdirSync(dir, { recursive: true })
  fakeBehaviour = { kind: 'null' }
  convertCalls = []
  EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs = 200
})

afterEach(() => {
  EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs = 20_000
  rmSync(dir, { recursive: true, force: true })
})

describe('file:extract-document-text', () => {
  it('returns the converter text for a supported document', async () => {
    const path = file('需求说明.md')
    writeFileSync(path, 'irrelevant bytes — the fake converter decides the text')
    fakeBehaviour = { kind: 'text', text: '# 需求说明\n正文内容' }
    const result = await extract(path)
    expect(result.status).toBe('ok')
    expect(result.text).toBe('# 需求说明\n正文内容')
    expect(result.truncated).toBe(false)
  })

  it('caps the text at the character limit and flags the truncation', async () => {
    const path = file('大文档.txt')
    writeFileSync(path, 'x')
    const previousLimit = EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars
    EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars = 10
    try {
      fakeBehaviour = { kind: 'text', text: 'a'.repeat(25) }
      const result = await extract(path)
      expect(result.status).toBe('ok')
      expect(result.text).toBe('a'.repeat(10))
      expect(result.truncated).toBe(true)
    } finally {
      EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars = previousLimit
    }
  })

  it('reports unsupported when the converter has no capability', async () => {
    const path = file('旧格式.doc')
    writeFileSync(path, 'legacy bytes')
    fakeBehaviour = { kind: 'null' }
    const result = await extract(path)
    expect(result.status).toBe('unsupported')
  })

  it('reports timeout with a REAL sync-segment shape — the budget wins after the event loop unblocks', async () => {
    // U4 review P1: the old case modeled a purely ASYNC hang, which the race
    // handles trivially; the real converter blocks the loop SYNCHRONOUSLY
    // first (27.84 MiB xlsx → 3.45 s of unkillable blocking). The budget
    // timer cannot fire during the sync segment, but must still win after it.
    const path = file('卡住的文档.docx')
    writeFileSync(path, 'bytes')
    fakeBehaviour = { kind: 'sync-block-then-hang', blockMs: 40 }
    const result = await extract(path)
    expect(result.status).toBe('timeout')
  })

  it('reports failed for a path that exists but is NOT a file (no convert)', async () => {
    const asDirectory = join(dir, '这是个目录.docx')
    mkdirSync(asDirectory, { recursive: true })
    const result = await extract(asDirectory)
    expect(result.status).toBe('failed')
    expect(convertCalls).toEqual([])
  })

  it('reports failed for a MISSING file inside the allowed dirs (no convert)', async () => {
    // validateFilePath passes containment for a nonexistent path (realpath
    // falls back to the normalized spelling) — the stat branch must refuse it
    // before the converter is ever constructed.
    const result = await extract(join(dir, '不存在.docx'))
    expect(result.status).toBe('failed')
    expect(convertCalls).toEqual([])
  })

  it('reports failed when the converter throws — the raw error never leaves', async () => {
    const path = file('损坏.docx')
    writeFileSync(path, 'corrupt')
    fakeBehaviour = { kind: 'throw', message: 'End of Central Directory record not found' }
    const result = await extract(path)
    expect(result.status).toBe('failed')
    expect(JSON.stringify(result)).not.toContain('End of Central Directory')
  })

  it('rejects the 100 MB cap (decimal 100,000,000) without converting', async () => {
    const path = file('巨大.docx')
    // A sparse file: reserve one byte past the cap without writing it.
    writeFileSync(path, '')
    truncateSync(path, EXTRACT_DOCUMENT_TEXT_LIMITS.maxBytes + 1)
    expect(statSync(path).size).toBe(EXTRACT_DOCUMENT_TEXT_LIMITS.maxBytes + 1)
    const result = await extract(path)
    expect(result.status).toBe('failed')
    expect(convertCalls).toEqual([])
  })

  it('reports failed for a path validateFilePath refuses (no leak, no convert)', async () => {
    const result = await extract('/definitely/outside/any/allowed/dir/secret.docx')
    expect(result.status).toBe('failed')
    expect(convertCalls).toEqual([])
  })
})
