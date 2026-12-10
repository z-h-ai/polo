/**
 * POO-304 (D8 / rule 11) — the `file:extract-document-text` handler, the ONE
 * new channel POO-304 added (the Office preview's TEXT VERSION), now carrying
 * POO-318's worker seam:
 *
 * - `ok`        — the converter's markdown text, capped at the character limit
 *                 with `truncated` set;
 * - `unsupported` — the converter answers null / empty: a SUPPORTED extension
 *                 over an empty/blank file (no-converter extensions like
 *                 .doc/.ppt THROW in markitdown-js 0.0.14 → `failed`);
 * - `timeout`   — the conversion exceeds its budget (shrunk here to keep the
 *                 test fast);
 * - `failed`    — the converter threw, the path was refused by
 *                 `validateFilePath`, the file is over the 100 MB cap
 *                 (decimal, rule 15's wording), the worker errored/exited
 *                 abnormally, or the worker chunk is missing;
 * the raw converter error NEVER appears in any returned value (rule: 错误原文
 * 不进界面).
 *
 * POO-318 test seam: the conversion now runs inside a worker_threads worker —
 * a separate module registry a `mock.module('markitdown-js')` in the TEST
 * registry can no longer reach. The seam is `documentTextWorkerFactory`:
 * these tests substitute an IN-PROCESS fake for `create` and a dummy path for
 * `resolveScript`, keeping every closed-status behaviour testable without a
 * thread. The REAL-thread behaviour (round-trip, terminate really killing a
 * busy/hung worker, main-loop isolation) is covered by
 * `files.extract-document-text.worker.test.ts`; the REAL built chunk is
 * exercised by `files.extract-document-text.worker-bundle.test.ts`.
 *
 * Run per-file:
 * `bun test ./packages/server-core/src/handlers/rpc/files.extract-document-text.test.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import type { DocumentTextWorkerReply } from './document-text-worker'
import type { DocumentTextWorkerHandle } from './files'

// --- the converter double: behaviour is switched per test -------------------
// The fake runs WHERE THE REAL WORKER RUNS (its own thread); here it runs
// in-process on the fake handle, but the messages it produces are the same
// protocol the real document-text-worker.ts speaks.
type FakeBehaviour =
  | { kind: 'text'; text: string }
  | { kind: 'null' }
  | { kind: 'throw'; message: string }
  | { kind: 'hang' }
  | { kind: 'sync-block-then-hang'; blockMs: number }
  | { kind: 'worker-error'; message: string }
  | { kind: 'abnormal-exit' }

let fakeBehaviour: FakeBehaviour = { kind: 'null' }
let convertCalls: string[] = []

class FakeDocumentTextWorker implements DocumentTextWorkerHandle {
  private messageListeners: Array<(reply: DocumentTextWorkerReply) => void> = []
  private errorListeners: Array<(error: Error) => void> = []
  private exitListeners: Array<(exitCode: number) => void> = []
  private exited = false

  postMessage(message: { path: string }): void {
    convertCalls.push(message.path)
    switch (fakeBehaviour.kind) {
      case 'text':
        this.emitMessage({ ok: true, text: fakeBehaviour.text })
        break
      case 'null':
        // The real worker forwards null/empty textContent as an EMPTY ok —
        // the main process maps empty onto 'unsupported'.
        this.emitMessage({ ok: true, text: '' })
        break
      case 'throw':
        // The real worker's error envelope: raw text, log-only in the handler.
        this.emitMessage({ ok: false, message: fakeBehaviour.message })
        break
      case 'hang':
        break // never replies — exercises the budget + terminate
      case 'sync-block-then-hang':
        // The REAL markitdown-js shape (U4 review P1), kept for the budget/queue
        // logic: a SYNCHRONOUS parse segment blocks before any reply exists and
        // an async tail never settles. (Inside the REAL worker this block hits
        // the worker's loop, not the main one — the main-loop isolation proof
        // lives in files.extract-document-text.worker.test.ts WT-01.)
        {
          const start = Date.now()
          while (Date.now() - start < fakeBehaviour.blockMs) { /* sync block */ }
        }
        break
      case 'worker-error':
        this.emitError(new Error(fakeBehaviour.message))
        break
      case 'abnormal-exit':
        this.emitExit(1)
        break
    }
  }

  on(event: 'message', listener: (reply: DocumentTextWorkerReply) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'exit', listener: (exitCode: number) => void): unknown
  on(event: 'message' | 'error' | 'exit', listener: (...args: never[]) => void): unknown {
    if (event === 'message') this.messageListeners.push(listener as (reply: DocumentTextWorkerReply) => void)
    else if (event === 'error') this.errorListeners.push(listener as (error: Error) => void)
    else this.exitListeners.push(listener as (exitCode: number) => void)
    return this
  }

  terminate(): Promise<number> {
    this.emitExit(1)
    return Promise.resolve(1)
  }

  private emitMessage(reply: DocumentTextWorkerReply): void {
    for (const listener of this.messageListeners) listener(reply)
  }

  private emitError(error: Error): void {
    for (const listener of this.errorListeners) listener(error)
  }

  private emitExit(exitCode: number): void {
    if (this.exited) return
    this.exited = true
    for (const listener of this.exitListeners) listener(exitCode)
  }
}

// Registering the files handlers only wires closures; the heavy imports the
// other handlers need are not exercised here.
const routes = new Map<string, (ctx: unknown, ...args: unknown[]) => Promise<unknown>>()
const fakeServer = { handle: (channel: string, handler: (ctx: unknown, ...args: unknown[]) => Promise<unknown>) => { routes.set(channel, handler) } } as unknown as RpcServer
const fakeDeps = {
  platform: { logger: { debug() {}, info() {}, warn() {}, error() {} } },
} as unknown as HandlerDeps

const { registerFilesHandlers, EXTRACT_DOCUMENT_TEXT_LIMITS, documentTextWorkerFactory } = await import('./files')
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

// The REAL default factory pieces — restored after every test so a leak
// cannot make a later suite silently run against fakes (or vice versa).
const realCreate = documentTextWorkerFactory.create
const realResolveScript = documentTextWorkerFactory.resolveScript

beforeEach(() => {
  mkdirSync(dir, { recursive: true })
  fakeBehaviour = { kind: 'null' }
  convertCalls = []
  EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs = 200
  documentTextWorkerFactory.resolveScript = () => 'fake-document-text-worker.cjs'
  documentTextWorkerFactory.create = () => new FakeDocumentTextWorker()
})

afterEach(() => {
  documentTextWorkerFactory.create = realCreate
  documentTextWorkerFactory.resolveScript = realResolveScript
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

  it('reports timeout when the worker never replies — the budget settles the race', async () => {
    const path = file('挂起的文档.docx')
    writeFileSync(path, 'bytes')
    fakeBehaviour = { kind: 'hang' }
    const result = await extract(path)
    expect(result.status).toBe('timeout')
  })

  it('reports timeout with a REAL sync-segment shape — the budget wins after the block unblocks', async () => {
    // U4 review P1: the real converter blocks SYNCHRONOUSLY first (27.84 MiB
    // xlsx → 3.45 s of unkillable blocking in-process). The budget timer
    // cannot fire during the sync segment, but must still win once the loop
    // is free and the (here hung) async tail never settles. On a REAL thread
    // the block now lands in the worker — terminate() kills it outright; that
    // proof is in files.extract-document-text.worker.test.ts.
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

  it('reports failed on a worker error event — the raw error never leaves', async () => {
    const path = file('崩溃.docx')
    writeFileSync(path, 'bytes')
    fakeBehaviour = { kind: 'worker-error', message: 'Cannot read properties of undefined' }
    const result = await extract(path)
    expect(result.status).toBe('failed')
    expect(JSON.stringify(result)).not.toContain('Cannot read properties')
  })

  it('reports failed on an abnormal worker exit without a reply', async () => {
    const path = file('猝死.docx')
    writeFileSync(path, 'bytes')
    fakeBehaviour = { kind: 'abnormal-exit' }
    const result = await extract(path)
    expect(result.status).toBe('failed')
  })

  it('refuses to run the conversion in-process when the worker chunk is missing (explicit error, not a fallback)', async () => {
    // The DEFAULT resolveScript looks next to the bundled main; in source
    // context (bun test) the chunk is not there — the handler must answer
    // 'failed' from the explicit error, never silently convert in-process.
    documentTextWorkerFactory.resolveScript = realResolveScript
    const path = file('没有chunk.docx')
    writeFileSync(path, 'bytes')
    const result = await extract(path)
    expect(result.status).toBe('failed')
    // No worker was created and no conversion happened.
    expect(convertCalls).toEqual([])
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
