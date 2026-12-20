/**
 * POO-413 (PERF-M2) — the attachment store handlers' Office→markdown
 * conversion now runs on the POO-318 document-text worker
 * (`convertOfficeAttachmentText`), instead of `new MarkItDown().convert()`
 * blocking the main process's loop. Both call sites (the base64 STORE_ATTACHMENT
 * flow and the path-flow STORE_ATTACHMENT_BY_PATH) must keep, per status:
 *
 * - `ok`        → the text written verbatim as the attachment's `.md`
 *                 artifact, `markdownPath` set, NO diagnostic event (success
 *                 never writes one — POO-255);
 * - empty text  → `Failed to store attachment: Failed to convert "<name>" to
 *                 readable format: Conversion returned empty result` — the
 *                 exact chain the pre-POO-413 code produced for a null/empty
 *                 textContent, with the same `attachment_store_failed`
 *                 diagnostic record (stage `office_convert`, code
 *                 `convert_failed`, the attachment type);
 * - `timeout` / `failed` → the same outer chain around the runner's failure
 *                 reason (POO-413 review M3: this LOCAL path opts into
 *                 `includeFailureReason`; review N2 on what reaches the diag
 *                 record — reasons WITHOUT a path separator (worker errors,
 *                 timeouts) arrive in `errorSummary` verbatim, while
 *                 markitdown's own no-converter failure carries the file
 *                 path and is scrubbed to `[omitted]` by the POO-255
 *                 pathless summary — errorCode classification unchanged);
 * - missing worker chunk → the in-thread markitdown-js fallback (standalone
 *                 server / source hosts; the packaged app never reaches it —
 *                 gated), converting the STORED copy like the old code did.
 *
 * Test seam (POO-318): `documentTextWorkerFactory.create` becomes an
 * in-process fake and `resolveScript` a dummy path — the same seams the
 * `file:extract-document-text` tests use. The diagnostic assertions run
 * against a REAL diag log (enableDiagLog + readDiagTail, the POO-255 harness).
 *
 * Run per-file:
 * `bun test ./packages/server-core/src/handlers/rpc/files.office-convert-worker.test.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS, type StoreAttachmentByPathInput } from '@polo-ai/shared/protocol'
import { RootedSessionStorage, type SessionStorage } from '@polo-ai/shared/sessions'
import { disableDiagLog, enableDiagLog, readDiagTail } from '@polo-ai/shared/diagnostics'
import type { StoredAttachment } from '@polo-ai/core/types'
import type { RpcServer } from '../../transport'
import type { HandlerDeps } from '../handler-deps'
import type { DocumentTextWorkerReply } from './document-text-worker'
import {
  documentTextWorkerFactory,
  EXTRACT_DOCUMENT_TEXT_LIMITS,
  officeConversionFallback,
  registerFilesHandlers,
  type DocumentTextWorkerHandle,
} from './files.ts'

// --- the converter double: behaviour switched per test (POO-318 protocol) ---
type FakeBehaviour =
  | { kind: 'text'; text: string }
  | { kind: 'empty' }
  | { kind: 'throw'; message: string }
  | { kind: 'hang' }
  | { kind: 'worker-error'; message: string }

let fakeBehaviour: FakeBehaviour = { kind: 'empty' }
let convertCalls: string[] = []
let createCalls = 0

class FakeDocumentTextWorker implements DocumentTextWorkerHandle {
  private messageListeners: Array<(reply: DocumentTextWorkerReply) => void> = []
  private errorListeners: Array<(error: Error) => void> = []
  private exitListeners: Array<(exitCode: number) => void> = []

  postMessage(message: { path: string }): void {
    convertCalls.push(message.path)
    switch (fakeBehaviour.kind) {
      case 'text':
        this.messageListeners.forEach(l => l({ ok: true, text: fakeBehaviour.kind === 'text' ? fakeBehaviour.text : '' }))
        break
      case 'empty':
        // The real worker forwards null/empty textContent as an EMPTY ok —
        // the main process maps empty onto 'unsupported'.
        this.messageListeners.forEach(l => l({ ok: true, text: '' }))
        break
      case 'throw':
        this.messageListeners.forEach(l => l({ ok: false, message: fakeBehaviour.kind === 'throw' ? fakeBehaviour.message : '' }))
        break
      case 'hang':
        break // never replies — the budget settles the race
      case 'worker-error':
        this.errorListeners.forEach(l => l(new Error(fakeBehaviour.kind === 'worker-error' ? fakeBehaviour.message : '')))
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
    this.exitListeners.forEach(l => l(1))
    return Promise.resolve(1)
  }
}

// --- the harness: BOTH store handlers against a real rooted session store ---
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(path => rmSync(path, { recursive: true, force: true })))
})

function makeHarness() {
  const temp = mkdtempSync(join(realpathSync.native(homedir()), `poo413-office-${process.pid}-${Date.now()}-`))
  tempDirs.push(temp)
  const sessionsRoot = join(temp, 'sessions')
  const storage: SessionStorage = new RootedSessionStorage(sessionsRoot)
  const sessionId = 'session-office-1'
  const workspaceRoot = join(temp, 'workspace')
  storage.ensureSession(workspaceRoot, sessionId)
  const attachmentsDir = storage.getAttachmentsPath(workspaceRoot, sessionId)

  const handlers = new Map<string, (...args: any[]) => Promise<unknown>>()
  const server = {
    handle(channel: string, handler: (...args: any[]) => Promise<unknown>) {
      handlers.set(channel, handler)
    },
  } as unknown as RpcServer
  const loggerCalls: string[] = []
  const logger = {
    debug() {},
    info(message?: unknown) { loggerCalls.push(String(message)) },
    warn(message?: unknown) { loggerCalls.push(String(message)) },
    error(message?: unknown) { loggerCalls.push(String(message)) },
  }
  const deps = {
    sessionStorage: storage,
    sessionManager: {
      getWorkspaces: () => [{ id: 'workspace-1', name: 'Caller Workspace', rootPath: workspaceRoot }],
      getSessionStoreRoot: (id: string) => (id === sessionId ? workspaceRoot : null),
      getSessionPath: (id: string) => storage.getSessionPath(workspaceRoot, id),
    },
    platform: {
      appRootPath: workspaceRoot,
      resourcesPath: workspaceRoot,
      isPackaged: false,
      appVersion: 'test',
      isDebugMode: false,
      logger,
      imageProcessor: {
        async getMetadata() {
          return null
        },
        async process() {
          return Buffer.from('private-thumbnail')
        },
      },
    },
    oauthFlowStore: {},
  } as unknown as HandlerDeps
  registerFilesHandlers(server, deps)
  const storeHandler = handlers.get(RPC_CHANNELS.file.STORE_ATTACHMENT)!
  const storeByPathHandler = handlers.get(RPC_CHANNELS.file.STORE_ATTACHMENT_BY_PATH)!
  const ctx = { clientId: 'client-1', workspaceId: 'workspace-1' }
  return {
    temp,
    attachmentsDir,
    storeBase64: (attachment: Record<string, unknown>) =>
      storeHandler(ctx, sessionId, attachment) as Promise<StoredAttachment>,
    storeByPath: (input: StoreAttachmentByPathInput) =>
      storeByPathHandler(ctx, sessionId, input) as Promise<StoredAttachment>,
    storedPaths: () => readdirSync(attachmentsDir),
    mdPaths: () => readdirSync(attachmentsDir).filter(name => name.endsWith('.md')),
    readMd: (name: string) => readFileSync(join(attachmentsDir, name), 'utf8'),
    logs: () => loggerCalls.join('\n'),
  }
}

// The REAL default factory pieces — restored after every test so a leak
// cannot make a later suite silently run against fakes (or vice versa).
const realCreate = documentTextWorkerFactory.create
const realResolveScript = documentTextWorkerFactory.resolveScript
const realLoadMarkItDown = officeConversionFallback.loadMarkItDown

beforeEach(() => {
  fakeBehaviour = { kind: 'empty' }
  convertCalls = []
  createCalls = 0
  EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs = 200
  documentTextWorkerFactory.resolveScript = () => 'fake-document-text-worker.cjs'
  documentTextWorkerFactory.create = () => {
    createCalls += 1
    return new FakeDocumentTextWorker()
  }
  officeConversionFallback.loadMarkItDown = realLoadMarkItDown
})

afterEach(() => {
  documentTextWorkerFactory.create = realCreate
  documentTextWorkerFactory.resolveScript = realResolveScript
  officeConversionFallback.loadMarkItDown = realLoadMarkItDown
  EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs = 20_000
  disableDiagLog()
})

const OFFICE_BYTES = Buffer.from('PK\x03\x04 pretend this is a docx')
const OFFICE_BASE64 = OFFICE_BYTES.toString('base64')

function enableTestDiagLog(): string {
  const dir = mkdtempSync(join(tmpdir(), 'poo413-office-diag-'))
  tempDirs.push(dir)
  const filePath = join(dir, 'diag.log')
  enableDiagLog({ filePath })
  return filePath
}

function readDiagEvents(): Array<Record<string, unknown>> {
  return readDiagTail().map(line => JSON.parse(line) as Record<string, unknown>)
}

describe('STORE_ATTACHMENT (base64 flow) office conversion through the document-text worker', () => {
  it('ok — writes the worker text verbatim as the .md artifact and records NO failure event', async () => {
    const harness = makeHarness()
    enableTestDiagLog()
    fakeBehaviour = { kind: 'text', text: '# 需求说明\n正文内容' }
    const stored = await harness.storeBase64({
      type: 'office',
      path: '/user-selected/report.docx',
      name: 'report.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: OFFICE_BYTES.length,
      base64: OFFICE_BASE64,
    })
    expect(stored.markdownPath).toBeDefined()
    expect(harness.mdPaths().length).toBe(1)
    expect(harness.readMd(harness.mdPaths()[0]!)).toBe('# 需求说明\n正文内容')
    // The conversion ran on the STORED copy inside the attachments dir.
    expect(convertCalls).toHaveLength(1)
    expect(convertCalls[0]).toContain(harness.attachmentsDir)
    expect(readDiagEvents()).toEqual([])
  })

  it('empty text — the exact pre-POO-413 error chain and the same diagnostic record', async () => {
    const harness = makeHarness()
    enableTestDiagLog()
    fakeBehaviour = { kind: 'empty' }
    await expect(harness.storeBase64({
      type: 'office',
      path: '/user-selected/report.docx',
      name: 'report.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: OFFICE_BYTES.length,
      base64: OFFICE_BASE64,
    })).rejects.toThrow(
      'Failed to store attachment: Failed to convert "report.docx" to readable format: Conversion returned empty result',
    )
    expect(harness.mdPaths()).toEqual([])
    const events = readDiagEvents()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      event: 'attachment_store_failed',
      stage: 'office_convert',
      errorCode: 'convert_failed',
      isProjectSession: false,
      attachmentType: 'office',
    })
  })

  it('ok over the character cap — the markdown is the truncated text and the truncation is logged (L9)', async () => {
    const harness = makeHarness()
    enableTestDiagLog()
    const previousMaxChars = EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars
    EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars = 10
    try {
      fakeBehaviour = { kind: 'text', text: 'a'.repeat(25) }
      const stored = await harness.storeBase64({
        type: 'office',
        path: '/user-selected/report.docx',
        name: 'report.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: OFFICE_BYTES.length,
        base64: OFFICE_BASE64,
      })
      expect(stored.markdownPath).toBeDefined()
      // The stored markdown is the CAPPED body — silent data loss is at
      // least discoverable in the log (L9).
      expect(harness.readMd(harness.mdPaths()[0]!)).toBe('a'.repeat(10))
      expect(harness.logs()).toContain('truncated at 10 characters')
      expect(readDiagEvents()).toEqual([])
    } finally {
      EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars = previousMaxChars
    }
  })

  it('failed — the failure reason rides the error chain (M3); a PATH-carrying reason is scrubbed to [omitted] (N2)', async () => {
    const harness = makeHarness()
    enableTestDiagLog()
    fakeBehaviour = { kind: 'throw', message: 'raw converter text with /secret/path.docx' }
    // M3: the raw reason reaches the thrown error through the unchanged
    // outer wraps — like markitdown's real no-converter failure
    // ("Cannot convert <path>. No suitable converter found."), it carries a
    // path.
    await expect(harness.storeBase64({
      type: 'office',
      path: '/user-selected/report.docx',
      name: 'report.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: OFFICE_BYTES.length,
      base64: OFFICE_BASE64,
    })).rejects.toThrow(
      'Failed to store attachment: Failed to convert "report.docx" to readable format: raw converter text with /secret/path.docx',
    )
    expect(harness.mdPaths()).toEqual([])
    const events = readDiagEvents()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      event: 'attachment_store_failed',
      stage: 'office_convert',
      errorCode: 'convert_failed',
      attachmentType: 'office',
    })
    // N2, stated exactly: the POO-255 pathless summary replaces the WHOLE
    // path-carrying reason with [omitted] — the path never enters the diag
    // log, and the errorCode classification above is unchanged.
    expect(events[0].errorSummary).toBe('[omitted]')
    expect(JSON.stringify(events)).not.toContain('/secret/path.docx')
  })

  it('failed on a worker error event — the PATH-FREE reason reaches errorSummary verbatim (M3, N2)', async () => {
    const harness = makeHarness()
    enableTestDiagLog()
    fakeBehaviour = { kind: 'worker-error', message: 'Cannot read properties of undefined' }
    await expect(harness.storeBase64({
      type: 'office',
      path: '/user-selected/report.docx',
      name: 'report.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: OFFICE_BYTES.length,
      base64: OFFICE_BASE64,
    })).rejects.toThrow(
      'Failed to store attachment: Failed to convert "report.docx" to readable format: Cannot read properties of undefined',
    )
    const events = readDiagEvents()
    expect(events[0]).toMatchObject({
      event: 'attachment_store_failed',
      stage: 'office_convert',
      errorCode: 'convert_failed',
    })
    // No path separator in the reason — the diagnostic record keeps the
    // text verbatim (the M3 win, exactly as scoped in N2). The attachment
    // NAME is still replaced by the store handler's own scrubbing.
    expect(events[0].errorSummary).toBe(
      'Failed to convert "[name]" to readable format: Cannot read properties of undefined',
    )
  })

  it('timeout — the budget reason names the timeout in the same chain (M3)', async () => {
    const harness = makeHarness()
    enableTestDiagLog()
    fakeBehaviour = { kind: 'hang' }
    await expect(harness.storeBase64({
      type: 'office',
      path: '/user-selected/report.docx',
      name: 'report.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: OFFICE_BYTES.length,
      base64: OFFICE_BASE64,
    })).rejects.toThrow(
      `Failed to store attachment: Failed to convert "report.docx" to readable format: Conversion timed out after 200 ms`,
    )
    expect(harness.mdPaths()).toEqual([])
    expect(readDiagEvents()[0]).toMatchObject({
      event: 'attachment_store_failed',
      stage: 'office_convert',
      errorCode: 'convert_failed',
    })
  })
})

describe('STORE_ATTACHMENT_BY_PATH office conversion through the document-text worker', () => {
  it('ok — converts the STORED copy, writes the markdown, records no failure', async () => {
    const harness = makeHarness()
    enableTestDiagLog()
    fakeBehaviour = { kind: 'text', text: '# path flow\nmarkdown' }
    const sourcePath = join(harness.temp, 'source.xlsx')
    writeFileSync(sourcePath, OFFICE_BYTES)
    const stored = await harness.storeByPath({
      sourcePath,
      name: 'report.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      type: 'office',
    })
    expect(stored.markdownPath).toBeDefined()
    expect(harness.readMd(harness.mdPaths()[0]!)).toBe('# path flow\nmarkdown')
    expect(convertCalls).toHaveLength(1)
    expect(convertCalls[0]).toContain(harness.attachmentsDir)
    expect(readDiagEvents()).toEqual([])
  })

  it('empty text — the exact error chain and diagnostic record', async () => {
    const harness = makeHarness()
    enableTestDiagLog()
    fakeBehaviour = { kind: 'empty' }
    const sourcePath = join(harness.temp, 'source.xlsx')
    writeFileSync(sourcePath, OFFICE_BYTES)
    await expect(harness.storeByPath({
      sourcePath,
      name: 'report.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      type: 'office',
    })).rejects.toThrow(
      'Failed to store attachment: Failed to convert "report.xlsx" to readable format: Conversion returned empty result',
    )
    expect(harness.mdPaths()).toEqual([])
    expect(readDiagEvents()[0]).toMatchObject({
      event: 'attachment_store_failed',
      stage: 'office_convert',
      errorCode: 'convert_failed',
      attachmentType: 'office',
    })
  })
})

describe('missing worker chunk — the in-thread markitdown-js fallback', () => {
  it('converts on the current thread from the STORED copy, never spawning a worker', async () => {
    const harness = makeHarness()
    enableTestDiagLog()
    // The chunk resolution fails (standalone server / source runs)…
    documentTextWorkerFactory.resolveScript = () => {
      throw new Error('document text worker chunk not found at /nowhere/document-text-worker.cjs — build the electron main bundle (bun run electron:build:main). Refusing to convert in-process (POO-318).')
    }
    // …so NO worker may ever be created; the in-thread converter answers.
    documentTextWorkerFactory.create = () => {
      throw new Error('the fallback must not spawn a worker')
    }
    fakeBehaviour = { kind: 'empty' }
    const sourcePath = join(harness.temp, 'notes.txt')
    const sourceText = '# Meeting notes\n\n- item one\n- item two\n'
    writeFileSync(sourcePath, sourceText)
    const stored = await harness.storeByPath({
      sourcePath,
      name: 'notes.txt',
      mimeType: 'text/plain',
      type: 'office',
    })
    expect(stored.markdownPath).toBeDefined()
    expect(harness.readMd(harness.mdPaths()[0]!)).toBe(sourceText)
    expect(createCalls).toBe(0)
    expect(convertCalls).toEqual([])
    expect(readDiagEvents()).toEqual([])
  })

  it('an empty in-thread answer maps onto the same empty-result chain', async () => {
    const harness = makeHarness()
    enableTestDiagLog()
    documentTextWorkerFactory.resolveScript = () => {
      throw new Error('document text worker chunk not found at /nowhere/document-text-worker.cjs')
    }
    fakeBehaviour = { kind: 'empty' }
    // Pin the in-thread converter's answer to an empty body: real markitdown
    // has no non-empty file that converts to an empty textContent, so the
    // loader seam substitutes one (same pattern as the worker fake).
    officeConversionFallback.loadMarkItDown = () =>
      ({
        MarkItDown: class {
          convert = async () => ({ textContent: '' })
        },
      }) as unknown as typeof import('markitdown-js')
    const sourcePath = join(harness.temp, 'blank.txt')
    writeFileSync(sourcePath, 'placeholder bytes — the pinned converter decides')
    await expect(harness.storeByPath({
      sourcePath,
      name: 'blank.txt',
      mimeType: 'text/plain',
      type: 'office',
    })).rejects.toThrow(
      'Failed to store attachment: Failed to convert "blank.txt" to readable format: Conversion returned empty result',
    )
    expect(harness.mdPaths()).toEqual([])
    expect(readDiagEvents()[0]).toMatchObject({
      event: 'attachment_store_failed',
      stage: 'office_convert',
      errorCode: 'convert_failed',
    })
  })
})
